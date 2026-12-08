const board = document.getElementById('board');
const search = document.getElementById('search');
const summary = document.getElementById('summary');
const toastEl = document.getElementById('toast');

let projects = [];
let layout = { ungrouped: [], sections: [] }; // saved in projects.json
let sort = localStorage.getItem('launchpad.sort') || 'recent';
const rendered = new Map(); // id -> { el, html }
const groups = new Map();   // section id ('' = Unsorted) -> { el, grid, head }
const busy = new Set();     // ids with an action in flight
let dragging = null;        // { kind: 'card' | 'section', el } while a drag is in progress

// ---------- data ----------

async function api(path, opts = {}) {
  const res = await fetch(path, { headers: { 'Content-Type': 'application/json' }, ...opts });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || res.statusText);
  return data;
}

async function load(refresh) {
  try {
    projects = await api('/api/projects' + (refresh ? '?refresh' : ''));
    if (!load.hasLayout) { layout = await api('/api/layout'); load.hasLayout = true; }
    render();
  } catch {
    summary.textContent = 'Lost connection to the Launchpad server';
  }
}

// ---------- helpers ----------

const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

function ago(ms) {
  if (!ms) return '—';
  const d = new Date(ms);
  const days = Math.floor((startOfDay(new Date()) - startOfDay(d)) / 864e5);
  if (days <= 0) {
    const mins = Math.round((Date.now() - ms) / 6e4);
    if (mins < 2) return 'Just now';
    if (mins < 60) return `${mins} min ago`;
    return `${Math.round(mins / 60)} hr ago`;
  }
  if (days === 1) return 'Yesterday';
  if (days < 7) return `${days} days ago`;
  if (days < 30) return `${Math.round(days / 7)} wk ago`;
  const sameYear = d.getFullYear() === new Date().getFullYear();
  return d.toLocaleDateString(undefined, { month: 'short', day: 'numeric', ...(sameYear ? {} : { year: 'numeric' }) });
}
const startOfDay = d => new Date(d.getFullYear(), d.getMonth(), d.getDate());

const PALETTE = ['#c4583a', '#2f6f62', '#3b5b92', '#8a5a2b', '#6b4f8a', '#4f7a3a', '#a2445e', '#2d6d8c', '#7a6a2a'];
function colorFor(id) {
  let h = 0;
  for (const c of id) h = (h * 31 + c.charCodeAt(0)) >>> 0;
  return PALETTE[h % PALETTE.length];
}
function initials(title) {
  const words = title.replace(/[^\p{L}\p{N}& ]/gu, ' ').split(/\s+/).filter(Boolean);
  return (words.length > 1 ? words[0][0] + words[1][0] : title[0]).toUpperCase();
}

const localUrl = p => `http://localhost:${p.port}${p.path || '/'}`;

function toast(msg) {
  toastEl.textContent = msg;
  toastEl.classList.add('show');
  clearTimeout(toast.t);
  toast.t = setTimeout(() => toastEl.classList.remove('show'), 3200);
}

// ---------- render ----------

const GRIP_DOTS = '<svg viewBox="0 0 10 16" aria-hidden="true"><circle cx="2.5" cy="3" r="1.4"/><circle cx="7.5" cy="3" r="1.4"/><circle cx="2.5" cy="8" r="1.4"/><circle cx="7.5" cy="8" r="1.4"/><circle cx="2.5" cy="13" r="1.4"/><circle cx="7.5" cy="13" r="1.4"/></svg>';
const GRIP = (kind, label) => `<span class="grip grip-${kind}" data-grip="${kind}" title="${esc(label)}" aria-hidden="true">${GRIP_DOTS}</span>`;

const STATE_LABEL = { running: 'Running', starting: 'Starting…', crashed: 'Crashed', stopped: 'Stopped' };

