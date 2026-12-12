// app.js — Browser QSO Logger UI wiring.
// All data stays in the browser: SQLite in IndexedDB (see db.js).
// The only network calls are (a) loading the wa-sqlite library from CDN
// and (b) optional QRZ lookups the user explicitly triggers with their
// own QRZ account.

import { LogbookDb } from './db.js';
import {
  QSO_FIELDS, normalizeQso, bandFromFreq, parseAdif, exportAdif,
} from './adif.js';
import { QrzClient } from './qrz.js';
import {
  isStandalone, storageNote, persistedStatus, canRequestPersist,
  requestPersist,
} from './storage.js';

const $ = (id) => document.getElementById(id);
const statusEl = $('status');

function setStatus(message, isError = false) {
  statusEl.textContent = message;
  statusEl.classList.toggle('error', isError);
}

let db = null;
let settings = {};
const qrz = new QrzClient({ sessionStore: window.sessionStorage });

// ---------------------------------------------------------------------------
// Form helpers
// ---------------------------------------------------------------------------

function formQso() {
  const raw = {};
  for (const field of QSO_FIELDS) {
    raw[field] = $(`f-${field}`).value;
  }
  return normalizeQso(raw);
}

function fillForm(qso) {
  $('f-id').value = qso.id ?? '';
  for (const field of QSO_FIELDS) {
    $(`f-${field}`).value = qso[field] ?? '';
  }
  $('editing-note').hidden = !qso.id;
  $('save-btn').textContent = qso.id ? 'Update QSO' : 'Save QSO';
}

function nowUtc() {
  const now = new Date();
  return {
    date: now.toISOString().slice(0, 10),
    time: now.toISOString().slice(11, 19),
  };
}

function resetForm() {
  const { date, time } = nowUtc();
  fillForm({
    qso_date: date,
    time_utc: time,
    mode: settings.mode || '',
    rst_sent: settings.rst || '',
    rst_rcvd: settings.rst || '',
    power_w: settings.power_w || '',
    station_callsign: settings.station_callsign || '',
  });
  $('f-callsign').focus();
}

// ---------------------------------------------------------------------------
// List rendering
// ---------------------------------------------------------------------------

function escapeHtml(s) {
  return String(s ?? '').replace(/[&<>"']/g, (c) => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
  }[c]));
}

async function refreshFilters() {
  for (const [id, column] of [['filter-band', 'band'], ['filter-mode', 'mode']]) {
    const select = $(id);
    const current = select.value;
    const values = await db.distinctValues(column);
    select.innerHTML = `<option value="">All ${column}s</option>` +
      values.map((v) => `<option value="${escapeHtml(v)}">${escapeHtml(v)}</option>`).join('');
    select.value = values.includes(current) ? current : '';
  }
}

async function refreshList() {
  const qsos = await db.list({
    search: $('search').value,
    band: $('filter-band').value,
    mode: $('filter-mode').value,
  });
  const total = await db.count();
  $('qso-count').textContent = total === qsos.length
    ? `(${total} QSO${total === 1 ? '' : 's'})`
    : `(showing ${qsos.length} of ${total})`;
  $('empty-note').hidden = total !== 0;

  $('qso-rows').innerHTML = qsos.map((q) => `
    <tr>
      <td>${escapeHtml(q.qso_date)}</td>
      <td>${escapeHtml(q.time_utc.slice(0, 5))}</td>
      <td><strong>${escapeHtml(q.callsign)}</strong></td>
      <td>${escapeHtml(q.band)}</td>
      <td>${q.freq_mhz ?? ''}</td>
      <td>${escapeHtml(q.mode)}</td>
      <td>${escapeHtml(q.rst_sent)}/${escapeHtml(q.rst_rcvd)}</td>
      <td>${escapeHtml(q.name)}</td>
      <td>${escapeHtml(q.qth)}</td>
      <td>${escapeHtml(q.state)}</td>
      <td>${escapeHtml(q.country)}</td>
      <td>${escapeHtml(q.grid)}</td>
      <td>${q.power_w ?? ''}</td>
      <td>
        <button type="button" class="row-btn" data-edit="${q.id}">Edit</button>
        <button type="button" class="row-btn" data-delete="${q.id}">Delete</button>
      </td>
    </tr>`).join('');
}

async function refreshAll() {
  await refreshFilters();
  await refreshList();
}

// ---------------------------------------------------------------------------
// Download helper
// ---------------------------------------------------------------------------

function download(filename, text, type = 'text/plain') {
  const blob = new Blob([text], { type });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 5000);
}

