import type { Repositories } from '../storage/index.ts';
import { EMPTY_FAILOVER, type FailoverRecord } from '../types/index.ts';

/**
 * Managed DIRECT failover.
 *
 * Why not just `PROXY x; DIRECT`: when a request succeeds DIRECT while x is down, Chrome marks x "bad" for
 * about 5 minutes and keeps routing DIRECT even after x is back. A local proxy client (Throne, v2rayN, ...)
 * restarts its core on every server switch, so the proxy blinks for a second and Chrome then ignores it for
 * minutes. Setting the same config again does not help (Chrome sees no change); only a different value
 * resets that memory. Verified in Chromium, see docs/ARCHITECTURE.md "DIRECT failover".
 *
 * So the installed chain normally has no DIRECT: a blink costs at most the requests made during it, Chrome
 * retries the proxy on the next request, and every failure reaches us as `proxy.onProxyError`.
 *
 *   normal ──proxy error──▶ wait GRACE_MS ──▶ probe ──proxy answers──▶ normal (it was a blink)
 *     ▲                                         │ still down
 *     │                                         ▼
 *     │                          falling back (`; DIRECT` added, alarm at retryAt)
 *     │                                         │ alarm
 *     └───────── no error within PROBATION_MS ◀─ returned (`; DIRECT` removed again)
 *                 error within PROBATION_MS ──▶ falling back at once, next (longer) retry step
 *
 * The probe is one request from the worker to PROBE_HOST, which the PAC always sends to the proxy chain
 * (no DIRECT in normal mode): if the proxy is down Chrome reports ERR_PROXY_CONNECTION_FAILED for it; if it is
 * up the proxy answers (for a `.invalid` name: with an error, which is fine). Never falling back after a mere
 * blink matters: while DIRECT is in the chain, the next server switch would make Chrome stick again.
 *
 * Every transition installs a different PAC text, which is exactly what resets Chrome's bad-proxy memory.
 */
export const GRACE_MS = 3_000;
export const PROBATION_MS = 15_000;
export const RETRY_STEPS_MS: readonly number[] = [30_000, 60_000, 120_000, 300_000];
const MAX_RETRY_MS = 300_000;
export const FAILOVER_ALARM = 'failover-retry';
/** Routed by the PAC to the proxy chain only. `.invalid` never resolves anywhere (RFC 2606). */
export const PROBE_HOST = 'probe.pac-proxy-manager.invalid';
export const PROBE_TIMEOUT_MS = 5_000;

/**
 * Worker-side probe: one request through the proxy chain. Resolves false if it did not finish in time
 * (a proxy that cannot answer within PROBE_TIMEOUT_MS is unusable for browsing too); otherwise true once
 * Chrome has had the chance to report a proxy error for it.
 */
export async function probeProxy(fetchFn: typeof fetch = fetch): Promise<boolean> {
  let finished = true;
  try {
    await fetchFn(`http://${PROBE_HOST}/`, {
      cache: 'no-store',
      signal: AbortSignal.timeout(PROBE_TIMEOUT_MS),
    });
  } catch (e) {
    finished = !(e instanceof DOMException && e.name === 'TimeoutError');
  }
  await new Promise((r) => setTimeout(r, 300)); // onProxyError is dispatched separately from the fetch result
  return finished;
}

/** Only "could not reach the proxy". Tunnel/SOCKS replies mean the proxy is up and the target is not; PAC errors are ours. */
export const isProxyDown = (error: string): boolean => error.includes('ERR_PROXY_CONNECTION_FAILED');

export interface FailoverAlarms {
  create(name: string, info: { when: number }): Promise<void> | void;
  clear(name: string): Promise<boolean> | Promise<void> | void;
}

export interface FailoverDeps {
  repos: Pick<Repositories, 'settings' | 'failover'>;
  /** Rebuilds and installs the PAC; must read the failover record afresh. */
  sync: () => Promise<unknown>;
  /** See probeProxy(). Its proxy error, if any, must arrive through onProxyError() before it resolves. */
  probe: () => Promise<boolean>;
  /** The probe found the proxy answering after a blink: forget the "could not connect" error shown in the popup. */
  onBlink?: () => Promise<void>;
  alarms: FailoverAlarms;
  now?: () => number;
  setTimer?: (fn: () => void, ms: number) => unknown;
}

