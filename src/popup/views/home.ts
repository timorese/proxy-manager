import { listMatch } from '../../lists/build.ts';
import { LISTS, profileById } from '../../lists/catalog.ts';
import { formatProxy, parseProxy } from '../../proxy/serialize.ts';
import { newId } from '../../shared/ids.ts';
import type { Action, Mode, PacSource, ProxyServer, Rule } from '../../types/index.ts';
import { h, setChildren, setText } from '../dom.ts';
import { t } from '../i18n.ts';
import {
  candidatePatterns,
  describeVia,
  explainRoute,
  hostOfUrl,
  type ListHit,
  patternForSite,
  type Route,
} from '../route.ts';
import { collectErrors, describeStatus, ERROR_TITLE } from '../status.ts';
import { commit, repos, rulesState, saveProxies, saveSettings, store, syncNow } from '../store.ts';
import { createProfilesSection } from './profiles.ts';
import type { View } from './types.ts';

const MODES: { id: Mode; label: string; hint: string }[] = [
  {
    id: 'direct',
    label: 'Direct',
    hint: 'Unlisted sites go direct. Only rules send traffic through the proxy.',
  },
  { id: 'proxy', label: 'Proxy', hint: 'Unlisted sites use your proxies. Rules can force DIRECT.' },
  { id: 'pac', label: 'PAC', hint: 'Unlisted sites are decided by your enabled PAC sources.' },
];

