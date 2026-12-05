import { lookupWildcard } from '../domain-rules/matcher.ts';
import { isWildcard, normalizePattern, patternHost } from '../domain-rules/normalize.ts';
import { serializeChain, validateProxy } from '../proxy/serialize.ts';
import type { Action, Mode, ProxyServer, Rule } from '../types/index.ts';

/** Everything the compiler needs. Plain data: the compiler knows nothing about storage, UI or chrome.*. */
export interface PacConfig {
  mode: Mode;
  failoverDirect: boolean;
  bypassLocal: boolean;
  /** PAC sources' proxy answers are replaced by the user's proxy chain (only effective when a proxy is enabled). */
  overridePac?: boolean;
  /** Enabled proxies only, in failover order. */
  proxies: readonly ProxyServer[];
  /** Enabled rules only. */
  rules: readonly Pick<Rule, 'pattern' | 'action'>[];
  /** Enabled, already validated PAC source texts, in priority order. */
  sources: readonly { id: string; text: string }[];
  /** Host always answered with the proxy chain (the failover controller's health probe). */
  probeHost?: string;
  /**
   * Ready-made lists (src/lists), already reduced and encoded. Consulted only when no user rule matched:
   * the user's own rules always win. Taken as-is (no per-entry work), so a 900k-domain list costs a string copy.
   */
  lists?: readonly ListLayer[];
}

/** Host table in the PAC's compact form: [group suffix, front-coded names] (see encodeHostGroups). */
export type HostGroups = [suffix: string, encoded: string][];

export interface ListLayer {
  action: Action;
  exact: HostGroups;
  wild: HostGroups;
  count: number;
}

export interface NormalizedConfig {
  mode: Mode;
  chain: string; // '' when there are no proxies
  bypassLocal: boolean;
  overridePac: boolean;
  sources: readonly { id: string; text: string }[];
  probeHost: string; // '' = none
  /** List layers whose action differs from the default route (others change nothing), with effective actions. */
  lists: ListLayer[];
  /** Effective rules after dedupe + redundancy elimination, keyed by normalised pattern. */
  exact: Map<string, Action>;
  wild: Map<string, Action>;
  stats: { rulesIn: number; invalid: number; duplicates: number; redundant: number };
  warnings: string[];
}

export interface CompileResult {
  /** `direct`: nothing to route, caller should not install a PAC at all. */
  kind: 'direct' | 'pac';
  text: string;
  /** User rules + list entries in the PAC. */
  rulesCompiled: number;
  stats: NormalizedConfig['stats'] & {
    bytes: number;
    exactRules: number;
    wildcardRules: number;
    listRules: number;
  };
  warnings: string[];
}

const ACTION_CODE: Record<Action, number> = { direct: 1, proxy: 2, pac: 3 };

/**
 * normalize(): validate, lowercase, dedupe, map actions that cannot take effect to DIRECT,
 * and drop rules that resolve to the same result without being listed.
 */
export function normalize(cfg: PacConfig): NormalizedConfig {
  const warnings: string[] = [];
  const proxies = cfg.proxies.filter((p) => !validateProxy(p));
  if (proxies.length !== cfg.proxies.length) warnings.push('invalid proxies were ignored');
  const chain = proxies.length > 0 ? serializeChain(proxies, cfg.failoverDirect) : '';
  const hasProxy = chain !== '';
  const hasPac = cfg.sources.length > 0;

  // An action that has nothing behind it degrades to DIRECT (never to a black hole).
  const effective = (a: Action): Action =>
    a === 'proxy' && !hasProxy ? 'direct' : a === 'pac' && !hasPac ? 'direct' : a;
  const fallback = effective(cfg.mode);
  if (cfg.mode === 'proxy' && !hasProxy) warnings.push('mode is PROXY but no proxy is enabled');
  if (cfg.mode === 'pac' && !hasPac) warnings.push('mode is PAC but no PAC source is enabled');

  const exactAll = new Map<string, Action>();
  const wildAll = new Map<string, Action>();
  let invalid = 0;
  let duplicates = 0;
  for (const r of cfg.rules) {
    const n = normalizePattern(r.pattern);
    if (!n.ok) {
      invalid++;
      continue;
    }
    const action = effective(r.action);
    const target = isWildcard(n.pattern) ? wildAll : exactAll;
    const key = isWildcard(n.pattern) ? patternHost(n.pattern) : n.pattern;
    if (target.has(key)) duplicates++; // later rule wins: deterministic for a given input order
    target.set(key, action);
  }

  // A list that sends its sites where unlisted sites go anyway changes nothing: leave it out of the PAC.
  const lists = (cfg.lists ?? [])
    .map((l) => ({ ...l, action: effective(l.action) }))
    .filter((l) => l.count > 0 && l.action !== fallback);

  const bypass = (host: string): boolean => cfg.bypassLocal && host.indexOf('.') < 0;
  // With a list in the PAC, a rule that repeats the default is not redundant: it is an exception to the list.
  const byDefault = (host: string): Action | undefined =>
    lists.length > 0 || bypass(host) ? undefined : fallback;
  const exact = new Map<string, Action>();
  const wild = new Map<string, Action>();
  let redundant = 0;
  // Compare against the *original* wildcard set: a dropped rule resolves exactly like its ancestor,
  // so chains of redundant rules collapse correctly.
  for (const [base, action] of wildAll) {
    const dot = base.indexOf('.');
    const inherited = dot < 0 ? undefined : lookupWildcard(wildAll, base.slice(dot + 1))?.action;
    const implied = inherited ?? byDefault(base);
    if (implied === action) redundant++;
    else wild.set(base, action);
  }
  for (const [host, action] of exactAll) {
    const inherited = lookupWildcard(wildAll, host)?.action;
    const implied = inherited ?? byDefault(host);
    if (implied === action) redundant++;
    else exact.set(host, action);
  }

  return {
    mode: cfg.mode,
    chain,
    bypassLocal: cfg.bypassLocal,
    overridePac: Boolean(cfg.overridePac) && hasProxy && hasPac,
    sources: cfg.sources,
    probeHost: hasProxy && cfg.probeHost ? cfg.probeHost : '',
    lists,
    exact,
    wild,
    stats: { rulesIn: cfg.rules.length, invalid, duplicates, redundant },
    warnings,
  };
}

