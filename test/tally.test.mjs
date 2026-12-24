import { test } from 'node:test';
import assert from 'node:assert/strict';
import { bitIndices, DELAY, monthOf, Tally } from '../collector/tally.mjs';
import { decodeMonth, encodeMonth, mergeParts } from '../collector/store.mjs';
import { normalizeBlock } from '../collector/chain.mjs';

// Bitmap over n validators, most significant bit first, like rewarded_signatures.
function bitmap(indices, n) {
  const bytes = new Array(Math.ceil(n / 8)).fill(0);
  for (const i of indices) bytes[i >> 3] |= 0x80 >> (i & 7);
  return bytes;
}

const ERA1 = ['01aa', '01bb', '01cc'];
const ERA2 = ['01aa', '01bb', '01cc', '02dd'];
const T0 = Date.parse('2026-11-30T23:59:00Z');

// Era 1: heights 100..104 (104 = switch block), era 2: heights 105..120.
// Everyone signs everything in the very next block, except where `custom` says otherwise.
function chain({ custom = {}, eraEndAt = 104, last = 120 } = {}) {
  const blocks = [];
  for (let h = 100; h <= last; h += 1) {
    const era = h <= eraEndAt ? 1 : 2;
    const rewarded = [];
    for (let k = 0; k < DELAY; k += 1) {
      const target = h - 1 - k;
      const targetSet = target <= eraEndAt ? ERA1 : ERA2;
      const def = k === 0 && target >= 100 ? targetSet.map((_, i) => i) : [];
      const signers = custom[`${h}:${k}`] ?? def;
      rewarded.push(bitmap(signers, targetSet.length));
    }
    blocks.push({
      height: h,
      era,
      ts: T0 + (h - 100) * 8000,
      proposer: (era === 1 ? ERA1 : ERA2)[h % (era === 1 ? 3 : 4)],
      rewarded,
      eraEnd: h === eraEndAt ? { nextValidators: ERA2, inactive: ['01cc'], equivocators: [] } : null,
    });
  }
  return blocks;
}

test('bit indices: most significant bit first, bits past the set are ignored', () => {
  assert.deepEqual(bitIndices([0b10100000, 0b00000001], 16), [0, 2, 15]);
  assert.deepEqual(bitIndices([0b11111111, 0b11110000], 10), [0, 1, 2, 3, 4, 5, 6, 7, 8, 9]);
  assert.deepEqual(bitIndices([0, 0], 16), []);
});

test('month of a timestamp is the UTC month', () => {
  assert.equal(monthOf(Date.parse('2026-11-30T23:59:59Z')), '2026-11');
  assert.equal(monthOf(Date.parse('2026-12-01T00:00:00Z')), '2026-12');
});

test('late signatures count as signed, only the next block counts as early', () => {
  // Block 101 lacks 01bb in block 102 (k=0); block 104 brings it late (k=2).
  const custom = { '102:0': [0, 2], '104:2': [1] };
  const t = new Tally({ sets: new Map([[1, ERA1]]) });
  for (const b of chain({ custom })) t.add(b);
  const parts = t.takeCompleted();
  const era1 = parts.filter((p) => p.era === 1);
  const signedBb = era1.reduce((s, p) => s + p.signed[1], 0);
  const earlyBb = era1.reduce((s, p) => s + p.early[1], 0);
  const blocks = era1.reduce((s, p) => s + p.blocks, 0);
  assert.equal(blocks, 5);
  assert.equal(signedBb, 5);
  assert.equal(earlyBb, 4);
});

test('signatures for the last blocks of an era use that era’s validator set', () => {
  // Switch block 104 (era 1, 3 validators) is signed in block 105 (era 2, 4 validators).
  // 01cc misses it: the bitmap in 105 has 3 bits, not 4.
  const custom = { '105:0': [0, 1] };
  const t = new Tally({ sets: new Map([[1, ERA1]]) });
  for (const b of chain({ custom })) t.add(b);
  const era1 = t.takeCompleted().find((p) => p.era === 1 && p.to === 104);
  assert.deepEqual(era1.keys, ERA1);
  assert.equal(era1.signed[2], era1.blocks - 1);
  assert.equal(era1.switchBlock, true);
  assert.deepEqual(era1.inactive, ['01cc']);
});

test('an era is complete only once its switch block has 6 blocks after it', () => {
  const t = new Tally({ sets: new Map([[1, ERA1]]) });
  const blocks = chain({ last: 109 });
  for (const b of blocks.slice(0, 10)) t.add(b); // up to 109: 104 + 5
  assert.equal(t.takeCompleted().length, 0);
  const more = chain({ last: 110 });
  t.add(more[10]);
  assert.ok(t.takeCompleted().some((p) => p.era === 1));
});

test('an era running over midnight at the end of a month is split by block time', () => {
  // Block 100 is at 23:59:00, block 108 at 00:00:04 the next day (8 s blocks).
  const t = new Tally({ sets: new Map([[1, ERA1]]) });
  for (const b of chain({ eraEndAt: 110, last: 125 })) t.add(b);
  const parts = t.takeCompleted().filter((p) => p.era === 1);
  assert.deepEqual(parts.map((p) => [p.month, p.blocks]), [['2026-11', 8], ['2026-12', 3]]);
});