export function createHomeView(): View {
  let pacs: PacSource[] | undefined;
  let alertsOpen = false;

  const alerts = h('div', { class: 'alerts', attrs: { 'aria-live': 'polite' } });
  const stLabel = h('span', { class: 'badge' });
  const stMode = h('dd');
  const stProxies = h('dd', { class: 'mono' });
  const stRules = h('dd');
  const stPac = h('dd');
  const status = h(
    'div',
    { class: 'card' },
    h(
      'dl',
      { class: 'status', style: 'margin:0' },
      h('dt', { text: t('Status') }),
      h('dd', null, stLabel),
      h('dt', { text: t('Mode') }),
      stMode,
      h('dt', { text: t('Proxies') }),
      stProxies,
      h('dt', { text: t('Rules') }),
      stRules,
      h('dt', { text: 'PAC' }),
      stPac,
    ),
  );

  const hint = h('div', { class: 'small muted', style: 'margin-top:6px' });
  const seg = h('div', { class: 'seg', role: 'group', attrs: { 'aria-label': t('Default mode') } });
  const modeButtons = MODES.map((m) =>
    h('button', {
      type: 'button',
      text: t(m.label),
      attrs: { 'aria-pressed': 'false' },
      on: {
        click: () => {
          if (store.snap.settings.mode === m.id) return;
          void saveSettings({ mode: m.id }).then(() => syncNow());
        },
      },
    }),
  );
  seg.append(...modeButtons);

  const proxyList = h('div', { class: 'list' });
  const addInput = h('input', {
    type: 'text',
    class: 'grow mono',
    placeholder: 'socks5://127.0.0.1:1080',
    attrs: { 'aria-label': t('Proxy address'), spellcheck: 'false' },
  });
  const addError = h('div', { class: 'small', style: 'color:var(--err)' });
  const addProxy = () => {
    const parsed = parseProxy(addInput.value);
    if (!parsed.ok) {
      setText(addError, parsed.error);
      return;
    }
    setText(addError, '');
    addInput.value = '';
    void saveProxies([
      ...store.snap.proxies,
      { id: newId(), scheme: parsed.scheme, host: parsed.host, port: parsed.port, enabled: true },
    ]);
  };
  addInput.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') addProxy();
  });

  // ---- current site: which route applies, and one-click "add to list" ------------------------
  let siteHost = '';
  let siteRules: Rule[] = [];
  /** Entry of the active profile's lists that matches the current site. */
  let siteList: ListHit | undefined;
  /** The active tab was still loading `siteHost` when the popup opened (e.g. a blocked site hanging until timeout). */
  let pendingNav: { tabId: number; url: string } | undefined;
  const siteName = h('b', { class: 'mono ellipsis' });
  const siteRoute = h('span', { class: 'badge' });
  const siteVia = h('div', { class: 'small muted' });
  const subCheck = h('input', {
    type: 'checkbox',
    checked: true,
    attrs: { 'aria-label': t('Include subdomains') },
  });
  const ACTION_LABEL: Record<Action, string> = { proxy: 'Proxy', direct: 'Direct', pac: 'PAC' };
  const addButtons = (['proxy', 'direct', 'pac'] as Action[]).map((a) =>
    h('button', {
      class: 'btn',
      type: 'button',
      text: t(ACTION_LABEL[a]),
      attrs: { 'data-action': a },
      on: { click: () => void addSite(a) },
    }),
  );
  const siteAddRow = h(
    'div',
    { class: 'row', style: 'margin-top:8px;flex-wrap:wrap' },
    h('span', { class: 'small muted', text: t('Add to list:') }),
    ...addButtons,
    h('label', { class: 'row small', style: 'gap:4px' }, subCheck, t('subdomains')),
  );
  const siteCard = h(
    'div',
    { class: 'card', hidden: true },
    h('h3', { text: t('Current site') }),
    h('div', { class: 'row between' }, siteName, siteRoute),
    siteVia,
    siteAddRow,
  );

  const currentRoute = (): Route =>
    explainRoute(
      siteHost,
      store.snap.settings,
      { proxies: store.snap.proxies.some((p) => p.enabled), pacs: (pacs ?? []).some((p) => p.enabled) },
      siteRules,
      siteList,
    );

  const renderSite = () => {
    if (!siteHost) return;
    siteCard.hidden = false;
    const r = currentRoute();
    setText(siteName, siteHost);
    setText(siteRoute, t(r.action.toUpperCase()));
    siteRoute.className = `badge ${r.action === 'direct' ? '' : r.action}`; // blue = via proxy, violet = via PAC, neutral = direct
    setText(
      siteVia,
      [
        describeVia(r, store.snap.settings.mode),
        r.kind === 'rule' || r.kind === 'default' ? (r.note ? t(r.note) : '') : '',
      ]
        .filter(Boolean)
        .join(' · '),
    );
    const pattern = patternForSite(siteHost, subCheck.checked);
    const existing = siteRules.find((x) => x.pattern === pattern);
    for (const b of addButtons)
      b.setAttribute(
        'aria-pressed',
        String(Boolean(existing?.enabled) && existing?.action === b.dataset.action),
      );
  };
  subCheck.addEventListener('change', renderSite);

  const loadSiteRules = async () => {
    siteRules = (await repos.rules.getMany(candidatePatterns(siteHost))).filter((r) => r.enabled);
    renderSite();
  };

  /** Looks the site up in the active profile's lists (read from IndexedDB; only the matching groups are decoded). */
  let listKey = '';
  const loadSiteList = async () => {
    const p = profileById(store.snap.settings.profile);
    const key = p ? `${p.id}:${p.lists.map((id) => store.snap.lists[id]?.hash ?? '').join(',')}` : '';
    if (!siteHost || key === listKey) return;
    listKey = key;
    let hit: ListHit | undefined;
    if (p) {
      for (const [id, data] of await repos.lists.getMany(p.lists)) {
        const via = listMatch(data, siteHost);
        if (via) {
          hit = { action: p.action, list: LISTS[id].name, via };
          break;
        }
      }
    }
    siteList = hit;
    renderSite();
  };

  async function addSite(action: Action): Promise<void> {
    const pattern = patternForSite(siteHost, subCheck.checked);
    await repos.rules.putMany([{ pattern, action, enabled: true }]);
    rulesState.dirty = true;
    await commit();
    await loadSiteRules();
    if (pendingNav) {
      // The hanging request was started under the old routing and would keep waiting for its timeout:
      // install the new PAC first, then start the navigation again so it takes the new route at once.
      const nav = pendingNav;
      pendingNav = undefined;
      await syncNow().catch(() => undefined);
      await chrome.tabs.update(nav.tabId, { url: nav.url }).catch(() => undefined);
    }
  }

  const initSite = async () => {
    // `?site=host` lets automated tests exercise this card; real use reads the active tab (permission: activeTab).
    const override = new URLSearchParams(location.search).get('site');
    if (override) siteHost = override;
    else {
      try {
        const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
        // While a navigation is in flight the new address is only in `pendingUrl`; `url` still holds the previous
        // page (or the New Tab page) until the site answers or Chrome gives up. activeTab exposes both.
        const pendingHost = hostOfUrl(tab?.pendingUrl);
        siteHost = pendingHost || hostOfUrl(tab?.url);
        if (pendingHost && tab?.id !== undefined && tab.pendingUrl)
          pendingNav = { tabId: tab.id, url: tab.pendingUrl };
      } catch {
        siteHost = '';
      }
    }
    if (siteHost) {
      await loadSiteRules();
      await loadSiteList();
    }
  };

  const profiles = createProfilesSection();
  const el = h(
    'div',
    { class: 'view-enter', style: 'display:flex;flex-direction:column;gap:10px' },
    alerts,
    status,
    siteCard,
    profiles.el,
    h('section', null, h('h3', { text: t('Default for unlisted sites') }), seg, hint),
    h(
      'section',
      null,
      h('h3', { text: t('Proxy servers (failover order)') }),
      proxyList,
      h(
        'div',
        { class: 'row', style: 'margin-top:6px' },
        addInput,
        h('button', { class: 'btn', type: 'button', text: t('Add'), on: { click: addProxy } }),
      ),
      addError,
    ),
  );

  // --- granular updates: each function touches only its own DOM -----------------------------
  const renderStatus = () => {
    const { settings, proxies, state, rev } = store.snap;
    const s = describeStatus(settings, proxies, state, rev, pacs);
    setText(stLabel, t(s.label));
    stLabel.className = `badge ${s.tone}`;
    setText(stMode, s.modeText);
    setText(stProxies, s.proxies.length ? s.proxies.join('\n') : '—');
    stProxies.style.whiteSpace = 'pre-line';
    setText(
      stRules,
      s.listRules > 0
        ? t('{n} + {list} from the list', { n: s.rules, list: s.listRules.toLocaleString() })
        : String(s.rules),
    );
    setText(stPac, s.pac);
    const errors = collectErrors(state, pacs);
    const fallback =
      settings.enabled && state.fallbackUntil > 0
        ? [
            h('div', {
              class: 'alert warn',
              style: 'margin-bottom:6px',
              text: t('Proxy unreachable: going DIRECT. Next check at {time}.', {
                time: new Date(state.fallbackUntil).toLocaleTimeString([], {
                  hour: '2-digit',
                  minute: '2-digit',
                }),
              }),
            }),
          ]
        : [];
    const nodes = [
      ...fallback,
      ...errors.map((e) =>
        h(
          'div',
          {
            class: e.code === 'proxy_rejected' || e.code === 'controlled_by_other' ? 'alert' : 'alert warn',
            style: 'margin-bottom:6px',
          },
          h('b', { text: `${t(ERROR_TITLE[e.code])}. ` }),
          e.message,
        ),
      ),
    ];
    if (nodes.length <= 1) setChildren(alerts, ...nodes);
    else {
      // Several problems must not push the controls off a 540 px popup: show the first, fold the rest.
      const more = h(
        'details',
        null,
        h('summary', { text: t('+{n} more', { n: nodes.length - 1 }) }),
        ...nodes.slice(1),
      );
      more.open = alertsOpen;
      more.addEventListener('toggle', () => {
        alertsOpen = more.open;
      });
      setChildren(alerts, nodes[0], more);
    }
  };

  const renderMode = () => {
    const mode = store.snap.settings.mode;
    for (const [i, b] of modeButtons.entries()) b.setAttribute('aria-pressed', String(MODES[i]?.id === mode));
    setText(hint, t(MODES.find((m) => m.id === mode)?.hint ?? ''));
  };

  const renderProxies = () => {
    const list = store.snap.proxies;
    if (list.length === 0) {
      setChildren(proxyList, h('div', { class: 'empty', text: t('No proxy servers yet') }));
      return;
    }
    setChildren(proxyList, ...list.map((p, i) => proxyRow(p, i, list)));
  };

  store.subscribe((_s, changed) => {
    if (changed.has('proxies')) renderProxies();
    if (changed.has('settings')) renderMode();
    if (changed.has('settings') || changed.has('lists')) {
      profiles.render();
      void loadSiteList();
    }
    renderStatus();
    renderSite();
  });
  renderMode();
  renderProxies();
  renderStatus();

  void initSite();

  return {
    el,
    onShow() {
      // PAC metadata (names / update times) is not part of the first paint; load it after.
      void repos.pacs.list().then((l) => {
        pacs = l;
        renderStatus();
        renderSite();
      });
    },
  };
}