function cardHtml(p) {
  const running = p.state === 'running';
  const isBusy = busy.has(p.id);
  const href = running ? localUrl(p) : p.railway || '';
  const thumb = p.thumbnail
    ? `<img src="${esc(p.thumbnail)}" alt="" loading="lazy">`
    : `<div class="placeholder" style="background:${colorFor(p.id)}">${esc(initials(p.title))}<small>no thumbnail yet</small></div>`;

  const runBtn = running || p.state === 'starting'
    ? `<button class="btn-stop" data-act="stop"><svg viewBox="0 0 10 10"><rect width="10" height="10" rx="2"/></svg>Stop</button>`
    : `<button class="btn-run" data-act="start" ${isBusy ? 'disabled' : ''}><svg viewBox="0 0 10 10"><path d="M1 0.5v9l8.5-4.5z"/></svg>${p.state === 'crashed' ? 'Retry' : 'Run'}</button>`;

  return `
    <div class="thumb" ${href ? `data-href="${esc(href)}" title="Open ${esc(href)}"` : ''}>
      ${thumb}
      <span class="pill ${p.state}">${STATE_LABEL[p.state]}${p.port ? ` · :${p.port}` : ''}</span>
      ${GRIP('card', `Drag to move ${p.title}`)}
    </div>
    <div class="body">
      <div class="titlerow">
        <h2 class="title">${esc(p.title)}</h2>
        <span class="when" title="Last edited ${esc(new Date(p.lastModified).toLocaleString())}">${ago(p.lastModified)}</span>
      </div>
      <p class="desc">${esc(p.description || p.dir.split('/').pop())}</p>
      <div class="tags">${p.stack.map(t => `<span class="tag">${esc(t)}</span>`).join('')}</div>
    </div>
    <div class="links">
      ${runBtn}
      <a class="link ${running ? '' : 'off'}" href="${esc(localUrl(p))}" target="_blank" rel="noopener" title="${esc(localUrl(p))}">localhost ↗</a>
      ${p.railway ? `<a class="link rail" href="${esc(p.railway)}" target="_blank" rel="noopener" title="${esc(p.railway)}">Railway ↗</a>` : ''}
      <span class="spacer"></span>
      <div class="more">
        <button data-act="menu" aria-label="More actions" aria-haspopup="menu">⋯</button>
      </div>
    </div>`;
}

function sorted(list) {
  const order = { running: 0, starting: 1, crashed: 2, stopped: 3 };
  const byRecent = (a, b) => b.lastModified - a.lastModified;
  if (sort === 'custom') return list;
  if (sort === 'name') return [...list].sort((a, b) => a.title.localeCompare(b.title));
  if (sort === 'running') return [...list].sort((a, b) => order[a.state] - order[b.state] || byRecent(a, b));
  return [...list].sort(byRecent);
}

// Every project sits in exactly one place: a section or Unsorted. Projects the
// layout doesn't mention yet (new folders) go to the top of Unsorted.
function normalizeLayout() {
  const known = new Set(projects.map(p => p.id));
  const placed = new Set([...layout.ungrouped, ...layout.sections.flatMap(s => s.items)]);
  const fresh = projects.filter(p => !placed.has(p.id)).map(p => p.id);
  if (fresh.length) layout.ungrouped = [...fresh, ...layout.ungrouped];
  return id => known.has(id);
}

function groupList() {
  return [{ id: '', name: 'Unsorted', items: layout.ungrouped }, ...layout.sections];
}

function groupEl(g) {
  let r = groups.get(g.id);
  if (!r) {
    const el = document.createElement('section');
    el.className = 'group';
    el.dataset.section = g.id;
    el.innerHTML = `<header class="group-head"></header><div class="grid"></div><p class="drop-hint">Drag projects here</p>`;
    r = { el, head: el.firstElementChild, grid: el.children[1], headHtml: null };
    groups.set(g.id, r);
  }
  return r;
}

function headHtml(g, count) {
  if (!g.id) return `<h2 class="group-name static">Unsorted</h2><span class="count">${count}</span>`;
  return `
    ${GRIP('section', `Drag to move the ${g.name} section`)}
    <button class="chev" data-sact="collapse" aria-expanded="${!g.collapsed}" title="${g.collapsed ? 'Expand' : 'Collapse'}">
      <svg viewBox="0 0 12 12" aria-hidden="true"><path d="M3 4.5 6 7.5 9 4.5"/></svg>
    </button>
    <h2 class="group-name"><button data-sact="rename" title="Rename section">${esc(g.name)}</button></h2>
    <span class="count">${count}</span>
    <button class="sec-delete" data-sact="delete" title="Remove section (its projects move to Unsorted)" aria-label="Remove section">×</button>`;
}

