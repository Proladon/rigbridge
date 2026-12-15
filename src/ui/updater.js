// Desktop app only: shows the installed version and updates from GitHub Releases (tauri-plugin-updater).
// The browser build renders nothing; plugin modules are loaded only inside Tauri.
import { isTauri } from '@tauri-apps/api/core';
import { h, toast } from './dom.js';

const AUTO_CHECK_DELAY_MS = 3000;

/** Top-bar controls: [] in the browser, [version button] in the desktop app. */
export function updateButton(store) {
  if (!isTauri()) return [];
  let pending = null; // Update returned by check()
  let bar = null;
  let checking = false;

  const ver = h('button', { class: 'ver', title: '檢查更新', onclick: () => (pending ? showBar() : checkUpdate(true)) }, 'v…');
  import('@tauri-apps/api/app').then(({ getVersion }) => getVersion()).then((v) => { ver.textContent = `v${v}`; });

  const closeBar = () => { bar?.remove(); bar = null; };

  function showBar() {
    closeBar();
    const status = h('span', {}, `有新版本 v${pending.version}（目前 v${pending.currentVersion}）`);
    const later = h('button', { onclick: closeBar }, '稍後');
    const go = h('button', { class: 'primary', onclick: () => install(status, [go, later]) }, '更新並重新啟動');
    bar = h('div', { class: 'update-bar', title: pending.body || '' }, status, go, later);
    (document.getElementById('viewport') ?? document.body).append(bar);
  }

  async function checkUpdate(manual) {
    if (checking) return;
    checking = true;
    if (manual) ver.disabled = true;
    try {
      const { check } = await import('@tauri-apps/plugin-updater');
      const update = await check();
      if (update) {
        pending = update;
        ver.classList.add('has-update');
        ver.title = `有新版本 v${update.version}，點擊更新`;
        showBar();
      } else if (manual) {
        toast('已是最新版本');
      }
    } catch (e) {
      // the automatic check stays quiet (offline, no published release yet, ...)
      if (manual) toast(/valid release JSON/i.test(String(e)) ? '無法檢查更新：連不上更新伺服器，或還沒有發佈任何版本' : `無法檢查更新：${e?.message ?? e}`);
      else console.warn('update check failed:', e);
    } finally {
      checking = false;
      ver.disabled = false;
    }
  }

  async function install(status, buttons) {
    buttons.forEach((b) => { b.disabled = true; });
    let total = 0, got = 0;
    try {
      await pending.download((ev) => {
        if (ev.event === 'Started') total = ev.data.contentLength ?? 0;
        else if (ev.event === 'Progress') {
          got += ev.data.chunkLength;
          status.textContent = total ? `下載中 ${Math.round((got / total) * 100)}%` : `下載中 ${(got / 1048576).toFixed(1)} MB`;
        }
      });
      status.textContent = '安裝中…';
      store.saveNow(); // after the download (edits may continue meanwhile): the Windows installer closes the app right away
      await pending.install();
      const { relaunch } = await import('@tauri-apps/plugin-process');
      await relaunch();
    } catch (e) {
      status.textContent = `更新失敗：${e?.message ?? e}`;
      buttons.forEach((b) => { b.disabled = false; });
    }
  }

  setTimeout(() => checkUpdate(false), AUTO_CHECK_DELAY_MS);
  return [h('div', { class: 'group' }, ver)];
}