function proxyRow(p: ProxyServer, i: number, all: readonly ProxyServer[]): HTMLElement {
  const save = (next: ProxyServer[]) => void saveProxies(next);
  const toggle = h('input', {
    type: 'checkbox',
    checked: p.enabled,
    attrs: { 'aria-label': t('Enable {x}', { x: formatProxy(p) }) },
    on: { change: () => save(all.map((x) => (x.id === p.id ? { ...x, enabled: toggle.checked } : x))) },
  });
  const move = (d: number) => () => {
    const next = [...all];
    const [m] = next.splice(i, 1);
    next.splice(i + d, 0, m!);
    save(next);
  };
  return h(
    'div',
    { class: 'item' },
    toggle,
    h('span', { class: 'grow mono ellipsis', text: formatProxy(p), title: formatProxy(p) }),
    h('button', {
      class: 'btn icon',
      type: 'button',
      text: '↑',
      title: t('Move up'),
      attrs: { 'aria-label': `${t('Move up')}: ${formatProxy(p)}` },
      disabled: i === 0,
      on: { click: move(-1) },
    }),
    h('button', {
      class: 'btn icon',
      type: 'button',
      text: '↓',
      title: t('Move down'),
      attrs: { 'aria-label': `${t('Move down')}: ${formatProxy(p)}` },
      disabled: i === all.length - 1,
      on: { click: move(1) },
    }),
    h('button', {
      class: 'btn icon danger',
      type: 'button',
      text: '✕',
      title: t('Remove'),
      attrs: { 'aria-label': `${t('Remove')}: ${formatProxy(p)}` },
      on: { click: () => save(all.filter((x) => x.id !== p.id)) },
    }),
  );
}