function render() {
  if (dragging) return; // a poll mid-drag would yank cards around
  const q = search.value.trim().toLowerCase();
  const exists = normalizeLayout();
  const byId = new Map(projects.map(p => [p.id, p]));
  const matches = p => !q || [p.title, p.description, p.id, p.notes, ...p.stack].join(' ').toLowerCase().includes(q);

  const running = projects.filter(p => p.state === 'running').length;
  summary.textContent = `${projects.length} projects · ${running} running`;
  board.classList.toggle('searching', Boolean(q));
  board.classList.toggle('has-sections', layout.sections.length > 0);

  // Patch cards in place so polling doesn't close menus or flash images.
  const seenCards = new Set();
  const seenGroups = new Set();
  let shown = 0;
  groupList().forEach((g, gi) => {
    const r = groupEl(g);
    seenGroups.add(g.id);
    const all = g.items.filter(exists).map(id => byId.get(id));
    const visible = sorted(all).filter(matches);
    shown += visible.length;

    const html = headHtml(g, all.length);
    if (r.headHtml !== html && !r.head.querySelector('input')) { r.head.innerHTML = html; r.headHtml = html; }
    r.el.classList.toggle('collapsed', Boolean(g.collapsed));
    r.el.classList.toggle('is-empty', all.length === 0);
    r.el.classList.toggle('no-matches', Boolean(q) && visible.length === 0);
    if (board.children[gi] !== r.el) board.insertBefore(r.el, board.children[gi] || null);

    visible.forEach((p, i) => {
      seenCards.add(p.id);
      const cardHtmlStr = cardHtml(p);
      let c = rendered.get(p.id);
      if (!c) {
        const el = document.createElement('article');
        el.className = 'card';
        el.dataset.id = p.id;
        c = { el, html: null };
        rendered.set(p.id, c);
      }
      if (c.html !== cardHtmlStr && !c.el.querySelector('.menu')) {
        c.el.innerHTML = cardHtmlStr;
        c.html = cardHtmlStr;
      }
      if (r.grid.children[i] !== c.el) r.grid.insertBefore(c.el, r.grid.children[i] || null);
    });
  });
  for (const [id, c] of rendered) if (!seenCards.has(id)) { c.el.remove(); rendered.delete(id); }
  for (const [id, r] of groups) if (!seenGroups.has(id)) { r.el.remove(); groups.delete(id); }

  let empty = board.querySelector('.empty');
  if (!shown && !empty) {
    empty = document.createElement('p');
    empty.className = 'empty';
    board.append(empty);
  }
  if (empty) shown ? empty.remove() : (empty.textContent = q ? `Nothing matches “${search.value}”` : 'No projects found');
}

// ---------- sections & ordering ----------

async function saveLayout() {
  try { await api('/api/layout', { method: 'PUT', body: JSON.stringify(layout) }); }
  catch (err) { toast(`Couldn't save layout: ${err.message}`); }
}

function useCustomOrder() {
  if (sort === 'custom') return;
  setSort('custom');
  toast('Switched to My order');
}

// Read the order straight from the DOM after a drop
function layoutFromDom() {
  const ids = grid => [...grid.querySelectorAll(':scope > .card')].map(c => c.dataset.id);
  const old = new Map(layout.sections.map(s => [s.id, s]));
  const sections = [];
  let ungrouped = [];
  for (const el of board.querySelectorAll(':scope > .group')) {
    const id = el.dataset.section;
    const items = ids(el.querySelector('.grid'));
    if (!id) ungrouped = items;
    else sections.push({ ...old.get(id), items });
  }
  layout = { ungrouped, sections };
}

function moveProject(id, sectionId) {
  for (const g of groupList()) g.items.splice(0, g.items.length, ...g.items.filter(x => x !== id));
  const target = sectionId ? layout.sections.find(s => s.id === sectionId) : null;
  (target ? target.items : layout.ungrouped).push(id);
  if (target) target.collapsed = false;
  render();
  saveLayout();
}

