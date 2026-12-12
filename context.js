// Runs on Instagram/Facebook. Remembers each video the page loads or plays:
// its duration plus who posted it, the caption, the post link and a frame.
// The popup matches downloaded tracks to these by duration to name them.
//
// Kept light: listeners only check a WeakMap; the DOM is read at most twice
// per video (when it loads, and when it starts playing), in idle time.
(() => {
  if (window.__mediaContext) return;
  window.__mediaContext = true;

  const MAX = 100;
  const seen = []; // newest last
  const byEl = new WeakMap(); // video element -> { src, entry, described, framed }
  const POST_LINK = 'a[href*="/p/"], a[href*="/reel/"], a[href*="/reels/"], a[href*="/videos/"], a[href*="/watch"], a[href*="/share/"]';
  const NOISE = /^(follow|following|more|see more|see translation|like|reply|share|send|save|·|\d+[smhdw]|\d+ (sec|min|hour|day|week)s?)$/i;
  const IG = /(^|\.)instagram\.com$/.test(location.hostname);
  const IG_RESERVED = /^(p|reel|reels|explore|stories|direct|accounts|about|legal|developer|web|tv)$/i;
  const idle = window.requestIdleCallback || ((fn) => setTimeout(fn, 200));

  const clean = (s) => (s || '').replace(/\s+/g, ' ').trim();

  function pageTitle() {
    return clean(document.title.replace(/^\(\d+\+?\)\s*/, '').replace(/\s*[|•]\s*(Instagram|Facebook)\s*$/i, ''));
  }

  // Climb to the largest ancestor that still holds only this one video: the post.
  function postBox(video) {
    let box = video;
    for (let i = 0; i < 12 && box.parentElement && box.parentElement !== document.body; i++) {
      if (box.parentElement.getElementsByTagName('video').length > 1) break;
      box = box.parentElement;
    }
    return box;
  }

  function describe(video) {
    const box = postBox(video);
    const link = box.querySelector(POST_LINK)?.href || location.href;

    let author = '';
    // Instagram: the uploader is the first link to a profile page, /username/.
    if (IG) {
      for (const a of box.getElementsByTagName('a')) {
        const m = a.getAttribute('href')?.match(/^\/([A-Za-z0-9._]{1,30})\/?$/);
        if (m && !IG_RESERVED.test(m[1])) { author = m[1]; break; }
      }
    }
    for (const a of author ? [] : box.getElementsByTagName('a')) {
      const t = clean(a.textContent);
      if (t.length >= 2 && t.length <= 40 && !NOISE.test(t)) { author = t; break; }
    }

    let caption = '';
    const candidates = box.querySelectorAll('h1, h2, span, div[dir="auto"]');
    for (let i = 0; i < candidates.length && i < 400; i++) {
      const t = clean(candidates[i].textContent);
      if (t.length > caption.length && t.length < 600 && t !== author && !NOISE.test(t)) caption = t;
    }
    if (author && caption.startsWith(author + ' ')) caption = caption.slice(author.length + 1);

    // Single post/reel pages are titled: 'Name on Instagram: "caption"'.
    const t = pageTitle().match(/^(.+?) on Instagram: ["“]([\s\S]*?)["”]?$/);
    if (t && !caption) caption = t[2];
    if (t && !author) author = t[1];

    return { author, caption: caption.slice(0, 300), link };
  }

  function grabFrame(video) {
    try {
      const w = 96;
      const h = Math.round((w * video.videoHeight) / video.videoWidth) || w;
      const c = document.createElement('canvas');
      c.width = w;
      c.height = h;
      c.getContext('2d').drawImage(video, 0, 0, w, h);
      return c.toDataURL('image/jpeg', 0.7);
    } catch {
      return ''; // cross-origin video: canvas is blocked
    }
  }

  function track(video) {
    const src = video.currentSrc || video.src;
    let rec = byEl.get(video);
    if (!rec || rec.src !== src) {
      rec = { src, entry: { duration: 0, thumb: video.poster || '' }, described: 0 };
      byEl.set(video, rec);
    }
    return rec;
  }

  // level 1 = loaded (maybe preloaded off-screen), 2 = playing (page URL is now this post's)
  function describeLater(video, rec, level) {
    if (rec.described >= level) return;
    rec.described = level;
    idle(() => {
      const d = video.duration;
      if (!isFinite(d) || d <= 0) return;
      const e = rec.entry;
      if (!e.duration) {
        seen.push(e);
        if (seen.length > MAX) seen.shift();
      }
      Object.assign(e, describe(video), { duration: d }, level === 2 ? { playedAt: Date.now() } : {});
    });
  }

  document.addEventListener('loadedmetadata', (ev) => {
    if (ev.target instanceof HTMLVideoElement) describeLater(ev.target, track(ev.target), 1);
  }, true); // media events don't bubble: listen in the capture phase
  document.addEventListener('playing', (ev) => {
    if (ev.target instanceof HTMLVideoElement) describeLater(ev.target, track(ev.target), 2);
  }, true);
  // One frame per video, taken once it has really started. Cheap no-op afterwards.
  document.addEventListener('timeupdate', (ev) => {
    const v = ev.target;
    if (!(v instanceof HTMLVideoElement)) return;
    const rec = byEl.get(v);
    if (!rec || rec.framed || v.currentTime < 0.5 || !v.videoWidth) return;
    rec.framed = true;
    idle(() => { rec.entry.thumb = grabFrame(v) || rec.entry.thumb; });
  }, true);

  chrome.runtime.onMessage.addListener((msg, _s, reply) => {
    if (msg?.cmd !== 'videoContext') return;
    // Videos that were already there before this script ran.
    for (const v of document.getElementsByTagName('video')) {
      const rec = track(v);
      if (!rec.described && isFinite(v.duration) && v.duration > 0) {
        rec.described = v.paused ? 1 : 2;
        if (!v.paused) rec.entry.playedAt = Date.now();
        rec.entry.duration = v.duration;
        Object.assign(rec.entry, describe(v));
        seen.push(rec.entry);
      }
    }
    reply(seen.filter((e) => e.duration));
  });
})();
