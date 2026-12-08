/* Recruit: recruiting CRM for Reach. Loaded after app.js.
   Contacts are NOT copied here. An application stores contact ids and reads the contact from Reach each time.
   Dates are ISO date strings (YYYY-MM-DD), parsed at local noon, the same convention Reach uses, so nothing shifts across time zones.
   Storage: guests use localStorage. Signed-in users use the Supabase table recruit_items (see supabase-recruit.sql). */
(() => {
'use strict';
const C = window.ReachCore;
if (!C) return;
const { h, icon, toast, today, addDays, fmtDate, isIso, isUuid, uid, load, save, safeUrl } = C;

const KEY = 'reach.v1.recruit';
const KEY_VIEW = 'reach.v1.recruit.view';
const SETTINGS_ID = '00000000-0000-4000-8000-000000000001';

/* ---------- model ---------- */
const DEFAULT_STAGES = [
  { id: 'networking', name: 'Networking', type: 'pre' },
  { id: 'preparing', name: 'Preparing', type: 'pre' },
  { id: 'applied', name: 'Applied', type: 'applied' },
  { id: 'oa', name: 'Online Assessment', type: 'applied' },
  { id: 'first', name: 'First Round', type: 'interview' },
  { id: 'superday', name: 'Superday / Final Round', type: 'interview' },
  { id: 'offer', name: 'Offer', type: 'offer' },
  { id: 'rejected', name: 'Rejected', type: 'closed' },
  { id: 'withdrawn', name: 'Withdrawn', type: 'closed' }
];
const STAGE_TYPES = [['pre', 'Before applying'], ['applied', 'Applied'], ['interview', 'Interviewing'], ['offer', 'Offer'], ['closed', 'Closed']];
const SEASONS = ['Summer', 'Fall', 'Winter', 'Spring', 'Full-time', 'Off-cycle'];
const ENTRY_TYPES = ['Networking conversation', 'Application submitted', 'Online assessment', 'Interview invitation', 'Interview experience', 'Offer', 'Rejection', 'Note'];
const SCHEDULED_TYPES = ['Networking conversation', 'Online assessment', 'Interview invitation'];
const clone = x => JSON.parse(JSON.stringify(x));

let apps = [];
let settings = { stages: clone(DEFAULT_STAGES), resumes: [] };
let synced = new Map();      // row id -> JSON last saved to the account
let chain = Promise.resolve();
let syncOff = false;         // true when signed in but the recruit_items table does not exist yet
let current = '';            // current sub-route
let view = load(KEY_VIEW, 'board');
const ui = { q: '', stage: '', industry: '', season: '', activeOnly: false, group: '', sort: 'deadline', dir: 1 };

const stageOf = id => settings.stages.find(s => s.id === id) || settings.stages[0];
const stageIdx = id => Math.max(0, settings.stages.findIndex(s => s.id === id));
const isClosed = a => stageOf(a.status).type === 'closed';
const isActive = a => !isClosed(a);
const seasonLabel = a => [a.season, a.year].filter(Boolean).join(' ');
const appById = id => apps.find(a => a.id === id);
const contactById = id => C.getContacts().find(c => c.id === id);
const daysFromToday = iso => Math.round((new Date(iso + 'T12:00:00') - new Date(today() + 'T12:00:00')) / 86400000);
function rel(iso) {
  const d = daysFromToday(iso);
  return d === 0 ? 'Today' : d === 1 ? 'Tomorrow' : d === -1 ? 'Yesterday' : d > 0 ? `In ${d} days` : `${-d} days ago`;
}

function normalize(a) {
  a.contactIds = Array.isArray(a.contactIds) ? a.contactIds : [];
  a.timeline = Array.isArray(a.timeline) ? a.timeline : [];
  a.tasks = Array.isArray(a.tasks) ? a.tasks : [];
  a.interviews = Array.isArray(a.interviews) ? a.interviews : [];
  if (!settings.stages.some(s => s.id === a.status)) a.status = settings.stages[0].id;
  return a;
}
function normalizeSettings(s) {
  const out = { stages: [], resumes: Array.isArray(s && s.resumes) ? s.resumes : [] };
  const st = s && Array.isArray(s.stages) ? s.stages : [];
  for (const x of st) if (x && x.id && x.name && STAGE_TYPES.some(t => t[0] === x.type)) out.stages.push({ id: String(x.id), name: String(x.name), type: x.type });
  if (!out.stages.length) out.stages = clone(DEFAULT_STAGES);
  return out;
}
const isMissingTable = e => !!e && (e.code === 'PGRST205' || e.code === '42P01' || /could not find the table|does not exist|schema cache/i.test(e.message || ''));

/* ---------- storage ---------- */
function loadLocal() {
  const d = load(KEY, null) || {};
  settings = normalizeSettings(d.settings);
  apps = (Array.isArray(d.apps) ? d.apps : []).map(normalize);
}
async function loadCloud() {
  const sb = C.getSb();
  let rows = [];
  for (let from = 0; ; from += 1000) {
    const { data, error } = await sb.from('recruit_items').select('id,kind,data').order('id').range(from, from + 999);
    if (error) {
      if (isMissingTable(error)) { syncOff = true; loadLocal(); return; }
      C.setSyncError('Could not load your Recruit data: ' + error.message);
      apps = []; settings = normalizeSettings(null); synced = new Map();
      return;
    }
    rows = rows.concat(data);
    if (data.length < 1000) break;
  }
  syncOff = false;
  const sRow = rows.find(r => r.kind === 'settings');
  settings = normalizeSettings(sRow && sRow.data);
  apps = rows.filter(r => r.kind === 'application').map(r => normalize({ ...r.data, id: r.id }));
  synced = new Map();
  for (const a of apps) synced.set(a.id, JSON.stringify({ kind: 'application', data: stripId(a) }));
  if (sRow) synced.set(SETTINGS_ID, JSON.stringify({ kind: 'settings', data: settings }));
}
const stripId = a => { const { id, ...rest } = a; return rest; };

function persist() {
  const user = C.getUser();
  if (!user || syncOff) { save(KEY, { apps, settings }); return; }
  const sb = C.getSb();
  chain = chain.then(async () => {
    if (!C.getUser()) return;
    const owner = C.getUser().id;
    const rows = [], seen = new Set([SETTINGS_ID]);
    const want = [{ id: SETTINGS_ID, kind: 'settings', data: settings }].concat(apps.map(a => ({ id: a.id, kind: 'application', data: stripId(a) })));
    for (const w of want) {
      seen.add(w.id);
      const json = JSON.stringify({ kind: w.kind, data: w.data });
      if (synced.get(w.id) !== json) rows.push({ row: { id: w.id, user_id: owner, kind: w.kind, data: w.data, updated_at: new Date().toISOString() }, json });
    }
    const gone = [...synced.keys()].filter(id => !seen.has(id));
    try {
      if (rows.length) {
        const { error } = await sb.from('recruit_items').upsert(rows.map(r => r.row), { onConflict: 'user_id,id' });
        if (error) throw error;
        rows.forEach(r => synced.set(r.row.id, r.json));
      }
      if (gone.length) {
        const { error } = await sb.from('recruit_items').delete().in('id', gone);
        if (error) throw error;
        gone.forEach(id => synced.delete(id));
      }
      C.setSyncError('');
    } catch (e) {
      if (isMissingTable(e)) { syncOff = true; save(KEY, { apps, settings }); renderCurrent(); return; }
      C.setSyncError('Could not save your applications to your account. The latest change is only on this screen. Check your connection and make another change to retry. (' + (e.message || 'unknown error') + ')');
    }
  });
}
function changed(rerender = true) { persist(); if (rerender) renderCurrent(); }

/* ---------- application logic ---------- */
const askInterview = (a, stageId) => { if (stageOf(stageId).type === 'interview') openInterviewDialog(a, null, { date: '', round: stageOf(stageId).name }); };
function addTimeline(a, entry) { a.timeline.push({ id: uid(), createdAt: new Date().toISOString(), ...entry }); }
function setStatus(a, stageId, note) {
  if (a.status === stageId) return false;
  const from = stageOf(a.status), to = stageOf(stageId);
  a.status = to.id;
  addTimeline(a, { date: today(), type: 'Status change', text: `${from.name} to ${to.name}${note ? '. ' + note : ''}` });
  if (['applied', 'interview', 'offer'].includes(to.type) && !a.dateApplied) a.dateApplied = today();
  return true;
}
const firstOfType = (type, prefer) => settings.stages.find(s => s.id === prefer && s.type === type) || settings.stages.find(s => s.type === type);
function addEntry(a, e) {
  addTimeline(a, e);
  let moved = '';
  const t = stageOf(a.status).type;
  if (e.type === 'Application submitted') {
    if (!a.dateApplied) a.dateApplied = e.date;
    const to = firstOfType('applied', 'applied');
    if (t === 'pre' && to && setStatus(a, to.id)) moved = to.name;
  } else if (e.type === 'Offer') {
    const to = firstOfType('offer', 'offer');
    if (t !== 'offer' && to && setStatus(a, to.id)) moved = to.name;
  } else if (e.type === 'Rejection') {
    const to = firstOfType('closed', 'rejected');
    if (t !== 'closed' && to && setStatus(a, to.id)) moved = to.name;
  }
  return moved;
}
const openTasks = a => a.tasks.filter(t => !t.done).sort((x, y) => (x.due || '9999').localeCompare(y.due || '9999'));
function nextAction(a) {
  const t = openTasks(a)[0];
  if (t) return { text: t.text, due: t.due || '', kind: 'task' };
  if (isActive(a) && stageOf(a.status).type === 'pre' && a.deadline) return { text: 'Submit application', due: a.deadline, kind: 'deadline' };
  return null;
}
const submitted = a => !!a.dateApplied || ['applied', 'interview', 'offer'].includes(stageOf(a.status).type);
const reachedInterview = a => ['interview', 'offer'].includes(stageOf(a.status).type) || a.interviews.length > 0 || a.timeline.some(e => e.type === 'Interview invitation' || e.type === 'Interview experience');
const upcomingEvents = (a, type) => a.timeline.filter(e => e.type === type && isIso(e.scheduledFor) && e.scheduledFor >= today());

/* ---------- small UI helpers ---------- */
const stageTag = a => { const s = stageOf(a.status); return h('span', { class: 'stg t-' + s.type }, s.name); };
const field = (label, input) => h('label', {}, label, input);
function dateChip(iso, opts = {}) {
  if (!iso) return h('span', { class: 'muted' }, 'None');
  const d = daysFromToday(iso);
  const late = d < 0 && !opts.noLate;
  return h('span', {}, late ? h('span', { class: 'tag o' }, 'Overdue') : null, late ? ' ' : null, fmtDate(iso));
}
function emptyBox(title, text, ...actions) {
  return h('div', { class: 'emptybox' }, icon('briefcase'), h('h3', {}, title), h('p', {}, text), actions.length ? h('div', { class: 'actions' }, actions) : null);
}
const appLink = (a, text) => h('a', { href: '#/recruit/application/' + encodeURIComponent(a.id) }, text || a.company);
function pageHead(eyebrow, title, lede, actions) {
  return h('div', { class: 'pagehead headrow' }, h('div', {}, eyebrow ? h('p', { class: 'eyebrow' }, eyebrow) : null, h('h1', { class: 'pagetitle' }, title), lede ? h('p', { class: 'lede small' }, lede) : null), actions ? h('div', { class: 'actions' }, actions) : null);
}
function filterApps(list) {
  const q = ui.q.trim().toLowerCase();
  return list.filter(a =>
    (!ui.stage || a.status === ui.stage) && (!ui.industry || a.industry === ui.industry) && (!ui.season || seasonLabel(a) === ui.season) &&
    (!ui.activeOnly || isActive(a)) &&
    (!q || [a.company, a.position, a.division, a.industry, a.location, a.referral, a.notes].join(' ').toLowerCase().includes(q)));
}

/* ---------- dialogs ---------- */
const appDlg = h('dialog', { id: 'app-dialog' });
const stageDlg = h('dialog', { id: 'stage-dialog' });
document.body.append(appDlg, stageDlg);

function openAppDialog(existing, defaults = {}) {
  const a = existing || { status: defaults.status || settings.stages[0].id, year: new Date().getFullYear(), season: 'Summer' };
  const old = existing ? existing.status : null;
  const industries = [...new Set(apps.map(x => x.industry).filter(Boolean))];
  const resumes = [...new Set(settings.resumes.concat(apps.map(x => x.resume).filter(Boolean)))];
  const f = {
    company: h('input', { name: 'company', required: 'required', value: a.company || '', autocomplete: 'off' }),
    position: h('input', { name: 'position', required: 'required', value: a.position || '', placeholder: 'Summer Analyst' }),
    division: h('input', { name: 'division', value: a.division || '', placeholder: 'M&A, Leveraged Finance' }),
    industry: h('input', { name: 'industry', value: a.industry || '', list: 'rc-industries', placeholder: 'Investment banking' }),
    location: h('input', { name: 'location', value: a.location || '', placeholder: 'New York' }),
    season: h('select', { name: 'season' }, SEASONS.map(s => h('option', { value: s, selected: a.season === s ? 'selected' : null }, s))),
    year: h('input', { name: 'year', type: 'number', min: '2000', max: '2100', value: a.year || '' }),
    status: h('select', { name: 'status' }, settings.stages.map(s => h('option', { value: s.id, selected: a.status === s.id ? 'selected' : null }, s.name))),
    deadline: h('input', { name: 'deadline', type: 'date', value: a.deadline || '' }),
    dateApplied: h('input', { name: 'dateApplied', type: 'date', value: a.dateApplied || '' }),
    url: h('input', { name: 'url', type: 'url', value: a.url || '', placeholder: 'https://' }),
    referral: h('input', { name: 'referral', value: a.referral || '', placeholder: 'Who referred you, or how you found it' }),
    resume: h('input', { name: 'resume', value: a.resume || '', list: 'rc-resumes', placeholder: 'Resume v3 (IB)' }),
    jd: h('textarea', { name: 'jd', rows: 4, placeholder: 'Paste the job description' }, a.jd || ''),
    notes: h('textarea', { name: 'notes', rows: 3, placeholder: 'Your own notes' }, a.notes || '')
  };
  const form = h('form', { method: 'dialog' },
    h('h2', {}, existing ? 'Edit application' : 'Add application'),
    h('datalist', { id: 'rc-industries' }, industries.map(i => h('option', { value: i }))),
    h('datalist', { id: 'rc-resumes' }, resumes.map(i => h('option', { value: i }))),
    h('div', { class: 'two' }, field('Company', f.company), field('Position title', f.position)),
    h('div', { class: 'two' }, field('Division', f.division), field('Industry', f.industry)),
    h('div', { class: 'two' }, field('Location', f.location), field('Status', f.status)),
    h('div', { class: 'two' }, field('Recruiting season', f.season), field('Year', f.year)),
    h('div', { class: 'two' }, field('Application deadline', f.deadline), field('Date applied', f.dateApplied)),
    field('Application URL', f.url),
    h('div', { class: 'two' }, field('Referral source', f.referral), field('Resume version used', f.resume)),
    field('Job description', f.jd), field('Notes', f.notes),
    h('div', { class: 'actions' }, h('button', { class: 'btn', type: 'submit' }, 'Save'), h('button', { class: 'btn ghost', type: 'button', onclick: () => appDlg.close() }, 'Cancel')));
  form.addEventListener('submit', e => {
    e.preventDefault();
    const v = k => f[k].value.trim();
    if (!v('company') || !v('position')) return;
    const url = v('url');
    if (url && !safeUrl(url)) { toast('The application URL must start with http:// or https://'); return; }
    const year = parseInt(v('year'), 10);
    const next = {
      company: v('company'), position: v('position'), division: v('division'), industry: v('industry'), location: v('location'),
      season: v('season'), year: Number.isFinite(year) ? year : '', deadline: isIso(f.deadline.value) ? f.deadline.value : '',
      dateApplied: isIso(f.dateApplied.value) ? f.dateApplied.value : '', url, referral: v('referral'), resume: v('resume'), jd: f.jd.value.trim(), notes: f.notes.value.trim()
    };
    const status = f.status.value;
    let target = existing;
    if (existing) Object.assign(existing, next);
    else {
      target = normalize({ id: uid(), createdAt: new Date().toISOString(), contactIds: [], timeline: [], tasks: [], interviews: [], status: settings.stages[0].id, ...next });
      addTimeline(target, { date: today(), type: 'Status change', text: 'Added in ' + stageOf(status).name });
      target.status = status;
      if (['applied', 'interview', 'offer'].includes(stageOf(status).type) && !target.dateApplied) target.dateApplied = today();
      apps.push(target);
    }
    if (existing && status !== old) setStatus(existing, status);
    if (v('resume') && !settings.resumes.includes(v('resume'))) settings.resumes.push(v('resume'));
    appDlg.close();
    persist();
    toast(existing ? 'Application saved' : 'Application added');
    if (!existing && location.hash.startsWith('#/recruit/applications')) renderCurrent();
    else if (!existing) location.hash = '#/recruit/application/' + encodeURIComponent(target.id);
    else renderCurrent();
    if (!existing || status !== old) askInterview(target, status);
  });
  appDlg.replaceChildren(form);
  appDlg.showModal();
  f.company.focus();
}

function openStageDialog() {
  const draft = clone(settings.stages);
  const moveTo = {};   // stage id -> destination stage id, for stages that are deleted while in use
  const body = h('div');
  const countIn = id => apps.filter(a => a.status === id).length;
  function draw() {
    body.replaceChildren(...draft.map((s, i) => {
      const n = countIn(s.id);
      const nameIn = h('input', { value: s.name, 'aria-label': 'Stage name', maxlength: '40' });
      nameIn.addEventListener('input', () => { s.name = nameIn.value; });
      const typeSel = h('select', { 'aria-label': 'Stage type' }, STAGE_TYPES.map(t => h('option', { value: t[0], selected: s.type === t[0] ? 'selected' : null }, t[1])));
      typeSel.addEventListener('change', () => { s.type = typeSel.value; });
      const sel = h('select', { 'aria-label': 'Move applications to' }, draft.filter(x => x.id !== s.id).map(x => h('option', { value: x.id }, x.name)));
      const row = h('div', { class: 'strow' }, nameIn, typeSel,
        h('div', { class: 'rowbtns' },
          h('button', { class: 'btn ghost sm', type: 'button', disabled: i === 0 ? 'disabled' : null, 'aria-label': 'Move up', onclick: () => { [draft[i - 1], draft[i]] = [draft[i], draft[i - 1]]; draw(); } }, 'Up'),
          h('button', { class: 'btn ghost sm', type: 'button', disabled: i === draft.length - 1 ? 'disabled' : null, 'aria-label': 'Move down', onclick: () => { [draft[i + 1], draft[i]] = [draft[i], draft[i + 1]]; draw(); } }, 'Down'),
          h('button', { class: 'btn ghost sm dangertext', type: 'button', disabled: draft.length <= 1 ? 'disabled' : null, onclick: () => {
            if (n === 0) { draft.splice(i, 1); draw(); return; }
            row.classList.add('askmove'); sel.hidden = false; confirmBtn.hidden = false;
          } }, 'Delete')));
      const confirmBtn = h('button', { class: 'btn danger sm', type: 'button', hidden: 'hidden', onclick: () => { moveTo[s.id] = sel.value; draft.splice(i, 1); draw(); } }, 'Confirm delete');
      sel.hidden = true;
      return h('div', { class: 'stwrap' }, row, h('div', { class: 'movebar' }, h('span', { class: 'muted small' }, n ? `${n} application${n === 1 ? '' : 's'} here. Move to:` : ''), sel, confirmBtn));
    }));
  }
  draw();
  const form = h('form', { method: 'dialog' },
    h('h2', {}, 'Customize stages'),
    h('p', { class: 'muted small' }, 'Rename, reorder, add or remove stages. The type tells Recruit what a stage means for your numbers: for example, "Interviewing" stages count as interviews.'),
    body,
    h('div', { class: 'actions' },
      h('button', { class: 'btn ghost', type: 'button', onclick: () => { draft.push({ id: uid(), name: 'New stage', type: 'applied' }); draw(); } }, icon('plus'), 'Add stage')),
    h('div', { class: 'actions' }, h('button', { class: 'btn', type: 'submit' }, 'Save stages'), h('button', { class: 'btn ghost', type: 'button', onclick: () => stageDlg.close() }, 'Cancel')));
  form.addEventListener('submit', e => {
    e.preventDefault();
    const cleaned = draft.map(s => ({ ...s, name: s.name.trim() }));
    if (cleaned.some(s => !s.name)) { toast('Every stage needs a name.'); return; }
    if (new Set(cleaned.map(s => s.name.toLowerCase())).size !== cleaned.length) { toast('Stage names must be different from each other.'); return; }
    for (const a of apps) {
      let to = moveTo[a.status];
      while (to && moveTo[to]) to = moveTo[to];
      if (to && cleaned.some(s => s.id === to)) a.status = to;
      else if (!cleaned.some(s => s.id === a.status)) a.status = cleaned[0].id;
    }
    settings.stages = cleaned;
    ui.stage = settings.stages.some(s => s.id === ui.stage) ? ui.stage : '';
    stageDlg.close(); changed(); toast('Stages saved');
  });
  stageDlg.replaceChildren(form);
  stageDlg.showModal();
}

/* ---------- overview ---------- */
function priorities() {
  const t = today(), items = [];
  const push = (sev, when, text, meta, a, extra = {}) => items.push({ sev, when: when || '9999', text, meta, a, ...extra });
  for (const a of apps.filter(isActive)) {
    for (const k of a.tasks.filter(x => !x.done)) {
      if (!k.due) continue;
      if (k.due < t) push(0, k.due, k.text, `Overdue by ${-daysFromToday(k.due)} day${daysFromToday(k.due) === -1 ? '' : 's'}`, a, { task: k });
      else if (k.due === t) push(1, k.due, k.text, 'Due today', a, { task: k });
    }
    if (stageOf(a.status).type === 'pre' && !a.dateApplied && a.deadline) {
      const d = daysFromToday(a.deadline);
      if (d < 0) push(0, a.deadline, 'Deadline passed and not submitted', 'Was due ' + fmtDate(a.deadline), a);
      else if (d === 0) push(1, a.deadline, 'Application deadline is today', 'Today', a);
      else if (d <= 3) push(2, a.deadline, 'Application deadline in ' + d + ' day' + (d === 1 ? '' : 's'), fmtDate(a.deadline), a);
      else if (d <= 7) push(3, a.deadline, 'Application deadline this week', fmtDate(a.deadline), a);
    }
    for (const e of a.timeline) {
      if (!SCHEDULED_TYPES.includes(e.type) || !isIso(e.scheduledFor)) continue;
      const d = daysFromToday(e.scheduledFor);
      if (d === 0) push(1, e.scheduledFor, e.type + ' today', 'Today', a);
      else if (d > 0 && d <= 3) push(2, e.scheduledFor, e.type + ' in ' + d + ' day' + (d === 1 ? '' : 's'), fmtDate(e.scheduledFor), a);
    }
    if (stageOf(a.status).type === 'applied' && a.dateApplied && daysFromToday(a.dateApplied) <= -14) {
      const last = a.timeline.map(e => e.date).filter(isIso).sort().pop() || a.dateApplied;
      const idle = -daysFromToday(last);
      if (idle >= 14) push(3, last, `No update in ${idle} days. Consider a follow-up.`, 'Applied ' + fmtDate(a.dateApplied), a);
    }
    for (const id of a.contactIds) {
      const c = contactById(id);
      if (!c || !c.nextFollowUp || c.status === 'Inactive') continue;
      const d = daysFromToday(c.nextFollowUp);
      if (d < 0) push(0, c.nextFollowUp, `Follow up with ${c.name}`, `Overdue by ${-d} day${d === -1 ? '' : 's'}`, a, { contact: c });
      else if (d === 0) push(1, c.nextFollowUp, `Follow up with ${c.name}`, 'Due today', a, { contact: c });
      else if (d <= 3) push(2, c.nextFollowUp, `Follow up with ${c.name}`, fmtDate(c.nextFollowUp), a, { contact: c });
    }
  }
  return items.sort((x, y) => x.sev - y.sev || x.when.localeCompare(y.when));
}

function renderOverview() {
  const t = today();
  const active = apps.filter(isActive);
  const interviews = apps.filter(a => stageOf(a.status).type === 'interview');
  const offers = apps.filter(a => stageOf(a.status).type === 'offer');
  const upDeadlines = active.filter(a => stageOf(a.status).type === 'pre' && !a.dateApplied && a.deadline && a.deadline >= t).sort((x, y) => x.deadline.localeCompare(y.deadline));
  const upInterviews = active.flatMap(a => upcomingEvents(a, 'Interview invitation').map(e => ({ a, e })).concat(a.interviews.filter(iv => iv.date >= t).map(iv => ({ a, e: { scheduledFor: iv.date, text: iv.round || 'Interview' } })))).sort((x, y) => x.e.scheduledFor.localeCompare(y.e.scheduledFor));
  const overdue = active.flatMap(a => a.tasks.filter(k => !k.done && k.due && k.due < t).map(k => ({ a, k }))).sort((x, y) => x.k.due.localeCompare(y.k.due));
  const dueToday = active.flatMap(a => a.tasks.filter(k => !k.done && k.due === t));
  const root = h('div', { class: 'view-rc' });
  root.append(pageHead(new Date().toLocaleDateString('en-US', { weekday: 'long', month: 'long', day: 'numeric' }), 'Recruit', 'Your recruiting at a glance. Numbers come from your applications, so keep stages and dates up to date.',
    [h('a', { class: 'btn ghost', href: '#/recruit/applications' }, 'All applications'), h('button', { class: 'btn', type: 'button', onclick: () => openAppDialog(null) }, icon('plus'), 'Add application')]));

  if (!apps.length) {
    root.append(emptyBox('No applications yet', 'Add the first role you are considering. Recruit keeps its deadlines, contacts, tasks and timeline together.',
      h('button', { class: 'btn', type: 'button', onclick: () => openAppDialog(null) }, icon('plus'), 'Add application')));
    return root;
  }

  const stat = (label, n, note, cls) => h('div', { class: 'stat' }, h('div', { class: 'l' }, label), h('div', { class: 'n' }, String(n)), note ? h('div', { class: 'd ' + (cls || '') }, note) : null);
  root.append(h('div', { class: 'stats rc-stats' },
    stat('Active applications', active.length, `${apps.length} in total`),
    stat('Submitted', apps.filter(submitted).length),
    stat('Interviews', interviews.length, 'In an interviewing stage'),
    stat('Offers received', offers.length),
    stat('Upcoming deadlines', upDeadlines.length, upDeadlines[0] ? 'Next: ' + fmtDate(upDeadlines[0].deadline) : ''),
    stat('Upcoming interviews', upInterviews.length, upInterviews[0] ? 'Next: ' + fmtDate(upInterviews[0].e.scheduledFor) : ''),
    stat('Overdue tasks', overdue.length, overdue.length ? 'Needs attention' : '', overdue.length ? 'warnd' : ''),
    stat('Tasks due today', dueToday.length)));

  // Today's priorities
  const pr = priorities();
  const prBox = h('div');
  let showAll = false;
  const drawPr = () => {
    const list = showAll ? pr : pr.slice(0, 8);
    prBox.replaceChildren(...[
      pr.length ? h('ul', { class: 'prlist' }, list.map(p => h('li', { class: 'p' + Math.min(p.sev, 2) },
        h('span', { class: 'pdot' }),
        h('div', { class: 'grow' }, h('div', {}, p.contact ? h('span', {}, 'Follow up with ', h('a', { href: '#/contact/' + encodeURIComponent(p.contact.id) }, p.contact.name)) : p.text, ' ', h('span', { class: 'muted' }, 'at '), appLink(p.a)),
          h('div', { class: 'sub' }, p.meta + (p.a.position ? ' | ' + p.a.position : ''))),
        p.task ? h('button', { class: 'btn ghost sm', type: 'button', onclick: () => { p.task.done = true; p.task.doneAt = today(); changed(); } }, 'Done') : null)))
        : h('p', { class: 'muted' }, 'Nothing urgent. Deadlines, tasks, interviews and follow-ups that need attention will show up here.'),
      pr.length > 8 ? h('button', { class: 'linkbtn', type: 'button', onclick: () => { showAll = !showAll; drawPr(); } }, showAll ? 'Show fewer' : `Show all ${pr.length}`) : null].filter(Boolean));
  };
  drawPr();

  const recent = apps.flatMap(a => a.timeline.map(e => ({ a, e }))).sort((x, y) => (y.e.date || '').localeCompare(x.e.date || '') || (y.e.createdAt || '').localeCompare(x.e.createdAt || '')).slice(0, 10);
  const activity = recent.length ? h('ol', { class: 'tl' }, recent.map(({ a, e }, i) => h('li', { style: `--i:${i}` },
    h('div', { class: 'tdate' }, fmtDate(e.date)), h('div', { class: 'ttype' }, e.type, ' ', h('span', { class: 'muted' }, 'at '), appLink(a)), e.text ? h('div', { class: 'ttext' }, e.text) : null))) : h('p', { class: 'muted' }, 'No activity yet.');

  // Statistics
  const stageRows = settings.stages.map(s => ({ s, n: apps.filter(a => a.status === s.id).length }));
  const maxN = Math.max(1, ...stageRows.map(r => r.n));
  const sub = apps.filter(submitted), ivw = sub.filter(reachedInterview);
  const byIndustry = {};
  apps.forEach(a => { const k = a.industry || 'No industry'; byIndustry[k] = (byIndustry[k] || 0) + 1; });
  const indRows = Object.entries(byIndustry).sort((x, y) => y[1] - x[1]).slice(0, 6);
  const stats = h('div', {},
    h('div', { class: 'bars' }, stageRows.map(r => h('div', { class: 'rbar' }, h('span', { class: 'bl' }, r.s.name), h('span', { class: 'bt' }, h('i', { class: 't-' + r.s.type, style: `width:${Math.round(r.n / maxN * 100)}%` })), h('span', { class: 'bn' }, String(r.n))))),
    h('p', { class: 'muted small', style: 'margin-top:12px' }, sub.length ? `${ivw.length} of ${sub.length} submitted application${sub.length === 1 ? '' : 's'} (${Math.round(ivw.length / sub.length * 100)}%) led to an interview or an offer.` : 'No submitted applications yet.'),
    h('div', { class: 'chips2' }, indRows.map(([k, n]) => h('span', { class: 'tag' }, `${k}: ${n}`))));

  const list = (items, empty) => items.length ? h('ul', { class: 'mini' }, items) : h('p', { class: 'muted' }, empty);
  root.append(h('div', { class: 'dgrid' },
    h('div', {},
      h('div', { class: 'panel' }, h('div', { class: 'panelhead' }, h('h2', {}, "Today's priorities"), h('span', { class: 'muted small' }, 'Found automatically')), prBox),
      h('div', { class: 'panel' }, h('div', { class: 'panelhead' }, h('h2', {}, 'Activity timeline'), h('span', { class: 'muted small' }, 'Latest across all applications')), activity)),
    h('div', {},
      h('div', { class: 'panel' }, h('div', { class: 'panelhead' }, h('h2', {}, 'Upcoming deadlines')),
        list(upDeadlines.slice(0, 6).map(a => h('li', {}, appLink(a), h('span', { class: 'muted' }, ' ' + a.position), h('span', { class: 'r' }, fmtDate(a.deadline) + ' | ' + rel(a.deadline)))), 'No deadlines coming up.')),
      h('div', { class: 'panel' }, h('div', { class: 'panelhead' }, h('h2', {}, 'Upcoming interviews')),
        list(upInterviews.slice(0, 6).map(({ a, e }) => h('li', {}, appLink(a), h('span', { class: 'muted' }, ' ' + (e.text ? e.text.slice(0, 40) : a.position)), h('span', { class: 'r' }, fmtDate(e.scheduledFor) + ' | ' + rel(e.scheduledFor)))), 'No interviews scheduled. Log an "Interview invitation" with its date on an application.')),
      h('div', { class: 'panel' }, h('div', { class: 'panelhead' }, h('h2', {}, 'Overdue tasks')),
        list(overdue.slice(0, 6).map(({ a, k }) => h('li', {}, k.text, ' ', h('span', { class: 'muted' }, 'at '), appLink(a), h('span', { class: 'r warnt' }, fmtDate(k.due)))), 'No overdue tasks.')),
      h('div', { class: 'panel' }, h('div', { class: 'panelhead' }, h('h2', {}, 'Pipeline')), stats))));
  return root;
}

/* ---------- applications: board and table ---------- */
function applicationsHeader() {
  const industries = [...new Set(apps.map(a => a.industry).filter(Boolean))].sort();
  const seasons = [...new Set(apps.map(seasonLabel).filter(Boolean))].sort();
  const seg = h('div', { class: 'rseg', role: 'group', 'aria-label': 'View' },
    ['board', 'table'].map(v => h('button', { class: 'segb' + (view === v ? ' on' : ''), type: 'button', 'aria-pressed': view === v ? 'true' : 'false', onclick: () => { view = v; save(KEY_VIEW, v); renderCurrent(); } }, v === 'board' ? 'Board' : 'Table')));
  const search = h('div', { class: 'search' }, icon('search'), h('input', { type: 'search', placeholder: 'Search company, position, notes', 'aria-label': 'Search applications', value: ui.q, oninput: e => { ui.q = e.target.value; renderBody(); } }));
  const sel = (label, key, opts) => { const s = h('select', { 'aria-label': label, onchange: e => { ui[key] = e.target.value; renderBody(); } }, h('option', { value: '' }, label), opts.map(o => h('option', { value: o[0], selected: ui[key] === o[0] ? 'selected' : null }, o[1]))); return s; };
  const group = h('select', { 'aria-label': 'Group by', onchange: e => { ui.group = e.target.value; renderBody(); } }, [['', 'No grouping'], ['status', 'Group by status'], ['company', 'Group by company'], ['industry', 'Group by industry'], ['season', 'Group by season']].map(o => h('option', { value: o[0], selected: ui.group === o[0] ? 'selected' : null }, o[1])));
  if (view === 'board') group.hidden = true;
  const active = h('label', { class: 'chk' }, h('input', { type: 'checkbox', checked: ui.activeOnly ? 'checked' : null, onchange: e => { ui.activeOnly = e.target.checked; renderBody(); } }), 'Active only');
  return h('div', { class: 'rc-controls' }, seg, search, sel('All stages', 'stage', settings.stages.map(s => [s.id, s.name])), sel('All industries', 'industry', industries.map(i => [i, i])), sel('All seasons', 'season', seasons.map(i => [i, i])), group, active);
}
let bodyEl = null;
function renderBody() { if (bodyEl) bodyEl.replaceChildren(view === 'board' ? renderBoard() : renderTable()); }

function card(a) {
  const na = nextAction(a);
  const s = stageOf(a.status);
  const moveSel = h('select', { class: 'movesel', 'aria-label': `Move ${a.company} to stage`, onchange: e => { const to = e.target.value; if (setStatus(a, to)) { changed(); toast('Moved to ' + stageOf(to).name); askInterview(a, to); } } }, settings.stages.map(x => h('option', { value: x.id, selected: x.id === a.status ? 'selected' : null }, x.name)));
  const el = h('div', { class: 'kcard', draggable: 'true', 'data-id': a.id },
    h('a', { class: 'kc', href: '#/recruit/application/' + encodeURIComponent(a.id) }, a.company),
    h('div', { class: 'kp' }, a.position + (a.division ? ' | ' + a.division : '')),
    h('div', { class: 'km' },
      seasonLabel(a) ? h('span', { class: 'tag' }, seasonLabel(a)) : null,
      a.deadline && s.type === 'pre' ? h('span', { class: 'tag' + (a.deadline < today() ? ' o' : '') }, 'Due ' + fmtDate(a.deadline)) : null,
      a.contactIds.length ? h('span', { class: 'tag g' }, a.contactIds.length + ' contact' + (a.contactIds.length === 1 ? '' : 's')) : null),
    na ? h('div', { class: 'kn' }, icon('arrow-right'), na.text + (na.due ? ' | ' + fmtDate(na.due) : '')) : null,
    moveSel);
  el.addEventListener('dragstart', e => { e.dataTransfer.setData('text/plain', a.id); e.dataTransfer.effectAllowed = 'move'; el.classList.add('drag'); });
  el.addEventListener('dragend', () => el.classList.remove('drag'));
  return el;
}
function renderBoard() {
  const list = filterApps(apps);
  if (!apps.length) return emptyBox('No applications yet', 'Add a role to start your pipeline.', h('button', { class: 'btn', type: 'button', onclick: () => openAppDialog(null) }, icon('plus'), 'Add application'));
  const board = h('div', { class: 'board' }, settings.stages.map(s => {
    const items = list.filter(a => a.status === s.id);
    const col = h('div', { class: 'rcol', 'data-stage': s.id },
      h('div', { class: 'rhead' }, h('span', { class: 'sdot t-' + s.type }), h('span', { class: 'cn' }, s.name), h('span', { class: 'cc' }, String(items.length)),
        h('button', { class: 'rplus', type: 'button', 'aria-label': 'Add application to ' + s.name, onclick: () => openAppDialog(null, { status: s.id }) }, icon('plus'))),
      h('div', { class: 'rbody' }, items.length ? items.map(card) : h('div', { class: 'rempty' }, 'No applications')));
    col.addEventListener('dragover', e => { e.preventDefault(); col.classList.add('over'); });
    col.addEventListener('dragleave', e => { if (!col.contains(e.relatedTarget)) col.classList.remove('over'); });
    col.addEventListener('drop', e => {
      e.preventDefault(); col.classList.remove('over');
      const a = appById(e.dataTransfer.getData('text/plain'));
      if (a && setStatus(a, s.id)) { changed(); toast('Moved to ' + s.name); }
    });
    return col;
  }));
  if (apps.length && !list.length) return h('div', {}, h('p', { class: 'muted' }, 'No applications match the filters.'), board);
  return board;
}

const SORTERS = {
  company: a => (a.company || '').toLowerCase(), position: a => (a.position || '').toLowerCase(), division: a => (a.division || '').toLowerCase(),
  industry: a => (a.industry || '').toLowerCase(), location: a => (a.location || '').toLowerCase(), season: a => (a.year || 0) * 10 + SEASONS.indexOf(a.season),
  status: a => stageIdx(a.status), deadline: a => a.deadline || '9999', applied: a => a.dateApplied || '9999', next: a => { const n = nextAction(a); return n && n.due ? n.due : '9999'; }
};
function renderTable() {
  if (!apps.length) return emptyBox('No applications yet', 'Add a role to start your pipeline.', h('button', { class: 'btn', type: 'button', onclick: () => openAppDialog(null) }, icon('plus'), 'Add application'));
  const list = filterApps(apps);
  const key = SORTERS[ui.sort];
  list.sort((x, y) => { const a = key(x), b = key(y); return (a < b ? -1 : a > b ? 1 : 0) * ui.dir || x.company.localeCompare(y.company); });
  const cols = [['company', 'Company'], ['position', 'Position'], ['division', 'Division'], ['industry', 'Industry'], ['location', 'Location'], ['season', 'Recruiting season'], ['status', 'Status'], ['deadline', 'Deadline'], ['applied', 'Date applied'], ['next', 'Next action']];
  const th = ([k, label]) => h('th', { 'aria-sort': ui.sort === k ? (ui.dir === 1 ? 'ascending' : 'descending') : 'none' },
    h('button', { class: 'thb', type: 'button', onclick: () => { if (ui.sort === k) ui.dir = -ui.dir; else { ui.sort = k; ui.dir = 1; } renderBody(); } }, label, ui.sort === k ? h('span', { class: 'arrow' }, ui.dir === 1 ? ' ↑' : ' ↓') : null));
  const row = a => { const na = nextAction(a); return h('tr', {},
    h('td', {}, h('a', { class: 'strong', href: '#/recruit/application/' + encodeURIComponent(a.id) }, a.company)),
    h('td', {}, a.position), h('td', {}, a.division || ''), h('td', {}, a.industry || ''), h('td', {}, a.location || ''), h('td', {}, seasonLabel(a)),
    h('td', {}, stageTag(a)),
    h('td', {}, a.deadline ? dateChip(a.deadline, { noLate: submitted(a) || isClosed(a) }) : ''), h('td', {}, a.dateApplied ? fmtDate(a.dateApplied) : ''),
    h('td', {}, na ? h('span', {}, na.text, na.due ? h('span', { class: 'muted' }, ' | ' + fmtDate(na.due)) : null) : h('span', { class: 'muted' }, 'None'))); };
  const rows = [];
  if (ui.group) {
    const keyOf = { status: a => stageOf(a.status).name, company: a => a.company, industry: a => a.industry || 'No industry', season: a => seasonLabel(a) || 'No season' }[ui.group];
    const groups = new Map();
    list.forEach(a => { const k = keyOf(a); if (!groups.has(k)) groups.set(k, []); groups.get(k).push(a); });
    let names = [...groups.keys()];
    if (ui.group === 'status') names.sort((x, y) => settings.stages.findIndex(s => s.name === x) - settings.stages.findIndex(s => s.name === y));
    else names.sort((x, y) => x.localeCompare(y));
    names.forEach(n => { rows.push(h('tr', { class: 'grp' }, h('td', { colspan: cols.length }, `${n} (${groups.get(n).length})`))); groups.get(n).forEach(a => rows.push(row(a))); });
  } else list.forEach(a => rows.push(row(a)));
  if (!list.length) rows.push(h('tr', {}, h('td', { colspan: cols.length, class: 'muted' }, 'No applications match the filters.')));
  return h('div', { class: 'scroll card' }, h('table', { class: 'rtable' }, h('thead', {}, h('tr', {}, cols.map(th))), h('tbody', {}, rows)));
}

function renderApplications() {
  const root = h('div', { class: 'view-rc' });
  root.append(pageHead(null, 'Applications', `${apps.length} application${apps.length === 1 ? '' : 's'}. Each one is its own record, even when it is the same company.`, [
    h('button', { class: 'btn ghost', type: 'button', onclick: exportCsv }, icon('download'), 'Export CSV'),
    h('button', { class: 'btn ghost', type: 'button', onclick: openStageDialog }, 'Customize stages'),
    h('button', { class: 'btn', type: 'button', onclick: () => openAppDialog(null) }, icon('plus'), 'Add application')]));
  if (apps.length) root.append(applicationsHeader());
  bodyEl = h('div', { class: 'rc-body' }, view === 'board' ? renderBoard() : renderTable());
  root.append(bodyEl);
  return root;
}

/* ---------- application detail ---------- */
function renderDetail(id) {
  const a = appById(id);
  if (!a) return h('div', { class: 'view-rc' }, emptyBox('Application not found', 'It may have been deleted.', h('a', { class: 'btn', href: '#/recruit/applications' }, 'Back to applications')));
  const root = h('div', { class: 'view-rc' });
  const stageSel = h('select', { 'aria-label': 'Status', class: 'stagesel', onchange: e => { if (setStatus(a, e.target.value)) { changed(); toast('Status changed'); askInterview(a, e.target.value); } } }, settings.stages.map(s => h('option', { value: s.id, selected: s.id === a.status ? 'selected' : null }, s.name)));
  root.append(h('a', { class: 'more back', href: '#/recruit/applications' }, '← Applications'));
  root.append(h('div', { class: 'pagehead headrow' },
    h('div', {}, h('h1', { class: 'pagetitle' }, a.company), h('p', { class: 'lede small' }, [a.position, a.division, a.location].filter(Boolean).join(' | ')),
      h('div', { class: 'rmeta' }, stageTag(a), seasonLabel(a) ? h('span', { class: 'tag' }, seasonLabel(a)) : null, a.industry ? h('span', { class: 'tag g' }, a.industry) : null,
        a.deadline ? h('span', {}, 'Deadline: ', dateChip(a.deadline, { noLate: submitted(a) || isClosed(a) })) : null, a.dateApplied ? h('span', {}, 'Applied: ' + fmtDate(a.dateApplied)) : null)),
    h('div', { class: 'actions' }, stageSel, h('button', { class: 'btn ghost', type: 'button', onclick: () => openAppDialog(a) }, icon('pencil'), 'Edit'),
      h('button', { class: 'btn ghost dangertext', type: 'button', onclick: () => { if (confirm(`Delete the ${a.company} application (${a.position})? This cannot be undone.`)) { apps = apps.filter(x => x.id !== a.id); persist(); toast('Application deleted'); location.hash = '#/recruit/applications'; } } }, icon('trash-2'), 'Delete'))));

  const dl = (k, v) => v ? [h('dt', {}, k), h('dd', {}, v)] : [];
  const url = safeUrl(a.url);
  const details = h('div', { class: 'panel' }, h('div', { class: 'panelhead' }, h('h2', {}, 'Details')),
    h('dl', { class: 'dl2' }, ...dl('Company', a.company), ...dl('Position', a.position), ...dl('Division', a.division), ...dl('Industry', a.industry), ...dl('Location', a.location),
      ...dl('Recruiting season', seasonLabel(a)), ...dl('Deadline', a.deadline ? fmtDate(a.deadline) : ''), ...dl('Date applied', a.dateApplied ? fmtDate(a.dateApplied) : ''),
      ...dl('Referral source', a.referral), ...dl('Resume version', a.resume), ...dl('Application link', url ? h('a', { href: url, target: '_blank', rel: 'noopener noreferrer' }, 'Open posting') : '')));

  // contacts
  const linked = a.contactIds.map(contactById).filter(Boolean);
  const all = C.getContacts().filter(c => !a.contactIds.includes(c.id)).sort((x, y) => (x.name || '').localeCompare(y.name || ''));
  const pick = h('select', { 'aria-label': 'Link a contact' }, h('option', { value: '' }, all.length ? 'Choose a contact to link' : 'No more contacts to link'), all.map(c => h('option', { value: c.id }, c.name + (c.firm ? ' (' + c.firm + ')' : ''))));
  if (!all.length) pick.disabled = true;
  const contactRows = linked.map(c => {
    const last = C.hist(c).slice(-1)[0];
    return h('li', { class: 'crow' },
      h('span', { class: 'ava' }, C.initials(c.name)),
      h('div', { class: 'grow' }, h('div', {}, h('a', { class: 'strong', href: '#/contact/' + encodeURIComponent(c.id) }, c.name), ' ', C.statusTag(c)),
        h('div', { class: 'sub' }, [c.role, c.firm].filter(Boolean).join(' at ')),
        h('div', { class: 'sub' }, c.lastContact ? 'Last talked ' + fmtDate(c.lastContact) : 'Not talked yet', ' | Next follow-up: ', C.followCell(c)),
        last ? h('div', { class: 'sub' }, `Last note: ${last.type}, ${fmtDate(last.date)}${last.text ? '. ' + last.text.slice(0, 120) + (last.text.length > 120 ? '...' : '') : ''}`) : null),
      h('button', { class: 'btn ghost sm', type: 'button', onclick: () => { a.contactIds = a.contactIds.filter(x => x !== c.id); changed(); } }, 'Unlink'));
  });
  const stale = a.contactIds.length - linked.length;
  const contactsPanel = h('div', { class: 'panel' }, h('div', { class: 'panelhead' }, h('h2', {}, 'Contacts'), h('a', { class: 'more', href: '#/contacts' }, 'Reach contacts', icon('arrow-right'))),
    linked.length ? h('ul', { class: 'clist' }, contactRows) : h('p', { class: 'muted' }, 'No contacts linked yet. Link people from Reach who can help with this application. Their details stay in Contacts.'),
    stale > 0 ? h('p', { class: 'muted small' }, `${stale} linked contact${stale === 1 ? ' was' : 's were'} deleted from Reach.`) : null,
    h('div', { class: 'linkrow' }, pick, h('button', { class: 'btn sm', type: 'button', onclick: () => { if (!pick.value) return; a.contactIds.push(pick.value); changed(); toast('Contact linked'); } }, 'Link')));

  // tasks
  const taskText = h('input', { placeholder: 'Add a task, for example "Send thank-you note"', 'aria-label': 'New task' });
  const taskDue = h('input', { type: 'date', 'aria-label': 'Due date' });
  const tform = h('form', { class: 'taskform' }, taskText, taskDue, h('button', { class: 'btn sm', type: 'submit' }, 'Add'));
  tform.addEventListener('submit', e => { e.preventDefault(); const t = taskText.value.trim(); if (!t) return; a.tasks.push({ id: uid(), text: t, due: isIso(taskDue.value) ? taskDue.value : '', done: false }); changed(); });
  const taskRow = k => h('li', { class: 'task' + (k.done ? ' done' : '') },
    h('input', { type: 'checkbox', checked: k.done ? 'checked' : null, 'aria-label': 'Mark done', onchange: e => { k.done = e.target.checked; k.doneAt = k.done ? today() : ''; changed(); } }),
    h('div', { class: 'grow' }, h('div', {}, k.text), k.due ? h('div', { class: 'sub' }, !k.done && k.due < today() ? h('span', { class: 'tag o' }, 'Overdue') : null, ' ', 'Due ' + fmtDate(k.due)) : null),
    h('button', { class: 'linkbtn', type: 'button', 'aria-label': 'Delete task', onclick: () => { a.tasks = a.tasks.filter(x => x.id !== k.id); changed(); } }, 'Remove'));
  const open = openTasks(a), done = a.tasks.filter(t => t.done);
  const tasksPanel = h('div', { class: 'panel' }, h('div', { class: 'panelhead' }, h('h2', {}, 'Tasks and reminders')),
    open.length ? h('ul', { class: 'tasks' }, open.map(taskRow)) : h('p', { class: 'muted' }, 'No open tasks.'), tform,
    done.length ? h('details', { class: 'owned' }, h('summary', {}, `Completed (${done.length})`), h('ul', { class: 'tasks' }, done.map(taskRow))) : null);

  // timeline
  const typeSel = h('select', { 'aria-label': 'Entry type' }, ENTRY_TYPES.map(t => h('option', { value: t }, t)));
  const dateIn = h('input', { type: 'date', value: today(), required: 'required', 'aria-label': 'Date' });
  const schedIn = h('input', { type: 'date', 'aria-label': 'Scheduled date' });
  const schedWrap = h('label', {}, 'Scheduled for (optional)', schedIn);
  const textIn = h('textarea', { rows: 3, placeholder: 'What happened, who was there, what to do next', 'aria-label': 'Details' });
  const syncSched = () => { schedWrap.hidden = !SCHEDULED_TYPES.includes(typeSel.value); };
  typeSel.addEventListener('change', syncSched); syncSched();
  const tl = h('form', { class: 'addint' }, h('h2', { class: 'h2s' }, 'Add to timeline'),
    h('div', { class: 'two' }, h('label', {}, 'Type', typeSel), h('label', {}, 'Date', dateIn)), schedWrap, h('label', {}, 'Details', textIn),
    h('div', { class: 'actions' }, h('button', { class: 'btn', type: 'submit' }, 'Add entry')));
  tl.addEventListener('submit', e => {
    e.preventDefault();
    if (!isIso(dateIn.value)) return;
    const entry = { date: dateIn.value, type: typeSel.value, text: textIn.value.trim() };
    if (SCHEDULED_TYPES.includes(entry.type) && isIso(schedIn.value)) entry.scheduledFor = schedIn.value;
    const moved = addEntry(a, entry);
    changed(); toast(moved ? 'Added. Moved to ' + moved : 'Added to timeline');
  });
  const entries = a.timeline.slice().sort((x, y) => (y.date || '').localeCompare(x.date || '') || (y.createdAt || '').localeCompare(x.createdAt || ''));
  const timeline = entries.length ? h('ol', { class: 'tl' }, entries.map((e, i) => h('li', { style: `--i:${i}` },
    h('div', { class: 'tdate' }, fmtDate(e.date), h('button', { class: 'del', type: 'button', onclick: () => { if (confirm('Remove this entry from the timeline?')) { a.timeline = a.timeline.filter(x => x.id !== e.id); changed(); } } }, 'Remove')),
    h('div', { class: 'ttype' }, e.type, e.scheduledFor ? h('span', { class: 'tag', style: 'margin-left:8px' }, 'For ' + fmtDate(e.scheduledFor)) : null),
    e.text ? h('div', { class: 'ttext' }, e.text) : null))) : h('p', { class: 'muted' }, 'Nothing logged yet.');
  const timelinePanel = h('div', { class: 'panel' }, h('div', { class: 'panelhead' }, h('h2', {}, 'Timeline')), tl, h('div', { style: 'margin-top:18px' }, timeline));

  const notesPanel = (a.notes || a.jd) ? h('div', { class: 'panel' }, h('div', { class: 'panelhead' }, h('h2', {}, 'Notes and job description')),
    a.notes ? h('div', {}, h('h3', { class: 'h3s' }, 'Notes'), h('p', { class: 'pre' }, a.notes)) : null,
    a.jd ? h('details', { class: 'owned', open: a.notes ? null : 'open' }, h('summary', {}, 'Job description'), h('p', { class: 'pre' }, a.jd)) : null) : null;

  const ivs = a.interviews.slice().sort((x, y) => (y.date || '').localeCompare(x.date || ''));
  const interviewsPanel = h('div', { class: 'panel' }, h('div', { class: 'panelhead' }, h('h2', {}, 'Interviews'), h('button', { class: 'btn sm', type: 'button', onclick: () => openInterviewDialog(a) }, icon('plus'), 'Log interview')),
    ivs.length ? h('div', {}, ivs.map(iv => interviewCard(a, iv, false))) : h('p', { class: 'muted' }, 'No interviews logged. Record each round here, with the questions and what to improve.'));
  root.append(h('div', { class: 'dgrid' }, h('div', {}, timelinePanel, interviewsPanel, notesPanel), h('div', {}, details, contactsPanel, tasksPanel)));
  return root;
}

/* ---------- Calendar ---------- */
const cal = { y: null, m: null, day: '' };
const pad2 = n => String(n).padStart(2, '0');
const isoOf = (y, m, d) => `${y}-${pad2(m + 1)}-${pad2(d)}`;
const KIND_NAMES = { deadline: 'Deadline', interview: 'Interview', network: 'Networking', task: 'Task', followup: 'Follow-up' };
function calendarEvents() {
  const ev = [], seen = new Set();
  const add = (date, kind, text, a, extra = {}) => { if (isIso(date)) ev.push({ date, kind, text, a, ...extra }); };
  for (const a of apps) {
    if (isActive(a) && stageOf(a.status).type === 'pre' && !a.dateApplied && a.deadline) add(a.deadline, 'deadline', 'Application deadline', a);
    for (const e of a.timeline) if (SCHEDULED_TYPES.includes(e.type) && e.scheduledFor) add(e.scheduledFor, e.type === 'Interview invitation' ? 'interview' : 'network', e.type, a);
    for (const iv of a.interviews) add(iv.date, 'interview', iv.round ? 'Interview: ' + iv.round : 'Interview', a);
    if (!isActive(a)) continue;
    for (const k of a.tasks) if (!k.done && k.due) add(k.due, 'task', k.text, a);
    for (const id of a.contactIds) {
      const c = contactById(id);
      if (!c || !c.nextFollowUp || c.status === 'Inactive' || seen.has(c.id + c.nextFollowUp)) continue;
      seen.add(c.id + c.nextFollowUp);
      add(c.nextFollowUp, 'followup', 'Follow up with ' + c.name, a, { contact: c });
    }
  }
  return ev.sort((x, y) => x.date.localeCompare(y.date) || x.kind.localeCompare(y.kind));
}
const evLabel = e => e.contact ? e.text : `${e.a.company}: ${e.text}`;
const evHref = e => e.contact ? '#/contact/' + encodeURIComponent(e.contact.id) : '#/recruit/application/' + encodeURIComponent(e.a.id);
function evChip(e) { return h('a', { class: 'cev k-' + e.kind, href: evHref(e), title: `${KIND_NAMES[e.kind]}: ${evLabel(e)}` }, e.contact ? e.contact.name : e.a.company); }

function renderCalendar() {
  const root = h('div', { class: 'view-rc' });
  root.append(pageHead(null, 'Calendar', 'Deadlines, interviews, networking, tasks and follow-ups from your applications.'));
  if (!apps.length) {
    root.append(emptyBox('Nothing to show yet', 'Add an application with a deadline, or log a scheduled interview, and it appears here.',
      h('button', { class: 'btn', type: 'button', onclick: () => openAppDialog(null) }, icon('plus'), 'Add application')));
    return root;
  }
  const t = today();
  if (cal.y === null) { cal.y = +t.slice(0, 4); cal.m = +t.slice(5, 7) - 1; }
  const ev = calendarEvents();
  const byDay = new Map();
  ev.forEach(e => { if (!byDay.has(e.date)) byDay.set(e.date, []); byDay.get(e.date).push(e); });
  const go = n => { cal.m += n; if (cal.m < 0) { cal.m = 11; cal.y--; } if (cal.m > 11) { cal.m = 0; cal.y++; } cal.day = ''; renderCurrent(); };
  const pick = iso => { cal.day = cal.day === iso ? '' : iso; renderCurrent(); };
  const title = new Date(cal.y, cal.m, 1, 12).toLocaleDateString('en-US', { month: 'long', year: 'numeric' });
  const cells = [];
  for (let i = 0; i < new Date(cal.y, cal.m, 1, 12).getDay(); i++) cells.push(h('div', { class: 'cday blank' }));
  for (let d = 1, n = new Date(cal.y, cal.m + 1, 0).getDate(); d <= n; d++) {
    const iso = isoOf(cal.y, cal.m, d), list = byDay.get(iso) || [];
    cells.push(h('div', { class: 'cday' + (iso === t ? ' today' : '') + (iso === cal.day ? ' sel' : '') },
      h('button', { class: 'cnum', type: 'button', 'aria-label': fmtDate(iso) + (list.length ? `, ${list.length} event${list.length === 1 ? '' : 's'}` : ''), 'aria-pressed': iso === cal.day ? 'true' : 'false', onclick: () => pick(iso) }, String(d)),
      ...list.slice(0, 2).map(evChip),
      list.length > 2 ? h('button', { class: 'cmore', type: 'button', onclick: () => pick(iso) }, `+${list.length - 2} more`) : null));
  }
  const grid = h('div', { class: 'panel' },
    h('div', { class: 'panelhead' }, h('h2', {}, title), h('div', { class: 'actions' },
      h('button', { class: 'btn ghost sm', type: 'button', 'aria-label': 'Previous month', onclick: () => go(-1) }, '←'),
      h('button', { class: 'btn ghost sm', type: 'button', onclick: () => { cal.y = null; cal.day = ''; renderCurrent(); } }, 'Today'),
      h('button', { class: 'btn ghost sm', type: 'button', 'aria-label': 'Next month', onclick: () => go(1) }, '→'))),
    h('div', { class: 'cgrid', role: 'grid' }, ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'].map(w => h('div', { class: 'cdow' }, w)), cells),
    h('div', { class: 'clegend' }, Object.entries(KIND_NAMES).map(([k, v]) => h('span', {}, h('i', { class: 'k-' + k }), v))));

  const side = cal.day ? ev.filter(e => e.date === cal.day) : ev.filter(e => e.date >= t && e.date <= addDays(t, 30)).slice(0, 15);
  const sideTitle = cal.day ? fmtDate(cal.day) : 'Coming up (next 30 days)';
  const sidePanel = h('div', { class: 'panel' }, h('div', { class: 'panelhead' }, h('h2', {}, sideTitle), cal.day ? h('button', { class: 'linkbtn', type: 'button', onclick: () => pick(cal.day) }, 'Clear') : null),
    side.length ? h('ul', { class: 'mini' }, side.map(e => h('li', {}, h('a', { class: 'cev k-' + e.kind, href: evHref(e) }, evLabel(e)), h('span', { class: 'r' }, cal.day ? KIND_NAMES[e.kind] : fmtDate(e.date) + ' | ' + rel(e.date)))))
      : h('p', { class: 'muted' }, cal.day ? 'Nothing on this day.' : 'Nothing in the next 30 days.'));
  root.append(h('div', { class: 'calwrap' }, grid, sidePanel));
  return root;
}

/* ---------- Interview Prep ---------- */
const FORMATS = ['Phone', 'Video', 'In person', 'Group or assessment centre', 'Other'];
const ROUNDS = ['Phone screen', 'First round', 'Second round', 'Superday', 'Final round'];
const THANKS = [['na', 'Not needed'], ['todo', 'To send'], ['sent', 'Sent']];
const thanksName = v => (THANKS.find(x => x[0] === v) || THANKS[0])[1];
const ivDlg = h('dialog', { id: 'iv-dialog' });
document.body.append(ivDlg);

function openInterviewDialog(app, existing, preset) {
  const iv = existing || { date: today(), thankYou: 'todo', questions: [], ...preset };
  const qs = (Array.isArray(iv.questions) ? iv.questions : []).map(q => ({ q: q.q || '', a: q.a || '' }));
  if (!qs.length) qs.push({ q: '', a: '' });
  const contacts = C.getContacts().slice().sort((x, y) => (x.name || '').localeCompare(y.name || ''));
  const f = {
    app: h('select', { name: 'app', required: 'required', disabled: app ? 'disabled' : null }, app ? [h('option', { value: app.id }, `${app.company} | ${app.position}`)]
      : [h('option', { value: '' }, 'Choose an application')].concat(apps.map(a => h('option', { value: a.id }, `${a.company} | ${a.position}`)))),
    date: h('input', { name: 'date', type: 'date', required: 'required', value: iv.date || '' }),
    round: h('input', { name: 'round', value: iv.round || '', list: 'rc-rounds', placeholder: 'First round' }),
    format: h('select', { name: 'format' }, [h('option', { value: '' }, 'Not set')].concat(FORMATS.map(x => h('option', { value: x, selected: iv.format === x ? 'selected' : null }, x)))),
    who: h('input', { name: 'who', value: iv.who || '', placeholder: 'Interviewer name' }),
    role: h('input', { name: 'role', value: iv.role || '', placeholder: 'Position, for example VP' }),
    contact: h('select', { name: 'contact' }, [h('option', { value: '' }, 'Not linked')].concat(contacts.map(c => h('option', { value: c.id, selected: iv.contactId === c.id ? 'selected' : null }, c.name + (c.firm ? ' (' + c.firm + ')' : ''))))),
    rating: h('select', { name: 'rating' }, [h('option', { value: '' }, 'Not rated')].concat([1, 2, 3, 4, 5].map(n => h('option', { value: String(n), selected: iv.rating === n ? 'selected' : null }, `${n} of 5`)))),
    thanks: h('select', { name: 'thanks' }, THANKS.map(x => h('option', { value: x[0], selected: (iv.thankYou || 'todo') === x[0] ? 'selected' : null }, x[1]))),
    notes: h('textarea', { name: 'notes', rows: 3, placeholder: 'How it went, what stood out' }, iv.notes || ''),
    improve: h('textarea', { name: 'improve', rows: 3, placeholder: 'What to practice before the next one' }, iv.improve || '')
  };
  const qBox = h('div');
  function drawQs() {
    qBox.replaceChildren(...qs.map((x, i) => {
      const q = h('textarea', { rows: 2, 'aria-label': 'Question ' + (i + 1), placeholder: 'Question asked' }, x.q);
      const a = h('textarea', { rows: 3, 'aria-label': 'Your answer ' + (i + 1), placeholder: 'What you said, or what you would say next time' }, x.a);
      q.addEventListener('input', () => { x.q = q.value; });
      a.addEventListener('input', () => { x.a = a.value; });
      return h('div', { class: 'ivq' }, q, a, h('button', { class: 'linkbtn', type: 'button', onclick: () => { qs.splice(i, 1); drawQs(); } }, 'Remove question'));
    }));
  }
  drawQs();
  const form = h('form', { method: 'dialog' },
    h('h2', {}, existing ? 'Edit interview' : 'Log interview'),
    h('datalist', { id: 'rc-rounds' }, ROUNDS.map(r => h('option', { value: r }))),
    field('Application', f.app),
    h('div', { class: 'two' }, field('Date', f.date), field('Round', f.round)),
    h('div', { class: 'two' }, field('Format', f.format), field('Linked contact (optional)', f.contact)),
    h('div', { class: 'two' }, field('Interviewer', f.who), field('Interviewer position', f.role)),
    h('h3', { class: 'h3s' }, 'Questions and your answers'), qBox,
    h('div', { class: 'actions' }, h('button', { class: 'btn ghost sm', type: 'button', onclick: () => { qs.push({ q: '', a: '' }); drawQs(); } }, icon('plus'), 'Add question')),
    field('Notes', f.notes),
    h('div', { class: 'two' }, field('Self-assessment', f.rating), field('Thank-you email', f.thanks)),
    field('Areas to improve', f.improve),
    h('div', { class: 'actions' }, h('button', { class: 'btn', type: 'submit' }, 'Save'), h('button', { class: 'btn ghost', type: 'button', onclick: () => ivDlg.close() }, 'Cancel')));
  form.addEventListener('submit', e => {
    e.preventDefault();
    const target = app || appById(f.app.value);
    if (!target || !isIso(f.date.value)) { toast('Choose an application and a date.'); return; }
    const next = {
      date: f.date.value, round: f.round.value.trim(), format: f.format.value, who: f.who.value.trim(), role: f.role.value.trim(), contactId: f.contact.value,
      rating: f.rating.value ? Number(f.rating.value) : 0, thankYou: f.thanks.value, notes: f.notes.value.trim(), improve: f.improve.value.trim(),
      questions: qs.map(x => ({ q: x.q.trim(), a: x.a.trim() })).filter(x => x.q || x.a)
    };
    if (existing) Object.assign(existing, next);
    else target.interviews.push({ id: uid(), createdAt: new Date().toISOString(), ...next });
    ivDlg.close(); persist(); renderCurrent(); toast(existing ? 'Interview saved' : 'Interview logged');
  });
  ivDlg.replaceChildren(form);
  ivDlg.showModal();
  (app || existing ? f.round : f.app).focus();
}

function interviewCard(a, iv, showApp) {
  const upcoming = iv.date >= today();
  const head = showApp ? appLink(a, `${a.company} | ${a.position}`) : (iv.round || 'Interview');
  const line = [showApp ? iv.round : '', iv.format, fmtDate(iv.date)].filter(Boolean).join(' | ');
  const who = [iv.who, iv.role].filter(Boolean).join(', ');
  const contact = iv.contactId ? contactById(iv.contactId) : null;
  const thank = h('select', { 'aria-label': 'Thank-you email status', class: 'thanksel', onchange: e => { iv.thankYou = e.target.value; changed(); } },
    THANKS.map(x => h('option', { value: x[0], selected: (iv.thankYou || 'na') === x[0] ? 'selected' : null }, 'Thank-you: ' + x[1])));
  const qs = (iv.questions || []);
  const extra = [
    qs.length ? h('div', {}, h('h3', { class: 'h3s' }, 'Questions and answers'), h('ol', { class: 'ivqa' }, qs.map(x => h('li', {}, h('div', { class: 'strong' }, x.q || 'Question not recorded'), x.a ? h('p', { class: 'pre' }, x.a) : null)))) : null,
    iv.notes ? h('div', {}, h('h3', { class: 'h3s' }, 'Notes'), h('p', { class: 'pre' }, iv.notes)) : null,
    iv.improve ? h('div', {}, h('h3', { class: 'h3s' }, 'Areas to improve'), h('p', { class: 'pre' }, iv.improve)) : null].filter(Boolean);
  return h('div', { class: 'ivcard' },
    h('div', { class: 'panelhead' }, h('div', {}, h('h3', { class: 'ivt' }, head, upcoming ? h('span', { class: 'tag', style: 'margin-left:8px' }, 'Upcoming') : null), h('p', { class: 'muted small' }, line)),
      h('div', { class: 'actions' }, h('button', { class: 'btn ghost sm', type: 'button', onclick: () => openInterviewDialog(showApp ? null : a, iv) }, icon('pencil'), 'Edit'),
        h('button', { class: 'btn ghost sm dangertext', type: 'button', onclick: () => { if (confirm('Delete this interview record? This cannot be undone.')) { a.interviews = a.interviews.filter(x => x.id !== iv.id); changed(); toast('Interview deleted'); } } }, icon('trash-2'), 'Delete'))),
    h('div', { class: 'rmeta' },
      who ? h('span', {}, 'With ', contact ? h('a', { href: '#/contact/' + encodeURIComponent(contact.id) }, who || contact.name) : who) : null,
      iv.rating ? h('span', { class: 'tag' }, `Self-assessment ${iv.rating} of 5`) : null, thank),
    extra.length ? h('details', { class: 'owned' }, h('summary', {}, 'Questions, notes and areas to improve'), ...extra) : null);
}

function renderPrep() {
  const root = h('div', { class: 'view-rc' });
  root.append(pageHead(null, 'Interview Prep', 'Record every interview and what you learned from it.',
    apps.length ? [h('button', { class: 'btn', type: 'button', onclick: () => openInterviewDialog(null) }, icon('plus'), 'Log interview')] : null));
  if (!apps.length) {
    root.append(emptyBox('Add an application first', 'Each interview belongs to an application, and one application can have several rounds.',
      h('button', { class: 'btn', type: 'button', onclick: () => openAppDialog(null) }, icon('plus'), 'Add application')));
    return root;
  }
  const all = apps.flatMap(a => a.interviews.map(iv => ({ a, iv }))).sort((x, y) => (y.iv.date || '').localeCompare(x.iv.date || ''));
  const rated = all.filter(x => x.iv.rating);
  const stat = (label, n, note) => h('div', { class: 'stat' }, h('div', { class: 'l' }, label), h('div', { class: 'n' }, String(n)), note ? h('div', { class: 'd' }, note) : null);
  root.append(h('div', { class: 'stats rc-stats' },
    stat('Interviews logged', all.length),
    stat('Upcoming', all.filter(x => x.iv.date >= today()).length),
    stat('Thank-yous to send', all.filter(x => x.iv.thankYou === 'todo' && x.iv.date <= today()).length),
    stat('Average self-assessment', rated.length ? (rated.reduce((s, x) => s + x.iv.rating, 0) / rated.length).toFixed(1) : 'None', rated.length ? 'Out of 5' : 'Rate an interview to see this')));
  if (!all.length) {
    root.append(emptyBox('No interviews logged yet', 'After each interview, write down who you met, what they asked and what to improve. It is the best prep for the next round.',
      h('button', { class: 'btn', type: 'button', onclick: () => openInterviewDialog(null) }, icon('plus'), 'Log interview')));
    return root;
  }
  root.append(h('div', {}, all.map(({ a, iv }) => interviewCard(a, iv, true))));
  return root;
}

/* ---------- CSV export ---------- */
function exportCsv() {
  if (!apps.length) { alert('There are no applications to export yet.'); return; }
  const cols = ['company', 'position', 'division', 'industry', 'location', 'season', 'year', 'status', 'deadline', 'dateApplied', 'referral', 'resume', 'url', 'jd', 'notes', 'contacts', 'contactIds', 'tasks', 'timeline'];
  const val = (a, k) => {
    if (k === 'status') return stageOf(a.status).name;
    if (k === 'contacts') return a.contactIds.map(contactById).filter(Boolean).map(c => c.name).join('; ');
    if (k === 'contactIds') return a.contactIds.length ? JSON.stringify(a.contactIds) : '';
    if (k === 'tasks') return a.tasks.length ? JSON.stringify(a.tasks.map(({ text, due, done }) => ({ text, due, done }))) : '';
    if (k === 'timeline') return a.timeline.length ? JSON.stringify(a.timeline.map(({ date, type, text, scheduledFor }) => ({ date, type, text, scheduledFor }))) : '';
    return a[k];
  };
  const csv = [cols.join(','), ...apps.map(a => cols.map(k => C.csvCell(val(a, k))).join(','))].join('\r\n');
  const url = URL.createObjectURL(new Blob(['﻿' + csv], { type: 'text/csv;charset=utf-8' }));
  const link = h('a', { href: url, download: `reach-applications-${today()}.csv` });
  document.body.append(link); link.click(); link.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

/* ---------- render and public API ---------- */
function renderCurrent() { render(current, true); }
function render(arg, keepScroll) {
  current = arg || '';
  const root = document.getElementById('recruit-root');
  if (!root) return;
  const parts = current.split('/').filter(Boolean);
  const sub = parts[0] || 'overview';
  const y = window.scrollY;
  let body;
  if (sub === 'applications') body = renderApplications();
  else if (sub === 'application') body = renderDetail(decodeURIComponent(parts[1] || ''));
  else if (sub === 'calendar') body = renderCalendar();
  else if (sub === 'prep') body = renderPrep();
  else body = renderOverview();
  const banner = (C.getUser() && syncOff) ? h('div', { class: 'banner soft', role: 'status' }, 'Sync for Recruit is not set up on this account yet, so applications are saved in this browser only. See supabase-recruit.sql in the project to turn it on.') : null;
  root.replaceChildren(...[banner, body].filter(Boolean));
  const key = sub === 'application' ? 'applications' : sub;
  document.querySelectorAll('#recruit-sub a').forEach(x => { x.classList.toggle('on', x.dataset.sub === key); });
  if (keepScroll) window.scrollTo(0, y);
}

window.Recruit = {
  render,
  async onUserChange() {
    synced = new Map();
    if (C.getUser()) await loadCloud(); else { syncOff = false; loadLocal(); }
    if (location.hash.startsWith('#/recruit')) renderCurrent();
  },
  wipe() {
    apps = []; settings = normalizeSettings(null); synced = synced || new Map();
    if (C.getUser() && !syncOff) persist();
    else { try { localStorage.removeItem(KEY); } catch (e) { /* ignore */ } }
  },
  // Shown on a contact's page: the applications that contact is linked to.
  contactBlock(contactId) {
    const list = apps.filter(a => a.contactIds.includes(contactId));
    return h('div', { class: 'linked' }, h('h2', { class: 'h2s' }, 'Linked applications'),
      list.length ? h('ul', { class: 'mini' }, list.map(a => h('li', {}, appLink(a, a.company), h('span', { class: 'muted' }, ' ' + a.position + ' '), stageTag(a))))
        : h('p', { class: 'muted small' }, 'Not linked to any application. Open an application in ', h('a', { href: '#/recruit/applications' }, 'Recruit'), ' to link this contact.'));
  },
  // Account page: move applications saved in this browser into the signed-in account.
  accountBlock(say) {
    if (!C.getUser() || syncOff) return null;
    const d = load(KEY, null);
    const local = d && Array.isArray(d.apps) ? d.apps : [];
    if (!local.length) return null;
    return h('div', {}, h('h2', {}, 'Recruit applications saved in this browser'),
      h('p', {}, `${local.length} application${local.length === 1 ? ' is' : 's are'} saved in this browser and not in your account.`),
      h('div', { class: 'actions' }, h('button', { class: 'btn', type: 'button', onclick: async () => {
        const have = new Set(apps.map(a => a.id));
        const add = local.map(a => ({ ...a, id: isUuid(a.id) ? a.id : uid() })).filter(a => !have.has(a.id)).map(normalize);
        apps = apps.concat(add); persist(); await chain;
        if (!document.querySelector('#sync-banner').hidden) { say('The upload did not finish. See the message at the top of the page.', true); return; }
        if (confirm(`Uploaded ${add.length} application${add.length === 1 ? '' : 's'}. Remove the copy saved in this browser?`)) { try { localStorage.removeItem(KEY); } catch (e) { /* ignore */ } }
        C.rerender();
      } }, 'Upload them to my account')));
  }
};

loadLocal();
if (location.hash.startsWith('#/recruit')) render(location.hash.replace(/^#\/?recruit\/?/, ''));
})();
