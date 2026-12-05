import { describe, expect, it } from 'vitest';
import {
  FAILOVER_ALARM,
  FailoverController,
  GRACE_MS,
  isProxyDown,
  PROBATION_MS,
} from '../src/background/failover.ts';
import { makeEnv, proxyServer, rule } from './helpers/env.ts';
import { loadPac, resolveHost } from './helpers/pac-runner.ts';

const DOWN = 'net::ERR_PROXY_CONNECTION_FAILED';
const PROXY = 'SOCKS5 127.0.0.1:1080';

async function setup(opts: { failoverDirect?: boolean } = {}) {
  let clock = 1_000_000;
  const env = makeEnv(() => clock);
  await env.repos.settings.update({
    enabled: true,
    mode: 'direct',
    failoverDirect: opts.failoverDirect ?? true,
  });
  await env.repos.proxies.save([proxyServer('p1', '127.0.0.1', 1080)]);
  await env.repos.rules.putMany([rule('*.blocked.example', 'proxy')]);
  await env.repos.revision.bump();
  await env.engine.sync();

  const timers: { fn: () => void; at: number }[] = [];
  const alarms = new Map<string, number>();
  let syncs = 0;
  /** What the probe finds: like Chrome, a down proxy reports ERR_PROXY_CONNECTION_FAILED for it. */
  const proxy = { state: 'down' as 'down' | 'up' | 'hangs', probes: 0 };
  const fo: FailoverController = new FailoverController({
    probe: async () => {
      proxy.probes++;
      if (proxy.state === 'down') void fo.onProxyError(DOWN);
      return proxy.state !== 'hangs';
    },
    repos: env.repos,
    sync: async () => {
      syncs++;
      await env.engine.sync({ force: true });
    },
    alarms: {
      create: (name, info) => void alarms.set(name, info.when),
      clear: (name) => void alarms.delete(name),
    },
    now: () => clock,
    setTimer: (fn, ms) => timers.push({ fn, at: clock + ms }),
    onBlink: () => env.engine.clearRuntimeErrors(isProxyDown),
  });
  const advance = async (ms: number) => {
    clock += ms;
    for (const t of timers.splice(0).filter((x) => x.at <= clock)) t.fn();
    await fo.settled();
  };
  const chain = () => resolveHost(loadPac(env.proxy.pac()), 'www.blocked.example');
  return {
    env,
    fo,
    proxy,
    timers,
    alarms,
    advance,
    chain,
    syncs: () => syncs,
    now: () => clock,
  };
}

describe('isProxyDown', () => {
  it('only "could not reach the proxy" counts', () => {
    expect(isProxyDown(DOWN)).toBe(true);
    expect(isProxyDown('net::ERR_PAC_SCRIPT_FAILED')).toBe(false); // our own PAC
    expect(isProxyDown('net::ERR_TUNNEL_CONNECTION_FAILED')).toBe(false); // proxy up, target not
    expect(isProxyDown('net::ERR_SOCKS_CONNECTION_FAILED')).toBe(false);
  });
});

