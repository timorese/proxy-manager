/**
 * Reader for sing-box binary rule sets (`.srs`), the format Throne's route profiles download.
 * Format (sing-box common/srs/binary.go, sing common/domain/set.go):
 *
 *   "SRS" | version u8 | zlib( uvarint ruleCount | rule* )
 *   rule        = 0x00 item* 0xFF invert:u8          (default rule)
 *               | 0x01 mode:u8 uvarint n rule{n} invert:u8   (logical rule)
 *   domain item = 0x02 succinct-set                   (domain + domain_suffix, see below)
 *   other items = string lists, uint16 lists, IP sets ... (counted, not used: a PAC cannot match them cheaply)
 *
 * The domain matcher is a LOUDS-encoded trie ("succinct set") of *reversed* domains:
 *   reserved:u8 | leaves u64[] | labelBitmap u64[] | labels byte[]     (u64 big-endian, slices uvarint-prefixed)
 * labelBitmap lists, node by node in BFS order, a 0 per child edge followed by a 1. The k-th 0 overall is the edge
 * to node k+1, its byte is labels[k]. A key ending in "\r" was written by `domain_suffix` in legacy form
 * ("\r" + ".example.com": subdomains only; the bare "example.com" is stored as a separate exact key); one ending
 * in "\n" is the v2 form (example.com and its subdomains). Anything else is an exact `domain`.
 */

export interface SrsContent {
  version: number;
  /** `domain`: exactly this host. */
  exact: string[];
  /** `domain_suffix`: this host and its subdomains (sing-box legacy ".x" entries are folded in here). */
  suffix: string[];
  /** IP ranges in the set. A PAC sees host names, not addresses, so these are reported but not used. */
  ipRanges: number;
  /** Items a host-name table cannot express (keyword, regex, logical rules, AdGuard syntax). */
  unsupported: number;
}

const MAGIC = [0x53, 0x52, 0x53]; // SRS
/** Highest rule-set format version this reader was written against (sing-box RuleSetVersionCurrent is 4). */
export const MAX_SRS_VERSION = 4;
const PREFIX_LABEL = 13; // '\r'
const ROOT_LABEL = 10; // '\n'

/** Header check + zlib inflate (DecompressionStream "deflate" is the zlib format, RFC 1950). */
export async function inflateSrs(raw: Uint8Array): Promise<{ version: number; body: Uint8Array }> {
  if (raw.length < 5 || raw[0] !== MAGIC[0] || raw[1] !== MAGIC[1] || raw[2] !== MAGIC[2])
    throw new Error('not a sing-box rule set (.srs)');
  const version = raw[3]!;
  if (version < 1 || version > MAX_SRS_VERSION) throw new Error(`unsupported .srs version ${version}`);
  const stream = new Blob([raw.subarray(4) as Uint8Array<ArrayBuffer>])
    .stream()
    .pipeThrough(new DecompressionStream('deflate'));
  const body = new Uint8Array(await new Response(stream).arrayBuffer());
  return { version, body };
}

class Reader {
  p = 0;
  readonly b: Uint8Array;
  readonly dv: DataView;
  constructor(b: Uint8Array) {
    this.b = b;
    this.dv = new DataView(b.buffer, b.byteOffset, b.byteLength);
  }
  byte(): number {
    if (this.p >= this.b.length) throw new Error('truncated rule set');
    return this.b[this.p++]!;
  }
  uvarint(): number {
    let x = 0;
    for (let shift = 0; shift < 50; shift += 7) {
      const c = this.byte();
      x += (c & 0x7f) * 2 ** shift;
      if (c < 0x80) return x;
    }
    throw new Error('malformed varint');
  }
  skip(n: number): number {
    const at = this.p;
    if (n < 0 || at + n > this.b.length) throw new Error('truncated rule set');
    this.p += n;
    return at;
  }
}

/** Bit `i` of a big-endian u64 array starting at byte `off`. */
function bitAt(dv: DataView, off: number, words: number, i: number): number {
  const w = i >>> 6;
  if (w >= words) return 0;
  const bit = i & 63;
  // u64 BE: high 32 bits first. Bit 0..31 live in the low (second) half.
  const half = dv.getUint32(off + w * 8 + (bit < 32 ? 4 : 0));
  return (half >>> (bit & 31)) & 1;
}

const utf8 = new TextDecoder();

