// The data files the page reads. One file per calendar month (UTC) with one entry per
// era (or the part of an era inside that month). Keys are listed once per file and
// referenced by index, which keeps a month near 400 KB before compression.

import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { decodeMonth } from '../site/logic.js';

export { decodeMonth };

export const FORMAT = 1;

export function encodeMonth(network, month, parts) {
  const keySet = new Set();
  for (const p of parts) {
    for (const k of p.keys) keySet.add(k);
    for (const k of p.inactive ?? []) keySet.add(k);
    for (const k of p.equivocators ?? []) keySet.add(k);
  }
  const keys = [...keySet].sort();
  const index = new Map(keys.map((k, i) => [k, i]));
  const eras = [...parts]
    .sort((a, b) => a.from - b.from)
    .map((p) => ({
      era: p.era,
      from: p.from,
      to: p.to,
      start: new Date(p.start).toISOString(),
      end: new Date(p.end).toISOString(),
      blocks: p.blocks,
      v: p.keys.map((k) => index.get(k)),
      s: p.signed,
      e: p.early,
      p: p.proposed,
      ...(p.switchBlock
        ? {
            inactive: (p.inactive ?? []).map((k) => index.get(k)),
            equivocators: (p.equivocators ?? []).map((k) => index.get(k)),
          }
        : {}),
    }));
  return { format: FORMAT, network, month, keys, eras };
}

// New records replace old ones of the same era, so a run can repeat an era safely.
export function mergeParts(existing, incoming) {
  const byEra = new Map(existing.map((p) => [p.era, p]));
  for (const p of incoming) byEra.set(p.era, p);
  return [...byEra.values()].sort((a, b) => a.from - b.from);
}

export async function readJson(path, fallback = null) {
  try {
    return JSON.parse(await readFile(path, 'utf8'));
  } catch (err) {
    if (err.code === 'ENOENT') return fallback;
    throw err;
  }
}

// Write to a temporary file first, so the page or a commit never sees half a file.
export async function writeJson(path, value) {
  await mkdir(dirname(path), { recursive: true });
  const tmp = `${path}.tmp`;
  await writeFile(tmp, `${JSON.stringify(value)}\n`);
  await rename(tmp, path);
}

export const monthPath = (dir, month) => join(dir, 'months', `${month}.json`);