describe('FailoverController', () => {
  it('normal chain has no DIRECT; a blink shorter than the grace period never adds it', async () => {
    const t = await setup();
    expect(t.chain()).toBe(PROXY);
    await t.fo.onProxyError(DOWN);
    await t.fo.onProxyError(DOWN); // the rest of the burst
    expect(t.timers).toHaveLength(1); // one grace timer per incident
    expect(t.syncs()).toBe(0);
    expect(t.chain()).toBe(PROXY); // nothing went DIRECT, so Chrome has nothing to "remember"
  });

  it('blink: the proxy answers the probe at the end of the grace period, so DIRECT is never added', async () => {
    const t = await setup();
    await t.env.engine.recordRuntimeError(DOWN); // what the worker's own onProxyError handler stores for the popup
    await t.env.engine.recordRuntimeError('net::ERR_PAC_SCRIPT_FAILED'); // replaced: only the latest is kept
    await t.env.engine.recordRuntimeError(DOWN);
    await t.fo.onProxyError(DOWN);
    t.proxy.state = 'up'; // the client finished restarting
    await t.advance(GRACE_MS);
    expect(t.proxy.probes).toBe(1);
    expect(t.syncs()).toBe(0);
    expect((await t.env.repos.failover.get()).since).toBe(0);
    expect(t.chain()).toBe(PROXY);
    expect((await t.env.repos.state.get()).errors).toEqual([]); // the popup no longer shows "proxy error"
    // a second server switch right after is just another blink
    t.proxy.state = 'down';
    await t.fo.onProxyError(DOWN);
    expect(t.timers).toHaveLength(1);
  });

  it('a probe that does not finish in time counts as down', async () => {
    const t = await setup();
    await t.fo.onProxyError(DOWN);
    t.proxy.state = 'hangs';
    await t.advance(GRACE_MS);
    expect(t.chain()).toBe(`${PROXY}; DIRECT`);
  });

  it('proxy still down after the grace period: DIRECT is added, with a retry alarm', async () => {
    const t = await setup();
    await t.fo.onProxyError(DOWN);
    await t.advance(GRACE_MS);
    expect(t.proxy.probes).toBe(1);
    const rec = await t.env.repos.failover.get();
    expect(rec.since).toBe(t.now());
    expect(rec.retryAt).toBe(t.now() + 30_000);
    expect(t.alarms.get(FAILOVER_ALARM)).toBe(rec.retryAt);
    expect(t.chain()).toBe(`${PROXY}; DIRECT`);
    expect((await t.env.repos.state.get()).fallbackUntil).toBe(rec.retryAt);
    await t.fo.onProxyError(DOWN); // further errors while falling back change nothing
    expect(t.timers).toHaveLength(0);
  });

  it('retry alarm removes DIRECT; if the proxy is back nothing else happens', async () => {
    const t = await setup();
    await t.fo.onProxyError(DOWN);
    await t.advance(GRACE_MS);
    await t.advance(30_000);
    await t.fo.onAlarm();
    expect(t.chain()).toBe(PROXY);
    const rec = await t.env.repos.failover.get();
    expect(rec).toMatchObject({ since: 0, returnedAt: t.now() });
    expect((await t.env.repos.state.get()).fallbackUntil).toBe(0);
  });

  it('still down right after returning: back to DIRECT at once, and the next retry waits longer', async () => {
    const t = await setup();
    await t.fo.onProxyError(DOWN);
    await t.advance(GRACE_MS);
    const waits: number[] = [];
    for (let i = 0; i < 6; i++) {
      await t.fo.onAlarm();
      await t.advance(500);
      await t.fo.onProxyError(DOWN); // within probation: no grace timer
      expect(t.timers).toHaveLength(0);
      expect(t.chain()).toBe(`${PROXY}; DIRECT`);
      const rec = await t.env.repos.failover.get();
      waits.push(rec.retryAt - rec.since);
    }
    expect(waits).toEqual([60_000, 120_000, 300_000, 300_000, 300_000, 300_000]);
  });

  it('a new incident long after a successful return starts from the shortest retry again', async () => {
    const t = await setup();
    await t.fo.onProxyError(DOWN);
    await t.advance(GRACE_MS);
    await t.fo.onAlarm();
    await t.fo.onProxyError(DOWN);
    expect((await t.env.repos.failover.get()).step).toBe(1);
    await t.fo.onAlarm();
    await t.advance(PROBATION_MS + 1);
    await t.fo.onProxyError(DOWN);
    expect(t.timers).toHaveLength(1); // grace again, not immediate
    await t.advance(GRACE_MS);
    const rec = await t.env.repos.failover.get();
    expect(rec.retryAt - rec.since).toBe(30_000);
  });

  it('failover off (or the extension off) ignores proxy errors entirely', async () => {
    const t = await setup({ failoverDirect: false });
    await t.fo.onProxyError(DOWN);
    expect(t.timers).toHaveLength(0);

    const u = await setup();
    await u.fo.onProxyError(DOWN);
    await u.env.repos.settings.update({ failoverDirect: false }); // turned off during the grace period
    await u.advance(GRACE_MS);
    expect((await u.env.repos.failover.get()).since).toBe(0);
    expect(u.syncs()).toBe(0);
  });

  it('browser start clears a leftover fallback and asks for a rebuild', async () => {
    const t = await setup();
    await t.fo.onProxyError(DOWN);
    await t.advance(GRACE_MS);
    expect(await t.fo.reset()).toBe(true);
    expect(t.alarms.has(FAILOVER_ALARM)).toBe(false);
    expect((await t.env.repos.failover.get()).since).toBe(0);
    expect(await t.fo.reset()).toBe(false); // nothing to do the second time
  });
});
