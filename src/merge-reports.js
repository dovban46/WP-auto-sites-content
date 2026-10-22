// Merges several runs into one Excel report (a site's successful run wins over a failed one)
// and builds a contact sheet of the photos that ended up on the sites.
// Usage: node src/merge-reports.js <output folder> <run folder> [<run folder> ...]
import fs from 'node:fs';
import path from 'node:path';
import sharp from 'sharp';
import { writeReport } from './report.js';

const [outDir, ...runs] = process.argv.slice(2);
if (!outDir || !runs.length) {
  console.error('Usage: node src/merge-reports.js <output folder> <run folder> [...]');
  process.exit(1);
}

const bySite = new Map();
for (const run of runs) {
  for (const r of JSON.parse(fs.readFileSync(path.join(run, 'results.json'), 'utf8'))) {
    if (r.ok || !bySite.get(r.origin)?.ok) bySite.set(r.origin, { ...r, run });
  }
}
const results = [...bySite.values()].sort((a, b) => a.origin.localeCompare(b.origin, undefined, { numeric: true }));

fs.mkdirSync(outDir, { recursive: true });
await writeReport(results, path.join(outDir, 'report.xlsx'));

const photos = results
  .filter((r) => r.imageUrl)
  .map((r) => path.join(r.run, 'images', path.basename(r.imageUrl).replace(/-\d+(\.webp)$/, '$1')))
  .filter((f) => fs.existsSync(f));
if (photos.length) {
  const cols = 5;
  const [w, h] = [320, 240];
  const tiles = await Promise.all(photos.map((f) => sharp(f).resize(w, h).toBuffer()));
  await sharp({
    create: { width: cols * w, height: Math.ceil(tiles.length / cols) * h, channels: 3, background: '#fff' },
  })
    .composite(tiles.map((input, i) => ({ input, left: (i % cols) * w, top: Math.floor(i / cols) * h })))
    .jpeg({ quality: 80 })
    .toFile(path.join(outDir, 'photos.jpg'));
}

const failed = results.filter((r) => !r.ok);
console.log(`Сайтів: ${results.length}, OK: ${results.length - failed.length}, з помилками: ${failed.length}, фото на огляді: ${photos.length}`);
for (const r of failed) console.log(`  ✗ ${r.origin} — ${r.step}: ${r.error}`);
