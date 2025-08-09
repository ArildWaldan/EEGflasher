// ==UserScript==
// @name         EEG ESL Flasher — Standalone Tester (session-agnostic)
// @namespace    http://tampermonkey.net/
// @version      1.2.0
// @description  Search EAN → flash ESLs with automatic EEG session bootstrap/keepalive + redirect detection. Works without opening the native UI.
// @match        https://dc.kfplc.com/*
// @connect      eegserver1502.frca.kfplc.com
// @grant        GM_xmlhttpRequest
// @grant        GM_addStyle
// @grant        GM.setValue
// @grant        GM.getValue
// @grant        GM_setValue
// @grant        GM_getValue
// @run-at       document-end
// ==/UserScript==

(function () {
  'use strict';

  // =========================
  // CONFIG
  // =========================
  const FLASH_SERVER_URL = 'http://eegserver1502.frca.kfplc.com:3333';
  const REQUEST_TIMEOUT_MS = 60000;
  const RETRIES_DEFAULT = 2;
  const SEARCH_CONCURRENCY = 6;
  const DEFAULT_FLASH_DURATION_SECONDS = 1800;

  // Session bootstrap/keepalive
  const SESSION_TTL_MS = 4 * 60 * 1000;         // re-seed cookie every 4 min
  const SESSION_BOOT_PATH = '/pda/search';
  let lastSessionBoot = 0;

  // Persisted keys
  const LAST_EANS_KEY = 'eeg_flasher_last_eans';
  const AUTH_CACHE_KEY = 'eeg_flasher_diag_headers_v1'; // diagnostics only

  // =========================
  // LOG UI
  // =========================
  const logStyles = {
    error: 'color:#ff5555;font-weight:bold;',
    warn:  'color:#ffb86c;font-weight:bold;',
    info:  'color:#8be9fd;',
    ok:    'color:#50fa7b;font-weight:bold;',
  };

  const ui = (() => {
    GM_addStyle(`
      .eeg-panel{position:fixed;right:18px;bottom:18px;width:440px;max-height:70vh;z-index:99999;background:#0f172a;color:#e2e8f0;border:1px solid #334155;border-radius:12px;box-shadow:0 10px 30px rgba(0,0,0,.4);display:flex;flex-direction:column;font:13px system-ui,-apple-system,Segoe UI,Roboto,sans-serif}
      .eeg-h{display:flex;align-items:center;gap:8px;padding:10px 12px;border-bottom:1px solid #334155;background:#0b1220;border-top-left-radius:12px;border-top-right-radius:12px}
      .eeg-h b{font-size:13px}
      .eeg-status{margin-left:auto;font-size:11px;color:#94a3b8}
      .eeg-body{padding:12px;display:flex;flex-direction:column;gap:10px}
      .eeg-row{display:flex;gap:8px;align-items:center}
      .eeg-row input[type="text"]{flex:1;padding:8px 10px;background:#0b1220;border:1px solid #334155;border-radius:8px;color:#e2e8f0}
      .eeg-row input[type="number"]{width:120px;padding:8px 10px;background:#0b1220;border:1px solid #334155;border-radius:8px;color:#e2e8f0}
      .eeg-btn{padding:8px 10px;border-radius:8px;border:1px solid #334155;background:#1e293b;color:#e2e8f0;cursor:pointer}
      .eeg-btn:hover{background:#243447}
      .eeg-btn[disabled]{opacity:.55;cursor:not-allowed}
      .eeg-foot{display:flex;gap:8px;align-items:center;flex-wrap:wrap}
      .eeg-log{height:240px;overflow:auto;background:#0b1220;border:1px solid #334155;border-radius:8px;padding:8px;font-family:ui-monospace,SFMono-Regular,Menlo,Monaco,Consolas,monospace;white-space:pre-wrap}
      .eeg-chip{padding:2px 6px;border:1px solid #334155;border-radius:999px;background:#0f172a;color:#94a3b8;font-size:11px}
      .eeg-mini{position:absolute;right:10px;top:8px;background:none;border:none;color:#94a3b8;cursor:pointer;font-size:18px}
    `);
    const el = document.createElement('div');
    el.className = 'eeg-panel';
    el.innerHTML = `
      <div class="eeg-h">
        <b>EEG ESL Flasher — Tester</b>
        <span class="eeg-status" id="eeg-status">Cold start</span>
        <button class="eeg-mini" id="eeg-toggle">–</button>
      </div>
      <div class="eeg-body" id="eeg-body">
        <div class="eeg-row">
          <input id="eeg-eans" type="text" placeholder="EAN or multiple (comma/space/newline)" />
        </div>
        <div class="eeg-row">
          <span>Duration(s):</span>
          <input id="eeg-duration" type="number" min="1" max="7200" value="${DEFAULT_FLASH_DURATION_SECONDS}" />
          <span class="eeg-chip">Server: ${FLASH_SERVER_URL}</span>
        </div>
        <div class="eeg-row eeg-foot">
          <button class="eeg-btn" id="eeg-do">Search & Flash</button>
          <button class="eeg-btn" id="eeg-boot">Re-bootstrap</button>
          <button class="eeg-btn" id="eeg-dump">Dump diag</button>
          <button class="eeg-btn" id="eeg-clear">Clear log</button>
        </div>
        <div id="eeg-log" class="eeg-log" aria-live="polite"></div>
      </div>
    `;
    document.body.appendChild(el);
    const logEl = el.querySelector('#eeg-log');
    const statusEl = el.querySelector('#eeg-status');

    const append = (level, msg, extra) => {
      const time = new Date().toLocaleTimeString();
      const line = document.createElement('div');
      line.textContent = `[${time}] ${msg}` + (extra ? `\n${extra}` : '');
      logEl.appendChild(line);
      logEl.scrollTop = logEl.scrollHeight;
      const style = logStyles[level] || logStyles.info;
      if (extra) console[level === 'error' ? 'error' : 'log'](`%c[EEG] ${msg}`, style, extra);
      else console[level === 'error' ? 'error' : 'log'](`%c[EEG] ${msg}`, style);
    };

    document.getElementById('eeg-toggle').onclick = () => {
      const body = document.getElementById('eeg-body');
      body.style.display = body.style.display === 'none' ? 'flex' : 'none';
    };
    document.getElementById('eeg-clear').onclick = () => { logEl.textContent = ''; };

    return {
      setStatus: (t) => statusEl.textContent = t,
      info: (m, e) => append('info', m, e),
      warn: (m, e) => append('warn', m, e),
      ok:   (m, e) => append('ok', m, e),
      err:  (m, e) => append('error', m, e),
      getEans: () => document.getElementById('eeg-eans').value,
      setEans: (v) => { document.getElementById('eeg-eans').value = v || ''; },
      getDuration: () => parseInt(document.getElementById('eeg-duration').value || `${DEFAULT_FLASH_DURATION_SECONDS}`, 10),
      setBusy: (busy) => {
        document.getElementById('eeg-do').disabled = !!busy;
        document.getElementById('eeg-boot').disabled = !!busy;
        document.getElementById('eeg-dump').disabled = !!busy;
      },
      onAction: (fn) => document.getElementById('eeg-do').onclick = fn,
      onDump:   (fn) => document.getElementById('eeg-dump').onclick = fn,
      onBoot:   (fn) => document.getElementById('eeg-boot').onclick = fn,
    };
  })();

  // =========================
  // Optional: capture app headers for diagnostics (not used for EEG cookies)
  // =========================
  let capturedAuth = { headers: {}, cookie: '' };
  (function installCapture() {
    const originalOpen = XMLHttpRequest.prototype.open;
    const originalSetRequestHeader = XMLHttpRequest.prototype.setRequestHeader;
    const originalSend = XMLHttpRequest.prototype.send;
    XMLHttpRequest.prototype.open = function (method, url) { this._eeg_url = url; return originalOpen.apply(this, arguments); };
    XMLHttpRequest.prototype.setRequestHeader = function (header, value) {
      this._eeg_headers = this._eeg_headers || {};
      this._eeg_headers[header] = value;
      return originalSetRequestHeader.apply(this, arguments);
    };
    XMLHttpRequest.prototype.send = function () {
      this.addEventListener('load', () => {
        if (this.status >= 200 && this.status < 300) {
          try {
            if (this._eeg_headers) {
              for (const [k, v] of Object.entries(this._eeg_headers)) capturedAuth.headers[k] = v;
            }
            capturedAuth.cookie = document.cookie || capturedAuth.cookie; // not used for EEG
            (GM.setValue || GM_setValue)(AUTH_CACHE_KEY, JSON.stringify({ ...capturedAuth, ts: Date.now() })).catch?.(()=>{});
            ui.setStatus('Running');
          } catch {}
        }
      });
      return originalSend.apply(this, arguments);
    };
  })();

  async function loadAuthFromCache() {
    try {
      const raw = (await (GM.getValue || GM_getValue)(AUTH_CACHE_KEY, null));
      if (!raw) return false;
      const a = JSON.parse(raw);
      if (a && a.headers) {
        capturedAuth = { headers: a.headers, cookie: '' };
        ui.info('Diag headers captured (app): ' + Object.keys(capturedAuth.headers).map(k => k.toLowerCase()).sort().join(', '));
        return true;
      }
    } catch {}
    return false;
  }

  // =========================
  // UTILS
  // =========================
  const sleep = (ms) => new Promise(r => setTimeout(r, ms));
  function pLimit(n) {
    const q = []; let active = 0;
    const next = () => {
      if (!q.length || active >= n) return;
      const { fn, resolve, reject } = q.shift(); active++;
      Promise.resolve().then(fn).then(
        v => { active--; resolve(v); next(); },
        e => { active--; reject(e); next(); }
      );
    };
    return (fn) => new Promise((resolve, reject) => { q.push({ fn, resolve, reject }); next(); });
  }
  function parseEansInput(raw) {
    return [...new Set((raw || '').split(/[\s,;\n\r]+/g).map(s => s.trim()).filter(Boolean))];
  }
  const looksLikeSearchPage = (html) =>
    /<title>.*search.*<\/title>|name=["']searchString["']|action=["']\/pda\/search/i.test(html);
  const looksLikeLoginOrDenied = (html) =>
    /login|sign.?in|unauthori[sz]ed|forbidden|access\s*denied|sso|cas|saml/i.test(html);

  function toMsg(e) {
    if (!e) return 'unknown';
    if (typeof e === 'string') return e;
    if (e.responseText) return ('' + e.responseText).slice(0, 500);
    if (e.message) return e.message;
    try { return JSON.stringify(e).slice(0, 500); } catch { return String(e); }
  }

  // =========================
  // GM request wrapper (cookies enabled + referrer set)
  // =========================
  function gmRequest(options, { retries = RETRIES_DEFAULT, backoffMs = 800, label = '' } = {}) {
    const attemptOnce = (n) => new Promise((resolve, reject) => {
      const reqId = Math.random().toString(36).slice(2, 7);
      const logCtx = `${label || options.method || 'REQ'} #${reqId}`;
      ui.info(`${logCtx} → ${options.method || 'GET'} ${options.url}`);
      if (options.headers) ui.info(`${logCtx} headers:`, JSON.stringify(options.headers, null, 2));
      if (options.data) ui.info(`${logCtx} body:`, typeof options.data === 'string' ? options.data.slice(0, 500) : JSON.stringify(options.data).slice(0, 500));

      GM_xmlhttpRequest({
        timeout: REQUEST_TIMEOUT_MS,
        anonymous: false,                           // include cookies
        ...options,
        referrer: options.referrer || `${FLASH_SERVER_URL}${SESSION_BOOT_PATH}`,
        ontimeout: () => {
          ui.warn(`${logCtx} timeout after ${REQUEST_TIMEOUT_MS}ms`);
          reject({ status: 408, statusText: 'Timeout', url: options.url });
        },
        onerror: (e) => {
          ui.err(`${logCtx} network error`, e);
          reject(e || { statusText: 'Failed to fetch', url: options.url });
        },
        onload: (r) => {
          ui.info(`${logCtx} ⇠ status ${r.status} ${r.finalUrl || ''}`);
          const snippet = (r.responseText || '').slice(0, 500);
          if (snippet) ui.info(`${logCtx} resp:`, snippet + (r.responseText.length > 500 ? '…' : ''));
          if (r.status >= 200 && r.status < 300) resolve(r);
          else reject({ status: r.status, responseText: r.responseText, finalUrl: r.finalUrl || options.url });
        }
      });
    });

    return attemptOnce(0).catch(async (e) => {
      for (let n = 1; n <= retries; n++) {
        await sleep(backoffMs * n);
        ui.warn(`Retry ${n}/${retries} for ${options.url}`);
        try { return await attemptOnce(n); } catch (err) { e = err; }
      }
      throw e;
    });
  }

  // =========================
  // EEG session bootstrap / keepalive
  // =========================
  async function ensureEegSession(force = false) {
    const now = Date.now();
    if (!force && (now - lastSessionBoot) < SESSION_TTL_MS) return true;

    const bootStep = async (path, label) => {
      const r = await gmRequest({
        method: 'GET',
        url: `${FLASH_SERVER_URL}${path}`,
        headers: { 'Accept': 'text/html,*/*;q=0.8' }
      }, { retries: 0, label });
      const hdr = (r.responseHeaders || '');
      if (/^set-cookie:\s*jsessionid=/im.test(hdr)) ui.ok(`${label}: new JSESSIONID`);
      if (r.status !== 200) throw new Error(`${label} status ${r.status}`);
      return true;
    };

    ui.info('BOOT: seeding EEG session');
    try {
      await bootStep('/pda/', 'BOOT-1');
      await bootStep(SESSION_BOOT_PATH, 'BOOT-2');
      lastSessionBoot = now;
      ui.ok('EEG session bootstrapped.');
      ui.setStatus('Session OK');
      return true;
    } catch (e) {
      ui.err('EEG session bootstrap failed', toMsg(e));
      ui.setStatus('Session ERROR');
      return false;
    }
  }

  // =========================
  // EEG PDA API calls
  // =========================
  async function executeSearchForBarcodes(ean, _retryOnce = true) {
    const body = `searchString=${encodeURIComponent(ean)}&ajax=1`;
    const r = await gmRequest({
      method: 'POST',
      url: `${FLASH_SERVER_URL}/pda/search/executeSearch`,
      data: body,
      headers: {
        'Accept': '*/*',
        'Content-Type': 'application/x-www-form-urlencoded; charset=UTF-8',
        'X-Requested-With': 'XMLHttpRequest'
      },
      referrer: `${FLASH_SERVER_URL}${SESSION_BOOT_PATH}`
    }, { retries: 0, label: 'SEARCH' }).catch(e => e);

    const finalUrl = r.finalUrl || '';
    const html = r.responseText || '';
    const redirected = !finalUrl.includes('/pda/search/executeSearch');
    const bounced = redirected || r.status !== 200 || looksLikeLoginOrDenied(html) || (looksLikeSearchPage(html) && !html.includes('ESL_'));

    if (bounced && _retryOnce) {
      ui.warn('SEARCH bounced/redirected → force re-bootstrap + one retry');
      await ensureEegSession(true);
      return executeSearchForBarcodes(ean, false);
    }

    if (r.status !== 200) {
      ui.err(`Search failed for EAN ${ean}`, `${r.status}`);
      return [];
    }

    const doc = new DOMParser().parseFromString(html, 'text/html');
    const ids = Array.from(doc.querySelectorAll('tr[id^="ESL_"]')).map(tr => tr.id.replace('ESL_', '').trim());
    ui.info(`Parsed ${ids.length} ESL barcodes for EAN ${ean}`);
    return ids;
  }

  async function startFlashForBarcodes(barcodes, durationSec, _retryOnce = true) {
    if (!barcodes || !barcodes.length) {
      ui.warn('No barcodes to flash.');
      return { ok: false, status: 0 };
    }
    const p = barcodes.map(b => `barcodes=${encodeURIComponent(b)}`).join('&');
    const url = `${FLASH_SERVER_URL}/pda/search/startFlash?${p}&duration=${encodeURIComponent(durationSec)}&_=${Date.now()}`;

    const r = await gmRequest({
      method: 'GET',
      url,
      headers: {
        'Accept': '*/*',
        'X-Requested-With': 'XMLHttpRequest'
      },
      referrer: `${FLASH_SERVER_URL}${SESSION_BOOT_PATH}`
    }, { retries: 0, label: 'FLASH' }).catch(e => e);

    const finalUrl = r.finalUrl || '';
    const redirected = !finalUrl.includes('/pda/search/startFlash');

    if ((redirected || r.status !== 200) && _retryOnce) {
      ui.warn('FLASH bounced/redirected → force re-bootstrap + one retry');
      await ensureEegSession(true);
      return startFlashForBarcodes(barcodes, durationSec, false);
    }

    if (r.status !== 200) {
      ui.err(`Flash request failed`, `${r.status}`);
      return { ok: false, status: r.status };
    }

    ui.ok(`Flash started for ${barcodes.length} ESL(s), duration=${durationSec}s`);
    return { ok: true, status: 200 };
  }

  // =========================
  // FLOW
  // =========================
  async function searchAndFlash(eans, durationSec) {
    if (!eans.length) { ui.warn('No EAN provided.'); return; }

    // Always seed/refresh session first
    await ensureEegSession();

    // Searches in parallel
    const limit = pLimit(SEARCH_CONCURRENCY);
    ui.info(`Starting search for ${eans.length} EAN(s)…`);
    const lists = await Promise.all(eans.map(e => limit(() => executeSearchForBarcodes(e))));
    const uniqueBarcodes = [...new Set(lists.flat().filter(Boolean))];

    if (!uniqueBarcodes.length) {
      ui.warn('No ESL barcodes found. Check EAN or store context on EEG.');
      return;
    }

    ui.info(`Unique ESL barcodes to flash: ${uniqueBarcodes.length}`);
    await startFlashForBarcodes(uniqueBarcodes, durationSec);
  }

  // =========================
  // BOOT
  // =========================
  (async function boot() {
    ui.info('EEG flasher panel loaded.');
    await loadAuthFromCache(); // diagnostics only
    ui.setStatus('Ready');

    // Prefill last EANs
    const last = await (GM.getValue || GM_getValue)(LAST_EANS_KEY, '');
    if (last) ui.setEans(last);

    // Manual re-bootstrap
    ui.onBoot(async () => {
      ui.setBusy(true);
      try { await ensureEegSession(true); } finally { ui.setBusy(false); }
    });

    // Dump diag
    ui.onDump(() => {
      ui.info('Diag — captured app headers (not used for EEG):', JSON.stringify(capturedAuth.headers || {}, null, 2));
      ui.info('Diag — last EEG session boot:', lastSessionBoot ? new Date(lastSessionBoot).toLocaleString() : 'never');
    });

    // Main action
    ui.onAction(async () => {
      try {
        ui.setBusy(true);
        const raw = ui.getEans();
        const eans = parseEansInput(raw);
        const duration = ui.getDuration() || DEFAULT_FLASH_DURATION_SECONDS;
        await (GM.setValue || GM_setValue)(LAST_EANS_KEY, raw);
        ui.info(`Input parsed → ${eans.length} EAN(s). Duration=${duration}s`);
        await searchAndFlash(eans, duration);
      } catch (e) {
        ui.err('Unhandled error in action', toMsg(e));
      } finally {
        ui.setBusy(false);
      }
    });

    // Keepalive
    setInterval(() => { ensureEegSession(false).catch(()=>{}); }, 120000); // every 2 min
  })();
})();
