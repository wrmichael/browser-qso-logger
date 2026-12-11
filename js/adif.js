// adif.js — ADIF parsing/export and QSO field mapping.
// Pure functions with no browser dependencies, so the same code runs in the
// page and in the Node test suite (tests/run-tests.mjs).

// Canonical QSO fields used by the logger, in display/storage order.
export const QSO_FIELDS = [
  'callsign', 'qso_date', 'time_utc', 'band', 'freq_mhz', 'mode',
  'rst_sent', 'rst_rcvd', 'name', 'qth', 'state', 'country', 'county',
  'grid', 'power_w', 'comment', 'station_callsign',
];

// Mapping between canonical fields and ADIF field names.
export const FIELD_TO_ADIF = {
  callsign: 'CALL',
  qso_date: 'QSO_DATE',
  time_utc: 'TIME_ON',
  band: 'BAND',
  freq_mhz: 'FREQ',
  mode: 'MODE',
  rst_sent: 'RST_SENT',
  rst_rcvd: 'RST_RCVD',
  name: 'NAME',
  qth: 'QTH',
  state: 'STATE',
  country: 'COUNTRY',
  county: 'CNTY',
  grid: 'GRIDSQUARE',
  power_w: 'TX_PWR',
  comment: 'COMMENT',
  station_callsign: 'STATION_CALLSIGN',
};

const ADIF_TO_FIELD = Object.fromEntries(
  Object.entries(FIELD_TO_ADIF).map(([field, adif]) => [adif, field]),
);

// ---------------------------------------------------------------------------
// Normalisation helpers
// ---------------------------------------------------------------------------

export function normalizeCallsign(value) {
  return String(value ?? '').trim().toUpperCase();
}

// "20261211" or "2026-12-11" -> "2026-12-11"; returns '' if unusable.
export function normalizeDate(value) {
  const s = String(value ?? '').trim();
  let m = s.match(/^(\d{4})-(\d{2})-(\d{2})$/);
  if (m) return `${m[1]}-${m[2]}-${m[3]}`;
  m = s.match(/^(\d{4})(\d{2})(\d{2})$/);
  if (m) return `${m[1]}-${m[2]}-${m[3]}`;
  return '';
}

// "1234", "123456", "12:34", "12:34:56" -> "12:34:56"; '' if unusable.
export function normalizeTime(value) {
  const s = String(value ?? '').trim();
  let m = s.match(/^(\d{2}):(\d{2})(?::(\d{2}))?$/);
  if (m) return `${m[1]}:${m[2]}:${m[3] ?? '00'}`;
  m = s.match(/^(\d{2})(\d{2})(\d{2})?$/);
  if (m) return `${m[1]}:${m[2]}:${m[3] ?? '00'}`;
  return '';
}

export function normalizeBand(value) {
  const s = String(value ?? '').trim().toUpperCase().replace(/\s+/g, '');
  if (!s) return '';
  // Accept "20", "20m", "20M", "70cm" etc.
  if (/^\d+(\.\d+)?$/.test(s)) return `${s}M`;
  return s;
}

const BAND_RANGES = [
  // [lowMHz, highMHz, band]
  [1.8, 2.0, '160M'], [3.5, 4.0, '80M'], [5.3, 5.41, '60M'],
  [7.0, 7.3, '40M'], [10.1, 10.15, '30M'], [14.0, 14.35, '20M'],
  [18.068, 18.168, '17M'], [21.0, 21.45, '15M'], [24.89, 24.99, '12M'],
  [28.0, 29.7, '10M'], [50.0, 54.0, '6M'], [144.0, 148.0, '2M'],
  [222.0, 225.0, '1.25M'], [420.0, 450.0, '70CM'], [902.0, 928.0, '33CM'],
  [1240.0, 1300.0, '23CM'],
];

export function bandFromFreq(freqMhz) {
  const f = Number(freqMhz);
  if (!Number.isFinite(f) || f <= 0) return '';
  for (const [lo, hi, band] of BAND_RANGES) {
    if (f >= lo && f <= hi) return band;
  }
  return '';
}

function toNumberOrNull(value) {
  if (value === null || value === undefined || value === '') return null;
  const n = Number(value);
  return Number.isFinite(n) ? n : null;
}

// Normalise a raw QSO object (from the form, ADIF, or JSON backup) into the
// canonical shape. Unknown keys are expected to already be separated into
// `extras`; this function only handles canonical fields.
export function normalizeQso(raw = {}) {
  const qso = {};
  qso.callsign = normalizeCallsign(raw.callsign);
  qso.qso_date = normalizeDate(raw.qso_date);
  qso.time_utc = normalizeTime(raw.time_utc);
  qso.freq_mhz = toNumberOrNull(raw.freq_mhz);
  qso.band = normalizeBand(raw.band) || bandFromFreq(qso.freq_mhz);
  qso.mode = String(raw.mode ?? '').trim().toUpperCase();
  qso.rst_sent = String(raw.rst_sent ?? '').trim();
  qso.rst_rcvd = String(raw.rst_rcvd ?? '').trim();
  qso.name = String(raw.name ?? '').trim();
  qso.qth = String(raw.qth ?? '').trim();
  qso.state = String(raw.state ?? '').trim().toUpperCase();
  qso.country = String(raw.country ?? '').trim();
  qso.county = String(raw.county ?? '').trim();
  qso.grid = String(raw.grid ?? '').trim();
  qso.power_w = toNumberOrNull(raw.power_w);
  qso.comment = String(raw.comment ?? '').trim();
  qso.station_callsign = normalizeCallsign(raw.station_callsign);
  qso.extras = (raw.extras && typeof raw.extras === 'object' && !Array.isArray(raw.extras))
    ? { ...raw.extras }
    : {};
  return qso;
}

