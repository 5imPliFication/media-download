// Runs inside the page (every frame). Must be self-contained.
function scanPage() {
  const IMG = /\.(jpe?g|png|gif|webp|avif|svg|bmp|ico|tiff?)(\?|#|$)/i;
  const VID = /\.(mp4|webm|mov|mkv|m4v|ogv|avi|m3u8|mpd)(\?|#|$)/i;
  const AUD = /\.(mp3|m4a|aac|ogg|oga|wav|flac|opus)(\?|#|$)/i;
  const found = new Map();

  const abs = (u) => {
    try { return new URL(u, location.href).href; } catch { return null; }
  };
  const add = (raw, type, extra = {}) => {
    const url = raw && abs(raw.trim());
    if (!url || !/^(https?:|data:)/.test(url)) return; // blob: URLs can't be downloaded
    const prev = found.get(url);
    if (prev) { if (!prev.w && extra.w) Object.assign(prev, extra); return; }
    found.set(url, { url, type, ...extra });
  };
  const largestFromSrcset = (srcset) => {
    let best = null, bestW = -1;
    for (const part of srcset.split(/,\s+/)) {
      const [u, d] = part.trim().split(/\s+/);
      const w = parseFloat(d) || 1;
      if (u && w > bestW) { best = u; bestW = w; }
    }
    return best;
  };

  for (const img of document.images) {
    const src = (img.srcset && largestFromSrcset(img.srcset)) || img.currentSrc || img.src;
    add(src, 'image', { w: img.naturalWidth, h: img.naturalHeight, alt: img.alt });
  }
  for (const s of document.querySelectorAll('picture source[srcset]')) add(largestFromSrcset(s.srcset), 'image');

  for (const el of document.querySelectorAll('video, audio')) {
    const type = el.tagName === 'VIDEO' ? 'video' : 'audio';
    const extra = type === 'video' ? { w: el.videoWidth, h: el.videoHeight, poster: el.poster && abs(el.poster) } : {};
    add(el.currentSrc || el.src, type, extra);
    for (const s of el.querySelectorAll('source[src]')) add(s.src, type, extra);
    if (el.poster) add(el.poster, 'image');
  }

  for (const m of document.querySelectorAll('meta[property^="og:"], meta[name^="twitter:"]')) {
    const p = m.getAttribute('property') || m.getAttribute('name');
    if (/:(image|image:src|image:secure_url)$/.test(p)) add(m.content, 'image');
    else if (/:(video|video:url|video:secure_url|player:stream)$/.test(p)) add(m.content, 'video');
    else if (/:audio(:url|:secure_url)?$/.test(p)) add(m.content, 'audio');
  }

  for (const a of document.querySelectorAll('a[href]')) {
    const h = a.href;
    if (IMG.test(h)) add(h, 'image');
    else if (VID.test(h)) add(h, 'video');
    else if (AUD.test(h)) add(h, 'audio');
  }

  // Only inline background images (photos are set this way); reading computed
  // styles for every element would force the page to recalculate its layout.
  for (const el of document.querySelectorAll('[style*="url("]')) {
    for (const m of el.style.backgroundImage.matchAll(/url\(["']?(.*?)["']?\)/g)) add(m[1], 'image');
  }

  return [...found.values()];
}

// ---------- Popup ----------

const $ = (s) => document.querySelector(s);
const ICONS = {
  video: '<svg viewBox="0 0 24 24"><rect x="3" y="6" width="13" height="12" rx="2"/><path d="m16 10 5-3v10l-5-3"/></svg>',
  audio: '<svg viewBox="0 0 24 24"><path d="M9 18V5l11-2v13"/><circle cx="6" cy="18" r="3"/><circle cx="17" cy="16" r="3"/></svg>',
  download: '<svg viewBox="0 0 24 24"><path d="M12 4v11m0 0-4-4m4 4 4-4M5 20h14"/></svg>',
  copy: '<svg viewBox="0 0 24 24"><rect x="9" y="9" width="11" height="11" rx="2"/><path d="M5 15V5a1 1 0 0 1 1-1h10"/></svg>',
};

let tab, host = '';
let contexts = []; // videos the page has shown: {duration, author, title, link, thumb}
let items = [];
let filter = 'all';
let minSize = 0;
const selected = new Set();

function nameOf(item) {
  if (item.url.startsWith('data:')) return `${item.type} (inline ${item.url.slice(5, item.url.indexOf(';')) || 'data'})`;
  try {
    const u = new URL(item.url);
    const last = decodeURIComponent(u.pathname.split('/').filter(Boolean).pop() || '');
    return last || u.hostname;
  } catch { return item.url; }
}

function fmtSize(n) {
  if (!n) return '';
  const u = ['B', 'KB', 'MB', 'GB'];
  let i = 0;
  while (n >= 1024 && i < u.length - 1) { n /= 1024; i++; }
  return `${n.toFixed(n < 10 && i ? 1 : 0)} ${u[i]}`;
}

// Instagram/Facebook send a post's video and sound as two files. Find each
// video's sound track: same asset id, or else the audio that loaded closest in time.
function pairTracks(list) {
  const audios = list.filter((i) => i.sniffed && i.dash && i.type === 'audio');
  for (const v of list) {
    if (!(v.sniffed && v.dash && v.type === 'video')) continue;
    let a = v.asset && audios.find((x) => x.asset === v.asset);
    if (!a && !v.asset) {
      const near = audios
        .filter((x) => !x.asset && Math.abs(x.t - v.t) < 10000)
        .sort((x, y) => Math.abs(x.t - v.t) - Math.abs(y.t - v.t));
      a = near[0];
    }
    if (a) v.pair = a.url;
  }
}

// Match a track to the post it came from by duration (the only thing both share).
// Fallback: the post that started playing closest to when this file was fetched.
function applyContext(item) {
  if (item.ctx || item.type === 'image' || !contexts.length) return;
  if (item.duration) {
    let best = null, diff = Infinity;
    for (const c of contexts) {
      const d = Math.abs(c.duration - item.duration);
      if (d < diff) { best = c; diff = d; }
    }
    if (diff < 1) { item.ctx = best; return; }
  }
  if (item.t) {
    let best = null, diff = Infinity;
    for (const c of contexts) {
      if (!c.playedAt) continue;
      const d = Math.abs(c.playedAt - item.t);
      if (d < diff) { best = c; diff = d; }
    }
    if (diff < 8000) item.ctx = best;
  }
}

// "uploader · first few words of the caption"
function shortCaption(text, words = 8) {
  const w = (text || '').replace(/[#@]\S+/g, '').replace(/\s+/g, ' ').trim().split(' ').filter(Boolean);
  return w.slice(0, words).join(' ') + (w.length > words ? '…' : '');
}
function postTitle(c) {
  if (!c) return '';
  return [c.author, shortCaption(c.caption || c.title)].filter(Boolean).join(' · ');
}

const fmtTime = (s) => `${Math.floor(s / 60)}:${String(Math.round(s % 60)).padStart(2, '0')}`;
const displayName = (item) => postTitle(item.ctx) || nameOf(item);

function mergedName(item) {
  const c = item.ctx;
  const base = postTitle(c) ? postTitle(c).replace(/…$/, '').replace(' · ', ' - ')
    : item.asset ? `${host.replace(/^www\./, '').split('.')[0]}-${item.asset}` : nameOf(item);
  return base.replace(/\.[a-z0-9]{2,4}$/i, '').replace(/[\\/:*?"<>|]+/g, '_').slice(0, 100) + '.mp4';
}

function metaOf(item) {
  const parts = [];
  parts.push(item.stream ? 'stream playlist' : item.pair ? 'video with sound' : item.type);
  if (item.duration && item.type !== 'image') parts.push(fmtTime(item.duration));
  if (item.w && item.h) parts.push(`${item.w}×${item.h}`);
  if (item.size) parts.push(fmtSize(item.size));
  if (item.sniffed && !item.pair) parts.push('from network');
  return parts.join(' · ');
}

const passesSize = (i) => i.type !== 'image' || !minSize || !i.w || Math.max(i.w, i.h) >= minSize;
const visible = () => items.filter((i) => passesSize(i) && (filter === 'all' || i.type === filter));

function toast(text) {
  const t = document.createElement('div');
  t.className = 'toast';
  t.textContent = text;
  document.body.append(t);
  setTimeout(() => t.remove(), 1600);
}

function iconButton(icon, label, onClick) {
  const b = document.createElement('button');
  b.className = 'icon-btn';
  b.title = label;
  b.setAttribute('aria-label', label);
  b.innerHTML = icon;
  b.addEventListener('click', (e) => { e.stopPropagation(); onClick(); });
  return b;
}

function row(item) {
  const r = document.createElement('div');
  r.className = 'row' + (selected.has(item.url) ? ' sel' : '');
  r.tabIndex = 0;

  const thumb = document.createElement('div');
  thumb.className = 'thumb';
  const thumbSrc = item.type === 'image' ? item.url : item.poster;
  if (thumbSrc) {
    const img = document.createElement('img');
    img.loading = 'lazy';
    img.src = thumbSrc;
    if (item.type === 'image' && !item.w) {
      img.onload = () => { item.w = img.naturalWidth; item.h = img.naturalHeight; meta.textContent = metaOf(item); };
    }
    thumb.append(img);
  } else if (item._thumb) {
    thumb.append(item._thumb); // already loaded on an earlier render
  } else {
    thumb.innerHTML = ICONS[item.type];
    if (item.type === 'video' && !item.stream) whenVisible(thumb, () => loadPreview(item, thumb, name, meta));
  }

  const info = document.createElement('div');
  info.className = 'info';
  const name = document.createElement('div');
  name.className = 'name';
  name.textContent = displayName(item);
  name.title = item.ctx?.link || item.url;
  const meta = document.createElement('div');
  meta.className = 'meta';
  meta.textContent = metaOf(item);
  info.append(name, meta);

  const copy = iconButton(ICONS.copy, 'Copy link', async () => {
    await navigator.clipboard.writeText(item.url);
    toast('Link copied');
  });
  const dl = iconButton(ICONS.download, 'Download', () => download([item]));

  const toggle = () => {
    selected.has(item.url) ? selected.delete(item.url) : selected.add(item.url);
    r.classList.toggle('sel');
    updateFooter();
  };
  r.addEventListener('click', toggle);
  r.addEventListener('keydown', (e) => {
    if (e.key === ' ' || e.key === 'Enter') { e.preventDefault(); toggle(); }
  });

  r.append(thumb, info, copy, dl);
  return r;
}

// Previews load only for rows scrolled into view, one small request each.
const io = new IntersectionObserver((entries) => {
  for (const e of entries) {
    if (!e.isIntersecting) continue;
    io.unobserve(e.target);
    e.target._load();
  }
}, { root: document.getElementById('list'), rootMargin: '80px' });
function whenVisible(el, fn) { el._load = fn; io.observe(el); }

function showThumb(item, thumb, el) {
  item._thumb = el;
  thumb.replaceChildren(el);
}

function loadPreview(item, thumb, name, meta) {
  const refresh = () => {
    name.textContent = displayName(item);
    name.title = item.ctx?.link || item.url;
    meta.textContent = metaOf(item);
  };
  const pageFrame = () => {
    if (!item.ctx?.thumb) return false;
    const img = document.createElement('img');
    img.src = item.ctx.thumb;
    showThumb(item, thumb, img);
    return true;
  };
  if (pageFrame()) return; // matched already (duration from the URL): no network needed

  const v = document.createElement('video');
  v.muted = true;
  v.preload = 'metadata';
  v.addEventListener('loadedmetadata', () => {
    if (isFinite(v.duration) && v.duration > 0) item.duration = v.duration;
    if (v.videoWidth) { item.w = v.videoWidth; item.h = v.videoHeight; }
    applyContext(item);
    refresh();
    if (pageFrame()) { v.removeAttribute('src'); v.load(); return; } // stop loading
    v.currentTime = Math.min(1, (item.duration || 3) / 3);
  }, { once: true });
  v.addEventListener('seeked', () => showThumb(item, thumb, v), { once: true });
  v.src = item.url;
}

function empty(title, text) {
  const d = document.createElement('div');
  d.className = 'empty';
  const s = document.createElement('strong');
  s.textContent = title;
  d.append(s, text);
  return d;
}

function render() {
  const sized = items.filter(passesSize);
  for (const b of document.querySelectorAll('#tabs button')) {
    const t = b.dataset.type;
    b.classList.toggle('on', t === filter);
    b.querySelector('span').textContent = (t === 'all' ? sized : sized.filter((i) => i.type === t)).length;
  }
  const list = $('#list');
  io.disconnect(); // old rows are being replaced
  list.replaceChildren();
  const vis = visible();
  if (vis.length) list.append(...vis.map(row));
  else list.append(empty('Nothing here yet', filter === 'image' || filter === 'all'
    ? 'Scroll the page or play the video so it loads, then scan again.'
    : 'Play the video or audio for a moment so it loads, then scan again.'));
  updateFooter();
}

function updateFooter() {
  const vis = visible();
  const n = vis.filter((i) => selected.has(i.url)).length;
  const btn = $('#download');
  btn.disabled = n === 0;
  btn.textContent = n ? `Download ${n}` : 'Download';
  $('#selectAll').textContent = vis.length && n === vis.length ? 'Clear' : 'Select all';
}

function download(list) {
  const folder = $('#folder').checked ? host.replace(/^www\./, '') : '';
  const jobs = list.filter((i) => i.pair).map((i) => ({ video: i.url, audio: i.pair, filename: mergedName(i), folder }));
  const urls = list.filter((i) => !i.pair).map((i) => i.url);
  if (jobs.length) chrome.runtime.sendMessage({ cmd: 'merge', jobs });
  if (urls.length) chrome.runtime.sendMessage({ cmd: 'download', urls, folder });
  toast(jobs.length
    ? 'Joining video and sound… the file appears in Downloads when ready'
    : list.length === 1 ? 'Downloading…' : `Downloading ${list.length} files…`);
}

async function scan() {
  let found = [];
  try {
    const res = await chrome.scripting.executeScript({ target: { tabId: tab.id, allFrames: true }, func: scanPage });
    found = res.flatMap((r) => r.result || []);
  } catch (e) {
    $('#list').replaceChildren(empty("Can't scan this page", 'This extension only works on Instagram, YouTube and Facebook.'));
    return;
  }
  const k = 't' + tab.id;
  const sniffed = (await chrome.storage.session.get(k))[k] || [];

  const byUrl = new Map();
  for (const i of [...sniffed, ...found]) {
    const prev = byUrl.get(i.url);
    byUrl.set(i.url, prev ? { ...i, ...prev, w: prev.w || i.w, h: prev.h || i.h } : i);
  }
  items = [...byUrl.values()];
  pairTracks(items);
  contexts = await getContexts();
  items.forEach(applyContext);
  // Videos with sound first, then other video, audio, then big images first.
  const rank = (i) => (i.pair ? 0 : { video: 1, audio: 2, image: 3 }[i.type]);
  items.sort((a, b) => rank(a) - rank(b) || (b.w * b.h || 0) - (a.w * a.h || 0));
  render();
}

async function getContexts() {
  if (!/(^|\.)(instagram|facebook)\.com$/.test(host)) return [];
  const ask = () => chrome.tabs.sendMessage(tab.id, { cmd: 'videoContext' });
  try { return (await ask()) || []; } catch {}
  try { // tab was open before the extension was installed/reloaded
    await chrome.scripting.executeScript({ target: { tabId: tab.id }, files: ['context.js'] });
    return (await ask()) || [];
  } catch { return []; }
}

async function init() {
  [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  try { host = new URL(tab.url).hostname; } catch {}
  $('#host').textContent = host;

  const s = await chrome.storage.local.get({ folder: true, minSize: 100 });
  $('#folder').checked = s.folder;
  minSize = s.minSize;
  $('#minSize').value = String(minSize);

  $('#folder').addEventListener('change', (e) => chrome.storage.local.set({ folder: e.target.checked }));
  $('#minSize').addEventListener('change', (e) => {
    minSize = Number(e.target.value);
    chrome.storage.local.set({ minSize });
    render();
  });
  $('#tabs').addEventListener('click', (e) => {
    const b = e.target.closest('button');
    if (b) { filter = b.dataset.type; render(); }
  });
  $('#selectAll').addEventListener('click', () => {
    const vis = visible();
    const all = vis.every((i) => selected.has(i.url));
    for (const i of vis) all ? selected.delete(i.url) : selected.add(i.url);
    render();
  });
  $('#download').addEventListener('click', () => {
    download(visible().filter((i) => selected.has(i.url)));
  });
  $('#rescan').addEventListener('click', scan);

  scan();
}

init();