/** Decodes one succinct set into its keys, already turned back into domains (marker char first, if any). */
function readSuccinctSet(r: Reader, out: (key: string) => void): void {
  r.byte(); // reserved
  const nLeaves = r.uvarint();
  const leavesOff = r.skip(nLeaves * 8);
  const nBitmap = r.uvarint();
  const bmOff = r.skip(nBitmap * 8);
  const nLabels = r.uvarint();
  const labelsOff = r.skip(nLabels);
  const { dv, b } = r;
  if (nLabels === 0) return;

  // parent[child]: child node ids are 1..nLabels (edge k leads to node k + 1).
  const parent = new Int32Array(nLabels + 1);
  let node = 0;
  let edge = 0;
  for (let w = 0; w < nBitmap && edge < nLabels; w++) {
    const hi = dv.getUint32(bmOff + w * 8);
    const lo = dv.getUint32(bmOff + w * 8 + 4);
    for (let bit = 0; bit < 64 && edge < nLabels; bit++) {
      const one = bit < 32 ? (lo >>> bit) & 1 : (hi >>> (bit - 32)) & 1;
      if (one) node++;
      else parent[++edge] = node;
    }
  }
  if (edge !== nLabels) throw new Error('malformed domain set');

  const codes: number[] = [];
  for (let n = 1; n <= nLabels; n++) {
    if (!bitAt(dv, leavesOff, nLeaves, n)) continue;
    // Walking up from the leaf reads the reversed key backwards, i.e. the domain forwards.
    codes.length = 0;
    let wide = false;
    for (let c = n; c > 0; c = parent[c]!) {
      const ch = b[labelsOff + c - 1]!;
      if (ch >= 0x80) wide = true;
      codes.push(ch);
    }
    if (!wide) {
      out(String.fromCharCode.apply(null, codes));
      continue;
    }
    // Keys are reversed per character (rune), not per byte: rebuild the key's bytes, decode, reverse by code point.
    const key = utf8.decode(Uint8Array.from(codes.reverse()));
    out([...key].reverse().join(''));
  }
}

function skipStrings(r: Reader): number {
  const n = r.uvarint();
  for (let i = 0; i < n; i++) r.skip(r.uvarint());
  return n;
}

function skipIpSet(r: Reader): number {
  if (r.byte() !== 1) throw new Error('unsupported IP set version');
  const hi = r.dv.getUint32(r.skip(8));
  const lo = r.dv.getUint32(r.p - 4);
  const n = hi * 2 ** 32 + lo;
  for (let i = 0; i < n * 2; i++) {
    const len = r.uvarint();
    if (len !== 4 && len !== 16) throw new Error('malformed IP set');
    r.skip(len);
  }
  return n;
}

function readRule(r: Reader, res: SrsContent, depth: number, collect: boolean): void {
  if (depth > 100) throw new Error('rule nested too deep');
  const type = r.byte();
  if (type === 1) {
    // Logical (and/or) rules combine conditions a host table cannot express: read past them.
    r.byte(); // mode
    const n = r.uvarint();
    for (let i = 0; i < n; i++) readRule(r, res, depth + 1, false);
    r.byte(); // invert
    res.unsupported++;
    return;
  }
  if (type !== 0) throw new Error(`unknown rule type ${type}`);
  const found: string[] = [];
  for (;;) {
    const item = r.byte();
    switch (item) {
      case 0xff: {
        const invert = r.byte();
        if (collect && !invert) {
          for (const key of found) {
            const m = key.charCodeAt(0);
            if (m === ROOT_LABEL) res.suffix.push(key.slice(1));
            else if (m === PREFIX_LABEL) {
              // ".example.com" = subdomains only; its bare form, when listed, is a separate exact key.
              const d = key.slice(1);
              res.suffix.push(d.charCodeAt(0) === 46 ? d.slice(1) : d);
            } else res.exact.push(key);
          }
        } else if (collect && found.length) res.unsupported++; // inverted: "everything except" (a logical rule counts once)
        return;
      }
      case 2:
        readSuccinctSet(r, (k) => found.push(k));
        break;
      case 3: // domain_keyword
      case 4: // domain_regex
        res.unsupported += skipStrings(r);
        break;
      case 5: // source_ip_cidr
      case 6: // ip_cidr
        res.ipRanges += skipIpSet(r);
        break;
      case 16: // adguard domain rules: a succinct set too, but with AdGuard semantics
        readSuccinctSet(r, () => res.unsupported++);
        break;
      case 0: // query_type
      case 7: // source_port
      case 9: // port
        r.skip(r.uvarint() * 2);
        break;
      case 18: // network_type
        r.skip(r.uvarint());
        break;
      case 19: // network_is_expensive
      case 20: // network_is_constrained
        break;
      case 1:
      case 8:
      case 10:
      case 11:
      case 12:
      case 13:
      case 14:
      case 15:
      case 17:
      case 23:
        skipStrings(r); // network, port ranges, process / package names, Wi-Fi: irrelevant to a browser
        break;
      default:
        throw new Error(`unsupported rule item ${item}`);
    }
  }
}

/** Parses an inflated rule-set body. Throws on anything malformed (the caller keeps the last good copy). */
export function parseSrsBody(body: Uint8Array, version = 1): SrsContent {
  const r = new Reader(body);
  const res: SrsContent = { version, exact: [], suffix: [], ipRanges: 0, unsupported: 0 };
  const n = r.uvarint();
  for (let i = 0; i < n; i++) readRule(r, res, 0, true);
  return res;
}

export async function parseSrs(raw: Uint8Array): Promise<SrsContent> {
  const { version, body } = await inflateSrs(raw);
  return parseSrsBody(body, version);
}
