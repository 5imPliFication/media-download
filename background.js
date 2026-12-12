// Network sniffer: remembers media files each tab loads (catches video/audio
// that never shows up as a plain URL in the DOM), and runs the downloads.

// Sites the extension works on. To add one: add it here AND to
// host_permissions in manifest.json (plus its media CDN domain).
const SITES = ['instagram.com', 'facebook.com', 'youtube.com' ,'threads.com'];

// Toolbar button is greyed out everywhere except the sites above.
chrome.runtime.onInstalled.addListener(() => {
  chrome.action.disable();
  chrome.declarativeContent.onPageChanged.removeRules(undefined, () => {
    chrome.declarativeContent.onPageChanged.addRules([
      {
        conditions: SITES.map(
          (host) => new chrome.declarativeContent.PageStateMatcher({ pageUrl: { hostSuffix: host } })
        ),
        actions: [new chrome.declarativeContent.ShowAction()],
      },
    ]);
  });
});

const MAX_PER_TAB = 300;
const MEDIA_EXT = /\.(mp4|webm|mov|mkv|m4v|ogv|avi|mp3|m4a|aac|ogg|oga|wav|flac|opus|m3u8|mpd)(\?|#|$)/i;
const SEGMENT = /\.(ts|m4s|m4f)(\?|#|$)|[?&](range|bytes)=/i;

const cache = {};
const key = (tabId) => 't' + tabId;
const load = (tabId) =>
  (cache[key(tabId)] ??= chrome.storage.session.get(key(tabId)).then((r) => r[key(tabId)] || []));

function header(headers, name) {
  const h = headers?.find((x) => x.name.toLowerCase() === name);
  return h ? h.value : '';
}

function classify(url, contentType) {
  const ct = contentType.toLowerCase();
  if (/mpegurl|dash\+xml/.test(ct) || /\.(m3u8|mpd)(\?|#|$)/i.test(url)) return 'stream';
  if (ct.startsWith('video/mp2t')) return null; // HLS segment
  if (ct.startsWith('video/')) return 'video';
  if (ct.startsWith('audio/')) return 'audio';
  const m = url.match(MEDIA_EXT);
  if (!m) return null;
  return /mp3|m4a|aac|oga|wav|flac|opus/i.test(m[1]) ? 'audio' : 'video';
}

// Instagram/Facebook fetch video in byte-range chunks (?bytestart=..&byteend=..).
// Without those params the CDN serves the whole file.
function normalize(url) {
  try {
    const u = new URL(url);
    if (/(fbcdn\.net|cdninstagram\.com)$/.test(u.hostname)) {
      u.searchParams.delete('bytestart');
      u.searchParams.delete('byteend');
      return u.href;
    }
  } catch {}
  return url;
}

// Instagram/Facebook CDN URLs carry an `efg` param: base64 JSON describing the
// track, e.g. {"vencode_tag":"..._audio","xpv_asset_id":123}. The asset id is
// shared by a post's video and audio tracks, so it's how we pair them.
function trackInfo(url) {
  try {
    const efg = new URL(url).searchParams.get('efg');
    if (!efg) return {};
    const j = JSON.parse(atob(efg.replace(/-/g, '+').replace(/_/g, '/')));
    const tag = String(j.vencode_tag || '');
    return {
      asset: String(j.xpv_asset_id || j.video_id || j.asset_id || '') || undefined,
      audioOnly: /audio/i.test(tag),
      dash: /dash/i.test(tag),
      duration: Number(j.duration_s) || undefined,
    };
  } catch {
    return {};
  }
}

chrome.webRequest.onHeadersReceived.addListener(
  (d) => {
    if (d.tabId < 0 || d.statusCode >= 400 || SEGMENT.test(d.url)) return;
    let kind = classify(d.url, header(d.responseHeaders, 'content-type'));
    if (!kind) return;
    const url = normalize(d.url);
    const chunked = url !== d.url;
    const info = trackInfo(url);
    if (info.audioOnly) kind = 'audio';
    const size = chunked ? 0 : Number(header(d.responseHeaders, 'content-length')) || 0;
    load(d.tabId).then((list) => {
      if (list.some((x) => x.url === url) || list.length >= MAX_PER_TAB) return;
      list.push({
        url, type: kind === 'stream' ? 'video' : kind, stream: kind === 'stream', size, sniffed: true,
        t: Date.now(), asset: info.asset, dash: info.dash || chunked, duration: info.duration,
      });
      chrome.storage.session.set({ [key(d.tabId)]: list });
    });
  },
  // Only media CDNs: the worker never wakes for the sites' own API/page traffic.
  { urls: ['*://*.fbcdn.net/*', '*://*.cdninstagram.com/*'], types: ['media', 'xmlhttprequest', 'other'] },
  ['responseHeaders']
);

function clearTab(tabId) {
  delete cache[key(tabId)];
  chrome.storage.session.remove(key(tabId));
}
chrome.tabs.onUpdated.addListener((tabId, info) => {
  if (info.status === 'loading' && info.url) clearTab(tabId);
});
chrome.tabs.onRemoved.addListener(clearTab);

// Downloads: optionally save into a folder named after the site, while keeping
// the filename Chrome works out (so Content-Disposition names and extensions survive).
const pendingFolder = new Map();

// Only hooked in while our own downloads are starting, so other downloads in
// the browser never wait on this extension.
function nameHook(item, suggest) {
  const folder = pendingFolder.get(item.url);
  if (!folder) return; // not ours: Chrome uses its default
  pendingFolder.delete(item.url);
  if (!pendingFolder.size) chrome.downloads.onDeterminingFilename.removeListener(nameHook);
  suggest({ filename: `${folder}/${item.filename}`, conflictAction: 'uniquify' });
}
function expectFolder(url, folder) {
  pendingFolder.set(url, folder);
  if (!chrome.downloads.onDeterminingFilename.hasListener(nameHook)) {
    chrome.downloads.onDeterminingFilename.addListener(nameHook);
  }
}

async function downloadAll(urls, folder) {
  for (const url of urls) {
    if (folder) expectFolder(url, folder);
    try {
      await chrome.downloads.download({ url, conflictAction: 'uniquify' });
    } catch (e) {
      pendingFolder.delete(url);
      if (!pendingFolder.size) chrome.downloads.onDeterminingFilename.removeListener(nameHook);
      console.warn('Download failed', url, e);
    }
  }
}

// Merging video + audio happens in a hidden offscreen page (service workers
// can't make blob URLs). Badge shows "…" while busy and "!" on failure.
let merging = 0;
let openBlobs = 0;
const badge = (text, color = '#353a41') => {
  chrome.action.setBadgeBackgroundColor({ color });
  chrome.action.setBadgeText({ text });
};

async function ensureOffscreen() {
  if (await chrome.offscreen.hasDocument()) return;
  try {
    await chrome.offscreen.createDocument({
      url: 'offscreen.html',
      reasons: ['BLOBS'],
      justification: 'Join a video track and its audio track into one MP4 file.',
    });
  } catch (e) {
    if (!String(e.message).includes('single offscreen')) throw e; // already being created
  }
}

async function mergeAndDownload({ video, audio, filename, folder }) {
  merging++;
  badge('…');
  try {
    await ensureOffscreen();
    const res = await chrome.runtime.sendMessage({ target: 'offscreen', cmd: 'merge', video, audio });
    if (!res || res.error) throw new Error(res?.error || 'No reply from merger');
    const id = await chrome.downloads.download({
      url: res.url,
      filename: (folder ? folder + '/' : '') + filename,
      conflictAction: 'uniquify',
    });
    const done = (delta) => {
      if (delta.id !== id || !delta.state || delta.state.current === 'in_progress') return;
      chrome.downloads.onChanged.removeListener(done);
      chrome.runtime.sendMessage({ target: 'offscreen', cmd: 'revoke', url: res.url });
      if (--openBlobs === 0 && !merging) chrome.offscreen.closeDocument().catch(() => {}); // free its memory
    };
    openBlobs++;
    chrome.downloads.onChanged.addListener(done);
    if (!--merging) badge('');
  } catch (e) {
    console.warn('Merge failed, downloading the two tracks separately instead', e);
    merging--;
    if (!openBlobs && !merging) chrome.offscreen.closeDocument().catch(() => {});
    badge('!', '#b04a4a');
    setTimeout(() => !merging && badge(''), 4000);
    downloadAll([video, audio], folder);
  }
}

chrome.runtime.onMessage.addListener((msg) => {
  if (msg?.target === 'offscreen') return;
  if (msg?.cmd === 'download') downloadAll(msg.urls, msg.folder);
  if (msg?.cmd === 'merge') for (const job of msg.jobs) mergeQueue = mergeQueue.then(() => mergeAndDownload(job));
});
let mergeQueue = Promise.resolve();