test('blocks before countFrom are read for signatures but not counted', () => {
  const t = new Tally({ sets: new Map([[1, ERA1]]), countFrom: Date.parse('2026-12-01T00:00:00Z') });
  for (const b of chain({ eraEndAt: 110, last: 125 })) t.add(b);
  const parts = t.takeCompleted();
  assert.ok(parts.every((p) => p.month === '2026-12'));
  assert.equal(parts.find((p) => p.era === 1).blocks, 3);
});

test('a run resumes at the start of the oldest era that is not complete', () => {
  const t = new Tally({ sets: new Map([[1, ERA1]]), countFromHeight: 100 });
  for (const b of chain({ last: 108 })) t.add(b); // era 1 not final yet (needs 110)
  assert.equal(t.resumeHeight(), 100);
  const t2 = new Tally({ sets: new Map([[1, ERA1]]), countFromHeight: 100 });
  for (const b of chain({ last: 120 })) t2.add(b);
  assert.equal(t2.resumeHeight(), 105);
});

test('the resume point never goes below where counting started', () => {
  // Run starts reading at 100 for the "now" view, but counting starts at 105.
  const t = new Tally({ sets: new Map([[1, ERA1]]), countFromHeight: 105 });
  for (const b of chain({ last: 108 })) t.add(b);
  assert.equal(t.resumeHeight(), 105);
  assert.ok(t.openParts().every((p) => p.from >= 105));
});

test('blocks must come in order', () => {
  const t = new Tally({ sets: new Map([[1, ERA1]]) });
  const blocks = chain();
  t.add(blocks[0]);
  assert.throws(() => t.add(blocks[2]), /out of order/);
});

test('an unknown validator set stops the run instead of guessing', () => {
  const t = new Tally({ sets: new Map() });
  assert.throws(() => t.add(chain()[0]), /validator set of era 1 unknown/);
});

test('recent window counts blocks in set and signed per validator', () => {
  const custom = { '110:0': [0, 1, 2] }; // 02dd misses block 109
  const t = new Tally({ sets: new Map([[1, ERA1]]), recentSize: 10 });
  for (const b of chain({ custom })) t.add(b);
  const w = t.recentWindow();
  assert.equal(w.to, 120 - DELAY);
  assert.equal(w.stats.get('02dd').blocks, 10);
  assert.equal(w.stats.get('02dd').signed, 9);
  assert.equal(t.lastSigned.get('01aa').height, 114);
});

test('month files round-trip and a repeated era replaces the old record', () => {
  const t = new Tally({ sets: new Map([[1, ERA1]]) });
  for (const b of chain()) t.add(b);
  const parts = t.takeCompleted();
  const doc = encodeMonth('casper-test', '2026-11', parts.filter((p) => p.month === '2026-11'));
  const back = decodeMonth(JSON.parse(JSON.stringify(doc)));
  assert.deepEqual(back.map((p) => p.era), [1]);
  assert.deepEqual(back[0].keys, ERA1);
  assert.deepEqual(back[0].inactive, ['01cc']);
  const changed = { ...back[0], signed: [0, 0, 0] };
  const merged = mergeParts(back, [changed]);
  assert.equal(merged.length, 1);
  assert.deepEqual(merged[0].signed, [0, 0, 0]);
});

test('RPC blocks are normalized, keys lowercased and sets sorted', () => {
  const b = normalizeBlock({
    block_with_signatures: {
      block: {
        Version2: {
          header: {
            height: 7,
            era_id: 3,
            timestamp: '2026-12-16T00:00:00.000Z',
            proposer: '01AB',
            protocol_version: '2.2.4',
            era_end: {
              next_era_validator_weights: [{ validator: '02FF', weight: '1' }, { validator: '01AA', weight: '2' }],
              inactive_validators: ['02FF'],
              equivocators: [],
            },
          },
          body: { rewarded_signatures: [[255]] },
        },
      },
    },
  });
  assert.equal(b.proposer, '01ab');
  assert.deepEqual(b.eraEnd.nextValidators, ['01aa', '02ff']);
  assert.deepEqual(b.eraEnd.inactive, ['02ff']);
  assert.equal(b.ts, Date.parse('2026-12-16T00:00:00Z'));
  assert.throws(() => normalizeBlock({ block_with_signatures: { block: { Version1: {} } } }), /Version2/);
});

test('blocks with a key that is not hex or a time in the future are refused', () => {
  const block = (header) => ({
    block_with_signatures: {
      block: {
        Version2: {
          header: { height: 7, era_id: 3, timestamp: '2026-12-16T00:00:00Z', proposer: '01ab', ...header },
          body: { rewarded_signatures: [] },
        },
      },
    },
  });
  assert.equal(normalizeBlock(block({ proposer: '00' })).proposer, '00'); // system key after an upgrade
  assert.throws(() => normalizeBlock(block({ proposer: '01<img src=x>' })), /malformed public key/);
  assert.throws(() => normalizeBlock(block({ timestamp: '+099999-01-01T00:00:00Z' })), /impossible time/);
  assert.throws(() => normalizeBlock(block({ timestamp: 'x' })), /impossible time/);
});
