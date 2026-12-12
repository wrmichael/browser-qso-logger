// Unit tests for ADIF parse/export and QRZ XML parsing.
// Run with:  node tests/run-tests.mjs      (or: npm test)
// No network, no real credentials — QRZ fixtures are invented.

import assert from 'node:assert/strict';
import {
  parseAdif, exportAdif, normalizeQso, duplicateKey, bandFromFreq,
} from '../js/adif.js';
import {
  parseQrzSession, parseQrzCallsign, explainQrzError, QrzClient,
} from '../js/qrz.js';
import {
  isStandalone, storageNote, persistedStatus, canRequestPersist,
  requestPersist,
} from '../js/storage.js';

let passed = 0;
let failed = 0;
async function test(name, fn) {
  try {
    await fn();
    passed++;
    console.log(`ok - ${name}`);
  } catch (err) {
    failed++;
    console.error(`FAIL - ${name}\n  ${err.message}`);
  }
}

// ---------------------------------------------------------------- ADIF ---

const SAMPLE_ADIF = `ADIF export from some other logger
<ADIF_VER:5>3.1.4 <PROGRAMID:7>OtherLg <EOH>
<CALL:4>W1AW <QSO_DATE:8>20261211 <TIME_ON:6>153000 <BAND:3>20M <FREQ:6>14.074 <MODE:3>FT8 <RST_SENT:3>-10 <RST_RCVD:3>-12 <NAME:5>Hiram <QTH:9>Newington <STATE:2>CT <COUNTRY:13>United States <GRIDSQUARE:4>FN31 <TX_PWR:3>100 <COMMENT:11>599 <test>! <STATION_CALLSIGN:5>K2XYZ <APP_OTHERLOGGER_X:7>keep-me <QSL_RCVD:1>Y <EOR>
<CALL:6>DL1ABC <QSO_DATE:8>20261211 <TIME_ON:4>1605 <BAND:3>40M <MODE:2>CW <RST_SENT:3>599 <RST_RCVD:3>579 <NAME:4>Hans <COUNTRY:7>Germany <EOR>
<CALL:4>N0CALL <EOR>
<QSO_DATE:8>20261211 <MODE:2>CW <EOR>
`;

await test('ADIF parse: records, skipped, normalisation', () => {
  const { qsos, skipped, total } = parseAdif(SAMPLE_ADIF);
  assert.equal(total, 4);
  assert.equal(qsos.length, 2);
  assert.equal(skipped, 2); // one missing date, one missing callsign

  const [a, b] = qsos;
  assert.equal(a.callsign, 'W1AW');
  assert.equal(a.qso_date, '2026-12-11');
  assert.equal(a.time_utc, '15:30:00');
  assert.equal(a.band, '20M');
  assert.equal(a.freq_mhz, 14.074);
  assert.equal(a.power_w, 100);
  assert.equal(a.comment, '599 <test>!'); // length-delimited value with <>
  assert.equal(a.station_callsign, 'K2XYZ');
  assert.equal(b.time_utc, '16:05:00'); // HHMM padded
});

await test('ADIF parse: unknown fields preserved in extras', () => {
  const { qsos } = parseAdif(SAMPLE_ADIF);
  assert.equal(qsos[0].extras.APP_OTHERLOGGER_X, 'keep-me');
  assert.equal(qsos[0].extras.QSL_RCVD, 'Y');
});

await test('ADIF export: round-trip keeps canonical and extra fields', () => {
  const first = parseAdif(SAMPLE_ADIF).qsos;
  const exported = exportAdif(first, { now: new Date('2026-12-11T17:00:00Z') });
  assert.match(exported, /<ADIF_VER:5>3\.1\.4/);
  assert.match(exported, /<EOH>/);
  const second = parseAdif(exported).qsos;
  assert.equal(second.length, 2);
  assert.deepEqual(
    second.map((q) => normalizeQso(q)),
    first.map((q) => normalizeQso(q)),
  );
  assert.match(exported, /<APP_OTHERLOGGER_X:7>keep-me/);
  assert.match(exported, /<QSL_RCVD:1>Y/);
});

