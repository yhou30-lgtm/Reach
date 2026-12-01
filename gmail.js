/* Draft in Gmail. Loaded after app.js.
   Default: opens a Gmail compose window with the recipient, subject and text filled in. Gmail saves it as a draft.
   Optional: if config.js has googleClientId, one click asks Gmail to create the draft directly (Gmail API, drafts.create),
   after Google shows its own permission screen. The access token lives in memory only. Reach never sends mail. */
(() => {
'use strict';
const C = window.ReachCore;
if (!C) return;
const CFG = window.REACH_CONFIG || {};
const SCOPE = 'https://www.googleapis.com/auth/gmail.compose';
const MAX_LINK = 7000;          // longer links can be refused by browsers and servers
const apiEnabled = () => !!(CFG.googleClientId && String(CFG.googleClientId).trim());

/* ---------- helpers ---------- */
const cleanLine = s => String(s == null ? '' : s).replace(/[\r\n\u2028\u2029]+/g, ' ').trim();
function cleanTo(s) {
  const v = cleanLine(s);
  return /^[^\s@<>,;"]+@[^\s@<>,;"]+\.[^\s@<>,;"]+$/.test(v) ? v : '';
}
const utf8 = s => new TextEncoder().encode(s);
function b64(bytes) {
  let bin = '';
  for (let i = 0; i < bytes.length; i += 0x8000) bin += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000));
  return btoa(bin);
}
const b64url = s => s.replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');

// A plain-text email in standard form. Subject and body are base64 encoded, so any language or emoji is safe.
function buildMime({ to, subject, body }) {
  const lines = [];
  if (to) lines.push('To: ' + to);
  lines.push('Subject: =?UTF-8?B?' + b64(utf8(subject)) + '?=');
  lines.push('MIME-Version: 1.0', 'Content-Type: text/plain; charset="UTF-8"', 'Content-Transfer-Encoding: base64', '');
  lines.push(b64(utf8(body.replace(/\r?\n/g, '\r\n'))).replace(/(.{76})/g, '$1\r\n'));
  return lines.join('\r\n');
}
const toRaw = m => b64url(b64(utf8(buildMime(m))));

/* ---------- compose link ---------- */
function composeUrl({ to, subject, body }, withBody = true) {
  const enc = encodeURIComponent;
  return 'https://mail.google.com/mail/?view=cm&fs=1' + (to ? '&to=' + enc(to) : '') + '&su=' + enc(subject) + (withBody ? '&body=' + enc(body) : '');
}
async function copy(text) {
  try { await navigator.clipboard.writeText(text); return true; } catch (e) { return false; }
}
async function openCompose(m) {
  let url = composeUrl(m);
  let note = '';
  if (url.length > MAX_LINK) {
    const ok = await copy(m.body);
    url = composeUrl(m, false);
    note = ok ? ' The email was too long for a link, so it was copied. Paste it into the message.' : ' The email was too long for a link. Copy it from Reach and paste it into the message.';
  }
  const w = window.open(url, '_blank', 'noopener');
  if (!w) { C.toast('Your browser blocked the new tab. Allow pop-ups for this site and try again.'); return false; }
  C.toast('Opened Gmail. It saves the draft for you.' + note);
  return true;
}

/* ---------- Gmail API ---------- */
let gisPromise = null, token = null, tokenExp = 0;
function loadGis() {
  if (window.google && window.google.accounts && window.google.accounts.oauth2) return Promise.resolve();
  if (gisPromise) return gisPromise;
  gisPromise = new Promise((resolve, reject) => {
    const s = document.createElement('script');
    s.src = 'https://accounts.google.com/gsi/client';
    s.async = true;
    s.onload = () => resolve();
    s.onerror = () => { gisPromise = null; reject(new Error('Google sign-in could not load. A browser extension or network filter may be blocking it.')); };
    document.head.append(s);
  });
  return gisPromise;
}
function getToken(force) {
  if (!force && token && Date.now() < tokenExp) return Promise.resolve(token);
  return loadGis().then(() => new Promise((resolve, reject) => {
    const client = window.google.accounts.oauth2.initTokenClient({
      client_id: String(CFG.googleClientId).trim(),
      scope: SCOPE,
      callback: resp => {
        if (resp.error) { reject(new Error(resp.error === 'access_denied' ? 'Permission was not given.' : (resp.error_description || resp.error))); return; }
        token = resp.access_token;
        tokenExp = Date.now() + Math.max(60, (Number(resp.expires_in) || 3600) - 60) * 1000;
        resolve(token);
      },
      error_callback: err => reject(new Error(err && err.type === 'popup_closed' ? 'The Google window was closed.' : (err && err.message) || 'Google sign-in failed.'))
    });
    client.requestAccessToken();
  }));
}
async function createDraft(m, retry = true) {
  const t = await getToken(false);
  const res = await fetch('https://gmail.googleapis.com/gmail/v1/users/me/drafts', {
    method: 'POST',
    headers: { Authorization: 'Bearer ' + t, 'Content-Type': 'application/json' },
    body: JSON.stringify({ message: { raw: toRaw(m) } })
  });
  if (res.status === 401 && retry) { token = null; tokenExp = 0; return createDraft(m, false); }
  if (!res.ok) {
    let msg = '';
    try { msg = (await res.json()).error.message || ''; } catch (e) { /* ignore */ }
    throw new Error(msg || `Gmail returned an error (${res.status}).`);
  }
  return res.json();
}

/* ---------- public ---------- */
async function draft(opts, btn) {
  const m = { to: cleanTo(opts.to), subject: cleanLine(opts.subject), body: String(opts.body == null ? '' : opts.body) };
  if (!m.subject && !m.body.trim()) { C.toast('There is nothing to draft yet.'); return; }
  if (!apiEnabled()) { await openCompose(m); return; }
  if (btn) btn.disabled = true;
  try {
    await createDraft(m);
    C.toast('Saved to your Gmail drafts.');
  } catch (e) {
    C.toast('Could not save to Gmail directly: ' + (e.message || 'unknown error') + ' Opening a Gmail message instead.');
    await openCompose(m);
  } finally {
    if (btn) btn.disabled = false;
  }
}

window.ReachGmail = { draft, apiEnabled };
})();
