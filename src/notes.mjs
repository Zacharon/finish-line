// Owner-written notes shown next to the evidence, with their age. Read-only.
import { readFileSync, statSync } from 'node:fs';

const MAX_LINES = 16;

export function readNotes(cfg) {
  return (cfg.notes || []).map(note => {
    const out = { label: note.label || note.path, path: String(note.abs).replaceAll('\\', '/'), updatedAt: null, lines: [], error: null };
    let text;
    try {
      text = readFileSync(note.abs, 'utf8');
      out.updatedAt = Math.round(statSync(note.abs).mtimeMs);
    } catch {
      out.error = 'This note could not be read.';
      return out;
    }
    out.lines = extract(text, note.paragraph);
    return out;
  });
}

/** Either the paragraph that starts with a marker, or the note's first bullets and paragraphs. */
export function extract(text, marker) {
  let body = text.replace(/^﻿/, '');
  const fm = /^---\r?\n[\s\S]*?\r?\n---\r?\n/.exec(body);
  if (fm) body = body.slice(fm[0].length);
  const lines = body.split(/\r?\n/);
  if (marker) {
    const start = lines.findIndex(l => l.includes(marker));
    if (start === -1) return [];
    const picked = [];
    for (let i = start; i < lines.length && lines[i].trim() !== ''; i++) picked.push(lines[i]);
    return [picked.join(' ').replace(marker, '').trim()].filter(Boolean);
  }
  return lines
    .map(l => l.trim())
    .filter(l => l && !l.startsWith('#') && !l.startsWith('<!--') && !l.startsWith('|') && !l.startsWith('>'))
    .slice(0, MAX_LINES);
}
