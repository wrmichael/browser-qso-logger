// qrz.js — optional QRZ XML lookup using the user's own QRZ account.
//
// Privacy rules enforced here and in app.js:
//   * No credentials are bundled with this app.
//   * The password is held in a JavaScript variable in memory only. It is
//     never written to localStorage, sessionStorage, IndexedDB/SQLite, or
//     any log. The username may be remembered (localStorage) if the user
//     leaves it in the form; the session key is kept in sessionStorage so
//     it dies with the tab.
//   * Requests go directly from the browser to xmldata.qrz.com.
//
// The XML parsing functions are pure (no DOM) so they can be unit-tested
// in Node with fixtures.

export const QRZ_XML_URL = 'https://xmldata.qrz.com/xml/current/';
const AGENT = 'BrowserQSOLogger/1.0';

function decodeXmlEntities(s) {
  return String(s ?? '')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&#(\d+);/g, (_, n) => String.fromCodePoint(Number(n)))
    .replace(/&#x([0-9a-fA-F]+);/g, (_, n) => String.fromCodePoint(parseInt(n, 16)))
    .replace(/&amp;/g, '&');
}

// Extract the text of the first <tag>...</tag> in an XML string.
export function xmlTag(xml, tag) {
  const re = new RegExp(`<${tag}(?:\\s[^>]*)?>([\\s\\S]*?)</${tag}>`, 'i');
  const m = String(xml ?? '').match(re);
  return m ? decodeXmlEntities(m[1]).trim() : '';
}

// Parse a QRZ login/session response.
// Returns { key, error, subExp, count } — key is '' when login failed.
export function parseQrzSession(xml) {
  return {
    key: xmlTag(xml, 'Key'),
    error: xmlTag(xml, 'Error'),
    subExp: xmlTag(xml, 'SubExp'),
    count: xmlTag(xml, 'Count'),
  };
}

// Parse a QRZ callsign lookup response into logger fields.
// Returns { found, error, fields } where fields may contain:
// name, qth, state, country, county, grid, callsign.
export function parseQrzCallsign(xml) {
  const error = xmlTag(xml, 'Error');
  const call = xmlTag(xml, 'call');
  if (!call) {
    return { found: false, error, fields: {} };
  }
  const first = xmlTag(xml, 'fname');
  const last = xmlTag(xml, 'name');
  const fields = {
    callsign: call.toUpperCase(),
    name: [first, last].filter(Boolean).join(' '),
    qth: xmlTag(xml, 'addr2'),
    state: xmlTag(xml, 'state').toUpperCase(),
    country: xmlTag(xml, 'country') || xmlTag(xml, 'land'),
    county: xmlTag(xml, 'county'),
    grid: xmlTag(xml, 'grid'),
  };
  // Drop empty values so callers can blindly fill blank form fields.
  for (const k of Object.keys(fields)) {
    if (!fields[k]) delete fields[k];
  }
  return { found: true, error, fields };
}

// Turn a QRZ error string into a plain-language explanation.
export function explainQrzError(error) {
  const e = String(error ?? '').trim();
  if (!e) return 'QRZ returned no result for that callsign.';
  const lower = e.toLowerCase();
  if (lower.includes('subscription')) {
    return `QRZ says: "${e}" Full QRZ XML data needs a QRZ XML subscription on your own QRZ account. The logger works fine without it — just type the details in yourself.`;
  }
  if (lower.includes('invalid') || lower.includes('password') || lower.includes('login')) {
    return `QRZ login failed: "${e}" Check the username and password for your own QRZ account.`;
  }
  if (lower.includes('not found')) {
    return `QRZ has no listing for that callsign ("${e}").`;
  }
  if (lower.includes('session')) {
    return `QRZ session problem: "${e}" Try the lookup again; you may need to re-enter your QRZ password.`;
  }
  return `QRZ error: "${e}"`;
}

async function qrzPost(params, fetchFn) {
  const body = new URLSearchParams(params);
  const response = await fetchFn(QRZ_XML_URL, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: body.toString(),
  });
  if (!response.ok) {
    throw new Error(`QRZ server returned HTTP ${response.status}.`);
  }
  return response.text();
}

// A small stateful client. The password lives only in this object's
// memory (this.password) for the life of the page.
export class QrzClient {
  constructor({ fetchFn = (...args) => fetch(...args), sessionStore = null } = {}) {
    this.fetchFn = fetchFn;
    this.sessionStore = sessionStore; // e.g. sessionStorage, or null
    this.username = '';
    this.password = ''; // memory only — never persisted
    this.sessionKey = sessionStore?.getItem('qrz_session_key') ?? '';
  }

  setCredentials(username, password) {
    this.username = String(username ?? '').trim();
    this.password = String(password ?? '');
  }

  forgetSession() {
    this.sessionKey = '';
    this.password = '';
    try { this.sessionStore?.removeItem('qrz_session_key'); } catch { /* ignore */ }
  }

  async #login() {
    if (!this.username || !this.password) {
      throw new Error('Enter your own QRZ username and password first. They are sent only to QRZ, and the password is kept in memory for this page session only.');
    }
    const xml = await qrzPost(
      { username: this.username, password: this.password, agent: AGENT },
      this.fetchFn,
    );
    const session = parseQrzSession(xml);
    if (!session.key) {
      throw new Error(explainQrzError(session.error || 'login failed'));
    }
    this.sessionKey = session.key;
    try { this.sessionStore?.setItem('qrz_session_key', session.key); } catch { /* ignore */ }
    return session;
  }

  // Look up a callsign. Resolves to { found, fields, message } and never
  // throws for ordinary QRZ problems — failures come back as a message so
  // logging is never blocked. Network/CORS failures are reported the
  // same way.
  async lookup(callsign) {
    const call = String(callsign ?? '').trim().toUpperCase();
    if (!call) return { found: false, fields: {}, message: 'Enter a callsign first.' };
    try {
      if (!this.sessionKey) await this.#login();
      let xml = await qrzPost({ s: this.sessionKey, callsign: call, agent: AGENT }, this.fetchFn);
      let result = parseQrzCallsign(xml);

      // Session keys expire without notice; re-login once and retry.
      if (!result.found && /session/i.test(result.error) && this.password) {
        this.sessionKey = '';
        await this.#login();
        xml = await qrzPost({ s: this.sessionKey, callsign: call, agent: AGENT }, this.fetchFn);
        result = parseQrzCallsign(xml);
      }

      if (!result.found) {
        return { found: false, fields: {}, message: explainQrzError(result.error) };
      }
      return { found: true, fields: result.fields, message: `QRZ lookup for ${call} complete.` };
    } catch (err) {
      // fetch() rejects with TypeError on network failure or a CORS block.
      if (err instanceof TypeError) {
        return {
          found: false,
          fields: {},
          message: 'Could not reach QRZ from the browser (network problem, or QRZ is not allowing direct browser calls right now). Logging still works — type the details in yourself.',
        };
      }
      return { found: false, fields: {}, message: err.message || String(err) };
    }
  }
}
