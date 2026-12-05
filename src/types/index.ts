/** Shared domain model. Pure data, no behaviour, no chrome.* references. */

export type Action = 'direct' | 'proxy' | 'pac';
export type Mode = 'direct' | 'proxy' | 'pac';
export type ProxyScheme = 'http' | 'https' | 'socks4' | 'socks5';
export type Theme = 'auto' | 'light' | 'dark';
export type Language = 'auto' | 'en' | 'ru';
/** Ready-made list profile (src/lists/catalog.ts), like Throne's route profiles. 'none' = only the user's rules. */
export type ProfileId =
  | 'none'
  | 'bypass-russia'
  | 'proxy-russia-blocked'
  | 'proxy-antizapret'
  | 'proxy-refilter';
export type ListId =
  | 'geosite-ru'
  | 'geosite-category-ru'
  | 'geosite-ru-available-only-inside'
  | 'geosite-ru-blocked'
  | 'antizapret'
  | 'refilter-domains';

/** `pattern` is already normalised: lowercase ASCII, no trailing dot, optional `*.` prefix. It is the primary key. */
export interface Rule {
  pattern: string;
  action: Action;
  enabled: boolean;
}

export interface ProxyServer {
  id: string;
  scheme: ProxyScheme;
  host: string;
  port: number;
  enabled: boolean;
}

export interface FetchMeta {
  lastAttemptAt: number;
  lastSuccessAt: number;
  etag: string;
  lastModified: string;
  /** Hash of the stored body. */
  hash: string;
  bytes: number;
  /** Empty string when the last attempt succeeded. */
  error: string;
}

export interface PacSource {
  id: string;
  name: string;
  kind: 'url' | 'inline';
  url: string;
  enabled: boolean;
  /** 0 = manual refresh only. */
  refreshMinutes: number;
  fetch: FetchMeta;
}

export interface Settings {
  /** Master switch. When false the extension releases proxy control (`proxy.settings.clear`). */
  enabled: boolean;
  /** What happens to hosts that match no rule. */
  mode: Mode;
  /**
   * Go DIRECT while every proxy is unreachable. Managed by the worker (src/background/failover.ts), not by Chrome:
   * `; DIRECT` is appended only while the proxy is actually down and removed again when it comes back.
   */
  failoverDirect: boolean;
  /** Plain host names (no dots, e.g. `intranet`) bypass the proxy when no rule matched. */
  bypassLocal: boolean;
  /** When a PAC source answers with a proxy, answer with the user's own proxy chain instead (legacy "override PAC"). */
  overridePac: boolean;
  /** Ready-made lists in use. Their sites take the profile's action unless a user rule says otherwise. */
  profile: ProfileId;
  theme: Theme;
  language: Language;
}

export const DEFAULT_SETTINGS: Settings = {
  enabled: false,
  mode: 'direct',
  failoverDirect: true,
  bypassLocal: true,
  overridePac: false,
  profile: 'none',
  theme: 'auto',
  language: 'auto',
};

export type ErrorCode =
  | 'pac_fetch_failed'
  | 'pac_compile_failed'
  | 'proxy_rejected'
  | 'invalid_proxy'
  | 'invalid_rule'
  | 'controlled_by_other'
  | 'proxy_runtime_error'
  | 'list_failed';

export interface AppError {
  code: ErrorCode;
  message: string;
  at: number;
}

/** Runtime state written only by the service worker. Survives worker restarts. */
export interface RuntimeState {
  /** Revision of the configuration that produced `appliedHash`. */
  appliedRev: string;
  appliedHash: string;
  appliedAt: number;
  appliedKind: 'clear' | 'direct' | 'pac';
  pacBytes: number;
  rulesCompiled: number;
  rulesTotal: number;
  /** Entries of the active profile's lists in the applied PAC (0 when the lists change nothing). */
  listRules: number;
  proxiesCount: number;
  errors: AppError[];
  /** Display only: when the applied PAC goes DIRECT because the proxy is down, the time of the next retry; else 0. */
  fallbackUntil: number;
}

export const EMPTY_STATE: RuntimeState = {
  appliedRev: '',
  appliedHash: '',
  appliedAt: 0,
  appliedKind: 'clear',
  pacBytes: 0,
  rulesCompiled: 0,
  rulesTotal: 0,
  listRules: 0,
  proxiesCount: 0,
  errors: [],
  fallbackUntil: 0,
};

/**
 * DIRECT-failover state, written only by the failover controller (its own storage key, so a sync that is
 * already running can never overwrite it). `since === 0` means normal operation: chains have no `; DIRECT`.
 */
export interface FailoverRecord {
  /** When the proxy was declared down and `; DIRECT` was added. 0 = normal. */
  since: number;
  /** Index into the retry schedule; grows while returning keeps failing. */
  step: number;
  /** When the worker removes `; DIRECT` again to test the proxy. */
  retryAt: number;
  /** Last time the worker removed `; DIRECT`. An error soon after means the proxy is still down. */
  returnedAt: number;
}

/** Download state of one ready-made list (chrome.storage, small). The list itself lives in IndexedDB. */
export interface ListMeta {
  lastAttemptAt: number;
  lastSuccessAt: number;
  etag: string;
  lastModified: string;
  /** Hash of the downloaded file. */
  hash: string;
  /** Size of the downloaded file. */
  bytes: number;
  /** Host entries after reduction. */
  count: number;
  /** IP ranges in the file (not usable in a PAC). */
  ipRanges: number;
  /** Empty when the last attempt succeeded. */
  error: string;
}

export const EMPTY_LIST_META: ListMeta = {
  lastAttemptAt: 0,
  lastSuccessAt: 0,
  etag: '',
  lastModified: '',
  hash: '',
  bytes: 0,
  count: 0,
  ipRanges: 0,
  error: '',
};

export const EMPTY_FAILOVER: FailoverRecord = { since: 0, step: 0, retryAt: 0, returnedAt: 0 };
