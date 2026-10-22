// Uniqueness check for a batch of articles before publishing.
// Compares every text in the given folders with each other and reports:
//   - how many headlines open with the same first two words,
//   - pairs of texts sharing many 5-word sequences (shingle overlap),
//   - sentences that appear word for word in more than one text.
// Usage: node src/check-texts.js <folder> [<folder> ...]
import fs from 'node:fs';
import path from 'node:path';
import { parseArticle } from './content.js';
import { stripTags } from './util.js';

const dirs = process.argv.slice(2);
if (!dirs.length) {
  console.error('Usage: node src/check-texts.js <folder> [<folder> ...]');
  process.exit(1);
}

const texts = dirs
  .flatMap((d) => fs.readdirSync(d).filter((f) => /\.(txt|html?)$/i.test(f)).map((f) => path.join(d, f)))
  .map((file) => {
    const html = fs.readFileSync(file, 'utf8');
    const plain = stripTags(html.replace(/<\/(p|h[1-6])>/gi, '</$1>\n')).toLowerCase();
    const words = plain.replace(/[^\p{L}\p{N}\s]/gu, ' ').split(/\s+/).filter(Boolean);
    const shingles = new Set();
    for (let i = 0; i + 5 <= words.length; i++) shingles.add(words.slice(i, i + 5).join(' '));
    const sentences = plain
      .split(/(?<=[.!?])\s+/)
      .map((s) => s.trim())
      .filter((s) => s.split(/\s+/).length >= 8);
    return { file: path.basename(file), title: parseArticle(html).title, words: words.length, shingles, sentences };
  });

console.log(`Текстів: ${texts.length}, слів: ${Math.min(...texts.map((t) => t.words))}–${Math.max(...texts.map((t) => t.words))}`);

const openings = {};
for (const t of texts) {
  const key = t.title.toLowerCase().split(/\s+/).slice(0, 2).join(' ');
  openings[key] = (openings[key] || 0) + 1;
}
const common = Object.entries(openings).filter(([, n]) => n > 1).sort((a, b) => b[1] - a[1]);
console.log(`\nОднакові початки заголовків: ${common.length ? common.map(([k, n]) => `"${k}…" ×${n}`).join(', ') : 'немає'}`);

const pairs = [];
for (let i = 0; i < texts.length; i++) {
  for (let j = i + 1; j < texts.length; j++) {
    const a = texts[i].shingles;
    const b = texts[j].shingles;
    let inter = 0;
    for (const s of a) if (b.has(s)) inter++;
    const score = inter / Math.min(a.size, b.size);
    if (score >= 0.05) pairs.push([score, texts[i].title, texts[j].title]);
  }
}
pairs.sort((x, y) => y[0] - x[0]);
console.log(`\nПари зі спільними фразами (≥5% 5-слівних послідовностей): ${pairs.length}`);
for (const [s, a, b] of pairs.slice(0, 15)) console.log(`  ${(s * 100).toFixed(0)}% | ${a} <-> ${b}`);

const seen = new Map();
for (const t of texts) for (const s of new Set(t.sentences)) seen.set(s, (seen.get(s) || 0) + 1);
const repeated = [...seen.entries()].filter(([, n]) => n > 1).sort((a, b) => b[1] - a[1]);
console.log(`\nРечення, що повторюються дослівно: ${repeated.length}`);
for (const [s, n] of repeated.slice(0, 10)) console.log(`  ×${n} | ${s.slice(0, 140)}`);
