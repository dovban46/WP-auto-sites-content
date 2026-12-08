import fs from 'node:fs';
import path from 'node:path';
import { StepError, norm, sleep } from './util.js';

const DOM = { waitUntil: 'domcontentloaded' };
const firstLine = (s) => String(s).split('\n')[0].trim();

async function clickThrough(page, selector, opts = {}) {
  await Promise.all([
    page.waitForNavigation({ waitUntil: opts.waitUntil || 'domcontentloaded', timeout: opts.timeout }),
    page.locator(selector).first().click(),
  ]);
}

// 503 is WordPress maintenance mode; 502/504 are the host or its proxy failing for a moment.
const SERVER_BUSY = [502, 503, 504];
const MAINTENANCE_ATTEMPTS = 6;
const MAINTENANCE_WAIT_MS = 5 * 60_000;

async function inMaintenance(context, origin) {
  const resp = await context.request.get(`${origin}/wp-login.php`, { timeout: 30_000 }).catch(() => null);
  return SERVER_BUSY.includes(resp?.status());
}

// Opens wp-admin, passes the WordPress login form and the "confirm admin
// email" screen. Returns the origin the site really lives on after redirects.
async function login(page, origin, cfg, at) {
  at('open');
  const resp = await page.goto(`${origin}/wp-admin/themes.php`, DOM);
  if (resp?.status() === 401) throw new StepError('basic-auth', 'сервер відхилив логін/пароль basic auth (401)');
  const realOrigin = new URL(page.url()).origin;

  at('login');
  if (await page.locator('#loginform').count()) {
    await page.fill('#user_login', cfg.wpUser);
    await page.fill('#user_pass', cfg.wpPass);
    await clickThrough(page, '#wp-submit');
    if (await page.locator('#loginform').count()) {
      const msg = await page.locator('#login_error').innerText().catch(() => '');
      throw new StepError('login', `вхід у WordPress не вдався: ${firstLine(msg) || 'форма входу показана знову'}`);
    }
  } else if (!(await page.locator('#adminmenu').count())) {
    throw new StepError('login', `немає форми входу WordPress (HTTP ${resp?.status()}, ${page.url()})`);
  }

  at('admin-email');
  if (page.url().includes('action=confirm_admin_email')) {
    await clickThrough(page, '.admin-email__actions-secondary a');
  }

  if (!(await page.locator('#adminmenu').count())) {
    await page.goto(`${realOrigin}/wp-admin/themes.php`, DOM);
    if (!(await page.locator('#adminmenu').count())) {
      throw new StepError('login', `адмінка не відкрилась після входу (${page.url()})`);
    }
  }
  return realOrigin;
}

// Uploads the theme zip through Appearance → Themes → Add → Upload and activates it.
async function installTheme(page, origin, theme) {
  await page.goto(`${origin}/wp-admin/theme-install.php`, DOM);
  const input = page.locator('#themezip');
  if (!(await input.count())) {
    throw new Error('немає форми завантаження теми (бракує прав або встановлення тем заборонено)');
  }
  if (!(await input.isVisible())) await page.locator('.upload-view-toggle').first().click();
  await input.setInputFiles(theme.zip);
  await clickThrough(page, '#install-theme-submit', { waitUntil: 'load', timeout: 240_000 });

  // Theme folder already exists on the site: confirm "Replace installed with uploaded".
  if (await page.locator('a.update-from-upload-overwrite').count()) {
    await clickThrough(page, 'a.update-from-upload-overwrite', { waitUntil: 'load', timeout: 240_000 });
  }

  const message = firstLine(
    (await page.locator('.wrap').first().innerText().catch(() => '')).replace(/\s+/g, ' ')
  ).slice(0, 300);
  if (await page.locator('a.activatelink').count()) await clickThrough(page, 'a.activatelink');
  return message;
}

