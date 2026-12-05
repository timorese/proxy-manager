import { deflateSync } from 'node:zlib';

/**
 * Test-only writer of sing-box `.srs` files, a line-by-line port of the Go writer (sing-box common/srs/binary.go,
 * sing common/domain/{matcher,set}.go), so the reader can be tested without the network.
 */

const PREFIX = '\r';
const ROOT = '\n';

const reverseDomain = (d: string): string => [...d].reverse().join('');

function uvarint(n: number): number[] {
  const out: number[] = [];
  while (n >= 0x80) {
    out.push((n % 0x80) | 0x80);
    n = Math.floor(n / 0x80);
  }
  out.push(n);
  return out;
}

function setBit(bm: bigint[], i: number): void {
  while (i >> 6 >= bm.length) bm.push(0n);
  bm[i >> 6]! |= 1n << BigInt(i & 63);
}

function u64slice(words: bigint[]): number[] {
  const out = uvarint(words.length);
  for (const w of words) for (let s = 56; s >= 0; s -= 8) out.push(Number((w >> BigInt(s)) & 0xffn));
  return out;
}

/** newSuccinctSet(keys) + Write(): keys are byte strings (UTF-8), sorted. */
function succinctSet(keys: Uint8Array[], reserved: number): number[] {
  const leaves: bigint[] = [];
  const bitmap: bigint[] = [];
  const labels: number[] = [];
  let lIdx = 0;
  const queue = [{ s: 0, e: keys.length, col: 0 }];
  for (let i = 0; i < queue.length; i++) {
    const elt = queue[i]!;
    if (elt.col === keys[elt.s]!.length) {
      elt.s++;
      setBit(leaves, i);
    }
    for (let j = elt.s; j < elt.e; ) {
      const frm = j;
      while (j < elt.e && keys[j]![elt.col] === keys[frm]![elt.col]) j++;
      queue.push({ s: frm, e: j, col: elt.col + 1 });
      labels.push(keys[frm]![elt.col]!);
      lIdx++; // a 0 bit: nothing to set
    }
    setBit(bitmap, lIdx);
    lIdx++;
  }
  const out = [reserved]; // files written by older sing-box versions carry 1 here, newer ones 0
  for (const part of [u64slice(leaves), u64slice(bitmap), uvarint(labels.length), labels])
    for (const b of part) out.push(b);
  return out;
}

const cmpBytes = (a: Uint8Array, b: Uint8Array): number => {
  for (let i = 0; i < Math.min(a.length, b.length); i++) if (a[i] !== b[i]) return a[i]! - b[i]!;
  return a.length - b.length;
};

/** domain.NewMatcher(domains, suffixes, legacy) -> serialized set. */
export function domainMatcher(domains: string[], suffixes: string[], legacy: boolean): number[] {
  const list: string[] = [];
  const seen = new Set<string>();
  for (const d of suffixes) {
    if (seen.has(d)) continue;
    seen.add(d);
    if (d.startsWith('.')) list.push(reverseDomain(PREFIX + d));
    else if (legacy) {
      list.push(reverseDomain(d));
      if (!seen.has(`.${d}`)) {
        seen.add(`.${d}`);
        list.push(reverseDomain(`${PREFIX}.${d}`));
      }
    } else list.push(reverseDomain(ROOT + d));
  }
  for (const d of domains) {
    if (seen.has(d)) continue;
    seen.add(d);
    list.push(reverseDomain(d));
  }
  const enc = new TextEncoder();
  const keys = [...new Set(list)].map((k) => enc.encode(k)).sort(cmpBytes);
  return succinctSet(keys, legacy ? 1 : 0);
}

export interface RuleSpec {
  domain?: string[];
  suffix?: string[];
  keyword?: string[];
  /** IPv4 ranges as [from, to] dotted quads. */
  ip?: [string, string][];
  invert?: boolean;
  /** Wrap in a logical "or" rule. */
  logical?: boolean;
}

const quad = (s: string): number[] => s.split('.').map(Number);

function writeRule(r: RuleSpec, legacy: boolean): number[] {
  const body: number[] = [0];
  if (r.domain?.length || r.suffix?.length) {
    body.push(2);
    for (const b of domainMatcher(r.domain ?? [], r.suffix ?? [], legacy)) body.push(b);
  }
  if (r.keyword?.length) {
    body.push(3, ...uvarint(r.keyword.length));
    for (const k of r.keyword) body.push(...uvarint(k.length), ...new TextEncoder().encode(k));
  }
  if (r.ip?.length) {
    body.push(6, 1, 0, 0, 0, 0, 0, 0, 0, r.ip.length);
    for (const [a, b] of r.ip) body.push(4, ...quad(a), 4, ...quad(b));
  }
  body.push(0xff, r.invert ? 1 : 0);
  return r.logical ? [1, 1, ...uvarint(1), ...body, 0] : body;
}

/** A whole `.srs` file. `version` 1 writes domain_suffix in the legacy form (like most published lists). */
export function writeSrs(rules: RuleSpec[], version = 1): Uint8Array {
  const body = uvarint(rules.length);
  for (const r of rules) for (const b of writeRule(r, version === 1)) body.push(b);
  return new Uint8Array([0x53, 0x52, 0x53, version, ...deflateSync(Buffer.from(body))]);
}
