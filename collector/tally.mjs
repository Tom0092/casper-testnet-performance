// Counting finality signatures block by block.
//
// Every Casper 2.x block carries `rewarded_signatures`: for each of the 6 blocks
// before it, a bitmap of the validators whose finality signature for that block it
// includes. Each signature is rewarded once, so the bitmaps of the 6 following blocks
// together say exactly who signed a block. A block is final for this count once the
// 6 blocks after it have been read.
//
// The tally keeps one record per era and calendar month (UTC): an era that runs over
// midnight at the end of a month is split by block time, because the 98 % rule is
// monthly.

export const DELAY = 6; // signature_rewards_max_delay in the chainspec

export const monthOf = (ts) => new Date(ts).toISOString().slice(0, 7);

export function bitIndices(bytes, n) {
  const out = [];
  for (let i = 0; i < bytes.length; i += 1) {
    const byte = bytes[i];
    if (!byte) continue;
    for (let j = 0; j < 8; j += 1) {
      const index = i * 8 + j;
      if (index < n && byte & (0x80 >> j)) out.push(index);
    }
  }
  return out;
}

export class Tally {
  // sets: Map era -> validator keys of that era, sorted.
  // countFrom: blocks older than this (ms) are read for their signatures but not counted.
  // countFromHeight: blocks below this height are not counted either; the collector reads
  // a few already-counted blocks again to fill the "recent blocks" view.
  constructor({ sets = new Map(), countFrom = 0, countFromHeight = 0, recentSize = 100 } = {}) {
    this.sets = sets;
    this.countFrom = countFrom;
    this.countFromHeight = countFromHeight;
    this.recentSize = recentSize;
    this.pending = new Map(); // height -> block awaiting its signatures
    this.parts = new Map(); // "era|month" -> record
    this.switchHeight = new Map(); // era -> height of its switch block
    this.finalHeight = -1;
    this.lastHeight = null;
    this.recent = []; // newest final blocks: { height, ts, keys, signed: Set }
    this.lastSigned = new Map(); // key -> { height, ts }
    this.eraFirst = new Map(); // era -> first height read in this run
  }

  setOf(era) {
    const keys = this.sets.get(era);
    if (!keys) throw new Error(`validator set of era ${era} unknown`);
    return keys;
  }

  add(block) {
    if (this.lastHeight !== null && block.height !== this.lastHeight + 1) {
      throw new Error(`blocks out of order: ${block.height} after ${this.lastHeight}`);
    }
    this.lastHeight = block.height;

    block.rewarded.forEach((bytes, k) => {
      const target = this.pending.get(block.height - 1 - k);
      if (!target) return; // before this run started reading
      for (const i of bitIndices(bytes, target.signed.length)) {
        target.signed[i] = 1;
        if (k === 0) target.early[i] = 1;
      }
    });

    const n = this.setOf(block.era).length;
    this.pending.set(block.height, {
      height: block.height,
      era: block.era,
      ts: block.ts,
      proposer: block.proposer,
      eraEnd: block.eraEnd,
      signed: new Uint8Array(n),
      early: new Uint8Array(n),
    });

    if (!this.eraFirst.has(block.era)) this.eraFirst.set(block.era, block.height);

    if (block.eraEnd) {
      this.sets.set(block.era + 1, block.eraEnd.nextValidators);
      this.switchHeight.set(block.era, block.height);
    }

    for (const [height, entry] of this.pending) {
      if (height > block.height - DELAY) break; // Map keeps insertion order = height order
      this.finalize(entry);
      this.pending.delete(height);
    }
  }

  finalize(entry) {
    this.finalHeight = entry.height;
    const keys = this.setOf(entry.era);
    const signed = new Set();
    entry.signed.forEach((bit, i) => {
      if (!bit) return;
      signed.add(keys[i]);
      this.lastSigned.set(keys[i], { height: entry.height, ts: entry.ts });
    });

    this.recent.push({ height: entry.height, ts: entry.ts, keys, signed });
    if (this.recent.length > this.recentSize) this.recent.shift();

    if (entry.ts < this.countFrom || entry.height < this.countFromHeight) return;

    const month = monthOf(entry.ts);
    const id = `${entry.era}|${month}`;
    let part = this.parts.get(id);
    if (!part) {
      part = {
        era: entry.era,
        month,
        from: entry.height,
        to: entry.height,
        start: entry.ts,
        end: entry.ts,
        blocks: 0,
        keys,
        signed: new Array(keys.length).fill(0),
        early: new Array(keys.length).fill(0),
        proposed: new Array(keys.length).fill(0),
        inactive: null,
        equivocators: null,
        switchBlock: false,
      };
      this.parts.set(id, part);
    }
    part.to = entry.height;
    part.end = entry.ts;
    part.blocks += 1;
    for (let i = 0; i < keys.length; i += 1) {
      part.signed[i] += entry.signed[i];
      part.early[i] += entry.early[i];
    }
    const proposer = keys.indexOf(entry.proposer);
    if (proposer >= 0) part.proposed[proposer] += 1;
    if (entry.eraEnd) {
      part.switchBlock = true;
      part.inactive = entry.eraEnd.inactive;
      part.equivocators = entry.eraEnd.equivocators;
    }
  }

  // Records of eras whose switch block is final: they will not change any more.
  takeCompleted() {
    const done = [];
    for (const [id, part] of this.parts) {
      const end = this.switchHeight.get(part.era);
      if (end !== undefined && end <= this.finalHeight) {
        done.push(part);
        this.parts.delete(id);
      }
    }
    return done;
  }

  // Records of the era still running, as far as its blocks are final.
  openParts() {
    return [...this.parts.values()];
  }

  // Per validator in the newest final blocks: blocks in its set and blocks it signed.
  recentWindow() {
    const stats = new Map();
    for (const block of this.recent) {
      for (const key of block.keys) {
        const s = stats.get(key) ?? { blocks: 0, signed: 0 };
        s.blocks += 1;
        if (block.signed.has(key)) s.signed += 1;
        stats.set(key, s);
      }
    }
    const first = this.recent[0];
    const last = this.recent[this.recent.length - 1];
    return {
      from: first?.height ?? null,
      to: last?.height ?? null,
      fromTs: first?.ts ?? null,
      toTs: last?.ts ?? null,
      stats,
    };
  }

  // Where the next run starts: the first block of the oldest era that is not complete.
  // Never below countFromHeight, which is where this run started counting: everything
  // before it was complete already, and counting it again would write a partial era
  // over a whole one.
  resumeHeight() {
    const oldest = this.pending.values().next().value;
    if (!oldest) return Math.max(this.countFromHeight, this.lastHeight + 1);
    const first = this.eraFirst.get(oldest.era) ?? oldest.height;
    return Math.max(this.countFromHeight, first);
  }
}
