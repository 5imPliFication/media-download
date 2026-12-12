// Joins a video-only MP4 and an audio-only MP4 into one MP4, without re-encoding.
// Handles both fragmented (DASH: moof/mdat) and regular MP4 files.
// mergeMp4(videoBytes, audioBytes) -> array of Uint8Array parts (feed to new Blob(parts)).

(function (root) {
  const dvOf = (u8) => new DataView(u8.buffer, u8.byteOffset, u8.byteLength);
  const fourcc = (u8, p) => String.fromCharCode(u8[p], u8[p + 1], u8[p + 2], u8[p + 3]);

  function readBoxes(u8, start = 0, end = u8.length) {
    const dv = dvOf(u8);
    const out = [];
    let p = start;
    while (p + 8 <= end) {
      let size = dv.getUint32(p);
      let hdr = 8;
      if (size === 1) { size = Number(dv.getBigUint64(p + 8)); hdr = 16; }
      else if (size === 0) size = end - p;
      if (size < hdr || p + size > end) break; // truncated file: stop here
      out.push({ type: fourcc(u8, p + 4), start: p, end: p + size, hdr });
      p += size;
    }
    return out;
  }

  const whole = (u8) => ({ type: fourcc(u8, 4), start: 0, end: u8.length, hdr: 8 });
  const children = (u8, box) => readBoxes(u8, box.start + box.hdr, box.end);
  const child = (u8, box, type) => box && children(u8, box).find((b) => b.type === type);
  const path = (u8, box, types) => types.reduce((b, t) => child(u8, b, t), box);
  const copy = (u8, box) => u8.slice(box.start, box.end);

  function makeBox(type, parts) {
    const size = 8 + parts.reduce((n, p) => n + p.length, 0);
    const out = new Uint8Array(size);
    dvOf(out).setUint32(0, size);
    for (let i = 0; i < 4; i++) out[4 + i] = type.charCodeAt(i);
    let p = 8;
    for (const part of parts) { out.set(part, p); p += part.length; }
    return out;
  }

  // --- field accessors (box = position inside u8) ---
  function handler(u8, trak) {
    const hdlr = path(u8, trak, ['mdia', 'hdlr']);
    return hdlr ? fourcc(u8, hdlr.start + hdlr.hdr + 8) : '';
  }
  function trackIdPos(u8, trak) {
    const tkhd = child(u8, trak, 'tkhd');
    const v = u8[tkhd.start + tkhd.hdr];
    return tkhd.start + tkhd.hdr + 4 + (v === 1 ? 16 : 8);
  }
  const trackId = (u8, trak) => dvOf(u8).getUint32(trackIdPos(u8, trak));
  function mdhdTimescale(u8, trak) {
    const mdhd = path(u8, trak, ['mdia', 'mdhd']);
    const v = u8[mdhd.start + mdhd.hdr];
    return dvOf(u8).getUint32(mdhd.start + mdhd.hdr + (v === 1 ? 20 : 12));
  }
  // mvhd: returns {scale, dur, durPos, v}
  function mvhdInfo(u8, mvhd) {
    const dv = dvOf(u8);
    const b = mvhd.start + mvhd.hdr;
    const v = u8[b];
    if (v === 1) return { v, scale: dv.getUint32(b + 20), dur: Number(dv.getBigUint64(b + 24)), durPos: b + 24 };
    return { v, scale: dv.getUint32(b + 12), dur: dv.getUint32(b + 16), durPos: b + 16 };
  }

  function parse(bytes) {
    const u8 = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
    const top = readBoxes(u8);
    const moov = top.find((b) => b.type === 'moov');
    if (!moov) throw new Error('Not an MP4 file (no moov box)');
    return {
      u8, top, moov,
      ftyp: top.find((b) => b.type === 'ftyp'),
      traks: children(u8, moov).filter((b) => b.type === 'trak'),
      fragmented: top.some((b) => b.type === 'moof'),
    };
  }

  // Fragment = a moof plus everything after it up to the next moof (its mdat).
  function fragments(f) {
    const scales = new Map(f.traks.map((t) => [trackId(f.u8, t), mdhdTimescale(f.u8, t)]));
    const out = [];
    const top = f.top;
    for (let i = 0; i < top.length; i++) {
      if (top[i].type !== 'moof') continue;
      let j = i + 1;
      while (j < top.length && !['moof', 'mfra', 'sidx', 'styp'].includes(top[j].type)) j++;
      const moof = top[i];
      const traf = child(f.u8, moof, 'traf');
      const tfhd = child(f.u8, traf, 'tfhd');
      const tfdt = child(f.u8, traf, 'tfdt');
      let time = NaN;
      if (tfhd && tfdt) {
        const id = dvOf(f.u8).getUint32(tfhd.start + tfhd.hdr + 4);
        const b = tfdt.start + tfdt.hdr;
        const t = f.u8[b] === 1 ? Number(dvOf(f.u8).getBigUint64(b + 4)) : dvOf(f.u8).getUint32(b + 4);
        time = t / (scales.get(id) || 1);
      }
      out.push({ start: moof.start, end: top[j - 1].end, time });
    }
    return out;
  }

  // Patch every traf/tfhd in a copied fragment: optionally rename track, shift absolute offsets.
  function patchFragment(chunk, fromId, toId, delta) {
    const dv = dvOf(chunk);
    const moof = readBoxes(chunk)[0];
    for (const traf of children(chunk, moof).filter((b) => b.type === 'traf')) {
      const tfhd = child(chunk, traf, 'tfhd');
      const b = tfhd.start + tfhd.hdr;
      const flags = dv.getUint32(b) & 0xffffff;
      if (fromId != null && dv.getUint32(b + 4) === fromId) dv.setUint32(b + 4, toId);
      if (flags & 1) dv.setBigUint64(b + 8, dv.getBigUint64(b + 8) + BigInt(delta));
    }
    return chunk;
  }

  function mergeMp4(videoBytes, audioBytes) {
    const v = parse(videoBytes);
    const a = parse(audioBytes);

    if (v.traks.some((t) => handler(v.u8, t) === 'soun')) return [v.u8]; // already has sound
    const aTrakBox = a.traks.find((t) => handler(a.u8, t) === 'soun');
    if (!aTrakBox) throw new Error('The audio file has no audio track');
    if (v.fragmented !== a.fragmented) throw new Error('Video and audio use different MP4 layouts');

    const oldAId = trackId(a.u8, aTrakBox);
    const newAId = Math.max(...v.traks.map((t) => trackId(v.u8, t))) + 1;

    // mvhd: longest duration, bump next_track_ID
    const vMvhdBox = child(v.u8, v.moov, 'mvhd');
    const vm = mvhdInfo(v.u8, vMvhdBox);
    const am = mvhdInfo(a.u8, child(a.u8, a.moov, 'mvhd'));
    const mvhd = copy(v.u8, vMvhdBox);
    const mdv = dvOf(mvhd);
    mdv.setUint32(mvhd.length - 4, newAId + 1);
    const aDur = Math.round((am.dur / am.scale) * vm.scale);
    if (vm.dur && am.dur && aDur > vm.dur) {
      const pos = vm.durPos - vMvhdBox.start;
      vm.v === 1 ? mdv.setBigUint64(pos, BigInt(aDur)) : mdv.setUint32(pos, aDur);
    }

    const vTraks = v.traks.map((t) => copy(v.u8, t));
    const aTrak = copy(a.u8, aTrakBox);
    dvOf(aTrak).setUint32(trackIdPos(aTrak, whole(aTrak)), newAId);

    const ftyp = v.ftyp ? copy(v.u8, v.ftyp) : makeBox('ftyp', [new TextEncoder().encode('isom'), new Uint8Array(4), new TextEncoder().encode('isomiso2mp41')]);

    return v.fragmented
      ? mergeFragmented(v, a, ftyp, mvhd, vTraks, aTrak, oldAId, newAId)
      : mergeProgressive(v, a, ftyp, mvhd, vTraks, aTrak);
  }

  function mergeFragmented(v, a, ftyp, mvhd, vTraks, aTrak, oldAId, newAId) {
    const trexes = (f) => children(f.u8, child(f.u8, f.moov, 'mvex')).filter((b) => b.type === 'trex');
    const vTrex = trexes(v).map((b) => copy(v.u8, b));
    const aTrexBox = trexes(a).find((b) => dvOf(a.u8).getUint32(b.start + b.hdr + 4) === oldAId);
    if (!aTrexBox) throw new Error('Audio file is missing its track defaults (trex)');
    const aTrex = copy(a.u8, aTrexBox);
    dvOf(aTrex).setUint32(12, newAId);

    const moov = makeBox('moov', [mvhd, ...vTraks, aTrak, makeBox('mvex', [...vTrex, aTrex])]);

    const frags = [
      ...fragments(v).map((f) => ({ ...f, file: v, audio: false })),
      ...fragments(a).map((f) => ({ ...f, file: a, audio: true })),
    ];
    if (frags.every((f) => !Number.isNaN(f.time))) {
      frags.sort((x, y) => x.time - y.time || x.audio - y.audio); // interleave by time
    }

    const parts = [ftyp, moov];
    let pos = ftyp.length + moov.length;
    for (const f of frags) {
      const chunk = patchFragment(f.file.u8.slice(f.start, f.end), f.audio ? oldAId : null, newAId, pos - f.start);
      parts.push(chunk);
      pos += chunk.length;
    }
    return parts;
  }

  function mergeProgressive(v, a, ftyp, mvhd, vTraks, aTrak) {
    const moovSize = 8 + mvhd.length + vTraks.reduce((n, t) => n + t.length, 0) + aTrak.length;
    let pos = ftyp.length + moovSize;
    const layout = (f) => f.top.filter((b) => b.type === 'mdat').map((b) => {
      const m = { oldStart: b.start, oldEnd: b.end, newStart: pos };
      pos += b.end - b.start;
      return m;
    });
    const vMap = layout(v);
    const aMap = layout(a);

    const shift = (trak, map) => {
      const stbl = path(trak, whole(trak), ['mdia', 'minf', 'stbl']);
      const dv = dvOf(trak);
      for (const type of ['stco', 'co64']) {
        const box = child(trak, stbl, type);
        if (!box) continue;
        const b = box.start + box.hdr;
        const n = dv.getUint32(b + 4);
        const w = type === 'co64' ? 8 : 4;
        for (let i = 0; i < n; i++) {
          const p = b + 8 + i * w;
          const off = w === 8 ? Number(dv.getBigUint64(p)) : dv.getUint32(p);
          const m = map.find((x) => off >= x.oldStart && off < x.oldEnd);
          if (!m) continue;
          const next = off - m.oldStart + m.newStart;
          if (w === 8) dv.setBigUint64(p, BigInt(next));
          else if (next > 0xffffffff) throw new Error('File too large to merge');
          else dv.setUint32(p, next);
        }
      }
    };
    vTraks.forEach((t) => shift(t, vMap));
    shift(aTrak, aMap);

    const moov = makeBox('moov', [mvhd, ...vTraks, aTrak]);
    const mdats = (f) => f.top.filter((b) => b.type === 'mdat').map((b) => f.u8.subarray(b.start, b.end));
    return [ftyp, moov, ...mdats(v), ...mdats(a)];
  }

  root.mergeMp4 = mergeMp4;
  if (typeof module !== 'undefined') module.exports = { mergeMp4 };
})(typeof self !== 'undefined' ? self : globalThis);
