// db.js — client-side SQLite storage for Browser QSO Logger.
//
// Engine: wa-sqlite 1.0.0 (SQLite compiled to WebAssembly), loaded from the
// jsDelivr CDN, pinned to an exact version. The database file lives in the
// browser's IndexedDB via wa-sqlite's IDBBatchAtomicVFS, which works on
// GitHub Pages because it needs no COOP/COEP response headers and no
// server code. See README.md for the offline/CDN implications.
//
// Nothing here talks to a server. The log never leaves this browser
// unless the user exports it.

import { QSO_FIELDS, normalizeQso, duplicateKey } from './adif.js';

const CDN = 'https://cdn.jsdelivr.net/npm/wa-sqlite@1.0.0';
const IDB_NAME = 'browser-qso-logger';
const DB_FILENAME = 'logbook.db';

const COLUMNS = [...QSO_FIELDS, 'extras_json'];

const SCHEMA = `
CREATE TABLE IF NOT EXISTS qsos (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  callsign TEXT NOT NULL,
  qso_date TEXT NOT NULL,
  time_utc TEXT NOT NULL DEFAULT '',
  band TEXT NOT NULL DEFAULT '',
  freq_mhz REAL,
  mode TEXT NOT NULL DEFAULT '',
  rst_sent TEXT NOT NULL DEFAULT '',
  rst_rcvd TEXT NOT NULL DEFAULT '',
  name TEXT NOT NULL DEFAULT '',
  qth TEXT NOT NULL DEFAULT '',
  state TEXT NOT NULL DEFAULT '',
  country TEXT NOT NULL DEFAULT '',
  county TEXT NOT NULL DEFAULT '',
  grid TEXT NOT NULL DEFAULT '',
  power_w REAL,
  comment TEXT NOT NULL DEFAULT '',
  station_callsign TEXT NOT NULL DEFAULT '',
  extras_json TEXT NOT NULL DEFAULT '{}',
  created_at TEXT NOT NULL DEFAULT '',
  updated_at TEXT NOT NULL DEFAULT ''
);
CREATE INDEX IF NOT EXISTS idx_qsos_callsign ON qsos(callsign);
CREATE INDEX IF NOT EXISTS idx_qsos_date ON qsos(qso_date);
CREATE TABLE IF NOT EXISTS settings (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL DEFAULT ''
);
`;

function rowToQso(columns, row) {
  const obj = {};
  columns.forEach((col, i) => { obj[col] = row[i]; });
  let extras = {};
  try { extras = JSON.parse(obj.extras_json || '{}'); } catch { extras = {}; }
  const qso = normalizeQso({ ...obj, extras });
  qso.id = obj.id;
  return qso;
}

export class LogbookDb {
  #sqlite3;
  #db;
  // wa-sqlite's async build must not be entered concurrently; every
  // public operation is serialised through this promise queue.
  #queue = Promise.resolve();

