import { buildList } from '../lists/build.ts';
import { LIST_REFRESH_MINUTES, LISTS, type ListId, profileById } from '../lists/catalog.ts';
import { parseSrs } from '../lists/srs.ts';
import { hashBytes } from '../shared/hash.ts';
import type { RefreshResult } from '../shared/messages.ts';
import type { Repositories } from '../storage/index.ts';
import type { ListMeta } from '../types/index.ts';
import { describeNetworkError, type RefreshOutcome } from './updater.ts';

export const LIST_ALARM = 'lists-refresh';
/** antizapret.srs is ~7 MB today. */
export const MAX_LIST_BYTES = 48 * 1024 * 1024;
export const LIST_TIMEOUT_MS = 90_000;
/** A failed download is retried this long after the attempt (the alarm runs hourly), not after LIST_REFRESH_MINUTES. */
export const LIST_RETRY_MINUTES = 30;

export interface ListUpdaterDeps {
  repos: Repositories;
  fetch?: typeof fetch;
  now?: () => number;
  timeoutMs?: number;
}

const inFlight = new Map<ListId, Promise<RefreshOutcome>>();

/**
 * Downloads one list. Invariants (same as PAC sources):
 *  - the stored list is only replaced by one that parsed and is not empty;
 *  - a failure only touches metadata (`error`, `lastAttemptAt`), the last good copy keeps working;
 *  - 304 / identical file never causes a rebuild.
 */
export function refreshList(id: ListId, deps: ListUpdaterDeps): Promise<RefreshOutcome> {
  const running = inFlight.get(id);
  if (running) return running;
  const p = doRefresh(id, deps).finally(() => inFlight.delete(id));
  inFlight.set(id, p);
  return p;
}

async function doRefresh(id: ListId, deps: ListUpdaterDeps): Promise<RefreshOutcome> {
  const { repos } = deps;
  const t = (deps.now ?? Date.now)();
  const doFetch = deps.fetch ?? fetch;
  const meta = await repos.listMeta.get(id);
  const have = meta.hash !== '' && (await repos.lists.has(id));
  const fail = async (error: string): Promise<RefreshOutcome> => {
    await repos.listMeta.set(id, { ...(await repos.listMeta.get(id)), lastAttemptAt: t, error });
    return 'failed';
  };

  const headers: Record<string, string> = {};
  if (have && meta.etag) headers['If-None-Match'] = meta.etag;
  if (have && meta.lastModified) headers['If-Modified-Since'] = meta.lastModified;
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), deps.timeoutMs ?? LIST_TIMEOUT_MS);
  let res: Response;
  let raw: Uint8Array<ArrayBuffer>;
  try {
    res = await doFetch(LISTS[id].url, {
      headers,
      signal: ctl.signal,
      credentials: 'omit',
      cache: 'no-cache',
      redirect: 'follow',
    });
    if (res.status === 304) {
      await repos.listMeta.set(id, { ...meta, lastAttemptAt: t, lastSuccessAt: t, error: '' });
      return 'not-modified';
    }
    if (!res.ok) return await fail(`HTTP ${res.status}${res.status === 404 ? ' (file not found)' : ''}`);
    if (Number(res.headers.get('content-length') ?? 0) > MAX_LIST_BYTES) return await fail('file too large');
    raw = new Uint8Array(await res.arrayBuffer());
  } catch (e) {
    return await fail(ctl.signal.aborted ? 'timeout' : describeNetworkError(e));
  } finally {
    clearTimeout(timer);
  }
  if (raw.length > MAX_LIST_BYTES) return await fail('file too large');

  const hash = await hashBytes(raw);
  const next: ListMeta = {
    ...meta,
    lastAttemptAt: t,
    lastSuccessAt: t,
    etag: res.headers.get('etag') ?? '',
    lastModified: res.headers.get('last-modified') ?? '',
    hash,
    bytes: raw.length,
    error: '',
  };
  if (have && hash === meta.hash) {
    await repos.listMeta.set(id, next); // same file: metadata only
    return 'not-modified';
  }
  let built: ReturnType<typeof buildList>;
  try {
    built = buildList(id, await parseSrs(raw));
  } catch (e) {
    return await fail(`invalid rule set: ${e instanceof Error ? e.message : String(e)}`);
  }
  if (built.data.count === 0) return await fail('the list has no domains');
  await repos.lists.put(built.data);
  await repos.listMeta.set(id, { ...next, count: built.data.count, ipRanges: built.stats.ipRanges });
  return 'updated';
}

export const isListDue = (m: ListMeta, have: boolean, now: number): boolean =>
  !have ||
  (m.error !== ''
    ? now - m.lastAttemptAt >= LIST_RETRY_MINUTES * 60_000 - 5_000
    : now - m.lastSuccessAt >= LIST_REFRESH_MINUTES * 60_000 - 5_000);

/**
 * Brings the active profile's lists up to date: all of them (`force`, the popup's "Update" button / choosing a
 * profile) or only the due ones (alarm). One at a time: antizapret alone needs ~300 MB while it is parsed.
 * Lists no profile uses any more are deleted. Bumps the revision once, only if a list changed.
 */
export async function refreshLists(
  deps: ListUpdaterDeps,
  opts: { force?: boolean } = {},
): Promise<RefreshResult> {
  const { repos } = deps;
  const now = (deps.now ?? Date.now)();
  const profile = profileById((await repos.settings.get()).profile);
  const active = profile?.lists ?? [];
  const unused = (Object.keys(LISTS) as ListId[]).filter((id) => !active.includes(id));
  const metas = await repos.listMeta.getAll();
  const stale = unused.filter((id) => metas[id]);
  if (stale.length) {
    await repos.lists.delete(stale);
    for (const id of stale) await repos.listMeta.set(id, { ...metas[id]!, hash: '', count: 0 });
  }
  const out: RefreshResult = { updated: 0, notModified: 0, failed: 0 };
  for (const id of active) {
    const meta = await repos.listMeta.get(id);
    if (!opts.force && !isListDue(meta, meta.hash !== '' && (await repos.lists.has(id)), now)) continue;
    const r = await refreshList(id, deps);
    if (r === 'updated') out.updated++;
    else if (r === 'not-modified') out.notModified++;
    else if (r === 'failed') out.failed++;
  }
  if (out.updated > 0) await repos.revision.bump();
  return out;
}

export interface ListAlarmsApi {
  get(name: string): Promise<{ periodInMinutes?: number } | undefined>;
  create(name: string, info: { periodInMinutes: number; delayInMinutes?: number }): Promise<void>;
  clear(name: string): Promise<boolean>;
}

/** Hourly check while a profile is active (each list is only downloaded when due); no alarm otherwise. */
export async function ensureListAlarm(alarms: ListAlarmsApi, profileActive: boolean): Promise<void> {
  const existing = await alarms.get(LIST_ALARM);
  if (!profileActive) {
    if (existing) await alarms.clear(LIST_ALARM);
    return;
  }
  if (existing?.periodInMinutes !== 60)
    await alarms.create(LIST_ALARM, { periodInMinutes: 60, delayInMinutes: 60 });
}
