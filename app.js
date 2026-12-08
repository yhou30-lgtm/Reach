(() => {
'use strict';

/* ---------- helpers ---------- */
const SVGNS = 'http://www.w3.org/2000/svg';
// Lucide icons (see icons.js). Built with the DOM API, never parsed from strings.
function icon(name) {
  const svg = document.createElementNS(SVGNS, 'svg');
  for (const [k, v] of Object.entries({ viewBox: '0 0 24 24', fill: 'none', stroke: 'currentColor', 'stroke-width': '2', 'stroke-linecap': 'round', 'stroke-linejoin': 'round', 'aria-hidden': 'true', class: 'ic' })) svg.setAttribute(k, v);
  for (const [tag, attrs] of (window.ICONS && window.ICONS[name]) || []) {
    const el = document.createElementNS(SVGNS, tag);
    for (const [k, v] of Object.entries(attrs)) el.setAttribute(k, v);
    svg.append(el);
  }
  return svg;
}
const $ = (s, r = document) => r.querySelector(s);
const $$ = (s, r = document) => [...r.querySelectorAll(s)];

// Builds DOM nodes with textContent only, so user text is never parsed as HTML.
function h(tag, props = {}, ...kids) {
  const e = document.createElement(tag);
  for (const [k, v] of Object.entries(props)) {
    if (v == null || v === false) continue;
    if (k === 'class') e.className = v;
    else if (k.startsWith('on')) e.addEventListener(k.slice(2), v);
    else e.setAttribute(k, v);
  }
  for (const k of kids.flat()) {
    if (k == null || k === false) continue;
    e.append(k.nodeType ? k : document.createTextNode(String(k)));
  }
  return e;
}

const pad = n => String(n).padStart(2, '0');
const isoOf = d => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
const today = () => isoOf(new Date());
const uid = () => {
  if (crypto.randomUUID) return crypto.randomUUID();
  const b = crypto.getRandomValues(new Uint8Array(16));
  b[6] = (b[6] & 0x0f) | 0x40; b[8] = (b[8] & 0x3f) | 0x80;
  const x = [...b].map(v => v.toString(16).padStart(2, '0')).join('');
  return `${x.slice(0, 8)}-${x.slice(8, 12)}-${x.slice(12, 16)}-${x.slice(16, 20)}-${x.slice(20)}`;
};
const isUuid = s => /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(s || '');
const isIso = s => /^\d{4}-\d{2}-\d{2}$/.test(s || '');
function addDays(iso, n) {
  const d = new Date(iso + 'T12:00:00');
  d.setDate(d.getDate() + n);
  return isoOf(d);
}
function fmtDate(iso) {
  if (!iso) return '';
  const d = new Date(iso + 'T12:00:00');
  if (isNaN(d)) return '';
  const opts = { month: 'short', day: 'numeric' };
  if (d.getFullYear() !== new Date().getFullYear()) opts.year = 'numeric';
  return d.toLocaleDateString('en-US', opts);
}

async function copyText(text, btn) {
  try {
    await navigator.clipboard.writeText(text);
  } catch (e) {
    const t = h('textarea', { style: 'position:fixed;opacity:0' });
    t.value = text;
    document.body.append(t);
    t.select();
    document.execCommand('copy');
    t.remove();
  }
  if (btn) {
    const old = btn.textContent;
    btn.textContent = 'Copied';
    setTimeout(() => { btn.textContent = old; }, 1400);
  }
  toast('Copied to clipboard');
}
let toastTimer;
function toast(msg) {
  document.querySelectorAll('.toast').forEach(t => t.remove());
  const t = h('div', { class: 'toast', role: 'status' }, msg);
  document.body.append(t);
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => t.remove(), 2200);
}

/* ---------- storage ---------- */
const KEY_CONTACTS = 'reach.v1.contacts';
const KEY_PROFILE = 'reach.v1.profile';
let memoryFallback = {};
function load(key, fallback) {
  try {
    const raw = localStorage.getItem(key);
    return raw ? JSON.parse(raw) : fallback;
  } catch (e) { return memoryFallback[key] ?? fallback; }
}
function save(key, val) {
  try { localStorage.setItem(key, JSON.stringify(val)); }
  catch (e) { memoryFallback[key] = val; }
}

const normalize = c => { if (!Array.isArray(c.history)) c.history = []; if (!Array.isArray(c.tags)) c.tags = []; return c; };
const loadGuest = () => { const l = load(KEY_CONTACTS, []); return (Array.isArray(l) ? l : []).map(normalize); };

// Accounts: switched on only when config.js has a Supabase URL and key.
const CFG = window.REACH_CONFIG || {};
let sbStartupError = '';
const sb = (() => {
  if (!(CFG.supabaseUrl && CFG.supabaseKey)) return null;
  if (!window.supabase || !window.supabase.createClient) {
    sbStartupError = 'Accounts are set up, but the sign-in code did not load (vendor/supabase.js). A browser extension, a network filter or an old cached copy can cause this. Try a private window.';
    return null;
  }
  try {
    return window.supabase.createClient(CFG.supabaseUrl, CFG.supabaseKey, { auth: { persistSession: true, autoRefreshToken: true, detectSessionInUrl: true } });
  } catch (e) {
    sbStartupError = 'Accounts are set up, but sign-in failed to start: ' + (e && e.message ? e.message : 'unknown error');
    return null;
  }
})();
let user = null;            // the signed-in user, or null for guest mode
let synced = new Map();     // contact id -> JSON last saved to the account
let saveChain = Promise.resolve();

let contacts = loadGuest();

function setSyncError(msg) {
  const b = $('#sync-banner');
  b.textContent = msg || '';
  b.hidden = !msg;
}
const jsonOf = c => { const { id, ...rest } = c; return JSON.stringify(rest); };

// Guests save to the browser. Signed-in users save to their account only,
// so one person's contacts are never left behind in the browser of a shared computer.
function saveContacts() {
  if (!user) { save(KEY_CONTACTS, contacts); return; }
  saveChain = saveChain.then(async () => {
    if (!user) return;
    const owner = user.id;
    const seen = new Set();
    const rows = [];
    for (const c of contacts) {
      seen.add(c.id);
      const json = jsonOf(c);
      if (synced.get(c.id) !== json) {
        const { id, ...data } = c;
        rows.push({ row: { id, user_id: owner, data, updated_at: new Date().toISOString() }, json });
      }
    }
    const gone = [...synced.keys()].filter(id => !seen.has(id));
    try {
      if (rows.length) {
        const { error } = await sb.from('contacts').upsert(rows.map(r => r.row), { onConflict: 'user_id,id' });
        if (error) throw error;
        rows.forEach(r => synced.set(r.row.id, r.json));
      }
      if (gone.length) {
        const { error } = await sb.from('contacts').delete().in('id', gone);
        if (error) throw error;
        gone.forEach(id => synced.delete(id));
      }
      setSyncError('');
    } catch (e) {
      setSyncError('Could not save to your account. Your latest change is only on this screen. Check your connection and make another change to retry. (' + (e.message || 'unknown error') + ')');
    }
  });
}

async function loadCloud() {
  let all = [];
  for (let from = 0; ; from += 1000) {
    const { data, error } = await sb.from('contacts').select('id,data').order('id').range(from, from + 999);
    if (error) {
      setSyncError('Could not load your contacts: ' + error.message);
      contacts = []; synced = new Map();
      return;
    }
    all = all.concat(data);
    if (data.length < 1000) break;
  }
  contacts = all.map(r => normalize({ ...r.data, id: r.id }));
  synced = new Map(contacts.map(c => [c.id, jsonOf(c)]));
  setSyncError('');
}

const STATUSES = ['Emailed', 'Replied', 'Talked', 'Inactive'];
const TYPES = ['Emailed', 'Replied', 'Call or coffee chat', 'Follow-up sent', 'Note'];
const TYPE_STATUS = { 'Emailed': 'Emailed', 'Replied': 'Replied', 'Call or coffee chat': 'Talked' };
const hist = c => (c.history || []).map((e, i) => [e, i]).sort((a, b) => a[0].date.localeCompare(b[0].date) || a[1] - b[1]).map(x => x[0]);

/* ---------- contact helpers: tags and awaiting replies ---------- */
const PRESET_TAGS = ['Alumni', 'Investment Banking', 'Consulting', 'Venture Capital', 'Recruiter', 'Mentor', 'Referral', 'Met at event'];
const tagsOf = c => Array.isArray(c.tags) ? c.tags : [];
const splitTags = s => [...new Set((Array.isArray(s) ? s : String(s || '').split(/[,;]/)).map(x => String(x).trim()).filter(Boolean))];
const SENT_TYPES = ['Emailed', 'Follow-up sent'];
const HEARD_TYPES = ['Replied', 'Call or coffee chat'];
// Date of your latest email or follow-up when nothing (a reply or a chat) is logged after it. Empty if not waiting.
function awaitingSince(c) {
  if (c.status === 'Inactive') return '';
  const es = hist(c);
  const lastSent = es.filter(e => SENT_TYPES.includes(e.type)).pop();
  if (!lastSent) return '';
  return es.some(e => HEARD_TYPES.includes(e.type) && e.date >= lastSent.date) ? '' : lastSent.date;
}
const tagRow = c => (tagsOf(c).length || c.priority === 'high')
  ? h('div', { class: 'tagrow' }, c.priority === 'high' ? h('span', { class: 'tag hi' }, 'High priority') : null, tagsOf(c).map(x => h('span', { class: 'tag t' }, x)))
  : null;

/* ---------- email generator ---------- */
const ph = (v, hint) => (v && v.trim()) ? v.trim() : `[${hint}]`;
let variant = 0;

function buildEmail(f) {
  const you = ph(f.yourName, 'your name');
  const about = ph(f.about, 'who you are, e.g. a first-year student at your school');
  const to = ph(f.toName, 'their name');
  const firm = (f.toFirm || '').trim();
  const role = (f.toRole || '').trim();
  const detail = (f.connDetail || '').trim();
  const why = ph(f.why, 'your field of interest');
  const conv = f.tone === 'conversational';
  const standard = f.len === 'standard';
  const v = variant;

  const greeting = conv ? `Hi ${to.split(' ')[0].replace(/^\[.*$/, '[their first name]')},` : `Dear ${to},`;
  const intro = `My name is ${you}, and I am ${about}.`;

  let connection, subject;
  switch (f.connType) {
    case 'referral':
      connection = `${ph(detail, 'name of the person who suggested it')} suggested that I contact you.`;
      subject = `${ph(detail, 'mutual contact')} suggested I reach out`;
      break;
    case 'event':
      connection = `I enjoyed meeting you at ${ph(detail, 'the event')}.`;
      subject = `Following up from ${ph(detail, 'the event')}`;
      break;
    case 'cold':
      connection = `I came across your profile${firm ? ` and was interested in your work${role ? ` as ${role}` : ''} at ${firm}` : ''}.` + (detail ? ` ${detail.replace(/\.*$/, '.')}` : '');
      subject = firm ? `Student interested in your work at ${firm}` : 'Student interested in your work';
      break;
    default:
      connection = `I saw that you ${ph(detail, 'what you share, e.g. also attended my school')}` + (firm ? `, and that you now work at ${firm}${role ? ` as ${role}` : ''}.` : '.');
      subject = firm ? `Question about your path to ${firm}` : 'Question about your path';
  }

  const extras = [];
  const work = (f.theirWork || '').trim(), back = (f.theirBackground || '').trim(), shared = (f.sharedInterest || '').trim();
  if (work) extras.push(`I was especially interested in ${work}.`);
  if (back) extras.push(`I noticed that you ${back}.`);
  if (shared) extras.push(`We also share an interest in ${shared}.`);
  const group = (f.sharedGroup || '').trim();
  if (group && f.connType !== 'alumni') extras.push(`We are also both connected to ${group}.`);
  const used = standard ? extras : extras.slice(0, 1);

  const interest = v === 2
    ? `I am reaching out because I am interested in ${why}.`
    : `I am interested in ${why}, and I would value hearing about your experience${firm ? ` at ${firm}` : ''}.`;

  let ask;
  switch (f.ask) {
    case 'advice':
      ask = ['I would be grateful for any advice you could share by email, whichever is easier for you.',
        'Would you be willing to share a few thoughts by email? Any advice would help.',
        'If it is easier, even a short reply with your advice would mean a lot.'][v];
      break;
    case 'resume':
      ask = [`Would you be willing to look at my resume and tell me how I could improve it for roles in ${why}? I can send it over if that is helpful.`,
        `I would appreciate your honest feedback on my resume for ${why}. May I send it to you?`,
        `Could I send you my resume for a quick review? I am preparing for ${why} and would value your view.`][v];
      break;
    case 'referral':
      ask = [`I am interested in applying to ${firm || '[firm]'}. Would you be open to advising me on the application, and to referring me if you think I am a fit?`,
        `I am planning to apply to ${firm || '[firm]'}. Could you share how you would approach the application, and whether a referral would be appropriate?`,
        `Would you be willing to give me guidance on applying to ${firm || '[firm]'}? If you think I am a fit, a referral would be very helpful.`][v];
      break;
    default:
      ask = conv
        ? ['Would you be open to a quick 20 minute call in the next few weeks?',
          'Do you have 20 minutes for a call sometime in the next few weeks?',
          'Could we find 20 minutes to talk in the next couple of weeks?'][v]
        : ['Would you have about 20 minutes in the next few weeks for a short call?',
          'Would you be open to a 20 minute call at a time that suits you?',
          'May I ask for 20 minutes of your time in the coming weeks?'][v];
  }

  const opening = v === 1
    ? [connection, intro, ...used].join(' ')
    : [intro, connection, ...used].join(' ');

  const paras = [greeting, '', opening, '', interest + ' ' + ask];
  if (standard) paras.push('', 'I know your time is limited, so I am happy to work around your schedule.');
  paras.push('', standard ? 'Thank you for considering it.' : 'Thank you.');
  paras.push('', conv ? 'Best,' : 'Best regards,', you);

  return { subject, body: paras.join('\n') };
}

// Plain-language reasons the draft should work, based only on what the draft actually contains.
function whyItWorks(f) {
  const out = [];
  const t = s => (s || '').trim();
  const standard = f.len === 'standard';
  const conn = { alumni: 'a shared school or group', referral: 'a mutual contact who suggested you write', event: 'meeting at an event' }[f.connType];
  if (conn && (f.connType !== 'alumni' || t(f.connDetail) || t(f.sharedGroup))) {
    out.push(['It opens with a connection.', `A reply is more likely when the person sees why you chose them. Here: ${conn}.`]);
  } else if (!conn && t(f.sharedGroup)) {
    out.push(['It opens with a connection.', `A reply is more likely when the person sees why you chose them. Here: you are both connected to ${t(f.sharedGroup)}.`]);
  } else if (!conn) {
    out.push(['It gives a reason for picking them.', t(f.toFirm) ? `It names their work at ${t(f.toFirm)}. Adding a shared school or interest would make it stronger.` : 'Add their firm or a shared school or interest to make the reason stronger.']);
  }
  const extras = [t(f.theirWork), t(f.theirBackground), t(f.sharedInterest), f.connType !== 'alumni' ? t(f.sharedGroup) : ''].filter(Boolean);
  const shown = standard ? extras.length : Math.min(extras.length, 1);
  if (shown) out.push(['It shows you read about them.', 'A detail only they would have, such as their work or background, tells them this was not mass sent.' + (!standard && extras.length > 1 ? ' Choose Standard length to include all of your details.' : '')]);
  else out.push(['It could be more specific.', 'Fill in "Make it specific" with one thing you noticed about them.']);
  if (t(f.why)) out.push(['It states your interest.', `They can tell what you want to learn about (${t(f.why)}), so they can decide if they can help.`]);
  out.push(['It makes one small, clear request.', { call: 'A 20 minute call is easy to say yes to.', advice: 'A reply by email takes them only a few minutes.', resume: 'Reviewing a resume is a bounded favor.', referral: 'It asks for guidance first, and mentions a referral only if they think you fit.' }[f.ask] || 'One request, easy to answer.']);
  out.push(standard ? ['It stays brief.', 'It is a little longer, so edit it down if it still feels long.'] : ['It is short.', 'Busy people read short emails more often.']);
  return out;
}
function renderWhy(f) {
  $('#why').replaceChildren(
    h('h2', { class: 'h2s' }, 'Why this email works'),
    h('ul', {}, ...whyItWorks(f).map(([a, b]) => h('li', {}, h('b', {}, a + ' '), b))));
}

/* ---------- empty states ---------- */
function emptyState(iconName, title, text, ...actions) {
  return h('div', { class: 'emptybox compact' }, icon(iconName), h('h3', {}, title), h('p', {}, text), actions.length ? h('div', { class: 'actions' }, actions) : null);
}
const writeBtn = label => h('a', { class: 'btn sm', href: '#/writer' }, icon('pen-line'), label);

/* ---------- routing ---------- */
const VIEWS = ['home', 'dashboard', 'writer', 'contacts', 'profile', 'followups', 'account', 'settings', 'privacy', 'recruit', 'contactpage'];
function where() {
  const parts = location.hash.replace(/^#\/?/, '').split('/');
  let name = parts[0] || 'home';
  let arg = null;
  if (name === 'contact' && !parts[1]) name = 'contactpage';
  else if (name === 'contact') { name = 'profile'; arg = decodeURIComponent(parts[1] || ''); }
  if (name === 'templates') { name = 'writer'; history.replaceState(null, '', '#/writer'); }
  if (name === 'recruit') arg = parts.slice(1).join('/');
  if (!VIEWS.includes(name)) name = 'home';
  return { name, arg };
}
function render() {
  const { name, arg } = where();
  $$('[data-view]').forEach(s => { s.hidden = s.dataset.view !== name; });
  document.body.classList.toggle('landing', name === 'home');
  closeMenu();
  const navName = name === 'profile' ? 'contacts' : name;
  $$('[data-nav]').forEach(a => a.classList.toggle('on', a.dataset.nav === navName));
  if (name === 'contacts') renderContacts();
  if (name === 'followups') renderFollowups();
  if (name === 'dashboard') renderDashboard();
  if (name === 'profile') renderProfile(arg);
  if (name === 'account') renderAccount();
  if (name === 'settings') fillSettings();
  if (name === 'writer') syncWriterProfile();
  $('#recruit-sub').hidden = name !== 'recruit';
  if (name === 'recruit' && window.Recruit) window.Recruit.render(arg);
  updateBadge();
  updateAuthUi();
}
window.addEventListener('hashchange', () => { render(); window.scrollTo(0, 0); });
function closeMenu() {
  document.body.classList.remove('menu-open');
  $('#menu-btn').setAttribute('aria-expanded', 'false');
}
$('#menu-btn').addEventListener('click', () => {
  const open = document.body.classList.toggle('menu-open');
  $('#menu-btn').setAttribute('aria-expanded', String(open));
});
$('#scrim').addEventListener('click', closeMenu);
$('#side').addEventListener('click', e => { if (e.target.closest('a')) closeMenu(); });
document.addEventListener('keydown', e => { if (e.key === 'Escape') closeMenu(); });
$$('i[data-icon]').forEach(i => i.replaceWith(icon(i.dataset.icon)));
const refreshAll = render;

/* ---------- writer view ---------- */
const wf = $('#writer-form');
const outSubject = $('#out-subject');
const outBody = $('#out-body');
const tplPick = $('#tpl-pick');
const profile = load(KEY_PROFILE, {});
const CONN_HINTS = {
  alumni: ['What you share', 'also attended my school, or graduated from X in 2019'],
  referral: ['Who suggested it', 'Alex Poe'],
  event: ['Which event', 'the finance club panel'],
  cold: ['Anything specific you noticed (optional)', 'Your recent talk on valuation was helpful']
};

function formValues() {
  const o = {};
  new FormData(wf).forEach((v, k) => { o[k] = v; });
  return o;
}
function updateConnLabel() {
  const [label, example] = CONN_HINTS[wf.connType.value];
  $('#conn-detail-label').firstChild.textContent = label;
  wf.connDetail.placeholder = example;
}
const TPL_DEFAULT = 'Pick one to load a ready-made email you can edit. Or fill in the form and the draft writes itself.';
function generate() {
  tplPick.value = '';
  $('#tpl-note').textContent = TPL_DEFAULT;
  const f = formValues();
  save(KEY_PROFILE, { yourName: f.yourName, about: f.about });
  const e = buildEmail(f);
  outSubject.value = e.subject;
  outBody.value = e.body;
  renderWhy(f);
  checkBrackets();
  $('#shorter').textContent = wf.len.value === 'short' ? 'Make it longer' : 'Make it shorter';
  $('#chatty').textContent = wf.tone.value === 'conversational' ? 'More professional' : 'More conversational';
}
function syncWriterProfile() {
  const p = load(KEY_PROFILE, {});
  if (wf.yourName.value !== (p.yourName || '') || wf.about.value !== (p.about || '')) {
    wf.yourName.value = p.yourName || '';
    wf.about.value = p.about || '';
    generate();
  }
}
function checkBrackets() {
  const w = $('#out-warn');
  const n = (outSubject.value + outBody.value).match(/\[[^\]]+\]/g);
  w.hidden = !n;
  if (n) w.textContent = `Still to fill in: ${n.length} item${n.length > 1 ? 's' : ''} in [brackets].`;
}
wf.yourName.value = profile.yourName || '';
wf.about.value = profile.about || '';
wf.addEventListener('input', e => { if (e.target.name === 'connType') updateConnLabel(); generate(); });
wf.addEventListener('submit', e => e.preventDefault());
outSubject.addEventListener('input', checkBrackets);
outBody.addEventListener('input', checkBrackets);
$('#regen').addEventListener('click', generate);
$$('[data-variant]').forEach(b => b.addEventListener('click', () => {
  variant = Number(b.dataset.variant);
  $$('[data-variant]').forEach(x => x.classList.toggle('on', x === b));
  generate();
}));
$('#shorter').addEventListener('click', () => { wf.len.value = wf.len.value === 'short' ? 'standard' : 'short'; generate(); });
$('#chatty').addEventListener('click', () => { wf.tone.value = wf.tone.value === 'conversational' ? 'professional' : 'conversational'; generate(); });
$('#copy-email').addEventListener('click', e => copyText(`Subject: ${outSubject.value}\n\n${outBody.value}`, e.currentTarget));
$('#gmail-draft').addEventListener('click', e => {
  const f = formValues();
  if (window.ReachGmail) window.ReachGmail.draft({ to: f.toEmail, subject: outSubject.value, body: outBody.value }, e.currentTarget);
});
$('#save-contact').addEventListener('click', () => {
  const f = formValues();
  openContactDialog({
    name: f.toName, email: f.toEmail || '', firm: f.toFirm, role: f.toRole,
    status: 'Emailed', firstContact: today(), lastContact: today(), nextFollowUp: addDays(today(), 7),
    notes: f.why ? `Wrote about ${f.why}.` : '',
    history: [{ id: uid(), date: today(), type: 'Emailed', text: outSubject.value.trim() }]
  });
});
updateConnLabel();
generate();

/* ---------- template picker (in the writer) ---------- */
function renderTemplates() {
  const sits = [...new Set(window.TEMPLATES.map(t => t.situation))];
  const mine = window.MyTemplates ? window.MyTemplates.list() : [];
  tplPick.replaceChildren(
    h('option', { value: '' }, 'My answers (the form below)'),
    ...(mine.length ? [h('optgroup', { label: 'My templates' }, ...mine.map(t => h('option', { value: 'my:' + t.id }, t.name)))] : []),
    ...sits.map(s => h('optgroup', { label: s },
      ...window.TEMPLATES.filter(t => t.situation === s).map(t => h('option', { value: t.id }, t.title)))));
}
// Fills [Name], [Your name] and [firm] in one of My templates from the writer form. Other brackets stay.
function fillMine(text, f) {
  const vals = { 'name': f.toName, 'your name': f.yourName, 'firm': f.toFirm };
  return String(text || '').replace(/\[(name|your name|firm)\]/gi, (m, k) => String(vals[k.toLowerCase()] || '').trim() || m);
}
tplPick.addEventListener('change', () => {
  const mine = tplPick.value.startsWith('my:') && window.MyTemplates ? window.MyTemplates.list().find(x => 'my:' + x.id === tplPick.value) : null;
  const t = mine ? { ...mine, title: mine.name } : window.TEMPLATES.find(x => x.id === tplPick.value);
  if (!t) { generate(); return; }
  const f = formValues();
  outSubject.value = mine ? fillMine(t.subject, f) : t.subject;
  outBody.value = mine ? fillMine(t.body, f) : t.body;
  $('#why').replaceChildren();
  $('#tpl-note').textContent = mine
    ? `Loaded "${t.title}" from My templates. [Name], [Your name] and [firm] are filled from the form where you typed them. Replace everything else in [brackets]. Typing in the form goes back to your answers.`
    : `Loaded "${t.title}". Replace everything in [brackets]. Typing in the form goes back to your answers.`;
  checkBrackets();
});

/* ---------- contact dialog ---------- */
const dlg = $('#contact-dialog');
const cf = $('#contact-form');
let pendingHistory = [];
cf.status.replaceChildren(...STATUSES.map(s => h('option', { value: s }, s)));
$('#c-status').append(...STATUSES.map(s => h('option', { value: s }, s)));

const tagChips = $('#tag-chips');
function drawTagChips() {
  const cur = splitTags(cf.tags.value);
  tagChips.replaceChildren(...PRESET_TAGS.map(t => h('button', { class: 'chip' + (cur.includes(t) ? ' on' : ''), type: 'button', onclick: () => {
    const now = splitTags(cf.tags.value);
    cf.tags.value = (now.includes(t) ? now.filter(x => x !== t) : [...now, t]).join(', ');
    drawTagChips();
  } }, t)));
}
cf.tags.addEventListener('input', drawTagChips);
function openContactDialog(c = {}) {
  cf.reset();
  pendingHistory = c.id ? [] : (c.history || []);
  $('#dlg-title').textContent = c.id ? 'Edit contact' : 'Add contact';
  for (const el of cf.elements) {
    if (!el.name) continue;
    el.value = el.name === 'tags' ? tagsOf(c).join(', ') : (c[el.name] ?? (el.name === 'status' ? 'Emailed' : ''));
  }
  drawTagChips();
  if (!dlg.open) dlg.showModal();
}
cf.addEventListener('submit', e => {
  if (!(e.submitter && e.submitter.value === 'save')) return;
  const o = {};
  new FormData(cf).forEach((v, k) => { o[k] = String(v).trim(); });
  if (!o.name) return;
  o.tags = splitTags(o.tags);
  if (o.priority !== 'high') o.priority = '';
  if (o.id) {
    const i = contacts.findIndex(c => c.id === o.id);
    if (i >= 0) contacts[i] = { ...contacts[i], ...o };
  } else {
    o.id = uid();
    o.history = pendingHistory;
    contacts.push(o);
  }
  pendingHistory = [];
  saveContacts();
  refreshAll();
  toast('Contact saved');
});
$('#dlg-cancel').addEventListener('click', () => dlg.close());
$('#add-contact').addEventListener('click', () => openContactDialog({ firstContact: today() }));
$('#add-contact-2').addEventListener('click', () => openContactDialog({ firstContact: today() }));

/* ---------- contacts view ---------- */
['c-search', 'c-status', 'c-sort', 'c-tag', 'c-industry', 'c-firm', 'c-priority'].forEach(id => $('#' + id).addEventListener('input', renderContacts));

function safeUrl(u) {
  try { const x = new URL(u); return /^https?:$/.test(x.protocol) ? x.href : null; } catch (e) { return null; }
}
const statusTag = c => h('span', { class: 'tag' + (c.status === 'Inactive' ? ' g' : '') + ' s-' + String(c.status || 'Emailed').toLowerCase() }, c.status || 'Emailed');
const initials = name => (String(name || '').trim().split(/\s+/).filter(Boolean).slice(0, 2).map(w => w[0]).join('') || '?').toUpperCase();
function followCell(c) {
  if (!c.nextFollowUp) return h('span', { class: 'muted' }, 'None');
  const late = c.status !== 'Inactive' && c.nextFollowUp < today();
  return late
    ? h('span', {}, h('span', { class: 'tag o' }, 'Overdue'), ' ', fmtDate(c.nextFollowUp))
    : fmtDate(c.nextFollowUp);
}
function contactLinks(c) {
  const li = safeUrl(c.linkedin);
  return [
    c.email && h('a', { href: 'https://mail.google.com/mail/?view=cm&fs=1&to=' + encodeURIComponent(c.email), target: '_blank', rel: 'noopener noreferrer' }, c.email),
    c.phone && h('span', {}, c.phone),
    li && h('a', { href: li, target: '_blank', rel: 'noopener noreferrer' }, 'LinkedIn')
  ].filter(Boolean);
}
const joinBar = items => items.flatMap((x, i) => i ? [' | ', x] : [x]);

let cView = 'all';
const CVIEWS = [['all', 'All contacts'], ['recent', 'Recently contacted'], ['awaiting', 'Awaiting replies'], ['spoken', "People I've spoken with"], ['high', 'High-priority relationships']];
const CTEST = {
  all: () => true,
  recent: c => !!c.lastContact && c.lastContact >= addDays(today(), -14),
  awaiting: c => !!awaitingSince(c),
  spoken: c => c.status === 'Talked' || hist(c).some(e => e.type === 'Call or coffee chat'),
  high: c => c.priority === 'high'
};
function fillFilter(id, values, allLabel) {
  const sel = $('#' + id), cur = sel.value;
  sel.replaceChildren(h('option', { value: '' }, allLabel), ...values.map(v => h('option', { value: v }, v)));
  sel.value = values.includes(cur) ? cur : '';
}
function renderContacts() {
  const q = $('#c-search').value.trim().toLowerCase();
  const st = $('#c-status').value;
  const sort = $('#c-sort').value;
  const uniq = f => [...new Set(contacts.map(f).filter(Boolean))].sort((a, b) => a.localeCompare(b));
  fillFilter('c-tag', [...new Set(contacts.flatMap(tagsOf))].sort((a, b) => a.localeCompare(b)), 'All tags');
  fillFilter('c-industry', uniq(c => c.industry), 'All industries');
  fillFilter('c-firm', uniq(c => c.firm), 'All firms');
  const tg = $('#c-tag').value, ind = $('#c-industry').value, fm = $('#c-firm').value, pr = $('#c-priority').value;
  $('#c-views').replaceChildren(...CVIEWS.map(([k, label]) => h('button', { class: 'chip' + (k === cView ? ' on' : ''), type: 'button', 'aria-pressed': String(k === cView), onclick: () => { cView = k; renderContacts(); } },
    label, ' ', h('span', { class: 'ct' }, String(contacts.filter(CTEST[k]).length)))));
  const list = contacts.filter(c =>
    (!st || c.status === st) && (!tg || tagsOf(c).includes(tg)) && (!ind || c.industry === ind) && (!fm || c.firm === fm) && (!pr || c.priority === pr) && CTEST[cView](c) &&
    (!q || [c.name, c.firm, c.role, c.industry, c.notes, tagsOf(c).join(' ')].join(' ').toLowerCase().includes(q)));
  list.sort((a, b) => {
    if (sort === 'name') return (a.name || '').localeCompare(b.name || '');
    if (sort === 'recent') return (b.lastContact || '').localeCompare(a.lastContact || '');
    return (a.nextFollowUp || '9999').localeCompare(b.nextFollowUp || '9999');
  });
  $('#c-empty').hidden = contacts.length > 0;
  $('#c-table').closest('.card').hidden = contacts.length === 0;
  $('.filters').hidden = contacts.length === 0;
  $('.filters2').hidden = contacts.length === 0;
  $('#c-views').hidden = contacts.length === 0;
  $('#c-count').textContent = contacts.length
    ? (list.length === contacts.length ? `${contacts.length} contact${contacts.length === 1 ? '' : 's'}` : `Showing ${list.length} of ${contacts.length} contacts`)
    : '';
  const tb = $('#c-table tbody');
  tb.replaceChildren(...list.map(c => {
    const reach = contactLinks(c);
    return h('tr', {},
      h('td', {}, h('div', { class: 'cname' }, h('span', { class: 'ava' }, initials(c.name)),
        h('div', {}, h('div', {}, h('a', { href: '#/contact/' + encodeURIComponent(c.id) }, c.name)), h('div', { class: 'sub' }, c.industry || ''), tagRow(c)))),
      h('td', {}, h('div', {}, c.firm || ''), h('div', { class: 'sub' }, c.role || ''),
        reach.length ? h('div', { class: 'sub' }, joinBar(reach)) : null),
      h('td', {}, statusTag(c)),
      h('td', {}, fmtDate(c.lastContact)),
      h('td', {}, followCell(c)),
      h('td', { class: 'notes', title: c.notes || null }, c.notes || ''),
      h('td', {}, h('div', { class: 'rowbtns' },
        h('a', { class: 'btn ghost sm', href: '#/contact/' + encodeURIComponent(c.id) }, 'Open'),
        h('button', { class: 'btn ghost sm', type: 'button', onclick: () => openContactDialog(c) }, 'Edit'),
        h('button', { class: 'btn ghost sm dangertext', type: 'button', onclick: () => {
          if (confirm(`Delete ${c.name}?`)) { contacts = contacts.filter(x => x.id !== c.id); saveContacts(); refreshAll(); }
        } }, 'Delete'))));
  }));
  if (contacts.length && !list.length) {
    tb.append(h('tr', {}, h('td', { colspan: 7, class: 'muted' }, 'No contacts match.')));
  }
}

/* CSV (the timeline travels in one "history" column as JSON) */
const CSV_FIELDS = ['name', 'firm', 'role', 'industry', 'email', 'phone', 'linkedin', 'status', 'firstContact', 'lastContact', 'nextFollowUp', 'notes', 'priority', 'tags', 'history'];
function csvCell(v) {
  let s = String(v ?? '');
  if (/^[=+\-@\t\r]/.test(s)) s = "'" + s; // stops spreadsheet formulas from running
  return /[",\n\r]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s;
}
function toCsv() {
  const rowOf = c => CSV_FIELDS.map(f => csvCell(f === 'history'
    ? (c.history && c.history.length ? JSON.stringify(c.history.map(({ date, type, text }) => ({ date, type, text }))) : '')
    : f === 'tags' ? tagsOf(c).join('; ') : c[f])).join(',');
  return [CSV_FIELDS.join(','), ...contacts.map(rowOf)].join('\r\n');
}
function parseCsv(text) {
  const rows = []; let row = [], cur = '', q = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (q) {
      if (ch === '"') { if (text[i + 1] === '"') { cur += '"'; i++; } else q = false; }
      else cur += ch;
    } else if (ch === '"') q = true;
    else if (ch === ',') { row.push(cur); cur = ''; }
    else if (ch === '\n' || ch === '\r') {
      if (ch === '\r' && text[i + 1] === '\n') i++;
      row.push(cur); cur = ''; rows.push(row); row = [];
    } else cur += ch;
  }
  if (cur !== '' || row.length) { row.push(cur); rows.push(row); }
  return rows.filter(r => r.some(x => x.trim() !== ''));
}
function parseHistory(s) {
  try {
    const arr = JSON.parse(s);
    if (!Array.isArray(arr)) return [];
    return arr.filter(e => e && isIso(e.date) && TYPES.includes(e.type))
      .map(e => ({ id: uid(), date: e.date, type: e.type, text: typeof e.text === 'string' ? e.text : '' }));
  } catch (e) { return []; }
}
$('#export-csv').addEventListener('click', () => {
  if (!contacts.length) { alert('There are no contacts to export yet.'); return; }
  const url = URL.createObjectURL(new Blob(['﻿' + toCsv()], { type: 'text/csv;charset=utf-8' }));
  const a = h('a', { href: url, download: `reach-contacts-${today()}.csv` });
  document.body.append(a); a.click(); a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
});
$('#import-csv').addEventListener('change', async e => {
  const file = e.target.files[0];
  e.target.value = '';
  if (!file) return;
  const rows = parseCsv((await file.text()).replace(/^﻿/, ''));
  if (rows.length < 2) { alert('That file has no contact rows.'); return; }
  const head = rows[0].map(x => x.trim());
  if (!head.includes('name')) { alert('The first row must include a "name" column. Use a file exported from this page.'); return; }
  let added = 0;
  for (const r of rows.slice(1)) {
    const c = {};
    head.forEach((k, i) => { if (CSV_FIELDS.includes(k)) c[k] = (r[i] || '').replace(/^'(?=[=+\-@])/, '').trim(); });
    if (!c.name) continue;
    c.tags = splitTags(c.tags);
    if (c.priority !== 'high') c.priority = '';
    if (!STATUSES.includes(c.status)) c.status = 'Emailed';
    c.history = parseHistory(c.history);
    c.id = uid();
    contacts.push(c); added++;
  }
  saveContacts(); refreshAll();
  alert(`Imported ${added} contact${added === 1 ? '' : 's'}.`);
});
$('#wipe').addEventListener('click', () => {
  const where = user ? 'from your account' : 'from this browser';
  if (!confirm(`Delete all contacts and all Recruit applications ${where}? Export a CSV first if you want a backup. This cannot be undone.`)) return;
  contacts = [];
  if (window.Recruit) window.Recruit.wipe();
  if (user) saveContacts(); // removes the rows in the account; the browser's guest copy is left alone
  else {
    try { localStorage.removeItem(KEY_CONTACTS); localStorage.removeItem(KEY_PROFILE); } catch (e) { /* ignore */ }
    memoryFallback = {};
  }
  refreshAll();
});

/* ---------- follow-up drafts ---------- */
function followUpDraft(c) {
  const first = (c.name || '').split(' ')[0] || '[their first name]';
  const chat = hist(c).filter(e => e.type === 'Call or coffee chat').pop();
  const talked = chat || c.status === 'Talked';
  if (talked) {
    const date = (chat && chat.date) || c.lastContact;
    const note = ((chat && chat.text) || c.notes || '').trim().replace(/\s+/g, ' ');
    return `Hi ${first},\n\nThank you again for speaking with me${date ? ' on ' + fmtDate(date) : ''}. I appreciated hearing about [${note || 'one thing you learned'}].\n\nI [what you did about their advice and what happened]. I would be glad to keep you posted.\n\nBest,\n[Your name]`;
  }
  return `Hi ${first},\n\nI wanted to follow up on my earlier note in case it got buried. I know your schedule is busy.\n\nIf a call is not possible, even a few lines of advice about [topic] would help. If now is not a good time, I understand.\n\nThank you,\n[Your name]`;
}
function followUpSubject(c) {
  const chat = hist(c).filter(e => e.type === 'Call or coffee chat').pop();
  return (chat || c.status === 'Talked') ? 'Thank you' : 'Following up';
}
// Returns a button and a box; the box shows an editable draft when the button is pressed.
function draftControl(c, label = 'Draft message') {
  const box = h('div', { class: 'draft', hidden: true });
  const btn = h('button', { class: 'btn sm', type: 'button', onclick: () => {
    if (!box.hidden) { box.hidden = true; return; }
    const ta = h('textarea', { rows: 8 });
    ta.value = followUpDraft(c);
    box.replaceChildren(ta,
      h('div', { class: 'actions' }, h('button', { class: 'btn ghost sm', type: 'button', onclick: e => copyText(ta.value, e.currentTarget) }, 'Copy'),
        h('button', { class: 'btn ghost sm', type: 'button', onclick: e => { if (window.ReachGmail) window.ReachGmail.draft({ to: c.email, subject: followUpSubject(c), body: ta.value }, e.currentTarget); } }, icon('mail'), 'Draft in Gmail')),
      h('p', { class: 'muted small' }, 'Text in [brackets] comes from your notes or needs your input. Rewrite it in your own words before sending.'));
    box.hidden = false;
  } }, label);
  return { btn, box };
}

/* ---------- history helpers ---------- */
function addEntry(c, entry) {
  c.history = c.history || [];
  c.history.push({ id: uid(), ...entry });
  if (entry.type !== 'Note' && (!c.lastContact || entry.date >= c.lastContact)) c.lastContact = entry.date;
  if (TYPE_STATUS[entry.type] && c.status !== 'Inactive') c.status = TYPE_STATUS[entry.type];
  if (!c.firstContact && entry.type !== 'Note') c.firstContact = entry.date;
}
function update(id, fn) {
  const c = contacts.find(x => x.id === id);
  if (!c) return;
  fn(c);
  saveContacts(); refreshAll();
}

/* ---------- follow-ups view ---------- */
function renderFollowups() {
  const t = today(), week = addDays(t, 7);
  const active = contacts.filter(c => c.nextFollowUp && c.status !== 'Inactive')
    .sort((a, b) => a.nextFollowUp.localeCompare(b.nextFollowUp));
  const groups = [
    ['Overdue', active.filter(c => c.nextFollowUp < t)],
    ['Follow up today', active.filter(c => c.nextFollowUp === t)],
    ['Next 7 days', active.filter(c => c.nextFollowUp > t && c.nextFollowUp <= week)],
    ['Later', active.filter(c => c.nextFollowUp > week)]
  ];
  const root = $('#fu-list');
  if (!active.length) {
    root.replaceChildren(contacts.length
      ? emptyState('bell', 'No follow-ups scheduled', 'Open a contact and set a "Next follow-up" date. It will show up here when it is due.', h('a', { class: 'btn sm', href: '#/contacts' }, 'Go to contacts'))
      : emptyState('bell', 'No reminders yet', 'Write your first email, save the person as a contact and set a follow-up date. Reminders appear here.', writeBtn('Open the email writer')));
    return;
  }
  root.replaceChildren(...groups.filter(g => g[1].length).map(([title, items]) =>
    h('div', { class: 'fu-group' }, h('h2', {}, `${title} (${items.length})`), ...items.map(fuItem))));
}
const priorityOf = iso => iso < today() ? 'high' : iso <= addDays(today(), 3) ? 'med' : 'low';
const PRI_LABEL = { high: 'High priority', med: 'Medium priority', low: 'Low priority' };
function fuItem(c) {
  const d = draftControl(c);
  const pr = priorityOf(c.nextFollowUp);
  const days = Math.round((new Date(today() + 'T12:00:00') - new Date(c.nextFollowUp + 'T12:00:00')) / 86400000);
  const dueText = pr === 'high' ? `${days} day${days === 1 ? '' : 's'} overdue` : c.nextFollowUp === today() ? 'Due today' : `Due ${fmtDate(c.nextFollowUp)}`;
  return h('div', { class: 'fu p-' + pr },
    h('div', { class: 'top2' },
      h('div', {},
        h('div', { class: 'who' }, h('a', { href: '#/contact/' + encodeURIComponent(c.id) }, c.name), c.firm ? h('span', { class: 'muted' }, ` at ${c.firm}`) : null),
        h('div', { class: 'meta' }, `${c.lastContact ? `Last talked ${fmtDate(c.lastContact)}` : 'Not talked yet'}${c.notes ? `. ${c.notes}` : ''}`)),
      h('div', { class: 'when2' }, h('span', { class: 'pri ' + pr }, PRI_LABEL[pr]), icon('calendar'), dueText)),
    h('div', { class: 'actions' }, d.btn,
      h('button', { class: 'btn ghost sm', type: 'button', onclick: () => update(c.id, x => {
        addEntry(x, { date: today(), type: 'Follow-up sent', text: '' });
        x.nextFollowUp = '';
      }) }, 'Mark done'),
      h('button', { class: 'btn ghost sm', type: 'button', onclick: () => update(c.id, x => { x.nextFollowUp = addDays(today(), 7); }) }, 'Snooze 1 week'),
      h('button', { class: 'btn ghost sm', type: 'button', onclick: () => openContactDialog(c) }, 'Edit')),
    d.box);
}

/* ---------- profile view ---------- */
function renderProfile(id) {
  const root = $('#profile-body');
  const c = contacts.find(x => x.id === id);
  if (!c) {
    root.replaceChildren(h('p', { class: 'empty' }, 'That contact was not found. It may have been deleted.'));
    return;
  }
  const reach = contactLinks(c);
  const d = draftControl(c, 'Draft follow-up');
  const entries = hist(c);

  const typeSel = h('select', { name: 'type' }, TYPES.map(t => h('option', { value: t }, t)));
  const dateIn = h('input', { name: 'date', type: 'date', required: 'required', value: today() });
  const textIn = h('textarea', { name: 'text', rows: 3, placeholder: 'What happened, what they said, what to do next' });
  const nextIn = h('input', { name: 'next', type: 'date' });
  const form = h('form', { class: 'addint' },
    h('h2', { class: 'h2s' }, 'Add interaction'),
    h('div', { class: 'two' }, h('label', {}, 'Type', typeSel), h('label', {}, 'Date', dateIn)),
    h('label', {}, 'Notes', textIn),
    h('label', {}, 'Next follow-up (optional)', nextIn),
    h('div', { class: 'actions' }, h('button', { class: 'btn', type: 'submit' }, 'Add to timeline')));
  form.addEventListener('submit', e => {
    e.preventDefault();
    if (!isIso(dateIn.value)) return;
    update(c.id, x => {
      addEntry(x, { date: dateIn.value, type: typeSel.value, text: textIn.value.trim() });
      if (isIso(nextIn.value)) x.nextFollowUp = nextIn.value;
    });
  });

  const timeline = entries.length
    ? h('ol', { class: 'tl' }, entries.map((e, i) => h('li', { style: `--i:${i}` },
      h('div', { class: 'tdate' }, fmtDate(e.date),
        h('button', { class: 'del', type: 'button', onclick: () => {
          if (confirm('Remove this entry from the timeline?')) update(c.id, x => { x.history = x.history.filter(y => y.id !== e.id); });
        } }, 'Remove')),
      h('div', { class: 'ttype' }, e.type),
      e.text ? h('div', { class: 'ttext' }, e.text) : null)))
    : h('p', { class: 'muted' }, 'Nothing logged yet. Add the first interaction below.');

  root.replaceChildren(...[
    h('div', { class: 'phead' }, h('span', { class: 'ava lg' }, initials(c.name)),
      h('div', {}, h('h1', { class: 'pname' }, c.name),
        h('div', { class: 'psub' }, [c.role, c.firm].filter(Boolean).join(' at ') + (c.industry ? ` (${c.industry})` : '')))),
    h('div', { class: 'pmeta' }, statusTag(c),
      h('span', {}, 'Next follow-up: ', followCell(c)),
      c.lastContact ? h('span', {}, 'Last talked: ' + fmtDate(c.lastContact)) : null,
      ...reach),
    c.notes ? h('p', { class: 'pnotes' }, c.notes) : null,
    h('div', { class: 'actions' }, d.btn,
      h('button', { class: 'btn ghost sm', type: 'button', onclick: () => openContactDialog(c) }, 'Edit details')),
    d.box,
    window.Recruit ? window.Recruit.contactBlock(c.id) : null,
    h('h2', { class: 'h2s' }, 'Timeline'),
    timeline,
    form].filter(Boolean));
}

/* ---------- dashboard view ---------- */
function renderDashboard() {
  const all = contacts.flatMap(c => hist(c).map(e => ({ ...e, c })));
  const count = t => all.filter(e => e.type === t).length;
  const emailed = contacts.filter(c => hist(c).some(e => e.type === 'Emailed'));
  const replied = emailed.filter(c => hist(c).some(e => e.type === 'Replied' || e.type === 'Call or coffee chat'));
  const t = today();
  const pending = contacts.filter(c => c.nextFollowUp && c.status !== 'Inactive');
  const overdue = pending.filter(c => c.nextFollowUp < t);

  // Greeting
  const hr = new Date().getHours();
  const first = ((load(KEY_PROFILE, {}).yourName || '').trim().split(/\s+/)[0] || '');
  $('#dash-date').textContent = new Date().toLocaleDateString('en-US', { weekday: 'long', month: 'long', day: 'numeric' });
  $('#dash-hello').textContent = `${hr < 12 ? 'Good morning' : hr < 18 ? 'Good afternoon' : 'Good evening'}${first ? ', ' + first : ''}.`;

  // Summary cards (all numbers come from the contacts and their timelines)
  const stats = [
    ['users', contacts.length, 'Contacts', contacts.length ? '' : 'None yet'],
    ['mail', count('Emailed'), 'Emails sent', emailed.length ? `To ${emailed.length} ${emailed.length === 1 ? 'person' : 'people'}` : 'Log an email on a timeline'],
    ['reply', count('Replied'), 'Replies received', emailed.length ? `${replied.length} of ${emailed.length} people you emailed replied or talked` : 'Log replies to see a rate'],
    ['bell', pending.length, 'Follow-ups pending', overdue.length ? `${overdue.length} overdue` : pending.length ? 'None overdue' : 'Nothing scheduled']
  ];
  $('#dash-stats').replaceChildren(...stats.map(([ic, n, l, d], i) =>
    h('div', { class: 'stat', style: `--i:${i}` }, h('div', { class: 'l' }, icon(ic), l), h('div', { class: 'n' }, String(n)), d ? h('div', { class: 'd' + (l === 'Follow-ups pending' && overdue.length ? ' warnd' : '') }, d) : null)));
  $$('#dash-stats .n').forEach(countUp);

  // Getting started (only for a brand new user)
  $('#dash-start').replaceChildren(...(contacts.length ? [] : [h('div', { class: 'startbox' },
    h('h2', {}, 'Get started'),
    h('p', { class: 'muted small' }, 'Three steps. Your numbers appear here as you go.'),
    h('div', { class: 'startsteps' },
      h('div', {}, h('b', {}, h('span', { class: 'n2' }, '1'), 'Write an email'), h('p', {}, 'Answer a few questions and get a draft.'),
        h('a', { class: 'btn sm', href: '#/writer' }, 'Open the email writer')),
      h('div', {}, h('b', {}, h('span', { class: 'n2' }, '2'), 'Save the person'), h('p', {}, 'Use "Save as contact" under the draft, or add someone you know.'),
        h('button', { class: 'btn ghost sm', type: 'button', onclick: () => openContactDialog({ firstContact: today() }) }, 'Add contact')),
      h('div', {}, h('b', {}, h('span', { class: 'n2' }, '3'), 'Follow up'), h('p', {}, 'Set a next follow-up date and it shows up on this page.'),
        h('a', { class: 'btn ghost sm', href: '#/followups' }, 'Open follow-ups'))))]));

  // Upcoming follow-ups
  const rel = iso => iso < t ? 'Overdue' : iso === t ? 'Today' : iso === addDays(t, 1) ? 'Tomorrow' : fmtDate(iso);
  const next5 = pending.slice().sort((a, b) => a.nextFollowUp.localeCompare(b.nextFollowUp)).slice(0, 5);
  $('#dash-upcoming').replaceChildren(...(next5.length
    ? next5.map(c => h('div', { class: 'upc' },
      h('div', { class: 'who' }, h('a', { href: '#/contact/' + encodeURIComponent(c.id) }, c.name), h('div', { class: 'meta' }, [c.firm, c.role].filter(Boolean).join(', '))),
      h('span', { class: 'tag' + (c.nextFollowUp < t ? ' o' : '') }, rel(c.nextFollowUp))))
    : [contacts.length
      ? emptyState('calendar', 'Nothing scheduled', 'Set a next follow-up date on a contact and it shows up here.', h('a', { class: 'btn sm', href: '#/contacts' }, 'Go to contacts'))
      : emptyState('calendar', 'No reminders yet', 'Save a contact with a follow-up date to see it here.', writeBtn('Open the email writer'))]));

  // Activity chart: last 8 weeks, stacked by type of entry
  const mondayOf = iso => { const d = new Date(iso + 'T12:00:00'); return addDays(iso, -((d.getDay() + 6) % 7)); };
  const thisMon = mondayOf(t);
  const weeks = Array.from({ length: 8 }, (_, i) => addDays(thisMon, -7 * (7 - i)));
  const kind = type => type === 'Emailed' ? 'e' : type === 'Replied' ? 'r' : type === 'Call or coffee chat' ? 'c' : 'o';
  const per = weeks.map(w => {
    const m = { e: 0, r: 0, c: 0, o: 0 };
    all.forEach(e => { if (isIso(e.date) && mondayOf(e.date) === w) m[kind(e.type)]++; });
    return m;
  });
  const totals = per.map(m => m.e + m.r + m.c + m.o);
  const max = Math.max(1, ...totals);
  const NAMES = { e: 'Emails', r: 'Replies', c: 'Calls and chats', o: 'Other' };
  $('#dash-weeks').replaceChildren(...(totals.some(Boolean)
    ? [h('div', { class: 'chart', role: 'img', 'aria-label': 'Logged activity per week for the last 8 weeks' },
        ...per.map((m, i) => h('div', { class: 'col', title: `Week of ${fmtDate(weeks[i])}: ` + Object.keys(NAMES).filter(k => m[k]).map(k => `${m[k]} ${NAMES[k].toLowerCase()}`).join(', ') },
          h('span', { class: 'tot' }, totals[i] ? String(totals[i]) : ''),
          totals[i] ? h('div', { class: 'stack' }, ...['o', 'c', 'r', 'e'].filter(k => m[k]).map(k => h('span', { class: 'seg ' + k, style: `height:${Math.max(3, Math.round(112 * m[k] / max))}px` }))) : null))),
      h('div', { class: 'xl' }, ...weeks.map((w, i) => h('span', {}, i === 7 ? 'This week' : fmtDate(w)))),
      h('div', { class: 'legend' }, ...Object.keys(NAMES).map(k => h('span', {}, h('i', { class: 'seg ' + k }), NAMES[k])))]
    : [emptyState('clock', 'No activity in the last 8 weeks', 'Log an email, call or meeting on a contact page and the chart fills in.', h('a', { class: 'btn sm', href: '#/contacts' }, 'Go to contacts'))]));

  // Recent activity
  const recent = all.sort((a, b) => b.date.localeCompare(a.date)).slice(0, 8);
  $('#dash-recent').replaceChildren(...(recent.length
    ? recent.map(e => h('div', { class: 'act' },
      h('div', { class: 'when' }, fmtDate(e.date)),
      h('div', {}, h('a', { href: '#/contact/' + encodeURIComponent(e.c.id) }, e.c.name), `: ${e.type}`, e.text ? h('span', { class: 'muted' }, ` (${e.text.length > 90 ? e.text.slice(0, 90) + '...' : e.text})`) : null)))
    : [emptyState('message-square', 'No activity yet', 'Write your first email, then log it on a contact page.', writeBtn('Write your first email'))]));
}

/* ---------- settings view ---------- */
const sf = $('#settings-form');
function fillSettings() {
  const p = load(KEY_PROFILE, {});
  sf.yourName.value = p.yourName || '';
  sf.about.value = p.about || '';
}
const themeDraws = [];
function buildThemePicker(box) {
  const T = window.ReachTheme;
  if (!box || !T) return;
  const custom = h('input', { type: 'color', 'aria-label': 'Custom colour' });
  const note = h('p', { class: 'muted small' });
  const buttons = T.presets.map(([name, hex]) => h('button', { class: 'swatch', type: 'button', style: `--c:${hex}`, onclick: () => { T.set(hex); themeDraws.forEach(f => f()); } }, h('i'), name));
  function draw() {
    const cur = T.get().toLowerCase();
    buttons.forEach((b, i) => b.setAttribute('aria-pressed', String(T.presets[i][1].toLowerCase() === cur)));
    custom.value = cur;
    note.textContent = T.fix(cur).toLowerCase() !== cur ? 'This colour was darkened a little so white text on buttons stays readable.' : '';
  }
  custom.addEventListener('input', () => { T.set(custom.value); themeDraws.forEach(f => f()); });
  box.replaceChildren(h('div', { class: 'swatches' }, ...buttons), h('label', { class: 'customcolor' }, 'Custom colour', custom), note,
    h('div', { class: 'actions' }, h('button', { class: 'btn ghost sm', type: 'button', onclick: () => { T.set(T.presets[0][1]); themeDraws.forEach(f => f()); } }, 'Reset to Midnight Blue')));
  themeDraws.push(draw);
  draw();
}
buildThemePicker($('#theme-picker'));
buildThemePicker($('#theme-pop-body'));
// The Theme colour buttons (sidebar and home top bar) open one shared popover.
(() => {
  const pop = $('#theme-pop'), btns = [$('#theme-btn'), $('#theme-btn-top')];
  const close = () => { pop.hidden = true; btns.forEach(b => b.setAttribute('aria-expanded', 'false')); };
  btns.forEach(b => b.addEventListener('click', e => {
    e.stopPropagation();
    if (!pop.hidden && b.getAttribute('aria-expanded') === 'true') { close(); return; }
    btns.forEach(x => x.setAttribute('aria-expanded', String(x === b)));
    pop.hidden = false;
    const r = b.getBoundingClientRect(), w = pop.offsetWidth, ph = pop.offsetHeight;
    const side = !!b.closest('.side');
    let left = side ? r.right + 8 : r.right - w, top = side ? r.bottom - ph : r.bottom + 8;
    left = Math.max(12, Math.min(left, window.innerWidth - w - 12));
    top = Math.max(12, Math.min(top, window.innerHeight - ph - 12));
    pop.style.left = left + 'px'; pop.style.top = top + 'px';
    pop.focus();
  }));
  document.addEventListener('click', e => { if (!pop.hidden && !pop.contains(e.target)) close(); });
  document.addEventListener('keydown', e => { if (e.key === 'Escape' && !pop.hidden) { const b = btns.find(x => x.getAttribute('aria-expanded') === 'true'); close(); if (b) b.focus(); } });
  window.addEventListener('hashchange', close);
})();
sf.addEventListener('submit', e => {
  e.preventDefault();
  save(KEY_PROFILE, { ...load(KEY_PROFILE, {}), yourName: sf.yourName.value.trim(), about: sf.about.value.trim() });
  toast('Settings saved');
});
$('#settings-export').addEventListener('click', () => $('#export-csv').click());

/* ---------- shared ---------- */
function updateBadge() {
  const t = today();
  const n = contacts.filter(c => c.nextFollowUp && c.status !== 'Inactive' && c.nextFollowUp <= t).length;
  const b = $('#due-count');
  b.hidden = n === 0;
  b.textContent = n;
}

/* ---------- accounts ---------- */
let authMode = 'signin'; // signin | signup | forgot | recovery
let authMsg = null;      // { text, err } shown above the form

function updateAuthUi() {
  $('#auth-link').hidden = !sb;
  $('#auth-label').textContent = user ? (user.email || 'Account') : 'Sign in';
  $('#auth-link').title = user ? 'Account' : '';
  $$('.auth-alt').forEach(a => { a.hidden = !sb || !!user; });
  const note = !sb
    ? 'Saved only in this browser. Export a CSV for a backup.'
    : user
      ? `Saved to your account (${user.email}). Export a CSV for a backup.`
      : 'Saved only in this browser. Sign in from the Account page to keep contacts in an account.';
  $('#storage-note').textContent = note;
  $('#settings-note').textContent = note + ' Deleting your data cannot be undone.';
}

// Returns true when the signed-in user changed, so the page knows to redraw.
async function applySession(session) {
  const next = session ? session.user : null;
  const changed = (next ? next.id : null) !== (user ? user.id : null);
  user = next;
  if (!changed) return false;
  if (user) await loadCloud();
  else { contacts = loadGuest(); synced = new Map(); setSyncError(''); }
  if (window.Recruit) await window.Recruit.onUserChange();
  if (window.MyTemplates) await window.MyTemplates.onUserChange();
  return true;
}
if (sb) {
  // The timeout keeps our own Supabase calls out of the callback itself, as the docs advise.
  sb.auth.onAuthStateChange((event, session) => {
    setTimeout(async () => {
      let redraw = false;
      if (event === 'PASSWORD_RECOVERY') { authMode = 'recovery'; authMsg = null; location.hash = '#/account'; redraw = true; }
      if (await applySession(session)) redraw = true;
      if (redraw) render();
    }, 0);
  });
}

function say(text, err = false) { authMsg = { text, err }; renderAccount(); }

async function uploadGuestContacts() {
  const have = new Set(contacts.map(c => c.id));
  const add = loadGuest().map(c => ({ ...c, id: isUuid(c.id) ? c.id : uid() })).filter(c => !have.has(c.id));
  if (!add.length) { say('Nothing new to upload. Everything saved in this browser is already in your account.'); return; }
  contacts = contacts.concat(add);
  saveContacts();
  await saveChain;
  if (!$('#sync-banner').hidden) { say('The upload did not finish. See the message at the top of the page.', true); return; }
  authMsg = null;
  if (confirm(`Uploaded ${add.length} contact${add.length === 1 ? '' : 's'} to your account. Remove the copy saved in this browser?`)) {
    try { localStorage.removeItem(KEY_CONTACTS); } catch (e) { /* ignore */ }
  }
  renderAccount();
}

function renderAccount() {
  const root = $('#account-body');
  if (!sb) {
    root.replaceChildren(h('p', { class: 'empty' }, 'Accounts are not set up on this site yet. Your contacts are saved in this browser.'));
    return;
  }
  const msg = authMsg ? h('p', { class: 'msg' + (authMsg.err ? ' err' : ''), role: 'status' }, authMsg.text) : null;
  const redirectTo = location.origin + location.pathname;

  if (user && authMode === 'recovery') {
    const pw = h('input', { type: 'password', required: 'required', minlength: 8, autocomplete: 'new-password' });
    const form = h('form', { class: 'authbox' }, h('h2', { class: 'h2s' }, 'Choose a new password'),
      h('label', {}, 'New password (8 characters or more)', pw),
      msg, h('div', { class: 'actions' }, h('button', { class: 'btn', type: 'submit' }, 'Save password')));
    form.addEventListener('submit', async e => {
      e.preventDefault();
      const { error } = await sb.auth.updateUser({ password: pw.value });
      if (error) { say(error.message, true); return; }
      authMode = 'signin'; say('Your password was changed.');
    });
    root.replaceChildren(form);
    return;
  }

  if (user) {
    const local = loadGuest();
    const del = h('div', { hidden: true });
    const confirmIn = h('input', { placeholder: 'DELETE', autocomplete: 'off' });
    del.append(h('label', {}, 'Type DELETE to confirm', confirmIn),
      h('div', { class: 'actions' }, h('button', { class: 'btn danger', type: 'button', onclick: async () => {
        if (confirmIn.value !== 'DELETE') { say('Type DELETE in capitals to confirm.', true); return; }
        const { error } = await sb.rpc('delete_my_account');
        if (error) { say('Could not delete the account: ' + error.message, true); return; }
        await sb.auth.signOut({ scope: 'local' });
        await applySession(null);
        authMode = 'signin';
        render();
        say('Your account and all its contacts were deleted.');
      } }, 'Permanently delete')));
    root.replaceChildren(h('div', { class: 'acct' },
      h('p', {}, 'Signed in as ', h('b', {}, user.email), '.'),
      h('p', {}, `${contacts.length} contact${contacts.length === 1 ? '' : 's'} saved in your account.`),
      msg,
      window.Recruit ? window.Recruit.accountBlock(say) : null,
      local.length ? h('div', {},
        h('h2', {}, 'Contacts saved in this browser'),
        h('p', {}, `${local.length} contact${local.length === 1 ? ' is' : 's are'} saved in this browser and not in your account.`),
        h('div', { class: 'actions' }, h('button', { class: 'btn', type: 'button', onclick: uploadGuestContacts }, 'Upload them to my account'))) : null,
      h('h2', {}, 'Sign out'),
      h('div', { class: 'actions' }, h('button', { class: 'btn ghost', type: 'button', onclick: async () => { authMsg = null; await sb.auth.signOut({ scope: 'local' }); } }, 'Sign out on this device')),
      h('h2', {}, 'Delete my account'),
      h('p', {}, 'This removes your login and every contact in your account. It cannot be undone.'),
      h('div', { class: 'actions' }, h('button', { class: 'btn danger', type: 'button', onclick: () => { del.hidden = !del.hidden; } }, 'Delete my account')),
      del));
    return;
  }

  // signed out
  const email = h('input', { type: 'email', required: 'required', autocomplete: 'email' });
  const pw = h('input', { type: 'password', required: 'required', minlength: authMode === 'signup' ? 8 : 1, autocomplete: authMode === 'signup' ? 'new-password' : 'current-password' });
  const tab = (mode, label) => h('button', { class: 'chip' + (authMode === mode ? ' on' : ''), type: 'button', onclick: () => { authMode = mode; authMsg = null; renderAccount(); } }, label);
  const submitLabel = { signin: 'Sign in', signup: 'Create account', forgot: 'Send reset link' }[authMode];
  const form = h('form', { class: 'authbox' },
    authMode === 'forgot' ? h('h2', { class: 'h2s' }, 'Reset your password') : h('div', { class: 'tabs' }, tab('signin', 'Sign in'), tab('signup', 'Create account')),
    h('label', {}, 'Email', email),
    authMode === 'forgot' ? null : h('label', {}, authMode === 'signup' ? 'Password (8 characters or more)' : 'Password', pw),
    msg,
    h('div', { class: 'actions' }, h('button', { class: 'btn', type: 'submit' }, submitLabel)),
    authMode === 'signin' ? h('p', { class: 'small' }, h('button', { class: 'linkbtn', type: 'button', onclick: () => { authMode = 'forgot'; authMsg = null; renderAccount(); } }, 'Forgot your password?')) : null,
    authMode === 'forgot' ? h('p', { class: 'small' }, h('button', { class: 'linkbtn', type: 'button', onclick: () => { authMode = 'signin'; authMsg = null; renderAccount(); } }, 'Back to sign in')) : null,
    authMode === 'signup' ? h('p', { class: 'muted small' }, 'Read the ', h('a', { href: '#/privacy' }, 'privacy page'), ' first. It explains what is stored and who can see it.') : null);
  form.addEventListener('submit', async e => {
    e.preventDefault();
    const btn = $('button[type=submit]', form);
    btn.disabled = true;
    try {
      if (authMode === 'signup') {
        const { data, error } = await sb.auth.signUp({ email: email.value.trim(), password: pw.value, options: { emailRedirectTo: redirectTo } });
        if (error) say(error.message, true);
        else if (!data.session) say('Check your email for a confirmation link, then sign in. It can take a few minutes.');
      } else if (authMode === 'forgot') {
        const { error } = await sb.auth.resetPasswordForEmail(email.value.trim(), { redirectTo });
        if (error) say(error.message, true);
        else say('If an account exists for that email, a reset link is on its way.');
      } else {
        const { error } = await sb.auth.signInWithPassword({ email: email.value.trim(), password: pw.value });
        if (error) say(error.message, true);
        else authMsg = null;
      }
    } finally { btn.disabled = false; }
  });
  const guestNote = contacts.length
    ? h('p', { class: 'muted small', style: 'margin-top:18px;max-width:420px' }, `You have ${contacts.length} contact${contacts.length === 1 ? '' : 's'} saved in this browser. After you sign in you can upload them to your account.`)
    : null;
  root.replaceChildren(...[form, guestNote].filter(Boolean));
}

/* ---------- motion ---------- */
const reduceMotion = window.matchMedia('(prefers-reduced-motion: reduce)').matches;

function countUp(el) {
  const target = Number(el.textContent);
  if (reduceMotion || !Number.isInteger(target) || target < 1) return;
  const start = performance.now(), ms = 700;
  const tick = now => {
    const p = Math.min(1, (now - start) / ms);
    el.textContent = String(Math.round(target * (1 - Math.pow(1 - p, 3))));
    if (p < 1) requestAnimationFrame(tick);
  };
  el.textContent = '0';
  requestAnimationFrame(tick);
}

// Fades elements in when they scroll into view.
const revealer = 'IntersectionObserver' in window
  ? new IntersectionObserver(entries => entries.forEach(en => {
      if (en.isIntersecting) { en.target.classList.add('in'); revealer.unobserve(en.target); }
    }), { threshold: 0.12 })
  : null;
$$('.reveal').forEach(el => (revealer ? revealer.observe(el) : el.classList.add('in')));

// Home page demo: cycles through the three tabs (writer, contacts, follow-ups), forever.
// With reduced motion it shows the tabs statically and does not cycle.
function homeDemo() {
  const root = $('#demo');
  if (!root) return;
  const tabs = $$('[data-demo]', root), panes = $$('[data-pane]', root);
  const typed = $('#demo-out');
  const fullText = typed.textContent;

  let timers = [], current = 0, running = false;
  const later = (fn, ms) => { timers.push(setTimeout(fn, ms)); };
  const stop = () => { timers.forEach(clearTimeout); timers = []; };

  const reset = () => {
    typed.textContent = fullText;
    $$('.drow', root).forEach(r => r.classList.remove('show', 'hl', 'done'));
    const first = $('#demo-contacts .tag', root);
    first.textContent = 'Emailed'; first.className = 'tag';
    $('#demo-fu .dstate', root).textContent = '3 days overdue';
  };
  const rowsIn = (sel, step = 220) => $$(sel + ' .drow', root).forEach((r, i) => later(() => r.classList.add('show'), 150 + i * step));
  const finalState = i => {
    reset();
    $$('.drow', root).forEach(r => r.classList.add('show'));
    if (i === 1) { const t = $('#demo-contacts .tag', root); t.textContent = 'Replied'; t.className = 'tag s-replied'; }
    if (i === 2) { $('#demo-fu .drow', root).classList.add('done'); $('#demo-fu .dstate', root).textContent = 'Done'; }
  };

  const animate = i => {
    reset();
    if (i === 0) {
      typed.textContent = '';
      const caret = h('span', { class: 'caret' }), text = h('span');
      typed.append(text, caret);
      let n = 0;
      const step = () => {
        n = Math.min(fullText.length, n + 2);
        text.textContent = fullText.slice(0, n);
        if (n < fullText.length) later(step, 28);
        else { later(() => caret.remove(), 400); later(next, 2600); }
      };
      later(step, 400);
      return;
    }
    if (i === 1) {
      rowsIn('#demo-contacts');
      later(() => { const t = $('#demo-contacts .tag', root); t.textContent = 'Replied'; t.className = 'tag s-replied pulse'; }, 1800);
      later(next, 4400);
    } else {
      rowsIn('#demo-fu');
      later(() => { $('#demo-fu .drow', root).classList.add('done'); $('#demo-fu .dstate', root).textContent = 'Done'; }, 1800);
      later(next, 4400);
    }
  };

  const show = (i, animated) => {
    stop();
    current = i;
    tabs.forEach((t, k) => { t.classList.toggle('on', k === i); t.setAttribute('aria-selected', String(k === i)); });
    panes.forEach((p, k) => p.classList.toggle('on', k === i));
    if (animated) animate(i); else finalState(i);
  };
  const next = () => show((current + 1) % panes.length, true);

  tabs.forEach((t, k) => t.addEventListener('click', () => show(k, !reduceMotion && running)));
  if (reduceMotion || !('IntersectionObserver' in window)) { finalState(0); return; }

  // Run only while the demo is on screen and the tab is visible.
  let visible = false;
  const sync = () => {
    const go = visible && !document.hidden;
    if (go && !running) { running = true; show(current, true); }
    else if (!go && running) { running = false; stop(); finalState(current); }
  };
  new IntersectionObserver(([en]) => { visible = en.isIntersecting; sync(); }, { threshold: 0.3 }).observe(root);
  document.addEventListener('visibilitychange', sync);
}

// Shared helpers for recruit.js. It reads contacts through these and never keeps its own copy of them.
window.ReachCore = { h, $, $$, icon, toast, today, addDays, fmtDate, isIso, isUuid, uid, load, save, csvCell, safeUrl, initials, statusTag, followCell, hist,
  getContacts: () => contacts, getUser: () => user, getSb: () => sb, setSyncError, rerender: () => render(), refreshTemplates: () => renderTemplates() };

renderTemplates();
render();
if (sbStartupError) setSyncError(sbStartupError);
homeDemo();
})();
