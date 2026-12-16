#!/usr/bin/env node
// The page's verdict for one validator, in a terminal or a cron job.
//
//   npm run check -- <public key> [--month 2026-12] [--data ./data | --url https://…]
//
// Exit code 0: on track (or reached 98 % in a finished month) and signing now.
// Exit code 1: at risk, out of reach, out of the set, or not signing now.
// Exit code 2: the data could not be read.

import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { parseArgs } from 'node:util';
import { fmtHours, fmtRate } from '../site/format.js';
import { NOW, STATUS, monthParts, monthStats, nowStatus } from '../site/logic.js';

const { values: opt, positionals } = parseArgs({
  allowPositionals: true,
  options: {
    month: { type: 'string' },
    data: { type: 'string' },
    url: { type: 'string', default: 'https://tom0092.github.io/casper-testnet-performance/data' },
  },
});

async function get(path) {
  if (opt.data) {
    try {
      return JSON.parse(await readFile(join(opt.data, path), 'utf8'));
    } catch (err) {
      if (err.code === 'ENOENT') return null;
      throw err;
    }
  }
  const res = await fetch(`${opt.url.replace(/\/+$/, '')}/${path}`);
  if (res.status === 404) return null;
  if (!res.ok) throw new Error(`${path}: HTTP ${res.status}`);
  return res.json();
}

async function main() {
  const key = (positionals[0] ?? '').toLowerCase();
  if (!/^0[12][0-9a-f]{64,66}$/.test(key)) {
    console.error('usage: npm run check -- <validator public key> [--month YYYY-MM] [--data DIR | --url URL]');
    return 2;
  }
  const [index, live] = await Promise.all([get('index.json'), get('live.json')]);
  if (!index) throw new Error('no index.json');
  const month = opt.month ?? live?.open?.[0]?.month ?? index.months[index.months.length - 1]?.month;
  const doc = await get(`months/${month}.json`);
  const stats = monthStats(monthParts(doc, live, month), { month });
  const row = stats.rows.find((r) => r.key === key);

  console.log(`Casper testnet, ${month}, data up to ${stats.dataEnd ? new Date(stats.dataEnd).toISOString() : '–'}`);
  if (!row) {
    console.log(`${key} was not in the validator set this month.`);
    return 1;
  }
  const status = STATUS[row.status];
  const recent = live?.recent?.validators?.[key];
  const ns = nowStatus(recent);
  console.log(`Signed:             ${fmtRate(row.rate)} (${row.signed} of ${row.blocksIn + row.blocksOut} blocks)`);
  console.log(`Without signatures: ${row.totalMissedMs > 0 ? fmtHours(row.totalMissedMs) : 'none'}`);
  console.log(
    `Budget left:        ${row.leftMs < 0 ? `${fmtHours(-row.leftMs)} over` : fmtHours(row.leftMs)} (2 % = ${fmtHours(row.allowedMs)})`,
  );
  if (stats.running) console.log(`Newest blocks:      ${recent ? `${recent.signed}/${recent.blocks}` : '–'} (${NOW[ns].label})`);
  console.log(`Status:             ${status.label}`);
  const bad = status.level !== 'good' || (stats.running && ns !== 'signing');
  return bad ? 1 : 0;
}

main().then(
  (code) => (process.exitCode = code),
  (err) => {
    console.error(`could not read the data: ${err.message}`);
    process.exitCode = 2;
  },
);
