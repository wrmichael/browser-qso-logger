// End-to-end browser test: serves the logger locally and drives headless
// Chromium through add / reload-persistence / edit / search / ADIF import /
// export / delete / QRZ (stubbed fetch, no real credentials).
//
// Setup (one time):  npm install --no-save puppeteer-core
// Run:               node tests/browser-test.mjs
// Chrome location:   set CHROME_PATH if Chromium/Chrome is not on PATH
//                    as google-chrome / chromium / chromium-browser.
// Note: first page load fetches the wa-sqlite library from CDN, so this
// test needs internet access, just like a real first visit. If the test
// browser has no network, download the wa-sqlite@1.0.0 npm package,
// unpack it, and set WA_SQLITE_LOCAL_DIR to that folder — CDN requests
// for wa-sqlite will then be answered from disk instead. Set
// CHROME_PIPE=1 for Chromium builds that need --remote-debugging-pipe.

import http from 'node:http';
import { readFile, writeFile, mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import assert from 'node:assert/strict';

let puppeteer;
try {
  puppeteer = (await import('puppeteer-core')).default;
} catch {
  console.error('puppeteer-core is not installed. Run: npm install --no-save puppeteer-core');
  process.exit(2);
}

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const MIME = {
  '.html': 'text/html', '.js': 'text/javascript', '.mjs': 'text/javascript',
  '.css': 'text/css', '.json': 'application/json',
};

const server = http.createServer(async (req, res) => {
  try {
    const urlPath = decodeURIComponent(new URL(req.url, 'http://x').pathname);
    const file = path.join(ROOT, urlPath === '/' ? 'index.html' : urlPath);
    if (!file.startsWith(ROOT)) throw new Error('outside root');
    const data = await readFile(file);
    res.writeHead(200, { 'Content-Type': MIME[path.extname(file)] ?? 'application/octet-stream' });
    res.end(data);
  } catch {
    res.writeHead(404); res.end('not found');
  }
});
await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
// In offline mode (WA_SQLITE_LOCAL_DIR set) the test browser may have no
// network at all, not even loopback, so the page is served through
// request interception from a fake HTTPS origin instead.
const OFFLINE = Boolean(process.env.WA_SQLITE_LOCAL_DIR);
const base = OFFLINE
  ? 'https://browser-qso-logger.test/'
  : `http://127.0.0.1:${server.address().port}/`;

const executablePath = process.env.CHROME_PATH || '/opt/meta-chromium/chrome';
const browser = await puppeteer.launch({
  executablePath,
  headless: true,
  pipe: process.env.CHROME_PIPE === '1',
  args: ['--no-sandbox', '--disable-dev-shm-usage'],
});
const page = await browser.newPage();

if (process.env.WA_SQLITE_LOCAL_DIR) {
  const localDir = process.env.WA_SQLITE_LOCAL_DIR;
  await page.setRequestInterception(true);
  page.on('request', async (request) => {
    const url = request.url();
    if (url.startsWith(base)) {
      const rel = decodeURIComponent(new URL(url).pathname).replace(/^\//, '') || 'index.html';
      try {
        const body = await readFile(path.join(ROOT, rel));
        await request.respond({
          status: 200,
          contentType: MIME[path.extname(rel)] ?? 'application/octet-stream',
          body,
        });
        return;
      } catch {
        await request.respond({ status: 404, body: 'not found' }).catch(() => {});
        return;
      }
    }
    const marker = '/npm/wa-sqlite@1.0.0/';
    if (url.includes('cdn.jsdelivr.net') && url.includes(marker)) {
      const rel = url.split(marker)[1];
      try {
        const body = await readFile(path.join(localDir, rel));
        await request.respond({
          status: 200,
          contentType: rel.endsWith('.wasm') ? 'application/wasm' : 'text/javascript',
          headers: { 'Access-Control-Allow-Origin': '*' },
          body,
        });
        return;
      } catch { /* fall through to network */ }
    }
    request.continue().catch(() => {});
  });
}
page.on('dialog', (dialog) => dialog.accept());
page.on('pageerror', (err) => console.error('PAGE ERROR:', err.message));

let passed = 0;
async function check(name, fn) {
  await fn();
  passed++;
  console.log(`ok - ${name}`);
}
const waitReady = () => page.waitForFunction(() => window.__loggerReady === true, { timeout: 30000 });
const rowText = () => page.$eval('#qso-rows', (el) => el.textContent);
const statusText = () => page.$eval('#status', (el) => el.textContent);

try {
  await page.goto(base, { waitUntil: 'load' });
  await waitReady();
  await check('page loads and database opens', async () => {
    assert.match(await statusText(), /Logbook ready/);
  });

  await check('add QSO via form', async () => {
    await page.type('#f-callsign', 'W1AW');
    await page.$eval('#f-qso_date', (el) => { el.value = '2026-12-11'; });
    await page.$eval('#f-time_utc', (el) => { el.value = '15:30:00'; });
    await page.type('#f-band', '20M');
    await page.type('#f-mode', 'CW');
    await page.type('#f-rst_sent', '599');
    await page.type('#f-rst_rcvd', '579');
    await page.type('#f-name', 'Hiram');
    await page.click('#save-btn');
    await page.waitForFunction(
      () => document.querySelector('#qso-rows').textContent.includes('W1AW'));
    assert.match(await statusText(), /Logged QSO with W1AW/);
  });

  await check('QSO persists across reload (IndexedDB SQLite)', async () => {
    await page.reload({ waitUntil: 'load' });
    await waitReady();
    assert.match(await rowText(), /W1AW/);
    assert.match(await page.$eval('#qso-count', (el) => el.textContent), /1 QSO/);
  });

  await check('edit QSO', async () => {
    await page.click('[data-edit]');
    await page.waitForFunction(
      () => document.querySelector('#f-callsign').value === 'W1AW');
    await page.$eval('#f-name', (el) => { el.value = 'Hiram Maxim'; });
    await page.click('#save-btn');
    await page.waitForFunction(
      () => document.querySelector('#qso-rows').textContent.includes('Hiram Maxim'));
  });

  await check('search filters rows', async () => {
    await page.type('#search', 'ZZZZ');
    await page.waitForFunction(
      () => !document.querySelector('#qso-rows').textContent.includes('W1AW'));
    await page.$eval('#search', (el) => { el.value = ''; el.dispatchEvent(new Event('input', { bubbles: true })); });
    await page.waitForFunction(
      () => document.querySelector('#qso-rows').textContent.includes('W1AW'));
  });

  await check('ADIF import with duplicate detection', async () => {
    const dir = await mkdtemp(path.join(tmpdir(), 'bql-'));
    const adi = path.join(dir, 'import.adi');
    await writeFile(adi, [
      '<ADIF_VER:5>3.1.4 <EOH>',
      '<CALL:4>W1AW <QSO_DATE:8>20261211 <TIME_ON:6>153000 <BAND:3>20M <MODE:2>CW <EOR>',
      '<CALL:6>DL1ABC <QSO_DATE:8>20261211 <TIME_ON:6>160500 <BAND:3>40M <MODE:2>CW <NAME:4>Hans <APP_X:4>keep <EOR>',
      '<CALL:5>N0DAT <MODE:2>CW <EOR>',
      '',
    ].join('\n'));
    // Inject the file through DataTransfer rather than uploadFile so the
    // test also works in sandboxed browsers with no filesystem access.
    const adiText = await readFile(adi, 'utf8');
    await page.evaluate((text) => {
      const input = document.querySelector('#import-adif');
      const transfer = new DataTransfer();
      transfer.items.add(new File([text], 'import.adi', { type: 'text/plain' }));
      input.files = transfer.files;
      input.dispatchEvent(new Event('change', { bubbles: true }));
    }, adiText);
    await page.waitForFunction(
      () => document.querySelector('#status').textContent.includes('ADIF import'));
    const status = await statusText();
    assert.match(status, /1 imported, 1 duplicate\(s\) skipped, 1 record\(s\) skipped/);
    await page.waitForFunction(
      () => document.querySelector('#qso-rows').textContent.includes('DL1ABC'));
  });

  await check('ADIF export contains QSOs and preserved extras', async () => {
    const adif = await page.evaluate(async () => {
      const qsos = await window.__logger.db.all();
      return window.__logger.exportAdif(qsos);
    });
    assert.match(adif, /<CALL:4>W1AW/);
    assert.match(adif, /<CALL:6>DL1ABC/);
    assert.match(adif, /<APP_X:4>keep/);
  });

  await check('QRZ lookup fills blank fields; password never stored', async () => {
    await page.evaluate(() => {
      const login = '<QRZDatabase><Session><Key>testkey</Key></Session></QRZDatabase>';
      const call = `<QRZDatabase><Session><Key>testkey</Key></Session>
        <Callsign><call>DL1ABC</call><fname>Hans</fname><name>Mueller</name>
        <addr2>Munich</addr2><country>Germany</country><grid>JN58</grid></Callsign></QRZDatabase>`;
      window.fetch = async (url, options) => {
        const params = new URLSearchParams(options.body);
        return {
          ok: true, status: 200,
          text: async () => (params.has('username') ? login : call),
        };
      };
    });
    await page.$eval('#qrz-username', (el) => { el.value = 'testuser'; });
    await page.$eval('#qrz-password', (el) => { el.value = 'not-a-real-password'; });
    await page.$eval('#f-callsign', (el) => { el.value = 'DL1ABC'; });
    await page.$eval('#f-name', (el) => { el.value = ''; });
    await page.click('#qrz-lookup-btn');
    await page.waitForFunction(
      () => document.querySelector('#f-name').value === 'Hans Mueller');
    assert.equal(await page.$eval('#f-qth', (el) => el.value), 'Munich');
    assert.equal(await page.$eval('#f-country', (el) => el.value), 'Germany');
    const stored = await page.evaluate(() => JSON.stringify({
      local: { ...localStorage }, session: { ...sessionStorage },
    }));
    assert.ok(!stored.includes('not-a-real-password'),
      'password must not appear in local/session storage');
  });

  await check('delete QSO', async () => {
    const before = await page.evaluate(() => window.__logger.db.count());
    await page.click('[data-delete]');
    await page.waitForFunction(
      async (n) => (await window.__logger.db.count()) === n - 1, {}, before);
  });

  console.log(`\n${passed} browser checks passed`);
} finally {
  await browser.close();
  server.close();
}
