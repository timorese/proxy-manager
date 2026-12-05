import { describe, expect, it } from 'vitest';
import { LIST_RETRY_MINUTES, refreshList, refreshLists } from '../src/background/lists.ts';
import { buildList, expandGroups, listMatch } from '../src/lists/build.ts';
import { LISTS, PROFILES } from '../src/lists/catalog.ts';
import { parseSrs } from '../src/lists/srs.ts';
import { compilePac } from '../src/pac/compiler.ts';
import { makeEnv, proxyServer, rule } from './helpers/env.ts';
import { loadPac, resolveHost } from './helpers/pac-runner.ts';
import { type RuleSpec, writeSrs } from './helpers/srs-writer.ts';

const PROXY = 'SOCKS5 127.0.0.1:1080';
const P1 = proxyServer('p1', '127.0.0.1', 1080);

describe('.srs reader', () => {
  it('legacy (v1) lists: domain_suffix comes back as suffix, plain domains as exact', async () => {
    const r = await parseSrs(
      writeSrs([{ suffix: ['t.me', 'youtube.com'], domain: ['only.example.org'] }], 1),
    );
    expect(r.version).toBe(1);
    expect(r.suffix.sort()).toEqual(['t.me', 'youtube.com']);
    // legacy writers store "x" as an exact key next to ".x"; that exact key is redundant and is dropped by buildList
    expect(r.exact.sort()).toEqual(['only.example.org', 't.me', 'youtube.com']);
  });

  it('v2 lists use the "\\n" form; ".x" (subdomains only) is read as a suffix too', async () => {
    const r = await parseSrs(writeSrs([{ suffix: ['ru', '.su', 'vk.cc'], domain: ['ads.vk.ru'] }], 2));
    expect(r.suffix.sort()).toEqual(['ru', 'su', 'vk.cc']);
    expect(r.exact).toEqual(['ads.vk.ru']);
  });

  it('non-ASCII domains are reversed per character, not per byte', async () => {
    const r = await parseSrs(writeSrs([{ domain: ['гдз.su', 'пример.рф'], suffix: ['чек.su'] }]));
    expect(r.exact.sort()).toEqual(['гдз.su', 'пример.рф', 'чек.su'].sort());
    expect(r.suffix).toEqual(['чек.su']);
  });

  it('counts what a PAC cannot use instead of failing on it', async () => {
    const rules: RuleSpec[] = [
      {
        suffix: ['a.com'],
        ip: [
          ['1.1.1.1', '1.1.1.1'],
          ['10.0.0.0', '10.255.255.255'],
        ],
      },
      { keyword: ['casino'] },
      { suffix: ['inside-logical.com'], logical: true },
      { suffix: ['inverted.com'], invert: true },
    ];
    const r = await parseSrs(writeSrs(rules));
    expect(r.suffix).toEqual(['a.com']);
    expect(r.ipRanges).toBe(2);
    expect(r.unsupported).toBe(3); // keyword, logical rule, inverted rule
  });

  it('random round trip: every domain survives', async () => {
    let seed = 7;
    const rnd = () => {
      seed = (seed + 0x6d2b79f5) | 0;
      let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
      t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
    const label = () =>
      Array.from({ length: 1 + Math.floor(rnd() * 8) }, () => 'abcdefghij0-'[Math.floor(rnd() * 11)]).join(
        '',
      );
    const tlds = ['com', 'ru', 'org', 'io'];
    const make = () =>
      `${Array.from({ length: 1 + Math.floor(rnd() * 3) }, label).join('.')}.${tlds[Math.floor(rnd() * 4)]}`;
    const domain = [...new Set(Array.from({ length: 3000 }, make))];
    const suffix = [...new Set(Array.from({ length: 3000 }, make))].filter((d) => !domain.includes(d));
    const r = await parseSrs(writeSrs([{ domain, suffix }], 2));
    expect(r.exact.sort()).toEqual([...domain].sort());
    expect(r.suffix.sort()).toEqual([...suffix].sort());
  });

  it('rejects files that are not rule sets, newer formats and truncated data', async () => {
    await expect(parseSrs(new TextEncoder().encode('<html>rate limited</html>'))).rejects.toThrow(
      /not a sing-box/,
    );
    const good = writeSrs([{ suffix: ['a.com'] }]);
    const future = good.slice();
    future[3] = 9;
    await expect(parseSrs(future)).rejects.toThrow(/version 9/);
    await expect(parseSrs(good.subarray(0, good.length - 6))).rejects.toThrow();
  });
});

describe('buildList', () => {
  it('normalises (IDN -> punycode), drops entries a parent suffix covers, encodes deterministically', async () => {
    const srs = await parseSrs(
      writeSrs([
        {
          suffix: ['youtube.com', 'm.youtube.com', 'пример.рф', 'googlevideo.com'],
          domain: ['www.youtube.com', 'exact.example.org', 'bad..name'],
        },
      ]),
    );
    const { data, stats } = buildList('antizapret', srs);
    expect(expandGroups(data.wild).sort()).toEqual([
      'googlevideo.com',
      'xn--e1afmkfd.xn--p1ai',
      'youtube.com',
    ]);
    expect(expandGroups(data.exact)).toEqual(['exact.example.org']);
    expect(data.count).toBe(4);
    expect(stats.invalid).toBe(1);
    expect(buildList('antizapret', srs).data).toEqual(data);
  });

  it('listMatch answers like the PAC: exact, else the most specific listed parent', async () => {
    const { data } = buildList(
      'antizapret',
      await parseSrs(writeSrs([{ suffix: ['youtube.com', 'ru'], domain: ['only.example.org'] }], 2)),
    );
    expect(listMatch(data, 'www.youtube.com')).toBe('*.youtube.com');
    expect(listMatch(data, 'youtube.com')).toBe('*.youtube.com');
    expect(listMatch(data, 'yandex.ru')).toBe('*.ru');
    expect(listMatch(data, 'only.example.org')).toBe('only.example.org');
    expect(listMatch(data, 'www.only.example.org')).toBeUndefined();
    expect(listMatch(data, 'notyoutube.com')).toBeUndefined();
  });
});

async function layer(spec: RuleSpec, action: 'proxy' | 'direct') {
  const { data } = buildList('antizapret', await parseSrs(writeSrs([spec], 2)));
  return { action, exact: data.exact, wild: data.wild, count: data.count };
}

describe('compiler with lists', () => {
  it('user rules win over the list; the list wins over the default', async () => {
    const list = await layer(
      { suffix: ['youtube.com', 'blocked.example'], domain: ['exact.example'] },
      'proxy',
    );
    const r = compilePac({
      mode: 'direct',
      failoverDirect: false,
      bypassLocal: true,
      proxies: [P1],
      rules: [rule('music.youtube.com', 'direct'), rule('*.mine.example', 'proxy')],
      sources: [],
      lists: [list],
    });
    expect(r.stats.listRules).toBe(3);
    const f = loadPac(r.text);
    expect(resolveHost(f, 'www.youtube.com')).toBe(PROXY);
    expect(resolveHost(f, 'music.youtube.com')).toBe('DIRECT'); // the user's exception
    expect(resolveHost(f, 'exact.example')).toBe(PROXY);
    expect(resolveHost(f, 'sub.exact.example')).toBe('DIRECT');
    expect(resolveHost(f, 'a.mine.example')).toBe(PROXY);
    expect(resolveHost(f, 'example.com')).toBe('DIRECT');
  });

  it('Bypass Russia: default proxy, listed sites, local names and private IPs direct', async () => {
    const list = await layer({ suffix: ['ru', 'su', 'vk.com'] }, 'direct');
    const r = compilePac({
      mode: 'proxy',
      failoverDirect: false,
      bypassLocal: true,
      proxies: [P1],
      rules: [rule('*.kinopoisk.ru', 'proxy')],
      sources: [],
      lists: [list],
    });
    const f = loadPac(r.text);
    expect(resolveHost(f, 'yandex.ru')).toBe('DIRECT');
    expect(resolveHost(f, 'vk.com')).toBe('DIRECT');
    expect(resolveHost(f, 'www.kinopoisk.ru')).toBe(PROXY);
    expect(resolveHost(f, 'youtube.com')).toBe(PROXY);
    expect(resolveHost(f, 'intranet')).toBe('DIRECT');
    for (const ip of ['192.168.1.1', '10.0.0.5', '172.16.0.1', '172.31.255.255', '127.0.0.1', '169.254.1.1'])
      expect(resolveHost(f, ip)).toBe('DIRECT');
    for (const host of ['172.32.0.1', '8.8.8.8', '10.example.com', '192.168.1.1.nip.io'])
      expect(resolveHost(f, host)).toBe(PROXY);
  });

  it('a list that changes nothing (same action as the default) is left out of the PAC', async () => {
    const list = await layer({ suffix: ['ru'] }, 'direct');
    const r = compilePac({
      mode: 'direct',
      failoverDirect: false,
      bypassLocal: true,
      proxies: [P1],
      rules: [],
      sources: [],
      lists: [list],
    });
    expect(r.kind).toBe('direct');
    expect(r.stats.listRules).toBe(0);
  });

  it('without a proxy the proxy list degrades to DIRECT and needs no PAC', async () => {
    const list = await layer({ suffix: ['youtube.com'] }, 'proxy');
    const r = compilePac({
      mode: 'direct',
      failoverDirect: false,
      bypassLocal: true,
      proxies: [],
      rules: [],
      sources: [],
      lists: [list],
    });
    expect(r.kind).toBe('direct');
  });
});

describe('list downloads', () => {
  const T0 = 1_800_000_000_000;
  const FILE = writeSrs([{ suffix: ['youtube.com', 't.me'] }]);
  const FILE2 = writeSrs([{ suffix: ['youtube.com', 't.me', 'x.com'] }]);

  function fakeFetch(answers: (() => Response)[]) {
    const calls: { url: string; headers: Record<string, string> }[] = [];
    const f = (async (url: string, init: RequestInit) => {
      calls.push({ url, headers: (init.headers ?? {}) as Record<string, string> });
      const next = answers.shift();
      if (!next) throw new TypeError('Failed to fetch');
      return next();
    }) as unknown as typeof fetch;
    return { f, calls };
  }
  const ok =
    (body: Uint8Array, etag = '"e1"') =>
    () =>
      new Response(body as Uint8Array<ArrayBuffer>, { status: 200, headers: { etag } });

  async function setup() {
    const env = makeEnv(() => T0);
    await env.repos.settings.update({ enabled: true, profile: 'proxy-refilter', mode: 'direct' });
    await env.repos.proxies.save([P1]);
    await env.repos.revision.bump();
    return env;
  }

  it('downloads the active profile, stores it, bumps the revision; sync puts it in the PAC', async () => {
    const env = await setup();
    await env.engine.sync({ force: true });
    expect((await env.repos.state.get()).errors.map((e) => e.code)).toContain('list_failed'); // not downloaded yet
    const { f, calls } = fakeFetch([ok(FILE)]);
    const rev = await env.repos.revision.get();
    const res = await refreshLists({ repos: env.repos, fetch: f, now: () => T0 }, { force: true });
    expect(res).toMatchObject({ updated: 1, failed: 0 });
    expect(calls[0]?.url).toBe(LISTS['refilter-domains'].url);
    expect(await env.repos.revision.get()).not.toBe(rev);
    expect(await env.repos.listMeta.get('refilter-domains')).toMatchObject({
      count: 2,
      etag: '"e1"',
      lastSuccessAt: T0,
      error: '',
    });
    const r = await env.engine.sync();
    expect(r.state.listRules).toBe(2);
    expect(r.state.errors).toEqual([]);
    expect(resolveHost(loadPac(env.proxy.pac()), 'www.youtube.com')).toBe(PROXY);
  });

  it('conditional request; 304 and an identical file change nothing', async () => {
    const env = await setup();
    await refreshList('refilter-domains', {
      repos: env.repos,
      fetch: fakeFetch([ok(FILE)]).f,
      now: () => T0,
    });
    const rev = await env.repos.revision.get();
    const a = fakeFetch([() => new Response(null, { status: 304 }), ok(FILE, '"other"')]);
    expect(await refreshList('refilter-domains', { repos: env.repos, fetch: a.f, now: () => T0 })).toBe(
      'not-modified',
    );
    expect(a.calls[0]?.headers['If-None-Match']).toBe('"e1"');
    expect(await refreshList('refilter-domains', { repos: env.repos, fetch: a.f, now: () => T0 })).toBe(
      'not-modified',
    );
    expect(await env.repos.revision.get()).toBe(rev);
  });

  it('a failed or broken download keeps the last good list working', async () => {
    const env = await setup();
    await refreshList('refilter-domains', {
      repos: env.repos,
      fetch: fakeFetch([ok(FILE)]).f,
      now: () => T0,
    });
    const bad = fakeFetch([
      () => new Response('rate limited', { status: 429 }),
      ok(new TextEncoder().encode('<html>oops</html>')),
      ok(writeSrs([{ keyword: ['only-keywords'] }])),
    ]);
    const deps = { repos: env.repos, fetch: bad.f, now: () => T0 + 1 };
    expect(await refreshList('refilter-domains', deps)).toBe('failed');
    expect((await env.repos.listMeta.get('refilter-domains')).error).toBe('HTTP 429');
    expect(await refreshList('refilter-domains', deps)).toBe('failed');
    expect((await env.repos.listMeta.get('refilter-domains')).error).toMatch(/not a sing-box/);
    expect(await refreshList('refilter-domains', deps)).toBe('failed');
    expect((await env.repos.listMeta.get('refilter-domains')).error).toMatch(/no domains/);
    expect(await refreshList('refilter-domains', deps)).toBe('failed'); // network error
    const meta = await env.repos.listMeta.get('refilter-domains');
    expect(meta).toMatchObject({ lastSuccessAt: T0, lastAttemptAt: T0 + 1, count: 2 });
    expect((await env.repos.lists.getMany(['refilter-domains'])).get('refilter-domains')?.count).toBe(2);
  });

  it('a changed file replaces the list; due rules: 12 h after success, 30 min after a failure', async () => {
    const env = await setup();
    const deps = (f: typeof fetch, t: number) => ({ repos: env.repos, fetch: f, now: () => t });
    await refreshLists(deps(fakeFetch([ok(FILE)]).f, T0), { force: true });
    const none = fakeFetch([]);
    expect(await refreshLists(deps(none.f, T0 + 60 * 60_000))).toMatchObject({ updated: 0, failed: 0 });
    expect(none.calls).toHaveLength(0);
    const changed = fakeFetch([ok(FILE2, '"e2"')]);
    expect(await refreshLists(deps(changed.f, T0 + 12 * 60 * 60_000))).toMatchObject({ updated: 1 });
    expect((await env.repos.listMeta.get('refilter-domains')).count).toBe(3);

    const t1 = T0 + 13 * 60 * 60_000;
    await refreshLists(deps(fakeFetch([() => new Response('', { status: 500 })]).f, t1), { force: true });
    const soon = fakeFetch([]);
    await refreshLists(deps(soon.f, t1 + 10 * 60_000));
    expect(soon.calls).toHaveLength(0);
    const later = fakeFetch([ok(FILE2, '"e2"')]);
    await refreshLists(deps(later.f, t1 + LIST_RETRY_MINUTES * 60_000));
    expect(later.calls).toHaveLength(1);
  });

  it('switching profile drops the lists no longer used', async () => {
    const env = await setup();
    await refreshLists({ repos: env.repos, fetch: fakeFetch([ok(FILE)]).f, now: () => T0 }, { force: true });
    await env.repos.settings.update({ profile: 'none' });
    await refreshLists({ repos: env.repos, fetch: fakeFetch([]).f, now: () => T0 });
    expect((await env.repos.lists.getMany(['refilter-domains'])).size).toBe(0);
    expect((await env.repos.listMeta.get('refilter-domains')).hash).toBe('');
  });

  it('every profile lists only known lists and routes them away from its default', () => {
    for (const p of PROFILES) {
      expect(p.lists.length).toBeGreaterThan(0);
      for (const id of p.lists)
        expect(LISTS[id].url).toMatch(/^https:\/\/(raw\.githubusercontent\.com|github\.com)\//);
      expect(p.action).not.toBe(p.mode);
    }
  });
});

describe('IndexedDB upgrade', () => {
  it('v1 -> v2 adds the lists store and keeps existing rules', async () => {
    const { IDBFactory } = await import('fake-indexeddb');
    const { createRepositories } = await import('../src/storage/index.ts');
    const { MemoryKv } = await import('./helpers/env.ts');
    const { bucketOf } = await import('../src/storage/idb.ts');
    const factory = new IDBFactory();
    // what 2.6 and older created
    await new Promise<void>((resolve, reject) => {
      const r = factory.open('ppm2', 1);
      r.onupgradeneeded = () => {
        r.result.createObjectStore('ruleBuckets', { keyPath: 'id' });
        r.result.createObjectStore('pacs', { keyPath: 'id' });
        r.result.createObjectStore('pacBodies');
      };
      r.onsuccess = () => {
        const tx = r.result.transaction('ruleBuckets', 'readwrite');
        tx.objectStore('ruleBuckets').put({
          id: bucketOf('*.kept.example'),
          rules: [rule('*.kept.example', 'proxy')],
        });
        tx.oncomplete = () => {
          r.result.close();
          resolve();
        };
      };
      r.onerror = () => reject(r.error);
    });
    const repos = createRepositories(new MemoryKv(), factory);
    expect((await repos.rules.getAll()).map((r) => r.pattern)).toEqual(['*.kept.example']);
    await repos.lists.put({ id: 'antizapret', exact: [], wild: [['.com', 'Aa']], count: 1 });
    expect(await repos.lists.has('antizapret')).toBe(true);
  });
});
