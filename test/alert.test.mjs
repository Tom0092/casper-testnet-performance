import { test } from 'node:test';
import assert from 'node:assert/strict';
import { REMIND_MS, STALE_MS, decide, observe } from '../scripts/alert-logic.mjs';

const H = 3_600_000;
const KEY = `01${'ab'.repeat(32)}`;
const T0 = Date.UTC(2027, 0, 10);
const ALLOWED = 14.88 * H;

// One run: how many of the newest 100 blocks are signed (null: not in the set), how much
// of the month's 2 % is used, how old the data is.
function seen(now, { signed = 100, used = 0, age = 0.5 * H, month = '2027-01', inSet = true } = {}) {
  return observe(
    {
      key: KEY,
      month,
      live: {
        updated: new Date(now - age).toISOString(),
        recent: { validators: signed === null ? {} : { [KEY]: { blocks: 100, signed, lastSigned: 10_346_115 } } },
      },
      stats: { rows: inSet ? [{ key: KEY, rate: 0.99, leftMs: (1 - used) * ALLOWED, allowedMs: ALLOWED, totalMissedMs: used * ALLOWED }] : [] },
    },
    now,
  );
}

// Runs the steps one after the other, an hour apart, and returns the titles sent.
function play(steps, every = H) {
  let state = null;
  return steps.map((step, i) => {
    const now = T0 + i * every;
    const out = decide(state, seen(now, step), now);
    state = JSON.parse(JSON.stringify(out.state)); // as it comes back from the file
    return out.message?.title.replace('Casper testnet: ', '') ?? null;
  });
}

test('the first run says that alerts work, then silence while all is well', () => {
  assert.deepEqual(play([{}, {}, {}]), ['alerts are on, signing', null, null]);
});

test('an outage is reported once, and its end', () => {
  assert.deepEqual(play([{}, { signed: 0 }, { signed: 0 }, {}, {}]), ['alerts are on, signing', 'not signing', null, 'signing again', null]);
});

test('a long outage is repeated every six hours', () => {
  const out = play([{}, ...Array(13).fill({ signed: 0 })]);
  assert.deepEqual(out.flatMap((t, i) => (t ? [[i, t]] : [])), [
    [0, 'alerts are on, signing'],
    [1, 'not signing'],
    [1 + REMIND_MS / H, 'still not signing'],
    [1 + (2 * REMIND_MS) / H, 'still not signing'],
  ]);
});

test('gaps, silence and dropping out of the set are different messages', () => {
  assert.deepEqual(play([{}, { signed: 70 }, { signed: 0 }, { signed: null }]), [
    'alerts are on, signing',
    'missing signatures',
    'not signing',
    'not in the validator set',
  ]);
});

test('each budget stage is reported once a month, also when the forecast wobbles', () => {
  assert.deepEqual(play([{}, { used: 0.49 }, { used: 0.5 }, { used: 0.499 }, { used: 0.501 }, { used: 0.8 }, { used: 1.01 }, { used: 1.02 }]), [
    'alerts are on, signing',
    null,
    'budget running low',
    null,
    null,
    'budget running low',
    '98 % out of reach',
    null,
  ]);
});

test('a new month starts with a new budget', () => {
  assert.deepEqual(play([{ used: 0.6 }, { used: 0.6 }, { month: '2027-02' }, { month: '2027-02', used: 0.55 }]), [
    'alerts are on, signing',
    null,
    null,
    'budget running low',
  ]);
});

test('an outage that also uses up the budget is one message with both', () => {
  const first = decide(null, seen(T0), T0);
  const { message } = decide(first.state, seen(T0 + H, { signed: 0, used: 0.55 }), T0 + H);
  assert.equal(message.title, 'Casper testnet: not signing');
  assert.match(message.text, /Not signing: none of the newest 100 blocks/);
  assert.match(message.text, /55 % of this month's 2 % is used/);
  assert.match(message.text, new RegExp(`\\?key=${KEY}$`));
});

test('old data is never taken for a healthy validator', () => {
  const old = { age: STALE_MS };
  assert.deepEqual(play([{}, old, old, {}]), ['alerts are on, signing', 'no fresh data', null, 'fresh data again, signing']);
  // Silent before and after the gap: the outage is not forgotten.
  assert.deepEqual(play([{}, { signed: 0 }, old, { signed: 0 }]), ['alerts are on, signing', 'not signing', 'no fresh data', 'fresh data again, not signing']);
  assert.deepEqual(play([{}, { signed: 0 }, old, {}]).at(-1), 'signing again');
});

test('a first run on old data says so, the next one reports the real state', () => {
  assert.deepEqual(play([{ age: 2 * STALE_MS }, {}]), ['no fresh data', 'signing']);
  const { message } = decide(null, { ...seen(T0), updated: NaN, stale: true }, T0);
  assert.match(message.text, /The data has no date/);
});

test('a validator outside the set all month is reported without numbers', () => {
  const { message, state } = decide(null, seen(T0, { signed: null, inSet: false }), T0);
  assert.match(message.text, /Not in the validator set\.\n2027-01: not in the validator set so far\./);
  assert.equal(state.stage, 0);
});

test('another key starts over', () => {
  const first = decide(null, seen(T0), T0);
  const other = decide({ ...first.state, key: 'x' }, seen(T0 + H), T0 + H);
  assert.equal(other.message.title, 'Casper testnet: alerts are on, signing');
});
