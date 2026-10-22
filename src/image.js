import fs from 'node:fs';
import path from 'node:path';
import sharp from 'sharp';
import { sleep } from './util.js';

async function fromPollinations(prompt, cfg) {
  const url = new URL(`https://image.pollinations.ai/prompt/${encodeURIComponent(prompt)}`);
  url.searchParams.set('width', cfg.imageWidth);
  url.searchParams.set('height', cfg.imageHeight);
  url.searchParams.set('nologo', 'true');
  url.searchParams.set('seed', Math.floor(Math.random() * 1e9));
  if (cfg.pollinationsModel) url.searchParams.set('model', cfg.pollinationsModel);
  const headers = cfg.pollinationsToken ? { Authorization: `Bearer ${cfg.pollinationsToken}` } : {};
  const res = await fetch(url, { headers, signal: AbortSignal.timeout(180_000) });
  if (!res.ok) throw new Error(`Pollinations HTTP ${res.status}`);
  if (!(res.headers.get('content-type') || '').startsWith('image/')) {
    throw new Error('Pollinations повернув не зображення');
  }
  return Buffer.from(await res.arrayBuffer());
}

async function fromOpenAI(prompt, cfg) {
  if (!cfg.openaiKey) throw new Error('IMAGE_PROVIDER=openai, але OPENAI_API_KEY порожній');
  const res = await fetch('https://api.openai.com/v1/images/generations', {
    method: 'POST',
    headers: { Authorization: `Bearer ${cfg.openaiKey}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      model: cfg.openaiImageModel,
      prompt,
      size: '1536x1024',
      quality: cfg.openaiImageQuality,
      n: 1,
    }),
    signal: AbortSignal.timeout(240_000),
  });
  const json = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(`OpenAI HTTP ${res.status}: ${json.error?.message || ''}`);
  const b64 = json.data?.[0]?.b64_json;
  if (!b64) throw new Error('OpenAI не повернув зображення');
  return Buffer.from(b64, 'base64');
}

// Workers AI returns a square 1024x1024 image; it is cropped here to the configured aspect ratio.
async function fromCloudflare(prompt, cfg) {
  if (!cfg.cloudflareAccountId || !cfg.cloudflareToken) {
    throw new Error('IMAGE_PROVIDER=cloudflare, але CLOUDFLARE_ACCOUNT_ID або CLOUDFLARE_API_TOKEN порожній');
  }
  const res = await fetch(
    `https://api.cloudflare.com/client/v4/accounts/${cfg.cloudflareAccountId}/ai/run/${cfg.cloudflareModel}`,
    {
      method: 'POST',
      headers: { Authorization: `Bearer ${cfg.cloudflareToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ prompt, steps: cfg.cloudflareSteps }),
      signal: AbortSignal.timeout(180_000),
    }
  );
  const json = await res.json().catch(() => ({}));
  if (!res.ok || !json.success) {
    throw new Error(`Cloudflare HTTP ${res.status}: ${json.errors?.[0]?.message || ''}`);
  }
  const b64 = json.result?.image;
  if (!b64) throw new Error('Cloudflare не повернув зображення');
  const raw = Buffer.from(b64, 'base64');
  const { width: side } = await sharp(raw).metadata();
  const ratio = cfg.imageWidth / cfg.imageHeight;
  return sharp(raw)
    .resize({
      width: ratio >= 1 ? side : Math.round(side * ratio),
      height: ratio >= 1 ? Math.round(side / ratio) : side,
      fit: 'cover',
    })
    .toBuffer();
}

// Ready-made photos from the images/ folder: site number N gets file number N.
async function fromFolder(prompt, cfg, index) {
  const files = fs.existsSync(cfg.imagesDir)
    ? fs
        .readdirSync(cfg.imagesDir)
        .filter((f) => /\.(jpe?g|png|webp|avif|gif|tiff?)$/i.test(f))
        .sort((a, b) => a.localeCompare(b, undefined, { numeric: true }))
    : [];
  if (index >= files.length) throw new Error(`у папці images/ лише ${files.length} фото, потрібне №${index + 1}`);
  return fs.readFileSync(path.join(cfg.imagesDir, files[index]));
}

const PROVIDERS = {
  cloudflare: fromCloudflare,
  pollinations: fromPollinations,
  openai: fromOpenAI,
  folder: fromFolder,
};

// Gets an image for the article title (site number `index`) and writes it as .webp to outPath.
// In the prompt, {title} is the article H1 and {subject} is a random line of prompts/image-subjects.txt.
export async function generateImage(title, outPath, cfg, index) {
  const provider = PROVIDERS[cfg.imageProvider];
  if (!provider) throw new Error(`невідомий IMAGE_PROVIDER: ${cfg.imageProvider}`);
  const subjects = cfg.imageSubjects;
  const prompt = cfg.imagePrompt
    .replaceAll('{title}', title)
    .replaceAll('{subject}', subjects.length ? subjects[Math.floor(Math.random() * subjects.length)] : '');

  let lastError;
  for (let attempt = 1; attempt <= 4; attempt++) {
    try {
      const raw = await provider(prompt, cfg, index);
      const info = await sharp(raw)
        .resize({ width: cfg.imageWidth, withoutEnlargement: true })
        .webp({ quality: 82 })
        .toFile(outPath);
      return { path: outPath, width: info.width, height: info.height, bytes: info.size };
    } catch (e) {
      lastError = e;
      // A spent daily quota will not come back within this run: retrying only wastes time.
      if (cfg.imageProvider === 'folder' || /daily free allocation/i.test(e.message)) break;
      if (attempt < 4) await sleep(attempt * 5000);
    }
  }
  throw lastError;
}