function addSection() {
  const s = { id: 's' + Date.now().toString(36), name: 'New section', collapsed: false, items: [] };
  layout.sections.push(s);
  render();
  saveLayout();
  startRename(s.id);
  groups.get(s.id)?.el.scrollIntoView({ behavior: 'smooth', block: 'center' });
}

function startRename(sectionId) {
  const s = layout.sections.find(x => x.id === sectionId);
  const r = groups.get(sectionId);
  if (!s || !r) return;
  const h = r.head.querySelector('.group-name');
  const input = document.createElement('input');
  input.className = 'rename';
  input.value = s.name;
  input.maxLength = 80;
  input.setAttribute('aria-label', 'Section name');
  h.replaceChildren(input);
  input.focus();
  input.select();
  let done = false;
  const finish = save => {
    if (done) return;
    done = true;
    if (save && input.value.trim()) { s.name = input.value.trim(); saveLayout(); }
    r.head.replaceChildren(); // drop the input so render() rebuilds the header
    r.headHtml = null;
    render();
  };
  input.addEventListener('keydown', e => {
    if (e.key === 'Enter') { e.preventDefault(); finish(true); }
    if (e.key === 'Escape') { e.stopPropagation(); finish(false); }
  });
  input.addEventListener('blur', () => finish(true));
}

function deleteSection(sectionId) {
  const s = layout.sections.find(x => x.id === sectionId);
  if (!s) return;
  if (s.items.length && !confirm(`Remove the “${s.name}” section? Its ${s.items.length} project${s.items.length === 1 ? '' : 's'} move to Unsorted.`)) return;
  layout.ungrouped = [...s.items, ...layout.ungrouped];
  layout.sections = layout.sections.filter(x => x !== s);
  render();
  saveLayout();
}

board.addEventListener('click', e => {
  const btn = e.target.closest('[data-sact]');
  if (!btn) return;
  const id = btn.closest('.group').dataset.section;
  const s = layout.sections.find(x => x.id === id);
  if (btn.dataset.sact === 'collapse' && s) { s.collapsed = !s.collapsed; render(); saveLayout(); }
  if (btn.dataset.sact === 'rename') startRename(id);
  if (btn.dataset.sact === 'delete') deleteSection(id);
});
document.getElementById('newSection').addEventListener('click', addSection);

// ---------- drag and drop ----------
// Only the grips start a drag: pressing one makes its card (or section)
// draggable until the drag ends, so clicks elsewhere behave as before.

board.addEventListener('pointerdown', e => {
  const grip = e.target.closest('[data-grip]');
  if (!grip || board.classList.contains('searching')) return;
  const el = grip.dataset.grip === 'card' ? grip.closest('.card') : grip.closest('.group');
  el.draggable = true;
  const reset = () => { if (!dragging) el.draggable = false; };
  document.addEventListener('pointerup', reset, { once: true });
});

board.addEventListener('dragstart', e => {
  const el = e.target;
  if (!el.draggable) return;
  dragging = { kind: el.classList.contains('card') ? 'card' : 'section', el };
  e.dataTransfer.effectAllowed = 'move';
  e.dataTransfer.setData('text/plain', el.dataset.id || el.dataset.section);
  closeMenus();
  requestAnimationFrame(() => { el.classList.add('is-dragging'); board.classList.add(`drag-${dragging.kind}`); });
});

// Where to insert among `items` so the dragged thing lands under the pointer
function insertBefore(items, x, y, horizontal) {
  for (const item of items) {
    const r = item.getBoundingClientRect();
    if (horizontal) {
      if (y < r.top) return item;
      if (y <= r.bottom && x < r.left + r.width / 2) return item;
    } else if (y < r.top + r.height / 2) return item;
  }
  return null;
}

