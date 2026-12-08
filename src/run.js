import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import AdmZip from 'adm-zip';
import { chromium } from 'playwright';
import { loadTextQueue, markTextUsed, parseArticle } from './content.js';
import { generateImage } from './image.js';
import { writeReport } from './report.js';
import { pool, serial, slugify, timestamp } from './util.js';
import { processSite } from './wp.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const DEFAULT_IMAGE_PROMPT =
  'Realistic editorial photograph, a scene about the subject: {title}. Natural light, shallow depth of field, clean composition, photojournalism style, plain objects and people only, blank unmarked surfaces.';

function fail(message) {
  console.error(`\nПОМИЛКА: ${message}\n`);
  process.exit(1);
}

function loadConfig() {
  const envFile = path.join(ROOT, '.env');
  if (fs.existsSync(envFile)) process.loadEnvFile(envFile);
  const env = process.env;
  const { values } = parseArgs({
    options: {
      sites: { type: 'string', default: 'sites.txt' },
      concurrency: { type: 'string' },
      limit: { type: 'string' },
      headed: { type: 'boolean', default: false },
      'no-image': { type: 'boolean', default: false },
      // Only upload and activate the theme; the page text and photo are left as they are.
      'theme-only': { type: 'boolean', default: false },
    },
  });
  // Prompt files: lines starting with # are notes and are not sent to the image service.
  const promptLines = (name) => {
    const file = path.join(ROOT, 'prompts', name);
    if (!fs.existsSync(file)) return [];
    return fs
      .readFileSync(file, 'utf8')
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter((l) => l && !l.startsWith('#'));
  };

  return {
    sitesFile: path.resolve(ROOT, values.sites),
    limit: values.limit ? Number(values.limit) : Infinity,
    concurrency: Math.max(1, Number(values.concurrency || env.CONCURRENCY || 3)),
    headless: !values.headed && env.HEADLESS !== 'false',
    timeout: Number(env.TIMEOUT_SEC || 60) * 1000,
    ignoreHttpsErrors: env.IGNORE_HTTPS_ERRORS === 'true',
    basicUser: env.BASIC_AUTH_USER || '',
    basicPass: env.BASIC_AUTH_PASS || '',
    wpUser: env.WP_USER || '',
    wpPass: env.WP_PASS || '',
    themeOnly: values['theme-only'],
    imageProvider: values['no-image'] || values['theme-only'] ? 'none' : (env.IMAGE_PROVIDER || 'pollinations').toLowerCase(),
    imagesDir: path.join(ROOT, 'images'),
    imageWidth: Number(env.IMAGE_WIDTH || 1024),
    imageHeight: Number(env.IMAGE_HEIGHT || 768),
    imagePrompt: promptLines('image-prompt.txt').join(' ') || DEFAULT_IMAGE_PROMPT,
    imageSubjects: promptLines('image-subjects.txt'),
    cloudflareAccountId: env.CLOUDFLARE_ACCOUNT_ID || '',
    cloudflareToken: env.CLOUDFLARE_API_TOKEN || '',
    cloudflareModel: env.CLOUDFLARE_IMAGE_MODEL || '@cf/black-forest-labs/flux-1-schnell',
    cloudflareSteps: Number(env.CLOUDFLARE_STEPS || 4),
    pollinationsToken: env.POLLINATIONS_TOKEN || '',
    pollinationsModel: env.POLLINATIONS_MODEL || '',
    openaiKey: env.OPENAI_API_KEY || '',
    openaiImageModel: env.OPENAI_IMAGE_MODEL || 'gpt-image-1',
    openaiImageQuality: env.OPENAI_IMAGE_QUALITY || 'medium',
  };
}

// One site per line; a bare domain, a URL or a full wp-admin link all work.
function loadSites(file) {
  if (!fs.existsSync(file)) fail(`не знайдено файл зі списком сайтів: ${file}`);
  const origins = [];
  for (const raw of fs.readFileSync(file, 'utf8').split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith('#')) continue;
    try {
      const origin = new URL(/^https?:\/\//i.test(line) ? line : `https://${line}`).origin;
      if (!origins.includes(origin)) origins.push(origin);
    } catch {
      fail(`некоректний рядок у ${path.basename(file)}: "${line}"`);
    }
  }
  return origins;
}