// Identity used for duplicate detection: same station worked at the same
// date/time on the same band and mode.
export function duplicateKey(qso) {
  return [
    normalizeCallsign(qso.callsign),
    normalizeDate(qso.qso_date),
    normalizeTime(qso.time_utc),
    normalizeBand(qso.band),
    String(qso.mode ?? '').trim().toUpperCase(),
  ].join('|');
}

// ---------------------------------------------------------------------------
// ADIF parsing
// ---------------------------------------------------------------------------

// Parse ADIF text into an array of records. Each record is
// { fields: { ADIFNAME: value, ... } } with upper-case field names.
// The scanner honours the declared field lengths, so values may contain
// '<' and '>' characters.
export function parseAdifRecords(text) {
  const src = String(text ?? '');
  const records = [];
  let current = {};
  let i = 0;
  const fieldRe = /<([A-Za-z0-9_]+)(?::(\d+)(?::[^>]*)?)?>/y;

  while (i < src.length) {
    const lt = src.indexOf('<', i);
    if (lt === -1) break;
    fieldRe.lastIndex = lt;
    const m = fieldRe.exec(src);
    if (!m) {
      i = lt + 1;
      continue;
    }
    const name = m[1].toUpperCase();
    const valueStart = lt + m[0].length;

    if (name === 'EOH') {
      current = {}; // discard header fields
      i = valueStart;
      continue;
    }
    if (name === 'EOR') {
      if (Object.keys(current).length > 0) records.push({ fields: current });
      current = {};
      i = valueStart;
      continue;
    }
    if (m[2] === undefined) {
      // A tag with no length that is not EOH/EOR: skip it.
      i = valueStart;
      continue;
    }
    const len = Number(m[2]);
    const value = src.slice(valueStart, valueStart + len);
    current[name] = value;
    i = valueStart + len;
  }
  // Tolerate a final record with no <EOR>.
  if (Object.keys(current).length > 0) records.push({ fields: current });
  return records;
}

// Convert one parsed ADIF record into a canonical QSO. ADIF fields that do
// not map to a canonical field are preserved verbatim in `extras` so an
// export can reproduce them.
export function adifRecordToQso(record) {
  const raw = {};
  const extras = {};
  for (const [adifName, value] of Object.entries(record.fields)) {
    const field = ADIF_TO_FIELD[adifName];
    if (field) {
      raw[field] = value;
    } else {
      extras[adifName] = value;
    }
  }
  raw.extras = extras;
  return normalizeQso(raw);
}

// Parse a whole ADIF file. Returns { qsos, skipped } where skipped counts
// records with no usable callsign or date.
export function parseAdif(text) {
  const records = parseAdifRecords(text);
  const qsos = [];
  let skipped = 0;
  for (const record of records) {
    const qso = adifRecordToQso(record);
    if (!qso.callsign || !qso.qso_date) {
      skipped++;
      continue;
    }
    qsos.push(qso);
  }
  return { qsos, skipped, total: records.length };
}

// ---------------------------------------------------------------------------
// ADIF export
// ---------------------------------------------------------------------------

function adifField(name, value) {
  const s = String(value);
  // ADIF lengths are character counts.
  return `<${name}:${s.length}>${s}`;
}

function formatNumber(n) {
  // Avoid "14.074000000000001" style output.
  return String(Math.round(Number(n) * 1e6) / 1e6);
}

export function qsoToAdifRecord(qso) {
  const q = normalizeQso(qso);
  const parts = [];
  const put = (field, value) => {
    if (value === null || value === undefined || value === '') return;
    parts.push(adifField(FIELD_TO_ADIF[field], value));
  };

  put('callsign', q.callsign);
  put('qso_date', q.qso_date.replace(/-/g, ''));
  put('time_utc', q.time_utc.replace(/:/g, ''));
  put('band', q.band);
  if (q.freq_mhz !== null) put('freq_mhz', formatNumber(q.freq_mhz));
  put('mode', q.mode);
  put('rst_sent', q.rst_sent);
  put('rst_rcvd', q.rst_rcvd);
  put('name', q.name);
  put('qth', q.qth);
  put('state', q.state);
  put('country', q.country);
  put('county', q.county);
  put('grid', q.grid);
  if (q.power_w !== null) put('power_w', formatNumber(q.power_w));
  put('comment', q.comment);
  put('station_callsign', q.station_callsign);

  // Preserved unknown fields, in a stable order. Never let an extra shadow
  // a canonical field we already wrote.
  const written = new Set(Object.values(FIELD_TO_ADIF));
  for (const name of Object.keys(q.extras).sort()) {
    const upper = name.toUpperCase();
    if (written.has(upper)) continue;
    const value = q.extras[name];
    if (value === null || value === undefined || value === '') continue;
    parts.push(adifField(upper, value));
  }

  return `${parts.join(' ')} <EOR>`;
}

export function exportAdif(qsos, { programId = 'BrowserQSOLogger', now = new Date() } = {}) {
  const stamp = now.toISOString().replace(/[-:]/g, '').replace(/\..*$/, '').replace('T', ' ');
  const header = [
    'ADIF export from Browser QSO Logger',
    adifField('ADIF_VER', '3.1.4'),
    adifField('PROGRAMID', programId),
    adifField('CREATED_TIMESTAMP', stamp),
    '<EOH>',
    '',
  ].join('\n');
  const sorted = [...qsos].sort((a, b) =>
    `${a.qso_date} ${a.time_utc}`.localeCompare(`${b.qso_date} ${b.time_utc}`));
  return header + sorted.map(qsoToAdifRecord).join('\n') + '\n';
}
