#!/usr/bin/env node
// Says something only when it changed for one validator: it stopped signing, signs again,
// half / three quarters / all of the month's 2 % is used, or the data is too old to tell.
//
//   npm run -s alert -- <public key> --state alert.json [--data ./data | --url https://…]
//
// Prints the message, or nothing when there is nothing new. In a GitHub workflow it also
// sets the outputs notify, title and text. It sends nothing itself: that needs a secret,
// and this script should never see one. examples/validator-alert.yml has the whole workflow.
//
// Exit code 0: worked, with or without a message. Exit code 2: the data could not be read.

import { randomUUID } from 'node:crypto';
import { appendFile } from 'node:fs/promises';
import { parseArgs } from 'node:util';
import { readJson, writeJson } from '../collector/store.mjs';
import { decide, observe } from './alert-logic.mjs';
import { isKey, openSource } from './source.mjs';

const { values: opt, positionals } = parseArgs({
  allowPositionals: true,
  options: {
    state: { type: 'string' },
    data: { type: 'string' },
    url: { type: 'string' },
  },
});

async function main() {
  const key = (positionals[0] ?? '').trim().toLowerCase();
  if (!isKey(key) || !opt.state) {
    console.error('usage: npm run -s alert -- <validator public key> --state FILE [--data DIR | --url URL]');
    return 2;
  }
  const source = await openSource(opt);
  const now = Date.now();
  const seen = observe({ key, live: source.live, month: source.month, stats: await source.stats(source.month) }, now);
  // A broken state file counts as the first run: one message too many, none too few.
  const prev = await readJson(opt.state).catch(() => null);
  const { state, message } = decide(prev, seen, now);
  await writeJson(opt.state, state);

  if (message) console.log(`${message.title}\n${message.text}`);
  else console.error(`Nothing new: ${seen.signing}, ${Math.floor(seen.used * 100)} % of the budget used.`);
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
