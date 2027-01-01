#!/usr/bin/env node
// Says something only when it changed for one validator: it stopped signing, signs again,
// missed blocks since the last run, half / three quarters / all of the month's 2 % is used,
// or the data is too old to tell.
//
//   npm run -s alert -- <public key> --state alert.json [--test] [--quiet] [--data ./data | --url https://…]
//
// Prints the message, or nothing when there is nothing new (--quiet: not even on stderr).
// With --test it always prints one, with the current state, to see that sending works.
// In a GitHub workflow it also sets the outputs notify, title and text. It sends nothing
// itself: that needs a secret, and this script should never see one. alert-cron.sh sends
// from a computer of your own, examples/validator-alert.yml from a GitHub workflow.
//
// Exit code 0: worked, with or without a message. Exit code 2: the data could not be read.

import { randomUUID } from 'node:crypto';
import { appendFile } from 'node:fs/promises';
import { parseArgs } from 'node:util';
import { readJson, writeJson } from '../collector/store.mjs';
import { STALE_MS, decide, observe, unreadable } from './alert-logic.mjs';
import { isKey, openSource } from './source.mjs';

const { values: opt, positionals } = parseArgs({
  allowPositionals: true,
  options: {
    state: { type: 'string' },
    test: { type: 'boolean', default: false },
    quiet: { type: 'boolean', default: false },
    data: { type: 'string' },
    url: { type: 'string' },
  },
});

async function look(key, prev, now) {
  const source = await openSource(opt);
  const { live, month } = source;
  const newMonth = prev && prev.month !== month && source.months.includes(prev.month);
  const [stats, before] = await Promise.all([source.stats(month), newMonth ? source.stats(prev.month) : null]);
  return observe({ key, live, month, stats, before }, now);
}

async function main() {
  const key = (positionals[0] ?? '').trim().toLowerCase();
  if (!isKey(key) || !opt.state) {
    console.error('usage: npm run -s alert -- <validator public key> --state FILE [--test] [--quiet] [--data DIR | --url URL]');
    return 2;
  }
  const now = Date.now();
  // A broken state file counts as the first run: one message too many, none too few.
  const saved = await readJson(opt.state).catch(() => null);
  const prev = saved?.key === key ? saved : null;
  const seen = await look(key, prev, now).catch((err) => {
    // One failed read is the network. Only when it lasts is nobody watching any more.
    if (!prev || now - prev.seen < STALE_MS) throw err;
    console.error(`could not read the data: ${err.message}`);
    return unreadable(prev);
  });
  const { state, message } = decide(prev, seen, now, { test: opt.test });
  await writeJson(opt.state, state);

  if (message) console.log(`${message.title}\n${message.text}`);
  else if (!opt.quiet) {
    console.error(seen.stale ? 'Nothing new: still no fresh data.' : `Nothing new: ${seen.signing}, ${Math.floor(seen.used * 100)} % of the budget used.`);
  }
  if (process.env.GITHUB_OUTPUT) {
    const end = randomUUID();
    const lines = [`notify=${Boolean(message)}`];
    if (message) lines.push(`title=${message.title}`, `text<<${end}`, message.text, end);
    await appendFile(process.env.GITHUB_OUTPUT, `${lines.join('\n')}\n`);
  }
  return 0;
}

main().then(
  (code) => (process.exitCode = code),
  (err) => {
    console.error(`could not read the data: ${err.message}`);
    process.exitCode = 2;
  },
);