board.addEventListener('dragover', e => {
  if (!dragging) return;
  e.preventDefault();
  e.dataTransfer.dropEffect = 'move';
  const { kind, el } = dragging;
  if (kind === 'card') {
    const group = e.target.closest('.group');
    if (!group) return;
    const grid = group.querySelector('.grid');
    if (group.classList.contains('collapsed')) { if (el.parentElement !== grid) grid.append(el); return; }
    const cards = [...grid.querySelectorAll(':scope > .card')].filter(c => c !== el);
    const before = insertBefore(cards, e.clientX, e.clientY, true);
    if (before ? el.nextElementSibling !== before : el !== grid.lastElementChild) grid.insertBefore(el, before);
  } else {
    // Sections reorder among themselves; Unsorted always stays first
    const sections = [...board.querySelectorAll(':scope > .group')].filter(g => g.dataset.section && g !== el);
    const before = insertBefore(sections, e.clientX, e.clientY, false);
    if (el.nextElementSibling !== before) board.insertBefore(el, before);
  }
});

board.addEventListener('drop', e => {
  if (!dragging) return;
  e.preventDefault();
  const { kind, el } = dragging;
  const group = el.closest('.group');
  layoutFromDom();
  if (kind === 'card') {
    const s = layout.sections.find(x => x.id === group.dataset.section);
    if (s?.collapsed) s.collapsed = false;
    useCustomOrder();
  }
  dragging.dropped = true;
});

board.addEventListener('dragend', () => {
  if (!dragging) return;
  const { el, dropped } = dragging;
  el.draggable = false;
  el.classList.remove('is-dragging');
  board.classList.remove('drag-card', 'drag-section');
  dragging = null;
  if (dropped) saveLayout();
  render(); // also puts things back if the drag was cancelled
});

// ---------- actions ----------

async function act(p, action) {
  const base = `/api/projects/${encodeURIComponent(p.id)}`;
  try {
    if (action === 'start') {
      busy.add(p.id); render();
      await api(`${base}/start`, { method: 'POST' });
      p.state = 'starting'; render();
      watchStart(p);
    } else if (action === 'stop') {
      await api(`${base}/stop`, { method: 'POST' });
      toast(`Stopping ${p.title}`);
      setTimeout(load, 800);
    } else if (action === 'capture') {
      toast(`Capturing ${p.title}…`);
      await api(`${base}/capture`, { method: 'POST' });
      toast(`Thumbnail updated`);
      load();
    } else if (action === 'reveal') {
      await api(`${base}/reveal`, { method: 'POST' });
    } else if (action === 'logs') {
      openLogs(p);
    } else if (action === 'edit') {
      openEdit(p);
    } else if (action === 'copy') {
      await navigator.clipboard.writeText(p.dir);
      toast('Path copied');
    }
  } catch (err) {
    toast(err.message);
  } finally {
    busy.delete(p.id);
  }
}

// Poll quickly after a start so the card flips to Running promptly,
// and grab a first thumbnail automatically if there isn't one yet.
async function watchStart(p) {
  for (let i = 0; i < 90; i++) {
    await new Promise(r => setTimeout(r, 1000));
    await load();
    const now = projects.find(x => x.id === p.id);
    if (!now || now.state === 'stopped') return;
    if (now.state === 'crashed') return toast(`${now.title} crashed — open Logs from the ⋯ menu`);
    if (now.state === 'running') {
      if (!now.thumbnail) act(now, 'capture');
      return;
    }
  }
}

function openMenu(card, p) {
  closeMenus();
  const wrap = card.querySelector('.more');
  const menu = document.createElement('div');
  menu.className = 'menu';
  menu.setAttribute('role', 'menu');
  menu.innerHTML = `
    <button data-act="capture">${p.thumbnail ? 'Retake thumbnail' : 'Capture thumbnail'}</button>
    <button data-act="logs" ${p.hasLogs ? '' : 'disabled style="opacity:.4"'}>View logs</button>
    <hr>
    <button data-act="reveal">Reveal in Finder</button>
    <button data-act="copy">Copy folder path</button>
    <hr>
    <button data-act="edit">Edit details…</button>
    ${moveToHtml(p)}`;
  wrap.append(menu);
}
function moveToHtml(p) {
  if (!layout.sections.length) return '';
  const current = layout.sections.find(s => s.items.includes(p.id))?.id ?? '';
  const options = groupList().filter(g => g.id !== current)
    .map(g => `<button data-act="moveto" data-section="${esc(g.id)}">${esc(g.name)}</button>`).join('');
  return `<hr><p class="menu-label">Move to</p>${options}`;
}
function closeMenus() {
  document.querySelectorAll('.menu').forEach(m => m.remove());
}