  #enqueue(fn) {
    const result = this.#queue.then(fn, fn);
    this.#queue = result.catch(() => {});
    return result;
  }

  static async open() {
    const [{ default: SQLiteESMFactory }, SQLite, { IDBBatchAtomicVFS }] = await Promise.all([
      import(`${CDN}/dist/wa-sqlite-async.mjs`),
      import(`${CDN}/src/sqlite-api.js`),
      import(`${CDN}/src/examples/IDBBatchAtomicVFS.js`),
    ]);
    const module = await SQLiteESMFactory();
    const sqlite3 = SQLite.Factory(module);
    const vfs = new IDBBatchAtomicVFS(IDB_NAME);
    sqlite3.vfs_register(vfs, false);
    const db = await sqlite3.open_v2(DB_FILENAME, undefined, IDB_NAME);

    const instance = new LogbookDb();
    instance.#sqlite3 = sqlite3;
    instance.#db = db;
    await sqlite3.exec(db, SCHEMA);
    return instance;
  }

  async #query(sql, params = []) {
    const { rows, columns } = await this.#sqlite3.execWithParams(this.#db, sql, params);
    return rows.map((row) => rowToQso(columns, row));
  }

  async #run(sql, params = []) {
    await this.#sqlite3.run(this.#db, sql, params);
  }

  async #countImpl() {
    const { rows } = await this.#sqlite3.execWithParams(
      this.#db, 'SELECT COUNT(*) FROM qsos', []);
    return rows[0][0];
  }

  // List QSOs, newest first, with optional text search and band/mode filter.
  async #listImpl({ search = '', band = '', mode = '', limit = 500 } = {}) {
    const where = [];
    const params = [];
    if (search.trim()) {
      const like = `%${search.trim()}%`;
      where.push(`(callsign LIKE ? OR name LIKE ? OR qth LIKE ? OR country LIKE ?
                   OR state LIKE ? OR grid LIKE ? OR comment LIKE ?)`);
      params.push(like, like, like, like, like, like, like);
    }
    if (band) { where.push('band = ?'); params.push(band); }
    if (mode) { where.push('mode = ?'); params.push(mode); }
    const sql = `SELECT id, ${COLUMNS.join(', ')} FROM qsos
      ${where.length ? `WHERE ${where.join(' AND ')}` : ''}
      ORDER BY qso_date DESC, time_utc DESC, id DESC LIMIT ?`;
    params.push(limit);
    return this.#query(sql, params);
  }

  async #allImpl() {
    return this.#query(
      `SELECT id, ${COLUMNS.join(', ')} FROM qsos ORDER BY qso_date, time_utc, id`, []);
  }

  async #getImpl(id) {
    const rows = await this.#query(
      `SELECT id, ${COLUMNS.join(', ')} FROM qsos WHERE id = ?`, [id]);
    return rows[0] ?? null;
  }

  #values(qso) {
    const q = normalizeQso(qso);
    return QSO_FIELDS.map((f) => q[f] ?? (f === 'freq_mhz' || f === 'power_w' ? null : ''))
      .concat(JSON.stringify(q.extras ?? {}));
  }

  async #insertImpl(qso) {
    const now = new Date().toISOString();
    await this.#run(
      `INSERT INTO qsos (${COLUMNS.join(', ')}, created_at, updated_at)
       VALUES (${COLUMNS.map(() => '?').join(', ')}, ?, ?)`,
      [...this.#values(qso), now, now],
    );
    const { rows } = await this.#sqlite3.execWithParams(
      this.#db, 'SELECT last_insert_rowid()', []);
    return rows[0][0];
  }

  async #updateImpl(id, qso) {
    const now = new Date().toISOString();
    await this.#run(
      `UPDATE qsos SET ${COLUMNS.map((c) => `${c} = ?`).join(', ')}, updated_at = ?
       WHERE id = ?`,
      [...this.#values(qso), now, id],
    );
  }

  async #removeImpl(id) {
    await this.#run('DELETE FROM qsos WHERE id = ?', [id]);
  }

  async #deleteAllImpl() {
    await this.#run('DELETE FROM qsos', []);
  }

  // Bulk insert with duplicate detection. Returns
  // { imported, duplicates } — duplicates are QSOs whose
  // callsign/date/time/band/mode already exist (in the log or earlier in
  // the same batch).
  async #importManyImpl(qsos) {
    const existing = new Set((await this.#allImpl()).map(duplicateKey));
    let imported = 0;
    let duplicates = 0;
    await this.#run('BEGIN', []);
    try {
      for (const raw of qsos) {
        const qso = normalizeQso(raw);
        const key = duplicateKey(qso);
        if (existing.has(key)) {
          duplicates++;
          continue;
        }
        existing.add(key);
        const now = new Date().toISOString();
        await this.#run(
          `INSERT INTO qsos (${COLUMNS.join(', ')}, created_at, updated_at)
           VALUES (${COLUMNS.map(() => '?').join(', ')}, ?, ?)`,
          [...this.#values(qso), now, now],
        );
        imported++;
      }
      await this.#run('COMMIT', []);
    } catch (err) {
      await this.#run('ROLLBACK', []).catch(() => {});
      throw err;
    }
    return { imported, duplicates };
  }

  async #distinctValuesImpl(column) {
    if (!['band', 'mode'].includes(column)) throw new Error(`bad column ${column}`);
    const { rows } = await this.#sqlite3.execWithParams(
      this.#db,
      `SELECT DISTINCT ${column} FROM qsos WHERE ${column} <> '' ORDER BY ${column}`,
      [],
    );
    return rows.map((r) => r[0]);
  }

  async #getSettingsImpl() {
    const { rows } = await this.#sqlite3.execWithParams(
      this.#db, 'SELECT key, value FROM settings', []);
    return Object.fromEntries(rows);
  }

  async #setSettingImpl(key, value) {
    await this.#run(
      'INSERT INTO settings(key, value) VALUES(?, ?) ' +
      'ON CONFLICT(key) DO UPDATE SET value = excluded.value',
      [key, String(value ?? '')],
    );
  }

  count(...args) { return this.#enqueue(() => this.#countImpl(...args)); }
  list(...args) { return this.#enqueue(() => this.#listImpl(...args)); }
  all(...args) { return this.#enqueue(() => this.#allImpl(...args)); }
  get(...args) { return this.#enqueue(() => this.#getImpl(...args)); }
  insert(...args) { return this.#enqueue(() => this.#insertImpl(...args)); }
  update(...args) { return this.#enqueue(() => this.#updateImpl(...args)); }
  remove(...args) { return this.#enqueue(() => this.#removeImpl(...args)); }
  deleteAll(...args) { return this.#enqueue(() => this.#deleteAllImpl(...args)); }
  importMany(...args) { return this.#enqueue(() => this.#importManyImpl(...args)); }
  distinctValues(...args) { return this.#enqueue(() => this.#distinctValuesImpl(...args)); }
  getSettings(...args) { return this.#enqueue(() => this.#getSettingsImpl(...args)); }
  setSetting(...args) { return this.#enqueue(() => this.#setSettingImpl(...args)); }
}
