// Reads the page's data files for the command line tools, from the published page or
// from a local data directory.

import { join } from 'node:path';
import { readJson } from '../collector/store.mjs';
import { monthParts, monthStats } from '../site/logic.js';

export const PAGE = 'https://tom0092.github.io/casper-testnet-performance';

export const isKey = (key) => /^0[12][0-9a-f]{64,66}$/.test(key);

export async function openSource({ data, url = `${PAGE}/data` } = {}) {
  async function get(path) {
    if (data) return readJson(join(data, path));
    const res = await fetch(`${url.replace(/\/+$/, '')}/${path}`, { signal: AbortSignal.timeout(30_000) });
    if (res.status === 404) return null;
    if (!res.ok) throw new Error(`${path}: HTTP ${res.status}`);
    return res.json();
  }
  const [index, live] = await Promise.all([get('index.json'), get('live.json')]);
  if (!index) throw new Error('no index.json');
  const current = live?.open?.[0]?.month;
  const months = index.months.map((m) => m.month);
  if (current && !months.includes(current)) months.push(current);
  months.sort();
  return {
    live,
    months,
    month: current ?? months[months.length - 1],
    stats: async (month) => monthStats(monthParts(await get(`months/${month}.json`), live, month), { month }),
  };
}
