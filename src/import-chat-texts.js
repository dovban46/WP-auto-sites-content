// Saves articles taken from the claude.ai chat into texts/. Two sources:
//   <dump>.json     — {"marker":"WPTEXTS","texts":[...]} copied out of the chat page
//   <session>.jsonl — a Claude Code session transcript holding browser tool results
//                     tagged with marker "WPTEXT"
// Usage: node src/import-chat-texts.js <path to .json or .jsonl>
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArticle } from './content.js';
import { slugify } from './util.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const textsDir = path.join(ROOT, 'texts');
const usedDir = path.join(textsDir, 'used');
const sourceFile = process.argv[2];
if (!sourceFile) {
  console.error('Вкажіть шлях до .json дампа або .jsonl файлу сесії');
  process.exit(1);
}

function* strings(node) {
  if (typeof node === 'string') yield node;
  else if (Array.isArray(node)) for (const v of node) yield* strings(v);
  else if (node && typeof node === 'object') for (const v of Object.values(node)) yield* strings(v);
}

const known = new Set(
  [textsDir, usedDir]
    .filter((d) => fs.existsSync(d))
    .flatMap((d) => fs.readdirSync(d))
    .map((f) => f.replace(/^.*__/, '').replace(/\.[^.]+$/, ''))
);

fs.mkdirSync(textsDir, { recursive: true });
let saved = 0;
function save(text) {
  if (typeof text !== 'string' || !text.startsWith('<h1>')) return;
  const slug = slugify(parseArticle(text).title);
  if (!slug || known.has(slug)) return;
  known.add(slug);
  fs.writeFileSync(path.join(textsDir, `${slug}.txt`), text.trim() + '\n');
  saved++;
  console.log(`+ ${slug}.txt (${text.length} символів)`);
}

const source = fs.readFileSync(sourceFile, 'utf8').replace(/^﻿/, '');
if (sourceFile.toLowerCase().endsWith('.json')) {
  for (const text of JSON.parse(source).texts) save(text);
} else {
  for (const line of source.split('\n')) {
    if (!line.includes('WPTEXT')) continue;
    let entry;
    try {
      entry = JSON.parse(line);
    } catch {
      continue;
    }
    for (const s of strings(entry)) {
      // A single result object, or one item of a returned array (indented closing brace).
      for (const m of s.matchAll(/\{\s*"done": true,[\s\S]*?"marker": "WPTEXT",[\s\S]*?\n\s*\}/g)) {
        try {
          save(JSON.parse(m[0]).text);
        } catch {
          continue;
        }
      }
    }
  }
}
console.log(`Нових текстів: ${saved}. У черзі texts/: ${fs.readdirSync(textsDir).filter((f) => /\.(txt|html?)$/i.test(f)).length}`);
