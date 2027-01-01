#!/usr/bin/env node
// The page's verdict for one validator, in a terminal or a cron job.
//
//   npm run check -- <public key> [--month 2026-12] [--data ./data | --url https://…]
//
// Exit code 0: on track (or reached 98 % in a finished month) and signing now.
// Exit code 1: at risk, out of reach, out of the set, or not signing now.
// Exit code 2: the data could not be read.

import { parseArgs } from 'node:util';
import { fmtHours, fmtRate } from '../site/format.js';
import { NOW, QUARTER, STATUS, nowStatus, quarterMonths, quarterOf } from '../site/logic.js';
import { isKey, openSource } from './source.mjs';

const { values: opt, positionals } = parseArgs({
  allowPositionals: true,
  options: {
    month: { type: 'string' },
    data: { type: 'string' },
    url: { type: 'string' },
  },
});

// "Q1 2027: Jan 99.95 % (Reached 98 %), Feb 100 % (On track), Mar – (To come)"
async function quarterLine(source, key, month, stats) {
  const quarter = quarterOf(month);
  const byMonth = new Map([[month, stats]]);
  for (const m of quarter.months) {
    if (m === month || !source.months.includes(m)) continue;
    // Extra information: a month that can't be read must not change the verdict.
    await source.stats(m).then((s) => byMonth.set(m, s), () => {});
  }
  const parts = quarterMonths(key, quarter, byMonth, source.months).map((e) => {
    const name = new Date(`${e.month}-01T00:00:00Z`).toLocaleString('en', { month: 'short', timeZone: 'UTC' });
    return `${name} ${fmtRate(e.rate)} (${QUARTER[e.state].label})`;
  });
  return `${quarter.label}: ${parts.join(', ')}`;
}

async function main() {
  const key = (positionals[0] ?? '').toLowerCase();
  if (!isKey(key)) {
    console.error('usage: npm run check -- <validator public key> [--month YYYY-MM] [--data DIR | --url URL]');
    return 2;
  }
  const source = await openSource(opt);
  const month = opt.month ?? source.month;
  const stats = await source.stats(month);
  const row = stats.rows.find((r) => r.key === key);

  console.log(`Casper testnet, ${month}, data up to ${stats.dataEnd ? new Date(stats.dataEnd).toISOString() : '–'}`);
  if (!row) {
    console.log(`${key} was not in the validator set this month.`);
    return 1;
  }
  const status = STATUS[row.status];
  const recent = source.live?.recent?.validators?.[key];
  const ns = nowStatus(recent);
  console.log(`Signed:             ${fmtRate(row.rate)} (${row.signed} of ${row.blocksIn + row.blocksOut} blocks)`);
  console.log(`Without signatures: ${row.totalMissedMs > 0 ? fmtHours(row.totalMissedMs) : 'none'}`);
  console.log(
    `Budget left:        ${row.leftMs < 0 ? `${fmtHours(-row.leftMs)} over` : fmtHours(row.leftMs)} (2 % = ${fmtHours(row.allowedMs)})`,
  );
  if (stats.running) console.log(`Newest blocks:      ${recent ? `${recent.signed}/${recent.blocks}` : '–'} (${NOW[ns].label})`);
  console.log(`Status:             ${status.label}`);
  console.log(`Quarter:            ${await quarterLine(source, key, month, stats)}`);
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
