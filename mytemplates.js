/* My templates: lets a person import their own email templates in the email writer. Loaded after app.js.
   Text comes from pasting, a Word file (.docx) or a text file (.txt). Files are read in the browser and never uploaded.
   Storage: guests use localStorage. Signed-in users use the Supabase table user_templates (see supabase-templates.sql). */
(() => {
'use strict';
const C = window.ReachCore;
if (!C) return;
const { h, icon, toast, uid, load, save } = C;

const KEY = 'reach.v1.mytemplates';
const MAX_TEMPLATES = 50, MAX_BODY = 20000, MAX_NAME = 80, MAX_SUBJECT = 200;
const MAX_DOCX = 2 * 1024 * 1024, MAX_TXT = 200 * 1024, MAX_XML = 5 * 1024 * 1024;

let items = [];          // [{ id, name, subject, body }] for the current mode (account or this browser)
let cloudOff = false;    // signed in, but the user_templates table does not exist yet
let loadError = '';
let synced = new Map();  // id -> JSON last saved to the account
let chain = Promise.resolve();
let editingId = '';

const isMissingTable = e => !!e && (e.code === 'PGRST205' || e.code === '42P01' || /could not find the table|does not exist|schema cache/i.test(e.message || ''));
const clean = t => ({ id: String(t.id), name: String(t.name || '').slice(0, MAX_NAME), subject: String(t.subject || '').slice(0, MAX_SUBJECT), body: String(t.body || '').slice(0, MAX_BODY) });
const localItems = () => { const l = load(KEY, []); return (Array.isArray(l) ? l : []).filter(t => t && t.id && t.name && t.body).map(clean); };

/* ---------- storage ---------- */
async function loadCloud() {
  const { data, error } = await C.getSb().from('user_templates').select('id,data').order('id').range(0, 999);
  loadError = '';
  if (error) {
    if (isMissingTable(error)) { cloudOff = true; items = localItems(); return; }
    loadError = 'Could not load your templates: ' + error.message;
    items = []; synced = new Map();
    return;
  }
  cloudOff = false;
  items = data.map(r => clean({ ...r.data, id: r.id })).filter(t => t.name && t.body);
  synced = new Map(items.map(t => [t.id, JSON.stringify(dataOf(t))]));
}
const dataOf = t => ({ name: t.name, subject: t.subject, body: t.body });

// Returns true when saved. Signed-in users save to the account, everyone else to this browser.
function persist() {
  const user = C.getUser();
  if (!user || cloudOff) { save(KEY, items); return Promise.resolve(true); }
  const sb = C.getSb();
  chain = chain.then(async () => {
    if (!C.getUser()) return false;
    const owner = C.getUser().id;
    const rows = [], seen = new Set();
    for (const t of items) {
      seen.add(t.id);
      const json = JSON.stringify(dataOf(t));
      if (synced.get(t.id) !== json) rows.push({ row: { id: t.id, user_id: owner, data: dataOf(t), updated_at: new Date().toISOString() }, json });
    }
    const gone = [...synced.keys()].filter(id => !seen.has(id));
    try {
      if (rows.length) {
        const { error } = await sb.from('user_templates').upsert(rows.map(r => r.row), { onConflict: 'user_id,id' });
        if (error) throw error;
        rows.forEach(r => synced.set(r.row.id, r.json));
      }
      if (gone.length) {
        const { error } = await sb.from('user_templates').delete().in('id', gone);
        if (error) throw error;
        gone.forEach(id => synced.delete(id));
      }
      return true;
    } catch (e) {
      if (isMissingTable(e)) { cloudOff = true; save(KEY, items); return true; }
      say('Could not save to your account: ' + (e.message || 'unknown error'));
      return false;
    }
  });
  return chain;
}

/* ---------- reading Word and text files ---------- */
async function inflateRaw(bytes, cap) {
  const reader = new Blob([bytes]).stream().pipeThrough(new DecompressionStream('deflate-raw')).getReader();
  const chunks = []; let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.length;
    if (total > cap) { reader.cancel(); throw new Error('The document is too large to read.'); }
    chunks.push(value);
  }
  const out = new Uint8Array(total); let o = 0;
  for (const c of chunks) { out.set(c, o); o += c.length; }
  return out;
}
// A .docx is a zip file. This finds word/document.xml in it and returns its text.
async function docxXml(file) {
  if (typeof DecompressionStream === 'undefined') throw new Error('This browser cannot open Word files. Paste the text instead.');
  const buf = new Uint8Array(await file.arrayBuffer());
  const dv = new DataView(buf.buffer);
  let eocd = -1;
  for (let i = buf.length - 22; i >= Math.max(0, buf.length - 22 - 65535); i--) if (dv.getUint32(i, true) === 0x06054b50) { eocd = i; break; }
  if (eocd < 0) throw new Error('That does not look like a .docx file.');
  const count = dv.getUint16(eocd + 10, true);
  let p = dv.getUint32(eocd + 16, true);
  for (let k = 0; k < count; k++) {
    if (dv.getUint32(p, true) !== 0x02014b50) break;
    const method = dv.getUint16(p + 10, true), csize = dv.getUint32(p + 20, true), usize = dv.getUint32(p + 24, true);
    const nlen = dv.getUint16(p + 28, true), elen = dv.getUint16(p + 30, true), clen = dv.getUint16(p + 32, true), lho = dv.getUint32(p + 42, true);
    const name = new TextDecoder().decode(buf.subarray(p + 46, p + 46 + nlen));
    if (name === 'word/document.xml') {
      if (usize > MAX_XML) throw new Error('The document is too large to read.');
      const start = lho + 30 + dv.getUint16(lho + 26, true) + dv.getUint16(lho + 28, true);
      const data = buf.subarray(start, start + csize);
      const raw = method === 0 ? data : method === 8 ? await inflateRaw(data, MAX_XML) : null;
      if (!raw) throw new Error('This Word file uses a compression the page cannot read. Paste the text instead.');
      return new TextDecoder('utf-8').decode(raw);
    }
    p += 46 + nlen + elen + clen;
  }
  throw new Error('That does not look like a Word document.');
}
function docxText(xml) {
  const W = 'http://schemas.openxmlformats.org/wordprocessingml/2006/main';
  const doc = new DOMParser().parseFromString(xml, 'application/xml');
  if (doc.getElementsByTagName('parsererror').length) throw new Error('Could not read the Word document.');
  const lines = [];
  for (const p of doc.getElementsByTagNameNS(W, 'p')) {
    let line = '';
    for (const el of p.getElementsByTagName('*')) {
      if (el.namespaceURI !== W) continue;
      if (el.localName === 't') line += el.textContent;
      else if (el.localName === 'tab') line += '\t';
      else if (el.localName === 'br' || el.localName === 'cr') line += '\n';
    }
    lines.push(line);
  }
  return lines.join('\n').replace(/\n{3,}/g, '\n\n').trim();
}
async function readFile(file) {
  const n = file.name.toLowerCase();
  if (n.endsWith('.docx')) {
    if (file.size > MAX_DOCX) throw new Error('That file is over 2 MB. Paste the text instead.');
    return docxText(await docxXml(file));
  }
  if (n.endsWith('.txt')) {
    if (file.size > MAX_TXT) throw new Error('That file is too large for a template.');
    return (await file.text()).replace(/^﻿/, '').replace(/\r\n/g, '\n').trim();
  }
  if (n.endsWith('.doc')) throw new Error('Old .doc files cannot be read. In Word, choose Save As and pick .docx, or paste the text.');
  throw new Error('Choose a .docx or .txt file, or paste the text.');
}

/* ---------- dialog ---------- */
const dlg = h('dialog', { id: 'tpl-dialog' });
document.body.append(dlg);
let statusEl = null;
function say(msg) { if (statusEl) statusEl.textContent = msg || ''; else if (msg) toast(msg); }

function openDialog() {
  editingId = '';
  draw();
  if (!dlg.open) dlg.showModal();
}
function draw() {
  const user = C.getUser();
  const nameIn = h('input', { name: 'name', maxlength: String(MAX_NAME), placeholder: 'Alumni first email', required: 'required' });
  const subjIn = h('input', { name: 'subject', maxlength: String(MAX_SUBJECT), placeholder: 'Optional. Example: Question about your path to [firm]' });
  const bodyIn = h('textarea', { name: 'body', rows: 10, placeholder: 'Paste your template here, or upload a file below.' });
  statusEl = h('p', { class: 'muted small', role: 'status' });
  const editing = items.find(t => t.id === editingId);
  if (editing) { nameIn.value = editing.name; subjIn.value = editing.subject; bodyIn.value = editing.body; }

  const file = h('input', { type: 'file', accept: '.docx,.txt', hidden: 'hidden' });
  file.addEventListener('change', async () => {
    const f = file.files[0];
    file.value = '';
    if (!f) return;
    say('Reading ' + f.name + '...');
    try {
      let text = await readFile(f);
      if (!text) throw new Error('No text was found in that file.');
      const m = text.match(/^\s*subject\s*:[ \t]*(.+)\n+/i);
      if (m && !subjIn.value.trim()) { subjIn.value = m[1].trim().slice(0, MAX_SUBJECT); text = text.slice(m[0].length).trim(); }
      if (text.length > MAX_BODY) { text = text.slice(0, MAX_BODY); say('The file was long, so only the first ' + MAX_BODY.toLocaleString('en-US') + ' characters were kept. Check the text below.'); }
      else say('Text loaded from ' + f.name + '. Check it below, name it, then save. Bold, links and images are not kept.');
      bodyIn.value = text;
      if (!nameIn.value.trim()) nameIn.value = f.name.replace(/\.[^.]+$/, '').slice(0, MAX_NAME);
    } catch (e) { say(e.message || 'Could not read that file.'); }
  });

  const form = h('form', { method: 'dialog' },
    h('h2', {}, 'My templates'),
    h('p', { class: 'muted small' }, !user ? 'You are not signed in, so templates are saved in this browser only. Sign in to keep them in your account.'
      : cloudOff ? 'Syncing for templates is not set up on this account yet, so templates are saved in this browser only. See supabase-templates.sql in the project to turn it on.'
      : 'Saved to your account. They show up in the Start from a template menu.'),
    loadError ? h('p', { class: 'warn' }, loadError) : null,
    h('h3', { class: 'h3s' }, editing ? 'Edit template' : 'Add a template'),
    h('label', {}, 'Name', nameIn),
    h('label', {}, 'Subject (optional)', subjIn),
    h('label', {}, 'Template text', bodyIn),
    h('div', { class: 'actions' },
      h('label', { class: 'btn ghost sm filebtn' }, icon('upload'), 'Upload Word (.docx) or text (.txt)', file)),
    statusEl,
    h('p', { class: 'muted small' }, 'When you use a template, [Name], [Your name] and [firm] are filled from the writer form if you have typed them. Anything else in [brackets] stays for you to fill in.'),
    h('div', { class: 'actions' },
      h('button', { class: 'btn', type: 'submit' }, editing ? 'Save changes' : 'Save template'),
      editing ? h('button', { class: 'btn ghost', type: 'button', onclick: () => { editingId = ''; draw(); } }, 'Cancel edit') : null,
      h('button', { class: 'btn ghost', type: 'button', onclick: () => dlg.close() }, 'Close')));
  form.addEventListener('submit', async e => {
    e.preventDefault();
    const name = nameIn.value.trim().slice(0, MAX_NAME), subject = subjIn.value.trim().slice(0, MAX_SUBJECT), body = bodyIn.value.replace(/\r\n/g, '\n').trim();
    if (!name) { say('Give the template a name.'); nameIn.focus(); return; }
    if (!body) { say('Add the template text.'); bodyIn.focus(); return; }
    if (body.length > MAX_BODY) { say(`That is over ${MAX_BODY.toLocaleString('en-US')} characters. Shorten it and try again.`); return; }
    if (!editingId && items.length >= MAX_TEMPLATES) { say(`You can keep up to ${MAX_TEMPLATES} templates. Delete one first.`); return; }
    const prev = items.map(t => ({ ...t }));
    let id = editingId;
    if (editingId) items = items.map(t => t.id === editingId ? { ...t, name, subject, body } : t);
    else { id = uid(); items.push({ id, name, subject, body }); }
    const ok = await persist();
    if (!ok) { items = prev; return; }
    C.refreshTemplates();
    toast(editingId ? 'Template saved' : 'Template saved to My templates');
    editingId = '';
    draw();
    say('Saved. Pick it under "My templates" in the menu, or press Use.');
  });

  const moveBlock = (user && !cloudOff && localItems().length) ? h('div', { class: 'tplmove' },
    h('p', { class: 'small' }, `${localItems().length} template${localItems().length === 1 ? ' is' : 's are'} saved in this browser and not in your account.`),
    h('div', { class: 'actions' }, h('button', { class: 'btn ghost sm', type: 'button', onclick: async () => {
      const local = localItems(), prev = items.slice();
      items = items.concat(local.filter(l => !items.some(t => t.id === l.id)).slice(0, Math.max(0, MAX_TEMPLATES - items.length)));
      if (await persist()) { save(KEY, []); C.refreshTemplates(); toast('Moved to your account'); draw(); } else items = prev;
    } }, 'Move them to my account'))) : null;

  const list = h('ul', { class: 'mytpl' }, items.map(t => h('li', {},
    h('span', { class: 'nm' }, t.name),
    h('span', { class: 'actions' },
      h('button', { class: 'btn sm', type: 'button', onclick: () => { dlg.close(); const pick = document.getElementById('tpl-pick'); pick.value = 'my:' + t.id; pick.dispatchEvent(new Event('change')); } }, 'Use'),
      h('button', { class: 'btn ghost sm', type: 'button', onclick: () => { editingId = t.id; draw(); } }, 'Edit'),
      h('button', { class: 'btn ghost sm dangertext', type: 'button', onclick: async () => {
        if (!confirm(`Delete the template "${t.name}"? This cannot be undone.`)) return;
        const prev = items.slice();
        items = items.filter(x => x.id !== t.id);
        if (await persist()) { if (editingId === t.id) editingId = ''; C.refreshTemplates(); draw(); } else items = prev;
      } }, 'Delete')))));

  dlg.replaceChildren(h('div', {}, form, moveBlock,
    h('h3', { class: 'h3s' }, `Saved templates (${items.length})`),
    items.length ? list : h('p', { class: 'muted small' }, 'None yet. Add one above.')));
}

const btn = document.getElementById('tpl-import');
if (btn) btn.addEventListener('click', openDialog);

window.MyTemplates = {
  list: () => items,
  async onUserChange() {
    synced = new Map();
    if (C.getUser()) await loadCloud(); else { cloudOff = false; loadError = ''; items = localItems(); }
    C.refreshTemplates();
    if (dlg.open) draw();
  }
};
items = localItems();
C.refreshTemplates();
})();
