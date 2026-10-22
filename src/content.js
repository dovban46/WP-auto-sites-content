import fs from 'node:fs';
import path from 'node:path';
import { decodeEntities, stripTags } from './util.js';

// Texts waiting to be published: one article per file, oldest name first.
export function loadTextQueue(dir) {
  if (!fs.existsSync(dir)) return [];
  return fs
    .readdirSync(dir, { withFileTypes: true })
    .filter((e) => e.isFile() && /\.(txt|html?)$/i.test(e.name))
    .map((e) => path.join(dir, e.name))
    .sort((a, b) => a.localeCompare(b, undefined, { numeric: true }));
}

export function markTextUsed(file, host) {
  const usedDir = path.join(path.dirname(file), 'used');
  fs.mkdirSync(usedDir, { recursive: true });
  fs.renameSync(file, path.join(usedDir, `${host}__${path.basename(file)}`));
}

const block = (name, html, attrs) =>
  `<!-- wp:${name}${attrs ? ' ' + JSON.stringify(attrs) : ''} -->\n${html}\n<!-- /wp:${name} -->`;

function listBlock(tag, inner) {
  const items = [...inner.matchAll(/<li[^>]*>([\s\S]*?)<\/li>/gi)]
    .map((m) => block('list-item', `<li>${m[1].trim()}</li>`))
    .join('\n');
  return block(
    'list',
    `<${tag} class="wp-block-list">${items}</${tag}>`,
    tag === 'ol' ? { ordered: true } : null
  );
}

function looseText(text) {
  return text
    .split(/\n\s*\n/)
    .map((t) => t.trim())
    .filter(Boolean)
    .map((t) => (/<[a-z]/i.test(t) ? block('html', t) : block('paragraph', `<p>${t}</p>`)));
}

// Splits an article (<h1> + <h2>/<p>/lists) into the page title and Gutenberg block markup.
export function parseArticle(html) {
  // Generated texts occasionally drop the ">" of a closing tag ("</p" + newline).
  html = html.replace(/<\/(p|h[1-6])(?=\s*(?:<|$))/gi, '</$1>');
  const h1 = html.match(/<h1[^>]*>([\s\S]*?)<\/h1>/i);
  if (!h1) throw new Error('у тексті немає <h1>');
  const title = stripTags(h1[1]);
  if (!title) throw new Error('<h1> порожній');

  const body = html.replace(h1[0], '');
  const blocks = [];
  const paragraphs = [];
  const re = /<(h[2-6]|p|ul|ol|blockquote|table)\b[^>]*>([\s\S]*?)<\/\1>/gi;
  let last = 0;
  for (const m of body.matchAll(re)) {
    blocks.push(...looseText(body.slice(last, m.index)));
    last = m.index + m[0].length;
    const tag = m[1].toLowerCase();
    const inner = m[2].trim();
    if (tag === 'p') {
      if (!inner) continue;
      blocks.push(block('paragraph', `<p>${inner}</p>`));
      paragraphs.push(stripTags(inner));
    } else if (/^h[2-6]$/.test(tag)) {
      const level = Number(tag[1]);
      blocks.push(
        block('heading', `<${tag} class="wp-block-heading">${inner}</${tag}>`, level === 2 ? null : { level })
      );
    } else if (tag === 'ul' || tag === 'ol') {
      blocks.push(listBlock(tag, inner));
    } else {
      blocks.push(block('html', m[0]));
    }
  }
  blocks.push(...looseText(body.slice(last)));

  if (!paragraphs.length) throw new Error('у тексті немає жодного <p>');
  return {
    title: decodeEntities(title),
    content: blocks.join('\n\n'),
    firstParagraph: paragraphs[0],
    lastParagraph: paragraphs[paragraphs.length - 1],
    words: stripTags(body).split(/\s+/).length,
  };
}