function stamp() {
  return new Date().toISOString().slice(0, 10);
}

// ---------------------------------------------------------------------------
// Events
// ---------------------------------------------------------------------------

function wireEvents() {
  $('qso-form').addEventListener('submit', async (event) => {
    event.preventDefault();
    const qso = formQso();
    if (!qso.callsign || !qso.qso_date) {
      setStatus('Callsign and date are required.', true);
      return;
    }
    const id = $('f-id').value;
    try {
      if (id) {
        // Preserve extras from the stored record; the form doesn't edit them.
        const existing = await db.get(Number(id));
        qso.extras = existing?.extras ?? {};
        await db.update(Number(id), qso);
        setStatus(`Updated QSO with ${qso.callsign}.`);
      } else {
        await db.insert(qso);
        setStatus(`Logged QSO with ${qso.callsign}.`);
      }
      resetForm();
      await refreshAll();
    } catch (err) {
      setStatus(`Could not save QSO: ${err.message}`, true);
    }
  });

  $('clear-btn').addEventListener('click', resetForm);
  $('now-btn').addEventListener('click', () => {
    const { date, time } = nowUtc();
    $('f-qso_date').value = date;
    $('f-time_utc').value = time;
  });

  // Derive band from frequency when band is blank.
  $('f-freq_mhz').addEventListener('change', () => {
    if (!$('f-band').value.trim()) {
      $('f-band').value = bandFromFreq($('f-freq_mhz').value);
    }
  });

  let searchTimer;
  $('search').addEventListener('input', () => {
    clearTimeout(searchTimer);
    searchTimer = setTimeout(refreshList, 200);
  });
  $('filter-band').addEventListener('change', refreshList);
  $('filter-mode').addEventListener('change', refreshList);

  $('qso-rows').addEventListener('click', async (event) => {
    const editId = event.target.dataset?.edit;
    const deleteId = event.target.dataset?.delete;
    if (editId) {
      const qso = await db.get(Number(editId));
      if (qso) {
        fillForm(qso);
        window.scrollTo({ top: 0, behavior: 'smooth' });
        setStatus(`Editing QSO with ${qso.callsign}.`);
      }
    } else if (deleteId) {
      const qso = await db.get(Number(deleteId));
      if (qso && window.confirm(`Delete the QSO with ${qso.callsign} on ${qso.qso_date}?`)) {
        await db.remove(Number(deleteId));
        setStatus(`Deleted QSO with ${qso.callsign}.`);
        await refreshAll();
      }
    }
  });

  // --- QRZ ---------------------------------------------------------------
  $('qrz-username').value = localStorage.getItem('qrz_username') ?? '';
  $('qrz-lookup-btn').addEventListener('click', async () => {
    const callsign = $('f-callsign').value.trim().toUpperCase();
    if (!callsign) {
      setStatus('Enter a callsign first, then QRZ lookup.', true);
      return;
    }
    const username = $('qrz-username').value.trim();
    const password = $('qrz-password').value;
    if (username) localStorage.setItem('qrz_username', username);
    // Password goes into the client's memory only; it is never persisted.
    qrz.setCredentials(username, password);
    if (!username || !password) {
      $('qrz-box').open = true;
    }
    setStatus(`Looking up ${callsign} on QRZ…`);
    const result = await qrz.lookup(callsign);
    if (result.found) {
      // Fill only blank fields; never overwrite what the user typed.
      for (const field of ['name', 'qth', 'state', 'country', 'county', 'grid']) {
        const input = $(`f-${field}`);
        if (input && !input.value.trim() && result.fields[field]) {
          input.value = result.fields[field];
        }
      }
    }
    setStatus(result.message, !result.found);
  });

  $('qrz-forget-btn').addEventListener('click', () => {
    qrz.forgetSession();
    $('qrz-password').value = '';
    setStatus('QRZ session forgotten. The password was only in memory and is now cleared.');
  });

  // --- Import / export / backup -----------------------------------------
  $('import-adif').addEventListener('change', async (event) => {
    const file = event.target.files[0];
    event.target.value = '';
    if (!file) return;
    try {
      const text = await file.text();
      const { qsos, skipped } = parseAdif(text);
      const { imported, duplicates } = await db.importMany(qsos);
      setStatus(
        `ADIF import: ${imported} imported, ${duplicates} duplicate(s) skipped, ` +
        `${skipped} record(s) skipped (missing callsign or date).`);
      await refreshAll();
    } catch (err) {
      setStatus(`ADIF import failed: ${err.message}`, true);
    }
  });

  $('export-adif-btn').addEventListener('click', async () => {
    const qsos = await db.all();
    download(`logbook-${stamp()}.adi`, exportAdif(qsos));
    setStatus(`Exported ${qsos.length} QSO(s) as ADIF.`);
  });

  $('export-json-btn').addEventListener('click', async () => {
    const qsos = await db.all();
    const backup = {
      app: 'Browser QSO Logger',
      version: 1,
      exported_at: new Date().toISOString(),
      settings,
      qsos: qsos.map(({ id, ...rest }) => rest),
    };
    download(`logbook-backup-${stamp()}.json`,
      JSON.stringify(backup, null, 2), 'application/json');
    setStatus(`Downloaded JSON backup of ${qsos.length} QSO(s).`);
  });

  $('import-json').addEventListener('change', async (event) => {
    const file = event.target.files[0];
    event.target.value = '';
    if (!file) return;
    try {
      const backup = JSON.parse(await file.text());
      if (!Array.isArray(backup.qsos)) {
        throw new Error('That file does not look like a Browser QSO Logger JSON backup.');
      }
      const valid = backup.qsos
        .map((q) => normalizeQso(q))
        .filter((q) => q.callsign && q.qso_date);
      const { imported, duplicates } = await db.importMany(valid);
      setStatus(
        `JSON restore: ${imported} imported, ${duplicates} duplicate(s) skipped, ` +
        `${backup.qsos.length - valid.length} invalid record(s) skipped.`);
      await refreshAll();
    } catch (err) {
      setStatus(`JSON restore failed: ${err.message}`, true);
    }
  });

  // --- Settings ----------------------------------------------------------
  $('save-settings-btn').addEventListener('click', async () => {
    settings = {
      station_callsign: $('s-station_callsign').value.trim().toUpperCase(),
      mode: $('s-mode').value.trim().toUpperCase(),
      rst: $('s-rst').value.trim(),
      power_w: $('s-power_w').value.trim(),
    };
    for (const [key, value] of Object.entries(settings)) {
      await db.setSetting(key, value);
    }
    setStatus('Defaults saved.');
    if (!$('f-id').value) resetForm();
  });

  $('delete-all-btn').addEventListener('click', async () => {
    const total = await db.count();
    if (!total) {
      setStatus('The log is already empty.');
      return;
    }
    if (window.confirm(`Delete all ${total} QSO(s)? This cannot be undone.`) &&
        window.confirm('Really delete the whole log? Export a backup first if you have not.')) {
      await db.deleteAll();
      setStatus('All QSOs deleted.');
      await refreshAll();
    }
  });
}