function pack(map: Map<string, Action>): Map<number, string[]> {
  const byCode = new Map<number, string[]>();
  for (const [host, action] of map) {
    const code = ACTION_CODE[action];
    let list = byCode.get(code);
    if (!list) byCode.set(code, (list = []));
    list.push(host);
  }
  return byCode;
}

/** Longest shared prefix a table entry can reuse: one marker letter, `A` (0) .. `Z` (25). */
const MAX_SHARED = 25;

/**
 * Host table encoding (about half the size of a space-separated list for real block lists, e.g. 81k hosts:
 * 1.21 MB -> 0.64 MB). Hosts are grouped by their last label, the group suffix (".ru") is written once,
 * and the sorted names are front-coded: each entry is one upper-case letter telling how many leading
 * characters to take from the previous name (`A` = 0 .. `Z` = 25) followed by the rest. Normalised hosts
 * are lower-case, so the letter also delimits entries. Output is sorted => deterministic => stable hash.
 * The PAC decodes this once at load into the same hash table as before: lookups are unchanged.
 */
export function encodeHostGroups(hosts: readonly string[]): [suffix: string, encoded: string][] {
  const groups = new Map<string, string[]>();
  for (const h of hosts) {
    const dot = h.lastIndexOf('.');
    const suffix = dot < 0 ? '' : h.slice(dot);
    const name = dot < 0 ? h : h.slice(0, dot);
    let g = groups.get(suffix);
    if (!g) groups.set(suffix, (g = []));
    g.push(name);
  }
  const out: [string, string][] = [];
  for (const suffix of [...groups.keys()].sort()) {
    const names = (groups.get(suffix) ?? []).sort();
    let prev = '';
    let enc = '';
    for (const name of names) {
      const max = Math.min(prev.length, name.length, MAX_SHARED);
      let k = 0;
      while (k < max && prev.charCodeAt(k) === name.charCodeAt(k)) k++;
      enc += String.fromCharCode(65 + k) + name.slice(k);
      prev = name;
    }
    out.push([suffix, enc]);
  }
  return out;
}

/** PAC-side decoder of encodeHostGroups(): L(suffix, encoded, action, table). ES5, one pass, no regex. */
const DECODER =
  'function L(x,s,a,t){for(var i=0,n=s.length,p="",j,c,h;i<n;i=j){for(j=i+1;j<n;j++){c=s.charCodeAt(j);if(c>64&&c<91)break}' +
  'h=p.slice(0,s.charCodeAt(i)-65)+s.slice(i+1,j);t[h+x]=a;p=h}}';

/** RFC 1918 + loopback + link-local IPv4 literals (a host name like "10.example.com" does not match). */
export const PRIVATE_IP =
  '/^(?:(?:10|127)(?:\\.\\d{1,3}){3}|(?:192\\.168|169\\.254|172\\.(?:1[6-9]|2\\d|3[01]))(?:\\.\\d{1,3}){2})$/';