await test('ADIF export: empty fields omitted, numbers tidy', () => {
  const out = exportAdif([{
    callsign: 'k1abc', qso_date: '2026-01-02', time_utc: '03:04:05',
    band: '20m', freq_mhz: 14.074000000001, mode: 'cw', power_w: 5,
  }]);
  assert.match(out, /<CALL:5>K1ABC/);
  assert.match(out, /<FREQ:6>14\.074/);
  assert.match(out, /<TX_PWR:1>5/);
  assert.doesNotMatch(out, /<NAME:/);
  assert.doesNotMatch(out, /<COMMENT:/);
});

await test('duplicateKey: identity fields only', () => {
  const base = {
    callsign: 'W1AW', qso_date: '2026-12-11', time_utc: '15:30:00',
    band: '20M', mode: 'FT8', name: 'Hiram',
  };
  assert.equal(duplicateKey(base), duplicateKey({ ...base, name: 'Someone Else', rst_sent: '599' }));
  assert.notEqual(duplicateKey(base), duplicateKey({ ...base, time_utc: '15:31:00' }));
  assert.notEqual(duplicateKey(base), duplicateKey({ ...base, band: '40M' }));
  assert.notEqual(duplicateKey(base), duplicateKey({ ...base, mode: 'CW' }));
});

await test('bandFromFreq: common bands, out-of-band blank', () => {
  assert.equal(bandFromFreq(14.074), '20M');
  assert.equal(bandFromFreq(7.030), '40M');
  assert.equal(bandFromFreq(28.400), '10M');
  assert.equal(bandFromFreq(146.52), '2M');
  assert.equal(bandFromFreq(999), '');
  assert.equal(bandFromFreq(''), '');
});

await test('normalizeQso: band derived from frequency when missing', () => {
  const q = normalizeQso({ callsign: ' w1aw ', freq_mhz: '14.074' });
  assert.equal(q.callsign, 'W1AW');
  assert.equal(q.band, '20M');
  assert.equal(q.freq_mhz, 14.074);
});

// ----------------------------------------------------------------- QRZ ---

const QRZ_LOGIN_OK = `<?xml version="1.0" ?>
<QRZDatabase version="1.34" xmlns="http://xmldata.qrz.com">
<Session><Key>abc123sessionkey</Key><Count>12</Count><SubExp>Wed Dec 31 2026</SubExp><GMTime>Fri Dec 11 17:00:00 2026</GMTime></Session>
</QRZDatabase>`;

const QRZ_LOGIN_BAD = `<?xml version="1.0" ?>
<QRZDatabase version="1.34" xmlns="http://xmldata.qrz.com">
<Session><Error>Username/password incorrect</Error></Session>
</QRZDatabase>`;

const QRZ_CALL_OK = `<?xml version="1.0" ?>
<QRZDatabase version="1.34" xmlns="http://xmldata.qrz.com">
<Session><Key>abc123sessionkey</Key><Count>13</Count></Session>
<Callsign>
<call>W1AW</call><dxcc>291</dxcc><fname>Hiram &amp; Friends</fname><name>Maxim</name>
<addr2>Newington</addr2><state>CT</state><zip>06111</zip>
<country>United States</country><county>Hartford</county><grid>FN31pr</grid>
</Callsign>
</QRZDatabase>`;

const QRZ_NOT_FOUND = `<?xml version="1.0" ?>
<QRZDatabase version="1.34" xmlns="http://xmldata.qrz.com">
<Session><Key>abc123sessionkey</Key><Error>Not found: ZZ9ZZZ</Error></Session>
</QRZDatabase>`;

await test('QRZ session parse: success and failure', () => {
  const ok = parseQrzSession(QRZ_LOGIN_OK);
  assert.equal(ok.key, 'abc123sessionkey');
  assert.equal(ok.error, '');
  const bad = parseQrzSession(QRZ_LOGIN_BAD);
  assert.equal(bad.key, '');
  assert.match(bad.error, /incorrect/);
});