// ---------------------------------------------------------------------------
// Storage protection (install / persistence status)
// ---------------------------------------------------------------------------

async function refreshStorageNote() {
  const persisted = await persistedStatus();
  $('storage-note').textContent = storageNote({
    standalone: isStandalone(),
    persisted,
  });
  // Offer the request only when it can change something. It is behind a
  // button because some browsers prompt for permission.
  $('persist-btn').hidden = !(persisted === false && canRequestPersist());
}

function wireStorageNote() {
  $('persist-btn').addEventListener('click', async () => {
    const granted = await requestPersist();
    await refreshStorageNote();
    setStatus(granted
      ? 'Storage protection is on for this log.'
      : 'The browser did not grant storage protection. Keep exporting ' +
        'ADIF or JSON backups after logging.');
  });
  refreshStorageNote();
}

// ---------------------------------------------------------------------------
// Startup
// ---------------------------------------------------------------------------

async function init() {
  wireStorageNote();
  try {
    db = await LogbookDb.open();
  } catch (err) {
    setStatus(
      'Could not start the local SQLite database. This page loads the ' +
      'wa-sqlite library from a CDN, so the first load needs an internet ' +
      `connection. Details: ${err.message}`, true);
    return;
  }

  settings = await db.getSettings();
  $('s-station_callsign').value = settings.station_callsign ?? '';
  $('s-mode').value = settings.mode ?? '';
  $('s-rst').value = settings.rst ?? '';
  $('s-power_w').value = settings.power_w ?? '';

  wireEvents();
  resetForm();
  await refreshAll();
  const total = await db.count();
  setStatus(total
    ? `Logbook ready — ${total} QSO(s) stored in this browser.`
    : 'Logbook ready. Log a QSO or import an ADIF file to get started.');

  // Small handle for automated tests and debugging. No credentials here.
  window.__logger = { db, exportAdif, parseAdif };
  window.__loggerReady = true;
}

init();
