# Browser QSO Logger

A generic amateur radio QSO logger that runs entirely in your browser.
There is no server, no account, and no cloud: your log is stored in a
client-side SQLite database in your own browser, and it never leaves
your device unless you export it.

## Features

- Log, edit, delete, search, and filter QSOs (callsign, date, UTC time,
  band, frequency in MHz, mode, RST sent/received, name, QTH,
  state/province, country, county, grid, power, comment, station
  callsign).
- Band is derived from frequency automatically when left blank.
- Defaults for your station callsign, mode, RST, and power.
- **ADIF import and export.** Fields this logger doesn't use are
  preserved per QSO and written back out on export, so a round trip
  through this logger doesn't silently drop data from another logger.
  Import reports imported / duplicate / skipped counts; exact duplicates
  (same callsign, date, time, band, and mode) are skipped.
- **JSON backup and restore** (merge, with the same duplicate check).
- Optional **QRZ XML lookup** using your own QRZ account (see below).
- Responsive layout for phone and desktop; light/dark follows your
  system setting.
- Installable as a Home Screen / desktop web app (install manifest and
  icons included), with an in-app note showing whether you are running
  in a browser tab or the installed app and whether the browser has
  marked the log's storage as persistent.

## Privacy and storage — read this

- Your QSOs live in a SQLite database stored in this browser's
  IndexedDB, on this device, for this site's origin.
- **Clearing site data / browser storage can erase your log.** So can
  losing the device. Browsers may also evict storage for sites you
  haven't visited in a long time, especially on iOS.
- **iPhone/iPad:** a Safari tab's storage can be deleted after seven
  days of Safari use without interacting with the site. Adding the
  logger to the Home Screen (Share → Add to Home Screen) makes it a
  proper web app, which is exempt from that cap — but the installed
  app's log is **separate** from the Safari tab's log. Export an ADIF
  or JSON backup from the tab first, then import it in the installed
  app; QSOs do not move across by themselves.
- The warning box at the top of the page reports the current storage
  protection status, and offers a **Protect log storage** button
  (the browser's persistent-storage request) when protection is off
  and the browser supports asking.
- The log does **not** sync between devices or browsers. A log started
  on your phone is not visible on your desktop.
- Export an ADIF file or JSON backup regularly and keep it somewhere
  safe. That backup is your safety net.
- Nothing is uploaded anywhere. The only network requests the page
  makes are (1) loading the SQLite library from CDN (below) and
  (2) QRZ lookups you explicitly trigger.

## QRZ lookup (optional)

- Lookups use **your own** QRZ username and password, entered in the
  "QRZ lookup settings" section. No credentials are bundled with this
  app, and none are sent anywhere except directly from your browser to
  `xmldata.qrz.com`.
- The password is kept **in memory for the page session only**. It is
  never written to localStorage, sessionStorage, the SQLite database,
  or any log. The username may be remembered on the device, and the
  QRZ session key is kept in sessionStorage so it dies with the tab.
  "Forget QRZ session" clears both immediately.
- Full QRZ XML data requires a QRZ XML subscription on your account.
  Without one, QRZ may return limited data or an error; the logger
  explains the error and keeps working — QRZ is a convenience, never a
  requirement.
- A lookup fills only blank form fields (name, QTH, state, country,
  county, grid). It never overwrites anything you typed.
- If QRZ ever stops allowing direct browser calls (CORS), lookups will
  fail with a clear message and manual logging is unaffected.

## How it works / dependencies

- Static files only: `index.html`, `css/`, `js/`,
  `manifest.webmanifest`, `icons/`. No build step, no
  server code, no custom response headers — suitable for GitHub Pages
  or any static host.
- Database engine: [wa-sqlite](https://github.com/rhashimoto/wa-sqlite)
  1.0.0 (SQLite compiled to WebAssembly, MIT license), loaded from the
  jsDelivr CDN at an exact pinned version:
  `https://cdn.jsdelivr.net/npm/wa-sqlite@1.0.0/…`
  The database file is persisted in IndexedDB via wa-sqlite's
  `IDBBatchAtomicVFS`, which needs no COOP/COEP headers (GitHub Pages
  can't set those).
- **Offline implication:** the first load needs internet access to
  fetch the wa-sqlite library from CDN. After that, the browser cache
  will usually serve it, but offline use is not guaranteed — there is
  no service worker in this version. If you need a fully self-contained
  copy, download the wa-sqlite 1.0.0 package and change the `CDN`
  constant in `js/db.js` to your local path (note the `.wasm` file is
  binary, which matters for some publishing tools).
- All database operations are serialised through a queue in `js/db.js`;
  the async WASM build must not be entered concurrently.

## Deploying to GitHub Pages

1. Create a new public repository (for example `browser-qso-logger`).
2. Push the contents of this folder to the repository root:
   `index.html`, `css/`, `js/`, `icons/`, `manifest.webmanifest`,
   `tests/`, `README.md`, `package.json`, `.nojekyll`, `.gitignore`.
3. In the repository, go to **Settings → Pages** and set the source to
   the `main` branch, root folder.
4. After a minute the logger is live at
   `https://<your-username>.github.io/browser-qso-logger/`.

Anyone who visits that URL gets their own empty log in their own
browser. There is nothing to configure and no data on the server to
protect.

## Development and tests

Serve locally (a static server is required; `file://` won't work
because of ES modules and IndexedDB origin rules):

```sh
python3 -m http.server 8000
# open http://localhost:8000/
```

Unit tests (ADIF parse/export round-trip, duplicate keys, QRZ XML
parsing with fixtures — no network, no real credentials):

```sh
node tests/run-tests.mjs     # or: npm test
```

Browser end-to-end test (headless Chromium: add QSO, reload
persistence, edit, search, ADIF import with duplicates, export, QRZ
with stubbed fetch, delete):

```sh
npm install --no-save puppeteer-core
node tests/browser-test.mjs
```

Set `CHROME_PATH` if Chrome/Chromium isn't at the default location.
The browser test needs internet for the CDN library, like a real first
visit; see the header of `tests/browser-test.mjs` for the offline
`WA_SQLITE_LOCAL_DIR` option.

## Limitations

- One log per browser/device; no sync, no sharing, no multi-user.
- No SQLite-file (.db) export in this version — use ADIF or JSON
  backup. (The database lives inside IndexedDB in wa-sqlite's VFS
  format, not as a plain file you can download.)
- List view shows at most the 500 most recent matching QSOs; search
  and filters narrow it down. Export always includes everything.
- ADIF field lengths are character counts, per the ADIF spec.
- QRZ lookup depends on QRZ continuing to allow direct browser calls
  and on your QRZ subscription level.
- Persistence is subject to browser storage policies. Back up.

## License

MIT. wa-sqlite is MIT-licensed by its author; see the wa-sqlite
repository for details.