board.addEventListener('click', e => {
  const card = e.target.closest('.card');
  if (!card) return;
  const p = projects.find(x => x.id === card.dataset.id);
  const btn = e.target.closest('[data-act]');
  if (btn) {
    e.preventDefault();
    const action = btn.dataset.act;
    if (action === 'menu') {
      const open = card.querySelector('.menu');
      open ? closeMenus() : openMenu(card, p);
      return;
    }
    closeMenus();
    if (action === 'moveto') return moveProject(p.id, btn.dataset.section);
    if (!btn.disabled) act(p, action);
    return;
  }
  const thumb = e.target.closest('.thumb[data-href]');
  if (thumb && !e.target.closest('[data-grip]')) window.open(thumb.dataset.href, '_blank', 'noopener');
});
document.addEventListener('click', e => { if (!e.target.closest('.more')) closeMenus(); });

// ---------- edit dialog ----------

const editDialog = document.getElementById('editDialog');
const editForm = document.getElementById('editForm');
let editing = null;

function openEdit(p) {
  editing = p;
  document.getElementById('editDir').textContent = p.dir;
  for (const el of editForm.elements) if (el.name) el.value = p[el.name] ?? '';
  editDialog.showModal();
}
editDialog.addEventListener('close', async () => {
  if (editDialog.returnValue !== 'save' || !editing) return;
  const body = Object.fromEntries(new FormData(editForm));
  try {
    await api(`/api/projects/${encodeURIComponent(editing.id)}`, { method: 'PUT', body: JSON.stringify(body) });
    toast('Saved to projects.json');
    load();
  } catch (err) { toast(err.message); }
});
document.getElementById('hideBtn').addEventListener('click', async () => {
  if (!confirm(`Hide “${editing.title}” from Launchpad? You can unhide it in projects.json.`)) return;
  await api(`/api/projects/${encodeURIComponent(editing.id)}/hide`, { method: 'POST' });
  editDialog.close();
  load();
});

// ---------- logs ----------

const logDialog = document.getElementById('logDialog');
const logBody = document.getElementById('logBody');
let logTimer;
async function openLogs(p) {
  document.getElementById('logTitle').textContent = `${p.title} — logs`;
  const refresh = async () => {
    const { logs } = await api(`/api/projects/${encodeURIComponent(p.id)}/logs`);
    const atBottom = logBody.scrollTop + logBody.clientHeight >= logBody.scrollHeight - 20;
    logBody.textContent = logs.join('\n') || 'No output yet.';
    if (atBottom) logBody.scrollTop = logBody.scrollHeight;
  };
  await refresh();
  logDialog.showModal();
  logBody.scrollTop = logBody.scrollHeight;
  logTimer = setInterval(refresh, 1500);
}
logDialog.addEventListener('close', () => clearInterval(logTimer));

// ---------- controls ----------

function setSort(next) {
  sort = next;
  localStorage.setItem('launchpad.sort', sort);
  document.querySelectorAll('.seg button').forEach(x => x.classList.toggle('on', x.dataset.sort === sort));
  render();
}
document.querySelectorAll('.seg button').forEach(b => {
  b.classList.toggle('on', b.dataset.sort === sort);
  b.addEventListener('click', () => setSort(b.dataset.sort));
});
search.addEventListener('input', render);
document.getElementById('refresh').addEventListener('click', async () => { await load(true); toast('Rescanned'); });
document.addEventListener('keydown', e => {
  if (e.key === '/' && document.activeElement !== search && !document.querySelector('dialog[open]')) {
    e.preventDefault();
    search.focus();
  }
  if (e.key === 'Escape') { closeMenus(); if (document.activeElement === search) search.blur(); }
});

load();
setInterval(() => { if (!document.hidden) load(); }, 4000);