// REST client that reuses the logged-in browser session (cookies + nonce).
async function createApi(context, origin) {
  const nonceResp = await context.request.get(`${origin}/wp-admin/admin-ajax.php?action=rest-nonce`);
  const nonce = (await nonceResp.text()).trim();
  if (!nonceResp.ok() || !/^[a-f0-9]{6,20}$/i.test(nonce)) {
    throw new Error(`не вдалося отримати REST nonce (HTTP ${nonceResp.status()})`);
  }

  return async (method, route, { query = {}, data, multipart } = {}) => {
    const url = new URL(`${origin}/index.php`);
    url.searchParams.set('rest_route', route);
    for (const [k, v] of Object.entries(query)) url.searchParams.set(k, v);
    const resp = await context.request.fetch(url.toString(), {
      method,
      headers: { 'X-WP-Nonce': nonce },
      data,
      multipart,
      timeout: 180_000,
    });
    const text = await resp.text();
    let json;
    try {
      // Tolerate PHP notices printed before the JSON body.
      json = JSON.parse(text.slice(text.search(/[[{]/)));
    } catch {
      throw new Error(`REST ${route}: не JSON у відповіді (HTTP ${resp.status()})`);
    }
    if (!resp.ok()) throw new Error(`REST ${route}: ${json.code || resp.status()} — ${json.message || ''}`);
    return json;
  };
}

// Themes screen data: every installed theme with its activation link.
async function installedThemes(page, origin) {
  await page.goto(`${origin}/wp-admin/themes.php`, DOM);
  return page.evaluate(() =>
    (window._wpThemeSettings?.themes || []).map((t) => ({
      id: t.id,
      activate: (t.actions?.activate || '').replaceAll('&amp;', '&'),
    }))
  );
}

async function findHomePage(page, api, origin, slug) {
  const frontPage = async () => {
    const settings = await api('GET', '/wp/v2/settings');
    return settings.show_on_front === 'page' ? settings.page_on_front : 0;
  };

  for (let attempt = 0; attempt < 3; attempt++) {
    const id = await frontPage();
    if (id) return id;
    // The theme creates its pages on the first request after activation.
    await page.goto(`${origin}/wp-admin/`, DOM);
    await sleep(1500);
  }

  // The theme's setup did not run. It only runs on a theme switch, so switch away and back.
  const other = (await installedThemes(page, origin)).find((t) => t.id !== slug && t.activate);
  if (other) {
    await page.goto(other.activate, DOM);
    const ours = (await installedThemes(page, origin)).find((t) => t.id === slug && t.activate);
    if (ours) await page.goto(ours.activate, DOM);
    await page.goto(`${origin}/wp-admin/`, DOM);
    const id = await frontPage();
    if (id) return id;
  }
  throw new Error('тема не призначила головну сторінку (Settings → Reading порожній)');
}

// Opens the site as an anonymous visitor and checks H1, text and photo.
async function verifyFront(browser, ctxOptions, origin, job, imageNeedle, shotPath, cfg) {
  const context = await browser.newContext(ctxOptions);
  context.setDefaultNavigationTimeout(cfg.timeout);
  try {
    const page = await context.newPage();
    let check;
    for (let attempt = 0; attempt < 3; attempt++) {
      // Later attempts add a query string to get past a page cache.
      const url = attempt === 0 ? `${origin}/` : `${origin}/?nocache=${Date.now()}`;
      await page.goto(url, { waitUntil: 'load' });
      check = await page.evaluate(async (needle) => {
        const imgs = needle
          ? [...document.images].filter((i) =>
              `${i.currentSrc} ${i.src} ${i.getAttribute('srcset') || ''}`.includes(needle)
            )
          : [];
        for (const img of imgs) {
          img.scrollIntoView();
          if (!img.complete) {
            await new Promise((r) => {
              img.addEventListener('load', r);
              img.addEventListener('error', r);
              setTimeout(r, 15000);
            });
          }
        }
        return {
          h1: [...document.querySelectorAll('h1')].map((h) => h.textContent),
          // Some themes print the page title as plain text instead of an <h1>.
          plain: [...document.querySelectorAll('main p, main div, main span')]
            .filter((el) => !el.children.length && el.textContent.length < 300)
            .map((el) => el.textContent),
          body: document.body.innerText,
          image: imgs.some((i) => i.naturalWidth > 0),
        };
      }, imageNeedle);

      const body = norm(check.body);
      check.titleIsH1 = check.h1.some((h) => norm(h) === norm(job.article.title));
      check.title = check.titleIsH1 || check.plain.some((t) => norm(t) === norm(job.article.title));
      check.text =
        body.includes(norm(job.article.firstParagraph).slice(0, 150)) &&
        body.includes(norm(job.article.lastParagraph).slice(0, 150));
      if (check.title && check.text && (check.image || !imageNeedle)) break;
      await sleep(3000);
    }
    await page.evaluate(() => window.scrollTo(0, 0));
    await page.screenshot({ path: shotPath });
    return check;
  } finally {
    await context.close();
  }
}

export async function processSite(browser, job, cfg) {
  const started = Date.now();
  const res = {
    origin: job.origin,
    ok: false,
    textFile: path.basename(job.textFile),
    title: job.article?.title,
    textPublished: false,
  };
  let current = 'text';
  const at = (s) => {
    current = s;
    job.log(s);
  };
  let context;
  let page;

  try {
    if (job.articleError) throw new Error(job.articleError);

    at('image');
    // No image job means the run was started without photos: the page keeps its current one.
    const image = job.image ? await job.image : null;

    const ctxOptions = {
      httpCredentials: cfg.basicUser
        ? { username: cfg.basicUser, password: cfg.basicPass, send: 'always' }
        : undefined,
      ignoreHTTPSErrors: cfg.ignoreHttpsErrors,
      viewport: { width: 1366, height: 900 },
    };
    context = await browser.newContext(ctxOptions);
    context.setDefaultTimeout(cfg.timeout);
    context.setDefaultNavigationTimeout(cfg.timeout);
    page = await context.newPage();
    let sawMaintenance = false;
    page.on('response', (r) => {
      if (SERVER_BUSY.includes(r.status()) && r.request().isNavigationRequest()) sawMaintenance = true;
    });

    // Everything up to saving the page. Safe to repeat from the start while nothing is published yet.
    let origin, api, homeId, media;
    const setup = async () => {
      origin = await login(page, job.origin, cfg, at);

      at('theme-upload');
      const uploadMessage = await installTheme(page, origin, job.theme);

      at('theme-activate');
      api = await createApi(context, origin);
      const [active] = await api('GET', '/wp/v2/themes', { query: { status: 'active' } });
      if (active?.stylesheet !== job.theme.slug) {
        throw new Error(
          `активна тема "${active?.stylesheet}", очікувалась "${job.theme.slug}". Відповідь WP: ${uploadMessage}`
        );
      }
      res.theme = `${active.name?.rendered || active.name?.raw || active.stylesheet} ${active.version || ''}`.trim();

      if (cfg.themeOnly) return;

      at('find-home');
      homeId = await findHomePage(page, api, origin, job.theme.slug);

      media = null;
      if (image) {
        at('media-upload');
        media = await api('POST', '/wp/v2/media', {
          multipart: {
            file: { name: path.basename(image.path), mimeType: 'image/webp', buffer: fs.readFileSync(image.path) },
            title: job.article.title,
            alt_text: job.article.title,
          },
        });
        res.imageUrl = media.source_url;
      }

      at('page-update');
      const data = { title: job.article.title, content: job.article.content, status: 'publish' };
      if (media) data.featured_media = media.id;
      await api('POST', `/wp/v2/pages/${homeId}`, { data });
      res.textPublished = true;
    };

    // WordPress answers 503 "Briefly unavailable for scheduled maintenance" while it updates
    // itself (fresh sites do this right after the first admin login). Wait it out and start over.
    for (let attempt = 1; ; attempt++) {
      try {
        await setup();
        break;
      } catch (e) {
        const failedAt = e.step || current;
        const busy = sawMaintenance || (await inMaintenance(context, job.origin));
        if (!busy || res.textPublished || attempt >= MAINTENANCE_ATTEMPTS) throw e;
        at(`maintenance: сервер відповідає 502/503/504, чекаю (збій на "${failedAt}", спроба ${attempt})`);
        const deadline = Date.now() + MAINTENANCE_WAIT_MS;
        do {
          await sleep(15_000);
        } while (Date.now() < deadline && (await inMaintenance(context, job.origin)));
        sawMaintenance = false;
        res.notes = `сервер тимчасово не відповідав (502/503/504), повторів: ${attempt}`;
      }
    }

    if (cfg.themeOnly) {
      res.ok = true;
      return res;
    }

    at('verify-saved');
    const saved = await api('GET', `/wp/v2/pages/${homeId}`, { query: { context: 'edit' } });
    res.saved =
      norm(saved.title?.raw || '') === norm(job.article.title) &&
      (!media || saved.featured_media === media.id) &&
      norm(saved.content?.raw || '').includes(norm(job.article.lastParagraph).slice(0, 150));
    if (!res.saved) throw new Error('після збереження дані сторінки в адмінці не збігаються з відправленими');

    at('verify-front');
    const needle = media ? path.basename(media.source_url).replace(/\.[^.]+$/, '') : null;
    const shot = path.join(job.shotsDir, `${job.host}.png`);
    const front = await verifyFront(browser, ctxOptions, origin, job, needle, shot, cfg);
    res.frontTitle = front.title;
    if (front.title && !front.titleIsH1) {
      res.notes = [res.notes, 'заголовок на сайті виведено звичайним текстом, не тегом H1 (так зроблена тема)']
        .filter(Boolean)
        .join('; ');
    }
    res.frontText = front.text;
    if (media) res.frontImage = front.image;
    res.screenshot = shot;
    const missing = [!front.title && 'заголовок', !front.text && 'текст', media && !front.image && 'фото'].filter(Boolean);
    if (missing.length) throw new Error(`на сайті не знайдено: ${missing.join(', ')}`);

    res.ok = true;
  } catch (e) {
    res.step = e.step || current;
    res.error = firstLine(e.message);
    if (page && !res.screenshot) {
      const shot = path.join(job.shotsDir, `${job.host}-error.png`);
      await page.screenshot({ path: shot }).then(() => (res.screenshot = shot)).catch(() => {});
    }
  } finally {
    await context?.close().catch(() => {});
    res.seconds = Math.round((Date.now() - started) / 1000);
  }
  return res;
}
