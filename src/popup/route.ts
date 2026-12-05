import { buildIndex, lookup } from '../domain-rules/matcher.ts';
import type { Action, Rule, Settings } from '../types/index.ts';
import { t } from './i18n.ts';

/** Every stored pattern that could decide `host`: the exact host and `*.s` for the host and each parent suffix. */
export function candidatePatterns(host: string): string[] {
  const out = [host];
  let s = host;
  for (;;) {
    out.push(`*.${s}`);
    const i = s.indexOf('.');
    if (i < 0) return out;
    s = s.slice(i + 1);
  }
}

/** Host name of an http(s) URL, or '' for anything else (chrome://, extension pages, new tab, file:). */
export function hostOfUrl(url: string | undefined): string {
  if (!url) return '';
  try {
    const u = new URL(url);
    return u.protocol === 'http:' || u.protocol === 'https:'
      ? u.hostname.toLowerCase().replace(/\.$/, '')
      : '';
  } catch {
    return '';
  }
}

/** Pattern the "add to list" button creates: `*.example.com` (www. stripped, like the legacy extension) or the exact host. */
export function patternForSite(host: string, subdomains: boolean): string {
  const base = subdomains && host.startsWith('www.') ? host.slice(4) : host;
  return subdomains ? `*.${base}` : host;
}

/** Private IPv4 literal (RFC 1918, loopback, link-local): the PAC sends these DIRECT like plain host names. */
export const isPrivateIp = (host: string): boolean =>
  /^(?:(?:10|127)(?:\.\d{1,3}){3}|(?:192\.168|169\.254|172\.(?:1[6-9]|2\d|3[01]))(?:\.\d{1,3}){2})$/.test(
    host,
  );

/** A ready-made list entry that matched the host. */
export interface ListHit {
  action: Action;
  /** List name. */
  list: string;
  /** The matching entry (`*.example.com` or `example.com`). */
  via: string;
}

export interface Route {
  action: Action;
  kind: 'off' | 'rule' | 'list' | 'local' | 'default';
  /** The matching pattern when kind === 'rule' or 'list'. */
  via?: string;
  /** List name when kind === 'list'. */
  list?: string;
  /** Why the shown action differs from what was configured. */
  note?: string;
}

/**
 * Explains how the compiled PAC treats `host` (same priority as the compiler / matcher):
 * user rule (exact, then most specific wildcard) → ready-made list → local name / private IP bypass → default mode.
 * `rules` are the stored rules returned by RuleRepository.getMany(candidatePatterns(host)).
 */
export function explainRoute(
  host: string,
  settings: Pick<Settings, 'enabled' | 'mode' | 'bypassLocal'>,
  have: { proxies: boolean; pacs: boolean },
  rules: readonly Rule[],
  list?: ListHit,
): Route {
  if (!settings.enabled) return { action: 'direct', kind: 'off', note: 'Proxy is OFF' };
  const degrade = (a: Action): { action: Action; note?: string } =>
    a === 'proxy' && !have.proxies
      ? { action: 'direct', note: 'no proxy enabled' }
      : a === 'pac' && !have.pacs
        ? { action: 'direct', note: 'no PAC source enabled' }
        : { action: a };
  const hit = lookup(buildIndex(rules), host);
  if (hit) return { ...degrade(hit.action), kind: 'rule', via: hit.via };
  if (list) return { ...degrade(list.action), kind: 'list', via: list.via, list: list.list };
  if (settings.bypassLocal && !host.includes('.'))
    return { action: 'direct', kind: 'local', note: 'plain host name' };
  if (settings.bypassLocal && settings.mode !== 'direct' && isPrivateIp(host))
    return { action: 'direct', kind: 'local', note: 'private address' };
  return { ...degrade(settings.mode), kind: 'default' };
}

export const describeVia = (r: Route, mode: string): string =>
  r.kind === 'rule'
    ? t('rule {x}', { x: r.via ?? '' })
    : r.kind === 'list'
      ? t('list {name}: {x}', { name: r.list ?? '', x: r.via ?? '' })
      : r.kind === 'default'
        ? t('default ({mode} mode)', { mode: t(mode) })
        : t(r.note ?? '');