export class FailoverController {
  private readonly deps: FailoverDeps;
  private readonly now: () => number;
  private readonly setTimer: (fn: () => void, ms: number) => unknown;
  /** Grace timer of the current incident. The worker is alive for 30 s after an event, GRACE_MS is far below. */
  private pending: unknown;
  /** Serialises transitions: errors arrive in bursts (every subresource of a page). */
  private chain: Promise<void> = Promise.resolve();
  /** Time of the latest "proxy unreachable" report; updated synchronously, before anything is queued. */
  private lastDownAt = 0;

  constructor(deps: FailoverDeps) {
    this.deps = deps;
    this.now = deps.now ?? Date.now;
    this.setTimer = deps.setTimer ?? ((fn, ms) => setTimeout(fn, ms));
  }

  private run(task: () => Promise<void>): Promise<void> {
    this.chain = this.chain.then(task, task);
    return this.chain;
  }

  /** Resolves once no transition is queued or running (tests; the worker never needs to wait). */
  async settled(): Promise<void> {
    let seen: Promise<void>;
    do {
      seen = this.chain;
      await seen.catch(() => undefined);
    } while (seen !== this.chain);
  }

  /** chrome.proxy.onProxyError. Cheap when nothing changes: one or two storage reads. */
  onProxyError(error: string): Promise<void> {
    if (!isProxyDown(error)) return Promise.resolve();
    this.lastDownAt = this.now();
    return this.run(async () => {
      const { settings: settingsRepo, failover } = this.deps.repos;
      const settings = await settingsRepo.get();
      if (!settings.enabled || !settings.failoverDirect) return;
      const rec = await failover.get();
      if (rec.since > 0) return; // already DIRECT
      if (rec.returnedAt > 0 && this.now() - rec.returnedAt < PROBATION_MS) {
        // We just removed DIRECT to test the proxy and it is still down: no grace, wait longer next time.
        await this.enter(rec, rec.step + 1);
        return;
      }
      if (this.pending !== undefined) return;
      this.pending = this.setTimer(() => {
        void this.run(async () => {
          try {
            const s = await settingsRepo.get();
            const r = await failover.get();
            if (!s.enabled || !s.failoverDirect || r.since > 0) return;
            const t0 = this.now();
            const finished = await this.deps.probe();
            if (finished && this.lastDownAt < t0) {
              await this.deps.onBlink?.(); // the proxy answered: it was a blink, stay as we are
              return;
            }
            await this.enter(await failover.get(), 0);
          } finally {
            this.pending = undefined; // only now: errors caused by the probe itself must not start a new incident
          }
        });
      }, GRACE_MS);
    });
  }

  private async enter(prev: FailoverRecord, step: number): Promise<void> {
    const now = this.now();
    const i = Math.min(step, RETRY_STEPS_MS.length - 1);
    const delay = RETRY_STEPS_MS[i] ?? MAX_RETRY_MS;
    const rec: FailoverRecord = { ...prev, since: now, step: i, retryAt: now + delay };
    await this.deps.repos.failover.set(rec);
    await this.deps.alarms.create(FAILOVER_ALARM, { when: rec.retryAt });
    await this.deps.sync();
  }

  /** FAILOVER_ALARM: remove `; DIRECT` and see whether the proxy answers again. */
  onAlarm(): Promise<void> {
    return this.run(async () => {
      const rec = await this.deps.repos.failover.get();
      if (rec.since === 0) return;
      await this.deps.repos.failover.set({ ...rec, since: 0, retryAt: 0, returnedAt: this.now() });
      await this.deps.sync();
    });
  }

  /**
   * Browser start: Chrome restores the last PAC from its preferences, possibly one with `; DIRECT`.
   * Start clean; if the proxy is still down the first request tells us. Returns true when a rebuild is needed.
   */
  reset(): Promise<boolean> {
    let changed = false;
    return this.run(async () => {
      const rec = await this.deps.repos.failover.get();
      await this.deps.alarms.clear(FAILOVER_ALARM);
      if (rec.since === 0 && rec.returnedAt === 0) return;
      changed = rec.since > 0;
      await this.deps.repos.failover.set(EMPTY_FAILOVER);
    }).then(() => changed);
  }
}