// Newest .zip in template/, plus the folder name WordPress will install it under.
function loadTheme() {
  const dir = path.join(ROOT, 'template');
  const zips = fs.existsSync(dir)
    ? fs
        .readdirSync(dir)
        .filter((f) => f.toLowerCase().endsWith('.zip'))
        .map((f) => ({ file: path.join(dir, f), mtime: fs.statSync(path.join(dir, f)).mtimeMs }))
        .sort((a, b) => b.mtime - a.mtime)
    : [];
  if (!zips.length) fail('у папці template/ немає .zip архіву теми');

  const zip = zips[0].file;
  const entries = new AdmZip(zip).getEntries();
  const style = entries
    .filter((e) => /^([^/]+\/)?style\.css$/.test(e.entryName.replaceAll('\\', '/')))
    .sort((a, b) => a.entryName.length - b.entryName.length)[0];
  if (!style) fail(`в архіві ${path.basename(zip)} немає style.css — це не тема WordPress`);

  const name = style.entryName.replaceAll('\\', '/');
  const css = style.getData().toString('utf8');
  return {
    zip,
    slug: name.includes('/') ? name.split('/')[0] : path.basename(zip, path.extname(zip)),
    name: css.match(/^[ \t/*#@]*Theme Name:\s*(.+)$/im)?.[1].trim() || '',
    version: css.match(/^[ \t/*#@]*Version:\s*(.+)$/im)?.[1].trim() || '',
    extraZips: zips.length - 1,
  };
}

async function main() {
  const cfg = loadConfig();
  if (!cfg.wpUser || !cfg.wpPass) fail('заповніть WP_USER та WP_PASS у файлі .env (зразок — .env.example)');

  const sites = loadSites(cfg.sitesFile).slice(0, cfg.limit);
  if (!sites.length) fail(`${path.basename(cfg.sitesFile)} порожній`);
  const theme = loadTheme();
  const texts = loadTextQueue(path.join(ROOT, 'texts'));
  if (!cfg.themeOnly && texts.length < sites.length) {
    fail(`сайтів: ${sites.length}, текстів у папці texts/: ${texts.length}. Бракує ${sites.length - texts.length}.`);
  }

  // Two runs started in the same second must not share a folder (and overwrite each other's report).
  const stamp = timestamp();
  fs.mkdirSync(path.join(ROOT, 'output'), { recursive: true });
  let outDir = path.join(ROOT, 'output', stamp);
  for (let n = 2; ; n++) {
    try { fs.mkdirSync(outDir); break; } catch (e) {
      if (e.code !== 'EEXIST') throw e;
      outDir = path.join(ROOT, 'output', `${stamp}-${n}`);
    }
  }
  const imagesDir = path.join(outDir, 'images');
  const shotsDir = path.join(outDir, 'screenshots');
  fs.mkdirSync(imagesDir, { recursive: true });
  fs.mkdirSync(shotsDir, { recursive: true });

  console.log(`Сайтів: ${sites.length} | потоків: ${cfg.concurrency} | фото: ${cfg.imageProvider}`);
  console.log(`Тема: ${theme.name} ${theme.version} (${path.basename(theme.zip)})`);
  if (theme.extraZips) console.log(`Увага: у template/ кілька .zip, взято найновіший.`);
  if (!cfg.basicUser) console.log('Увага: BASIC_AUTH_USER порожній — basic auth не використовується.');
  console.log('');

  const imageQueue = serial();
  const jobs = sites.map((origin, i) => {
    const host = new URL(origin).host.replace(/[^a-z0-9.-]/gi, '_');
    const job = {
      origin,
      host,
      theme,
      shotsDir,
      textFile: texts[i],
      log: (step) => console.log(`  [${host}] ${step}`),
    };
    if (cfg.themeOnly) return { ...job, textFile: '' };
    try {
      job.article = parseArticle(fs.readFileSync(texts[i], 'utf8'));
    } catch (e) {
      job.articleError = `${path.basename(texts[i])}: ${e.message}`;
      return job;
    }
    if (cfg.imageProvider === 'none') return job;
    // Images are generated one at a time (free services rate-limit), ahead of the site workers.
    const imageFile = path.join(imagesDir, `${slugify(job.article.title) || host}.webp`);
    job.image = imageQueue(() => generateImage(job.article.title, imageFile, cfg, i));
    job.image.catch(() => {});
    return job;
  });

  const browser = await chromium.launch({ headless: cfg.headless });
  let done = 0;
  const results = await pool(jobs, cfg.concurrency, async (job) => {
    const res = await processSite(browser, job, cfg);
    if (res.textPublished) markTextUsed(job.textFile, job.host);
    done++;
    console.log(
      `[${done}/${jobs.length}] ${job.host} — ${res.ok ? 'OK' : `ПОМИЛКА (${res.step}): ${res.error}`} (${res.seconds}с)`
    );
    return res;
  });
  await browser.close();

  const reportFile = path.join(outDir, 'report.xlsx');
  await writeReport(results, reportFile);
  fs.writeFileSync(path.join(outDir, 'results.json'), JSON.stringify(results, null, 2));
  const failed = results.filter((r) => !r.ok);
  if (failed.length) {
    fs.writeFileSync(path.join(outDir, 'failed.txt'), failed.map((r) => r.origin).join('\n') + '\n');
  }

  console.log(`\nГотово: ${results.length - failed.length} OK, ${failed.length} з помилками.`);
  for (const r of failed) console.log(`  ✗ ${r.origin} — ${r.step}: ${r.error}`);
  console.log(`Звіт: ${reportFile}`);
  if (failed.length) process.exitCode = 2;
}

main().catch((e) => fail(e.stack || e.message));
