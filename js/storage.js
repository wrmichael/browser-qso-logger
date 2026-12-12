// storage.js — install / persistence status for the local log.
//
// Two storage traps this guards against:
//  1. A Safari tab's IndexedDB can be evicted after seven days of Safari
//     use without interacting with the site. A proper Home Screen web
//     app (which needs the install manifest) is exempt from that cap.
//  2. The Home Screen app's storage is SEPARATE from the Safari tab's,
//     so QSOs logged in a tab do not appear in the installed app (and
//     vice versa). Moving between them means export in one, import in
//     the other.

export function isStandalone(win = window) {
  try {
    if (win.matchMedia?.('(display-mode: standalone)').matches) return true;
  } catch { /* matchMedia unavailable — fall through */ }
  // iOS Safari's pre-standard flag for Home Screen web apps.
  return win.navigator?.standalone === true;
}

// persisted: true / false / null (unknown or API unavailable)
export function storageNote({ standalone, persisted }) {
  const where = standalone
    ? 'You are running the installed (Home Screen) app. Its log is ' +
      'separate from any log in a browser tab — QSOs entered in a tab ' +
      'will not appear here unless you export them there and import ' +
      'them here.'
    : 'You are running in a browser tab. If you add this page to your ' +
      'Home Screen, the installed app gets its own separate log — ' +
      'export an ADIF or JSON backup from this tab first, then import ' +
      'it in the installed app. On iPhone/iPad a Safari tab\'s storage ' +
      'can also be deleted after seven days without visiting the site; ' +
      'the installed app is exempt from that.';
  const protection = persisted === true
    ? ' Storage protection: on — the browser has marked this log\'s ' +
      'storage as persistent.'
    : persisted === false
      ? ' Storage protection: off — the browser may evict this storage ' +
        'under pressure or after long non-use.'
      : ' Storage protection: unknown in this browser.';
  return where + protection;
}

export async function persistedStatus(nav = navigator) {
  try {
    if (nav.storage?.persisted) return await nav.storage.persisted();
  } catch { /* treat as unknown */ }
  return null;
}

export function canRequestPersist(nav = navigator) {
  return typeof nav.storage?.persist === 'function';
}

export async function requestPersist(nav = navigator) {
  try {
    if (canRequestPersist(nav)) return await nav.storage.persist();
  } catch { /* denied or unavailable */ }
  return false;
}