await test('QRZ callsign parse: fields and entity decoding', () => {
  const result = parseQrzCallsign(QRZ_CALL_OK);
  assert.equal(result.found, true);
  assert.equal(result.fields.callsign, 'W1AW');
  assert.equal(result.fields.name, 'Hiram & Friends Maxim');
  assert.equal(result.fields.qth, 'Newington');
  assert.equal(result.fields.state, 'CT');
  assert.equal(result.fields.country, 'United States');
  assert.equal(result.fields.county, 'Hartford');
  assert.equal(result.fields.grid, 'FN31pr');
});

await test('QRZ callsign parse: not found', () => {
  const result = parseQrzCallsign(QRZ_NOT_FOUND);
  assert.equal(result.found, false);
  assert.match(explainQrzError(result.error), /no listing/);
});

await test('QRZ error explanations: subscription and login', () => {
  assert.match(
    explainQrzError('A subscription is required to access this data'),
    /XML subscription/);
  assert.match(explainQrzError('Username/password incorrect'), /login failed/);
});

await test('QRZ client: login + lookup with mocked fetch, password not persisted', async () => {
  const calls = [];
  const fakeFetch = async (url, options) => {
    calls.push({ url, body: options.body });
    const params = new URLSearchParams(options.body);
    const xml = params.has('username') ? QRZ_LOGIN_OK : QRZ_CALL_OK;
    return { ok: true, status: 200, text: async () => xml };
  };
  const stored = {};
  const fakeSessionStore = {
    getItem: (k) => stored[k] ?? null,
    setItem: (k, v) => { stored[k] = v; },
    removeItem: (k) => { delete stored[k]; },
  };
  const client = new QrzClient({ fetchFn: fakeFetch, sessionStore: fakeSessionStore });
  client.setCredentials('someuser', 'not-a-real-password');
  const result = await client.lookup('w1aw');
  assert.equal(result.found, true);
  assert.equal(result.fields.name, 'Hiram & Friends Maxim');
  assert.equal(calls.length, 2); // login, then lookup
  // Session key may be cached for the tab; the password must not be.
  assert.equal(stored.qrz_session_key, 'abc123sessionkey');
  assert.ok(!JSON.stringify(stored).includes('not-a-real-password'));
});

await test('QRZ client: network/CORS failure is non-fatal', async () => {
  const client = new QrzClient({
    fetchFn: async () => { throw new TypeError('Failed to fetch'); },
  });
  client.setCredentials('someuser', 'not-a-real-password');
  const result = await client.lookup('W1AW');
  assert.equal(result.found, false);
  assert.match(result.message, /Could not reach QRZ/);
});

await test('QRZ client: no credentials gives a clear message', async () => {
  const client = new QrzClient({ fetchFn: async () => { throw new Error('should not be called'); } });
  const result = await client.lookup('W1AW');
  assert.equal(result.found, false);
  assert.match(result.message, /your own QRZ username and password/);
});

await test('storage: standalone detection (display-mode and iOS flag)', () => {
  assert.equal(isStandalone({
    matchMedia: () => ({ matches: true }), navigator: {},
  }), true);
  assert.equal(isStandalone({
    matchMedia: () => ({ matches: false }), navigator: { standalone: true },
  }), true);
  assert.equal(isStandalone({
    matchMedia: () => ({ matches: false }), navigator: {},
  }), false);
  assert.equal(isStandalone({ navigator: {} }), false);
});

await test('storage: note warns tab and installed logs are separate', () => {
  assert.match(storageNote({ standalone: false, persisted: false }),
    /own separate log/);
  assert.match(storageNote({ standalone: false, persisted: false }),
    /seven days/);
  assert.match(storageNote({ standalone: true, persisted: true }),
    /separate from any log in a browser tab/);
  assert.match(storageNote({ standalone: true, persisted: true }),
    /Storage protection: on/);
  assert.match(storageNote({ standalone: false, persisted: null }),
    /Storage protection: unknown/);
});

await test('storage: persisted/request wrappers tolerate missing API', async () => {
  assert.equal(await persistedStatus({}), null);
  assert.equal(canRequestPersist({}), false);
  assert.equal(await requestPersist({}), false);
  const nav = { storage: {
    persisted: async () => true,
    persist: async () => true,
  } };
  assert.equal(await persistedStatus(nav), true);
  assert.equal(canRequestPersist(nav), true);
  assert.equal(await requestPersist(nav), true);
});

console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
