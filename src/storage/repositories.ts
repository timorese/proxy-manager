import type { ListData } from '../lists/build.ts';
import type {
  FailoverRecord,
  ListId,
  ListMeta,
  PacSource,
  ProxyServer,
  Rule,
  RuntimeState,
  Settings,
} from '../types/index.ts';

/**
 * Repository interfaces. UI, service worker and tests depend on these only; no consumer touches
 * IndexedDB / chrome.storage directly. Every bulk method is ONE transaction / ONE write.
 */
export interface RuleRepository {
  getAll(): Promise<Rule[]>;
  count(): Promise<number>;
  /** Reads only the buckets that can contain `patterns` (O(patterns), not O(rules)). Missing patterns are omitted. */
  getMany(patterns: readonly string[]): Promise<Rule[]>;
  /** Insert or overwrite by `pattern`. */
  putMany(rules: readonly Rule[]): Promise<void>;
  deleteMany(patterns: readonly string[]): Promise<void>;
  clear(): Promise<void>;
}

export interface PacRepository {
  /** Metadata only: never loads script bodies. */
  list(): Promise<PacSource[]>;
  get(id: string): Promise<PacSource | undefined>;
  /** Writes metadata, and the body too when `body` is given. Toggling `enabled` passes no body. */
  put(source: PacSource, body?: string): Promise<void>;
  delete(id: string): Promise<void>;
  getBody(id: string): Promise<string | undefined>;
  getBodies(ids: readonly string[]): Promise<Map<string, string>>;
}

export interface ProxyRepository {
  list(): Promise<ProxyServer[]>;
  save(proxies: readonly ProxyServer[]): Promise<void>;
}

export interface SettingsRepository {
  get(): Promise<Settings>;
  update(patch: Partial<Settings>): Promise<Settings>;
}

/**
 * The revision is the only signal the service worker listens to. Any change to rules, proxies,
 * PAC sources or settings ends with `bump()`; the worker compares it with `RuntimeState.appliedRev`.
 */
export interface RevisionStore {
  get(): Promise<string>;
  bump(): Promise<string>;
}

export interface StateRepository {
  get(): Promise<RuntimeState>;
  set(state: RuntimeState): Promise<void>;
}

/** DIRECT-failover state; written only by the failover controller in the worker. */
export interface FailoverStore {
  get(): Promise<FailoverRecord>;
  set(record: FailoverRecord): Promise<void>;
}

/** Ready-made lists, reduced and encoded (IndexedDB: up to ~6 MB each). */
export interface ListRepository {
  /** Cheap presence check (no data read). */
  has(id: ListId): Promise<boolean>;
  getMany(ids: readonly ListId[]): Promise<Map<ListId, ListData>>;
  put(data: ListData): Promise<void>;
  delete(ids: readonly ListId[]): Promise<void>;
}

/** Download metadata of the lists (chrome.storage, so the popup gets it with its first read). */
export interface ListMetaStore {
  getAll(): Promise<Partial<Record<ListId, ListMeta>>>;
  get(id: ListId): Promise<ListMeta>;
  set(id: ListId, meta: ListMeta): Promise<void>;
}

export interface Repositories {
  rules: RuleRepository;
  pacs: PacRepository;
  proxies: ProxyRepository;
  settings: SettingsRepository;
  revision: RevisionStore;
  state: StateRepository;
  failover: FailoverStore;
  lists: ListRepository;
  listMeta: ListMetaStore;
}
