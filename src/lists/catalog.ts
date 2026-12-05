import type { Action, ListId, Mode, ProfileId } from '../types/index.ts';

/**
 * Ready-made lists, the same ones Throne's route profiles use (github.com/throneproj/routeprofiles, branch
 * "profile"; rule-set names resolved through its "rule-set" branch, srslist.h). Each profile is a default
 * route plus rule sets routed the other way:
 *
 *   Bypass Russia         default proxy, DIRECT: geosite-ru, geosite-category-ru, geosite-ru-available-only-inside
 *                         (+ geoip-ru, private IPs)
 *   Proxy Russia Blocked  default direct, PROXY: geosite-ru-blocked (+ geoip-ru-blocked)
 *   Proxy Antizapret      default direct, PROXY: antizapret.srs (domains + IPs)
 *   Proxy Refilter        default direct, PROXY: refilter_domains.srs (+ refilter_ipsum.srs)
 *
 * A PAC script is given host names, not addresses, so the IP parts (geoip-*, *_ipsum, the IPs inside
 * antizapret.srs) are not used; private addresses are covered by "bypass local" instead.
 */

export type { ListId, ProfileId };

export interface ListDef {
  id: ListId;
  name: string;
  url: string;
}

/** GitHub release downloads redirect to these hosts, which send no CORS headers: the extension needs host access. */
export const GITHUB_RELEASE_ORIGINS = [
  'https://github.com/*',
  'https://release-assets.githubusercontent.com/*',
  'https://objects.githubusercontent.com/*',
];

const RAW = 'https://raw.githubusercontent.com';
export const LISTS: Record<ListId, ListDef> = {
  'geosite-ru': {
    id: 'geosite-ru',
    name: 'geosite-ru',
    url: `${RAW}/hiddify/hiddify-geo/rule-set/country/geosite-ru.srs`,
  },
  'geosite-category-ru': {
    id: 'geosite-category-ru',
    name: 'geosite-category-ru',
    url: `${RAW}/MetaCubeX/meta-rules-dat/sing/geo/geosite/category-ru.srs`,
  },
  'geosite-ru-available-only-inside': {
    id: 'geosite-ru-available-only-inside',
    name: 'geosite-ru-available-only-inside',
    url: `${RAW}/runetfreedom/russia-v2ray-rules-dat/release/sing-box/rule-set-geosite/geosite-ru-available-only-inside.srs`,
  },
  'geosite-ru-blocked': {
    id: 'geosite-ru-blocked',
    name: 'geosite-ru-blocked',
    url: `${RAW}/runetfreedom/russia-v2ray-rules-dat/release/sing-box/rule-set-geosite/geosite-ru-blocked.srs`,
  },
  antizapret: {
    id: 'antizapret',
    name: 'antizapret',
    url: 'https://github.com/savely-krasovsky/antizapret-sing-box/releases/latest/download/antizapret.srs',
  },
  'refilter-domains': {
    id: 'refilter-domains',
    name: 'refilter_domains',
    url: 'https://github.com/1andrevich/Re-filter-lists/releases/latest/download/ruleset-domain-refilter_domains.srs',
  },
};

export interface ProfileDef {
  id: Exclude<ProfileId, 'none'>;
  name: string;
  /** Default route for sites in none of the lists (set as the mode when the profile is chosen). */
  mode: Mode;
  /** Where the listed sites go. */
  action: Action;
  lists: ListId[];
  /** Shown under the name. */
  hint: string;
}

export const PROFILES: ProfileDef[] = [
  {
    id: 'bypass-russia',
    name: 'Bypass Russia',
    mode: 'proxy',
    action: 'direct',
    lists: ['geosite-ru', 'geosite-category-ru', 'geosite-ru-available-only-inside'],
    hint: 'Everything via proxy, Russian sites direct',
  },
  {
    id: 'proxy-russia-blocked',
    name: 'Proxy Russia Blocked',
    mode: 'direct',
    action: 'proxy',
    lists: ['geosite-ru-blocked'],
    hint: 'Sites blocked in Russia via proxy (runetfreedom)',
  },
  {
    id: 'proxy-antizapret',
    name: 'Proxy Antizapret',
    mode: 'direct',
    action: 'proxy',
    lists: ['antizapret'],
    hint: 'Full registry of blocked domains, ~900k (heavy: applying takes ~2 s)',
  },
  {
    id: 'proxy-refilter',
    name: 'Proxy Refilter',
    mode: 'direct',
    action: 'proxy',
    lists: ['refilter-domains'],
    hint: 'Blocked sites, curated by Re-filter',
  },
];

export const profileById = (id: ProfileId | undefined): ProfileDef | undefined =>
  PROFILES.find((p) => p.id === id);

/** True when downloading this profile needs optional host access (GitHub release assets). */
export const profileNeedsGithub = (p: ProfileDef): boolean =>
  p.lists.some((l) => LISTS[l].url.startsWith('https://github.com/'));

/** How often active lists are re-downloaded. Throne's generator and the list authors publish about daily. */
export const LIST_REFRESH_MINUTES = 12 * 60;
