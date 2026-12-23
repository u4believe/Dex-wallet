import { readFileSync, readdirSync } from 'node:fs';
import { join, dirname, basename } from 'node:path';
import { fileURLToPath } from 'node:url';

const DOCS_DIR = join(dirname(fileURLToPath(import.meta.url)), '..', 'docs');

/**
 * @typedef {object} Topic
 * @property {string} id       slug, from the filename
 * @property {string} title    the H1
 * @property {string} summary  the leading blockquote line
 * @property {string} body     full markdown
 * @property {Section[]} sections
 *
 * @typedef {object} Section
 * @property {string} heading
 * @property {string} text
 */

/** Split a doc into `##` sections so search can return a useful span. */
function sectionize(body) {
  const lines = body.split('\n');
  /** @type {Section[]} */
  const sections = [];
  let heading = 'Introduction';
  let buffer = [];

  const flush = () => {
    const text = buffer.join('\n').trim();
    if (text) sections.push({ heading, text });
    buffer = [];
  };

  for (const line of lines) {
    const match = /^##\s+(.*)$/.exec(line);
    if (match) {
      flush();
      heading = match[1].trim();
    } else {
      buffer.push(line);
    }
  }
  flush();
  return sections;
}

function parse(id, raw) {
  const titleMatch = /^#\s+(.*)$/m.exec(raw);
  const summaryMatch = /^>\s+(.*)$/m.exec(raw);
  const title = titleMatch ? titleMatch[1].trim() : id;
  const summary = summaryMatch ? summaryMatch[1].trim() : '';

  // Strip the H1 and summary from the body used for sectioning, so the
  // "Introduction" section is actual prose rather than the header again.
  const body = raw
    .replace(/^#\s+.*$/m, '')
    .replace(/^>\s+.*$/m, '')
    .trim();

  return { id, title, summary, body: raw, sections: sectionize(body) };
}

/** Load every doc once at startup. Docs are static; no watch needed. */
export function loadTopics() {
  /** @type {Map<string, Topic>} */
  const topics = new Map();
  for (const file of readdirSync(DOCS_DIR)) {
    if (!file.endsWith('.md')) continue;
    const id = basename(file, '.md');
    topics.set(id, parse(id, readFileSync(join(DOCS_DIR, file), 'utf8')));
  }
  return topics;
}

const STOP = new Set([
  'the', 'a', 'an', 'is', 'are', 'to', 'of', 'in', 'for', 'and', 'or', 'on',
  'how', 'do', 'i', 'it', 'that', 'this', 'with', 'what', 'can', 'be', 'does',
]);

function tokenize(s) {
  return s
    .toLowerCase()
    .split(/[^a-z0-9_.]+/)
    .filter((t) => t.length > 1 && !STOP.has(t));
}

/**
 * Keyword search across sections.
 *
 * Deliberately simple: no index, no embeddings, no dependency. These docs are
 * a few thousand words, so a linear scan is instant and stays correct when the
 * markdown is edited by hand.
 */
export function search(topics, query, limit = 5) {
  const terms = tokenize(query);
  if (terms.length === 0) return [];

  const hits = [];

  for (const topic of topics.values()) {
    const titleTokens = tokenize(`${topic.title} ${topic.summary}`);

    for (const section of topic.sections) {
      const headingTokens = tokenize(section.heading);
      const bodyTokens = tokenize(section.text);
      let score = 0;

      for (const term of terms) {
        // Weighted: a term in the doc title or section heading is a much
        // stronger signal than one buried in a code block.
        if (titleTokens.includes(term)) score += 5;
        if (headingTokens.includes(term)) score += 4;
        score += bodyTokens.filter((t) => t === term).length;
        // Partial match, so "attest" finds "attestation".
        if (!bodyTokens.includes(term)) {
          score += bodyTokens.filter((t) => t.startsWith(term)).length * 0.5;
        }
      }

      if (score > 0) {
        hits.push({
          topicId: topic.id,
          topicTitle: topic.title,
          heading: section.heading,
          score,
          text: section.text,
        });
      }
    }
  }

  return hits.sort((a, b) => b.score - a.score).slice(0, limit);
}
