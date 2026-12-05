import {
  GITHUB_RELEASE_ORIGINS,
  LISTS,
  PROFILES,
  type ProfileDef,
  profileById,
  profileNeedsGithub,
} from '../../lists/catalog.ts';
import type { ProfileId } from '../../types/index.ts';
import { h, setChildren, setText } from '../dom.ts';
import { ago } from '../format.ts';
import { t } from '../i18n.ts';
import { refreshLists, saveSettings, store } from '../store.ts';

/**
 * "Ready-made lists": Throne's route profiles. Choosing one sets the default route like the profile does and
 * downloads its lists in the worker; the user's own rules keep priority over the lists.
 */
export function createProfilesSection(): { el: HTMLElement; render: () => void } {
  let busy = false;
  let note = '';

  const options: { id: ProfileId; name: string; hint: string }[] = [
    { id: 'none', name: t('My rules only'), hint: t('No ready-made list') },
    ...PROFILES.map((p) => ({ id: p.id, name: p.name, hint: t(p.hint) })),
  ];
  const radios = options.map((o) =>
    h('input', {
      type: 'radio',
      attrs: { name: 'profile', value: o.id, 'aria-label': o.name },
      on: { change: () => choose(o.id) },
    }),
  );
  const list = h(
    'div',
    { class: 'list', role: 'radiogroup', attrs: { 'aria-label': t('Ready-made lists') } },
    ...options.map((o, i) =>
      h(
        'label',
        { class: 'item', style: 'cursor:pointer' },
        radios[i]!,
        h(
          'span',
          { class: 'grow', style: 'display:flex;flex-direction:column' },
          h('span', { text: o.name }),
          h('span', { class: 'small muted', text: o.hint }),
        ),
      ),
    ),
  );
  const info = h('div', { class: 'small muted', style: 'flex:1;min-width:0' });
  const update = h('button', {
    class: 'btn',
    type: 'button',
    text: t('Update'),
    on: { click: () => void download(true) },
  });
  const statusRow = h('div', { class: 'row', style: 'margin-top:6px;align-items:flex-start' }, info, update);
  const errors = h('div', { class: 'small', style: 'color:var(--err);margin-top:4px' });

  /** `why`: shown after the download, e.g. that host access was refused (the error alone would not say why). */
  async function download(force: boolean, why = ''): Promise<void> {
    busy = true;
    note = '';
    render();
    try {
      await refreshLists(force);
      note = why;
    } catch (e) {
      note = e instanceof Error ? e.message : String(e);
    } finally {
      busy = false;
      render();
    }
  }

  function choose(id: ProfileId): void {
    const p = profileById(id);
    // permissions.request needs the click's user activation: call it before any await.
    const access =
      p && profileNeedsGithub(p)
        ? chrome.permissions.request({ origins: GITHUB_RELEASE_ORIGINS }).catch(() => false)
        : Promise.resolve(true);
    void (async () => {
      const granted = await access;
      // Like Throne's profiles, the default route comes with the profile ("Bypass Russia": everything via proxy).
      await saveSettings(p ? { profile: p.id, mode: p.mode } : { profile: 'none' });
      if (!p) {
        await refreshLists(false).catch(() => undefined); // drops the data of lists no longer used
        render();
        return;
      }
      await download(true, granted ? '' : t('Without access to github.com the list cannot be downloaded.'));
    })();
  }

  function render(): void {
    const current = store.snap.settings.profile;
    for (const r of radios) r.checked = r.value === current;
    const p: ProfileDef | undefined = profileById(current);
    statusRow.hidden = !p;
    errors.hidden = !p;
    if (!p) return;
    const metas = p.lists.map((id) => ({ id, m: store.snap.lists[id] }));
    const count = metas.reduce((n, x) => n + (x.m?.hash ? x.m.count : 0), 0);
    const oldest = Math.min(...metas.map((x) => (x.m?.hash ? x.m.lastSuccessAt : 0)));
    const failed = metas.filter((x) => x.m?.error);
    const routed = t(p.action === 'direct' ? 'direct' : 'via proxy');
    setText(
      info,
      busy
        ? t('Downloading…')
        : count > 0
          ? t('{n} domains ({how}) · updated {when}', {
              n: count.toLocaleString(),
              how: routed,
              when: ago(oldest),
            })
          : t('Not downloaded yet'),
    );
    update.disabled = busy;
    setChildren(
      errors,
      ...(note ? [h('div', { text: note })] : []),
      ...failed.map((x) => h('div', { text: `${LISTS[x.id].name}: ${x.m?.error ?? ''}` })),
    );
  }

  const el = h(
    'section',
    null,
    h('h3', { text: t('Ready-made lists') }),
    list,
    statusRow,
    errors,
    h('div', {
      class: 'small muted',
      style: 'margin-top:4px',
      text: t('Your own rules take priority over the list.'),
    }),
  );
  render();
  return { el, render };
}
