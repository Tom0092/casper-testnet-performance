// When to send an alert, and what it says. No input or output here, so the tests cover
// every case without a network.

import { HOUR, MIN, fmtAgo, fmtHours, fmtInt, fmtRate, shortKey } from '../site/format.js';
import { nowStatus } from '../site/logic.js';
import { PAGE } from './source.mjs';

// The data is collected hourly and GitHub sometimes skips a run or two.
export const STALE_MS = 6 * HOUR;
export const REMIND_MS = 6 * HOUR;
// Less than this between two runs is a restart or a few late blocks, not worth a message.
export const GAP_MS = 15 * MIN;
const STAGES = [0.5, 0.75, 1]; // shares of the month's 2 % that are worth a message

// Missed blocks only ever grow within a month, so two runs can be compared.
function missedIn(stats, key) {
  const row = stats?.rows.find((r) => r.key === key);
  const blocks = row ? row.blocksIn + row.blocksOut - row.signed : 0;
  return { blocks, blockMs: blocks ? row.totalMissedMs / blocks : 0 };
}

// What one run sees. `before` is the month of the last run when a new one has begun.
export function observe({ key, live, month, stats, before = null }, now) {
  const row = stats.rows.find((r) => r.key === key) ?? null;
  const recent = live?.recent?.validators?.[key] ?? null;
  const updated = Date.parse(live?.updated ?? '');
  const used = row ? 1 - row.leftMs / row.allowedMs : 0;
  return {
    key,
    month,
    row,
    recent,
    updated,
    stale: !(now - updated < STALE_MS),
    signing: nowStatus(recent),
    used,
    stage: STAGES.filter((s) => used >= s).length,
    missed: missedIn(stats, key),
    missedBefore: before && missedIn(before, key),
  };
}

// What a run knows when the page can't be read: only how old the last data is.
export const unreadable = (prev) => ({ key: prev.key, month: prev.month, updated: prev.seen, stale: true, unread: true });

// Time without signatures since the last run. The newest 100 blocks cover a quarter of an
// hour, so without this an outage that begins and ends between two runs would go unseen.
function missedSince(known, { month, missed, missedBefore }) {
  if (!Number.isFinite(known?.missed)) return 0;
  if (known.month === month) return Math.max(0, missed.blocks - known.missed) * missed.blockMs;
  const rest = missedBefore ? Math.max(0, missedBefore.blocks - known.missed) * missedBefore.blockMs : 0;
  return rest + missed.blocks * missed.blockMs;
}

const signingText = ({ signing, recent }) =>
  ({
    signing: `Signing: ${recent?.signed} of the newest ${recent?.blocks} blocks.`,
    partly: `Missing signatures: only ${recent?.signed} of the newest ${recent?.blocks} blocks signed.`,
    silent: `Not signing: none of the newest ${recent?.blocks} blocks${recent?.lastSigned ? `, last signature in block ${fmtInt(recent.lastSigned)}` : ''}.`,
    absent: 'Not in the validator set.',
  })[signing];

function budgetText({ row, used }) {
  if (used >= 1) return `98 % is out of reach this month, ${fmtHours(-row.leftMs)} over the budget.`;
  return `${Math.floor(used * 100)} % of this month's 2 % is used, ${fmtHours(row.leftMs)} left.`;
}

// `prev` is what the last run returned as `state`, null on the first run. Returns the
// new state and the message, or no message when nothing changed. With `test` there is
// always one: after correcting an address you want to see a message arrive, not silence.
export function decide(prev, cur, now, { test = false } = {}) {
  const known = prev?.key === cur.key ? prev : null;
  const sameMonth = known?.month === cur.month;
  const lines = [];
  let title = null;
  const say = (head, line) => {
    title ??= head;
    lines.push(line);
  };

  if (cur.stale) {
    const from = Number.isFinite(cur.updated) ? `from ${fmtAgo(now - cur.updated)}` : null;
    const age = cur.unread ? `The page can't be read, the last data was ${from}` : from ? `The data is ${from}` : 'The data has no date';
    if (!known?.stale) say('no fresh data', `${age}, so nobody is watching your validator right now. Check it yourself.`);
    else if (test) say('test, still no fresh data', `This is a test, messages arrive. ${age}.`);
    // Old numbers say nothing about now: keep what was known before.
    const state = { signing: null, month: cur.month, stage: 0, seen: cur.updated, saidAt: now, ...known, key: cur.key, stale: true };
    return { state, message: lines.length ? message(title, lines, cur) : null };
  }

  const bad = cur.signing !== 'signing';
  const heads = { signing: 'signing', partly: 'missing signatures', silent: 'not signing', absent: 'not in the validator set' };
  // The budget is a forecast and can move back a little; a stage is only reported once a month.
  const stage = Math.max(cur.stage, sameMonth ? known.stage : 0);
  const gap = missedSince(known, cur);
  let saidAt = known?.saidAt ?? now;

  if (!known) {
    say(`alerts are on, ${heads[cur.signing]}`, `Alerts are on. ${signingText(cur)}`);
  } else if (known.signing !== cur.signing) {
    const recovered = !bad && known.signing !== null;
    say(recovered ? 'signing again' : heads[cur.signing], recovered ? signingText(cur).replace('Signing:', 'Signing again:') : signingText(cur));
  } else if (known.stale) {
    say(`fresh data again, ${heads[cur.signing]}`, `The data is fresh again. ${signingText(cur)}`);
  } else if (bad && now - saidAt >= REMIND_MS) {
    say(`still ${heads[cur.signing]}`, signingText(cur));
  } else if (!bad && gap >= GAP_MS) {
    say('signing again after a gap', signingText(cur));
  }
  if (lines.length && gap >= GAP_MS) {
    lines.push(`Since the last check, on data from ${fmtAgo(now - known.seen)}, it missed about ${fmtHours(gap)} of signatures.`);
  }
  if (stage > (sameMonth ? known.stage : 0)) {
    say(stage === STAGES.length ? '98 % out of reach' : 'budget running low', budgetText(cur));
  }

  if (test && !lines.length) say(`test, ${heads[cur.signing]}`, `This is a test, messages arrive. ${signingText(cur)}`);

  if (lines.length) saidAt = now;
  return {
    state: { key: cur.key, month: cur.month, signing: cur.signing, stage, missed: cur.missed.blocks, seen: cur.updated, stale: false, saidAt },
    message: lines.length ? message(title, lines, cur) : null,
  };
}

function message(title, lines, { key, month, row, unread }) {
  const facts = row
    ? `${month}: ${fmtRate(row.rate)} signed, ${row.totalMissedMs > 0 ? fmtHours(row.totalMissedMs) : 'no time'} without signatures.`
    : `${month}: not in the validator set so far.`;
  return {
    title: `Casper testnet: ${title}`,
    text: [`Validator ${shortKey(key)}`, ...lines, ...(unread ? [] : [facts]), `${PAGE}/?key=${key}`].join('\n'),
  };
}
