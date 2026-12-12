// Hidden page: fetches the video + audio tracks, joins them, hands back a blob URL.
async function fetchBytes(url) {
  const res = await fetch(url, { credentials: 'omit' });
  if (!res.ok) throw new Error(`Download failed (${res.status})`);
  return new Uint8Array(await res.arrayBuffer());
}

chrome.runtime.onMessage.addListener((msg, _sender, reply) => {
  if (msg?.target !== 'offscreen') return;
  if (msg.cmd === 'revoke') { URL.revokeObjectURL(msg.url); return; }
  if (msg.cmd !== 'merge') return;
  Promise.all([fetchBytes(msg.video), fetchBytes(msg.audio)])
    .then(([v, a]) => reply({ url: URL.createObjectURL(new Blob(mergeMp4(v, a), { type: 'video/mp4' })) }))
    .catch((e) => reply({ error: String(e.message || e) }));
  return true; // reply comes later
});