/** compile(): NormalizedConfig -> PAC text. Pure and deterministic. */
export function compile(n: NormalizedConfig): CompileResult {
  const fallback: Action =
    n.mode === 'proxy' && n.chain ? 'proxy' : n.mode === 'pac' && n.sources.length ? 'pac' : 'direct';
  const exact = pack(n.exact);
  const wild = pack(n.wild);
  const listRules = n.lists.reduce((sum, l) => sum + l.count, 0);
  const stats = { ...n.stats, exactRules: n.exact.size, wildcardRules: n.wild.size, listRules, bytes: 0 };
  const rulesCompiled = n.exact.size + n.wild.size + listRules;

  if (rulesCompiled === 0 && fallback === 'direct') {
    return { kind: 'direct', text: '', rulesCompiled, stats, warnings: n.warnings };
  }

  const codes = new Set([...exact.keys(), ...wild.keys(), ...n.lists.map((l) => ACTION_CODE[l.action])]);
  const usesProxy = n.overridePac || fallback === 'proxy' || codes.has(ACTION_CODE.proxy);
  const probe = usesProxy && n.probeHost !== ''; // nothing to probe when nothing is routed to the proxy
  const usesPac = fallback === 'pac' || codes.has(ACTION_CODE.pac);

  let out = 'var D="DIRECT"';
  if (usesProxy) out += `,P=${JSON.stringify(n.chain)}`;
  out += ';';

  if (usesPac) {
    out += 'var S=[];';
    n.sources.forEach((s, i) => {
      // Each source lives in its own function scope: its globals / FindProxyForURL cannot clash with ours or with each other.
      out += `function X${i}(){${s.text}\n;return typeof FindProxyForURL=="function"?FindProxyForURL:null}`;
      out += `try{var f${i}=X${i}();f${i}&&S.push(f${i})}catch(e){}`;
    });
    out +=
      'function Q(u,h){for(var i=0,r;i<S.length;i++){try{r=S[i](u,h)}catch(e){continue}if(r&&r!==D)return ' +
      (n.overridePac ? 'P' : 'r') +
      '}return D}';
  }

  const hasExact = exact.size > 0;
  const hasWild = wild.size > 0;
  // Lists get their own tables (F exact, G wildcard) consulted after the user's (E, W): user rules always win.
  const listExact = n.lists.some((l) => l.exact.length > 0);
  const listWild = n.lists.some((l) => l.wild.length > 0);
  const tables: [name: string, used: boolean][] = [
    ['E', hasExact],
    ['W', hasWild],
    ['F', listExact],
    ['G', listWild],
  ];
  if (tables.some(([, used]) => used)) {
    out += DECODER;
    for (const [name, used] of tables) if (used) out += `var ${name}=Object.create(null);`;
    for (const [table, packed] of [
      ['E', exact],
      ['W', wild],
    ] as const) {
      for (const code of [1, 2, 3]) {
        const list = packed.get(code);
        if (!list) continue;
        // Hosts are [a-z0-9._-] only (normalizePattern), so the literal needs no escaping.
        for (const [suffix, enc] of encodeHostGroups(list))
          out += `L("${suffix}","${enc}",${code},${table});`;
      }
    }
    for (const l of n.lists) {
      const code = ACTION_CODE[l.action];
      for (const [suffix, enc] of l.exact) out += `L("${suffix}","${enc}",${code},F);`;
      for (const [suffix, enc] of l.wild) out += `L("${suffix}","${enc}",${code},G);`;
    }
  }

  const ret = (code: number, tail = ''): string =>
    (code === 1 ? 'return D' : code === 2 ? 'return P' : 'return Q(u,h)') + tail;
  out += 'function FindProxyForURL(u,h){';
  if (probe) out += `if(h===${JSON.stringify(n.probeHost)})return P;`;
  if (tables.some(([, used]) => used)) {
    // Lookup order: exact user rule, user wildcard (most specific first), exact list entry, list wildcard.
    const walk = (t: string) =>
      `if(!a){s=h;for(;;){a=${t}[s];if(a||(i=s.indexOf("."))<0)break;s=s.slice(i+1)}}`;
    out += 'if(h.charCodeAt(h.length-1)===46)h=h.slice(0,-1);var a,s,i;';
    if (hasExact) out += 'a=E[h];';
    if (hasWild) out += walk('W');
    if (listExact) out += 'if(!a)a=F[h];';
    if (listWild) out += walk('G');
    for (const code of [1, 2, 3]) if (codes.has(code)) out += `if(a===${code})${ret(code)};`;
  }
  // Local names and private IPv4 addresses (Throne's "ip_is_private: direct") never go through the proxy.
  if (fallback !== 'direct' && n.bypassLocal) out += `if(h.indexOf(".")<0||${PRIVATE_IP}.test(h))return D;`;
  out += `${ret(ACTION_CODE[fallback])}}`;

  stats.bytes = out.length;
  return { kind: 'pac', text: out, rulesCompiled, stats, warnings: n.warnings };
}

export const compilePac = (cfg: PacConfig): CompileResult => compile(normalize(cfg));
