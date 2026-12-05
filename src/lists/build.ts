import { normalizePattern } from '../domain-rules/normalize.ts';
import { encodeHostGroups, type HostGroups } from '../pac/compiler.ts';
import type { ListId } from '../types/index.ts';
import type { SrsContent } from './srs.ts';

export type { HostGroups };

/** What is stored per list: already reduced and encoded, so a rebuild only concatenates strings. */
export interface ListData {
  id: ListId;
  /** Exact hosts. */
  exact: HostGroups;
  /** Hosts matched together with all their subdomains. */
  wild: HostGroups;
  /** exact + wild entries after reduction. */
  count: number;
}

export interface BuildStats {
  count: number;
  /** Entries dropped because a broader entry of the same list already covers them. */
  redundant: number;
  invalid: number;
  ipRanges: number;
  unsupported: number;
}

/**
 * sing-box rule set -> list tables. Hosts are normalised exactly like user rules (IDN -> punycode, lowercase),
 * entries covered by a parent suffix are dropped (antizapret: 1.48M keys -> 0.91M), output is deterministic.
 */
export function buildList(id: ListId, srs: SrsContent): { data: ListData; stats: BuildStats } {
  let invalid = 0;
  const norm = (s: string): string => {
    const n = normalizePattern(s);
    if (!n.ok || n.pattern.charCodeAt(0) === 42) {
      invalid++;
      return '';
    }
    return n.pattern;
  };
  const wildAll = new Set<string>();
  for (const s of srs.suffix) {
    const h = norm(s);
    if (h) wildAll.add(h);
  }
  const coveredByParent = (h: string): boolean => {
    for (let i = h.indexOf('.'); i >= 0; i = h.indexOf('.', i + 1))
      if (wildAll.has(h.slice(i + 1))) return true;
    return false;
  };
  const wild: string[] = [];
  let redundant = 0;
  for (const h of wildAll) {
    if (coveredByParent(h)) redundant++;
    else wild.push(h);
  }
  const exactSet = new Set<string>();
  for (const s of srs.exact) {
    const h = norm(s);
    if (!h || exactSet.has(h)) continue;
    exactSet.add(h);
  }
  const exact: string[] = [];
  for (const h of exactSet) {
    if (wildAll.has(h) || coveredByParent(h)) redundant++;
    else exact.push(h);
  }
  const count = exact.length + wild.length;
  return {
    data: { id, exact: encodeHostGroups(exact), wild: encodeHostGroups(wild), count },
    stats: { count, redundant, invalid, ipRanges: srs.ipRanges, unsupported: srs.unsupported },
  };
}

/** Front-coded group -> names (same decoding as the PAC's L()). */
function* decodeGroup(enc: string): Generator<string> {
  let prev = '';
  for (let i = 0, j: number; i < enc.length; i = j) {
    for (j = i + 1; j < enc.length; j++) {
      const c = enc.charCodeAt(j);
      if (c > 64 && c < 91) break;
    }
    prev = prev.slice(0, enc.charCodeAt(i) - 65) + enc.slice(i + 1, j);
    yield prev;
  }
}

/** All hosts of a table (tests, diagnostics). */
export function expandGroups(groups: HostGroups): string[] {
  const out: string[] = [];
  for (const [suffix, enc] of groups) for (const name of decodeGroup(enc)) out.push(name + suffix);
  return out;
}

/**
 * Does the list route `host`? Same answer as the compiled PAC (exact, else the host or any parent in `wild`).
 * Scans only the groups that can contain the host: used by the popup's "current site" card.
 */
export function listMatch(data: Pick<ListData, 'exact' | 'wild'>, host: string): string | undefined {
  const want = (groups: HostGroups, hosts: string[]): Set<string> => {
    const found = new Set<string>();
    const bySuffix = new Map<string, Set<string>>();
    for (const h of hosts) {
      const dot = h.lastIndexOf('.');
      const suffix = dot < 0 ? '' : h.slice(dot);
      const name = dot < 0 ? h : h.slice(0, dot);
      let s = bySuffix.get(suffix);
      if (!s) bySuffix.set(suffix, (s = new Set()));
      s.add(name);
    }
    for (const [suffix, enc] of groups) {
      const names = bySuffix.get(suffix);
      if (!names) continue;
      for (const n of decodeGroup(enc)) if (names.has(n)) found.add(n + suffix);
    }
    return found;
  };
  if (want(data.exact, [host]).size) return host;
  const parents = [host];
  for (let i = host.indexOf('.'); i >= 0; i = host.indexOf('.', i + 1)) parents.push(host.slice(i + 1));
  const hits = want(data.wild, parents);
  const best = parents.find((p) => hits.has(p)); // most specific first
  return best === undefined ? undefined : `*.${best}`;
}
