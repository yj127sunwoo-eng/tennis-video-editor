// MP4/MOV 읽기와 "재인코딩 없는" 구간 잘라 붙이기. 외부 라이브러리 없음.
'use strict';
const MP4 = (() => {
  const str4 = (u8, o) => String.fromCharCode(u8[o], u8[o + 1], u8[o + 2], u8[o + 3]);
  const view = (u8) => new DataView(u8.buffer, u8.byteOffset, u8.byteLength);
  const read = async (file, start, end) => new Uint8Array(await file.slice(start, end).arrayBuffer());

  function children(u8, start = 0, end = u8.length) {
    const out = [], v = view(u8);
    let o = start;
    while (o + 8 <= end) {
      let size = v.getUint32(o), head = 8;
      const type = str4(u8, o + 4);
      if (size === 1) { size = Number(v.getBigUint64(o + 8)); head = 16; }
      else if (size === 0) size = end - o;
      if (size < head || o + size > end) break;
      out.push({ type, raw: u8.subarray(o, o + size), body: u8.subarray(o + head, o + size) });
      o += size;
    }
    return out;
  }
  const child = (box, type) => box && children(box.body).find((b) => b.type === type);

  async function readTopLevel(file) {
    let o = 0, ftyp = null, moov = null, fragmented = false;
    while (o + 8 <= file.size) {
      const h = await read(file, o, o + 16);
      const v = view(h);
      let size = v.getUint32(0), head = 8;
      const type = str4(h, 4);
      if (size === 1) { size = Number(v.getBigUint64(8)); head = 16; }
      else if (size === 0) size = file.size - o;
      if (size < head) break;
      if (type === 'ftyp') ftyp = await read(file, o, o + size);
      if (type === 'moov') moov = (await read(file, o, o + size)).subarray(head);
      if (type === 'moof') fragmented = true;
      o += size;
    }
    if (!moov) throw new Error('MP4/MOV 형식이 아니거나 파일이 손상되었습니다.');
    if (fragmented) throw new Error('조각(fragmented) MP4는 지원하지 않습니다. 카메라/휴대폰 원본 파일을 사용해 주세요.');
    return { ftyp, moov };
  }

  function table(box, width, fields) {
    if (!box) return null;
    const v = view(box.body), n = v.getUint32(4), rows = new Array(n);
    for (let i = 0; i < n; i++) rows[i] = fields(v, 8 + i * width);
    return rows;
  }

  function pcmFrameBytes(entry) {
    const v = view(entry), version = v.getUint16(16);
    if (version === 2) return v.getUint32(64);
    if (version === 1) return v.getUint32(44);
    return v.getUint16(24) * v.getUint16(26) / 8;
  }

  function parseTrack(trak, movieTimescale) {
    const mdia = child(trak, 'mdia');
    const handler = str4(child(mdia, 'hdlr').body, 8);
    if (handler !== 'vide' && handler !== 'soun') return null;
    const mdhd = child(mdia, 'mdhd'), mv = view(mdhd.body);
    const timescale = mv.getUint32(mdhd.body[0] === 1 ? 20 : 12);
    const minf = child(mdia, 'minf'), stbl = child(minf, 'stbl');
    const stsd = child(stbl, 'stsd');
    const entry = children(stsd.body, 8)[0];

    // 편집 목록(elst): 시작 지연과 media_time
    let mediaTime = 0, delay = 0;
    const elst = child(child(trak, 'edts'), 'elst');
    if (elst) {
      const v = view(elst.body), ver = elst.body[0];
      let o = 8;
      for (let i = 0; i < v.getUint32(4); i++) {
        const dur = ver ? Number(v.getBigUint64(o)) : v.getUint32(o);
        const mt = ver ? Number(v.getBigInt64(o + 8)) : v.getInt32(o + 4);
        o += ver ? 20 : 12;
        if (mt === -1) delay += dur / movieTimescale;
        else { mediaTime = mt; break; }
      }
    }

    const stts = table(child(stbl, 'stts'), 8, (v, o) => [v.getUint32(o), v.getUint32(o + 4)]);
    const ctts = table(child(stbl, 'ctts'), 8, (v, o) => [v.getUint32(o), v.getInt32(o + 4)]);
    const stss = table(child(stbl, 'stss'), 4, (v, o) => v.getUint32(o));
    const stsc = table(child(stbl, 'stsc'), 12, (v, o) => [v.getUint32(o), v.getUint32(o + 4), v.getUint32(o + 8)]);
    const chunks = table(child(stbl, 'stco'), 4, (v, o) => v.getUint32(o))
      || table(child(stbl, 'co64'), 8, (v, o) => Number(v.getBigUint64(o)));
    const stsz = child(stbl, 'stsz');
    if (!stsz || !chunks || !stts || !stsc) throw new Error('지원하지 않는 MP4 구조입니다.');
    const sv = view(stsz.body), fixedSize = sv.getUint32(4), count = sv.getUint32(8);

    const fmt = entry.type;
    const pcm = handler === 'soun' && ['sowt', 'twos', 'lpcm', 'in24', 'in32', 'fl32'].includes(fmt);
    const samples = []; // {offset,size,dts,cts,dur,count,key}
    let idx = 0, dts = 0, si = 0, sttsLeft = stts[0][0], sttsI = 0, cI = 0, cLeft = ctts ? ctts[0][0] : 0;
    const keys = stss && new Set(stss);
    const frameBytes = pcm ? pcmFrameBytes(entry.raw) : 0;
    for (let c = 0; c < chunks.length && idx < count; c++) {
      while (si + 1 < stsc.length && c + 1 >= stsc[si + 1][0]) si++;
      let offset = chunks[c], n = stsc[si][1];
      if (pcm) { // PCM은 1024프레임씩 묶어서 다룸
        const d = stts[0][1];
        while (n > 0) {
          const k = Math.min(1024, n);
          samples.push({ offset, size: k * frameBytes, dts, cts: 0, dur: k * d, count: k, key: true });
          offset += k * frameBytes; dts += k * d; n -= k; idx += k;
        }
        continue;
      }
      for (let j = 0; j < n && idx < count; j++, idx++) {
        while (sttsLeft === 0 && sttsI + 1 < stts.length) sttsLeft = stts[++sttsI][0];
        const dur = stts[sttsI][1]; sttsLeft--;
        let cts = 0;
        if (ctts) {
          while (cLeft === 0 && cI + 1 < ctts.length) cLeft = ctts[++cI][0];
          cts = ctts[cI][1]; cLeft--;
        }
        const size = fixedSize || sv.getUint32(12 + idx * 4);
        samples.push({ offset, size, dts, cts, dur, count: 1, key: !keys || keys.has(idx + 1) });
        offset += size; dts += dur;
      }
    }
    for (const s of samples) s.time = (s.dts + s.cts - mediaTime) / timescale + delay; // 화면에 보이는 시각(초)

    return {
      handler, timescale, samples, mediaTime, delay, format: fmt, entry: entry.raw, pcm, frameBytes,
      fixedSize: pcm ? frameBytes : 0, pcmDelta: pcm ? stts[0][1] : 0,
      hasCtts: !!ctts, hasStss: !!stss,
      boxes: { trak, mdia, minf, stsd },
    };
  }

  async function parse(file) {
    const { ftyp, moov } = await readTopLevel(file);
    const top = children(moov);
    const mvhd = top.find((b) => b.type === 'mvhd');
    const movieTimescale = view(mvhd.body).getUint32(mvhd.body[0] === 1 ? 20 : 12);
    const tracks = top.filter((b) => b.type === 'trak').map((t) => parseTrack(t, movieTimescale)).filter(Boolean);
    const video = tracks.find((t) => t.handler === 'vide');
    const audio = tracks.find((t) => t.handler === 'soun');
    if (!video) throw new Error('영상 트랙이 없습니다.');
    const last = video.samples[video.samples.length - 1];
    return { file, ftyp, mvhd, movieTimescale, video, audio, duration: (last.dts + last.dur) / video.timescale };
  }

  /* ───── 잘라 붙이기 ───── */

  // 요청 구간을 키프레임에 맞춰 실제 샘플 범위로 변환하고, 겹치면 합침
  function videoRanges(video, segments) {
    const s = video.samples;
    const keys = [];
    s.forEach((x, i) => { if (x.key) keys.push(i); });
    const ranges = [];
    for (const seg of [...segments].sort((a, b) => a.start - b.start)) {
      let from = keys[0] || 0;
      for (const k of keys) { if (s[k].time <= seg.start + 1e-3) from = k; else break; }
      let lo = from, hi = s.length - 1;
      while (lo < hi) { const m = (lo + hi + 1) >> 1; if (s[m].time < seg.end) lo = m; else hi = m - 1; }
      // B프레임 때문에 시각이 앞뒤로 섞이므로 몇 개 더 확인
      let to = lo + 1;
      for (let i = lo + 1; i < Math.min(s.length, lo + 17); i++) if (s[i].time < seg.end) to = i + 1;
      // 마지막 프레임보다 먼저 보여야 하는 B프레임까지 포함해야 이음새에서 시간이 겹치지 않음
      let latest = -Infinity;
      for (let i = Math.max(from, to - 17); i < to; i++) latest = Math.max(latest, s[i].time);
      while (to < s.length && s[to].time < latest) to++;
      const prev = ranges[ranges.length - 1];
      if (prev && from <= prev[1]) prev[1] = Math.max(prev[1], to);
      else ranges.push([from, to]);
    }
    return ranges;
  }

  function plan(movie, segments) {
    const { video, audio } = movie;
    const vr = videoRanges(video, segments);
    const parts = []; // 구간별 {v:[샘플], a:[샘플]}
    let vTotal = 0, aTotal = 0;
    for (const [from, to] of vr) {
      const v = video.samples.slice(from, to);
      const start = v[0].time;
      // 열린 GOP(일부 HEVC): 키프레임 뒤에 저장됐지만 앞 장면을 참조하는 프레임은 버림.
      // 버린 길이는 키프레임에 더해야 뒤 프레임들의 시각이 그대로 유지됨
      let lead = 1, extra = 0;
      while (lead < v.length && v[lead].time < start) extra += v[lead++].dur;
      if (lead > 1) v.splice(0, lead, { ...v[0], dur: v[0].dur + extra });
      for (const x of v) vTotal += x.dur / video.timescale;
      const a = [];
      if (audio) {
        const s = audio.samples;
        let lo = 0, hi = s.length;
        while (lo < hi) { const m = (lo + hi) >> 1; if (s[m].time < start - 1e-3) lo = m + 1; else hi = m; }
        // 누적 길이를 영상에 맞춰야 소리가 밀리지 않음
        for (let i = lo; i < s.length; i++) {
          const d = s[i].dur / audio.timescale;
          if (aTotal + d / 2 > vTotal) break;
          a.push(s[i]); aTotal += d;
        }
      }
      parts.push({ v, a });
    }
    return { parts, duration: vTotal };
  }

  // 지정한 시각대로 자를 때 디코딩에 필요한 앞 프레임은 저장하고 재생에서는 제외한다.
  function planMarked(movie, segments) {
    const {video, audio, movieTimescale} = movie;
    const parts = [], edits = [[],[]], units = [0,0];
    let shown = 0;
    for (const range of segments) {
      const [[from,to]] = videoRanges(video,[range]);
      const v = video.samples.slice(from,to);
      const key = v[0];
      const first = v.reduce((time,s) => s.time >= range.start - 1e-6 ?
        Math.min(time,s.time) : time, Infinity);
      if (first >= range.end) continue;
      let lead = 1, extra = 0;
      while (lead < v.length && v[lead].time < key.time) extra += v[lead++].dur;
      if (lead > 1) v.splice(0,lead,{...key,dur:key.dur+extra});
      const duration = Math.round((range.end-first)*movieTimescale);
      if (duration <= 0) continue;
      edits[0].push({
        duration, time: units[0] + key.cts + Math.round((first-key.time)*video.timescale)
      });
      units[0] += v.reduce((n,s)=>n+s.dur,0);
      const a = [];
      if (audio) {
        const s = audio.samples;
        let lo = 0, hi = s.length;
        while (lo < hi) {
          const m = Math.floor((lo+hi)/2);
          if (s[m].time + s[m].dur/audio.timescale <= first) lo = m+1;
          else hi = m;
        }
        const lead = Math.max(0,Math.round(((s[lo]?.time ?? range.end)-first)*movieTimescale));
        if (lead > 0) edits[1].push({duration:Math.min(lead,duration),time:-1});
        for (let i=lo; i<s.length && s[i].time<range.end; i++) a.push(s[i]);
        if (a.length && duration>lead) {
          const skip = Math.max(0,Math.round((first-a[0].time)*audio.timescale));
          const samples = a.reduce((n,s)=>n+s.dur,0);
          const audible = Math.min(duration-lead,Math.round((samples-skip)/audio.timescale*movieTimescale));
          if (audible>0) edits[1].push({duration:audible,time:units[1]+skip});
          if (duration-lead>audible) edits[1].push({duration:duration-lead-audible,time:-1});
          units[1] += samples;
        }
      }
      shown += duration;
      parts.push({v,a,start:first,end:first+duration/movieTimescale});
    }
    if (!parts.length) throw new Error('표시한 구간에 저장할 영상 프레임이 없습니다.');
    return { parts, duration:shown/movieTimescale, edits };
  }

  /* ───── 박스 만들기 ───── */
  function box(type, ...payloads) {
    const size = 8 + payloads.reduce((n, p) => n + p.length, 0);
    const out = new Uint8Array(size);
    view(out).setUint32(0, size);
    for (let i = 0; i < 4; i++) out[4 + i] = type.charCodeAt(i);
    let o = 8;
    for (const p of payloads) { out.set(p, o); o += p.length; }
    return out;
  }
  function words(values) {
    const out = new Uint8Array(values.length * 4), v = view(out);
    values.forEach((x, i) => v.setUint32(i * 4, x >>> 0));
    return out;
  }
  const full = (type, version, values) => box(type, words([version * 0x1000000, ...values]));

  // mvhd/tkhd/mdhd 복사본의 길이(duration) 값만 교체
  function withDuration(b, v0, v1, duration) {
    const raw = b.raw.slice(), v = view(raw), head = raw.length - b.body.length;
    if (b.body[0] === 1) v.setBigUint64(head + v1, BigInt(Math.round(duration)));
    else v.setUint32(head + v0, Math.round(duration));
    return raw;
  }

  function runs(values) {
    const out = [];
    for (const x of values) {
      const last = out[out.length - 1];
      if (last && last[1] === x) last[0]++; else out.push([1, x]);
    }
    return out;
  }

  function buildTrack(movie, track, samples, chunks, co64Base, timeline) {
    const { trak, mdia, minf, stsd } = track.boxes;
    const units = samples.reduce((n, s) => n + s.dur, 0);
    const movieDur = timeline ? timeline.reduce((n,e)=>n+e.duration,0) :
      (units / track.timescale + track.delay) * movie.movieTimescale;

    const tables = [stsd.raw];
    let stts;
    if (track.pcm) stts = [[samples.reduce((n, s) => n + s.count, 0), track.pcmDelta]];
    else stts = runs(samples.map((s) => s.dur));
    tables.push(full('stts', 0, [stts.length, ...stts.flat()]));
    if (track.hasCtts) {
      const c = runs(samples.map((s) => s.cts));
      tables.push(full('ctts', c.some((r) => r[1] < 0) ? 1 : 0, [c.length, ...c.flat()]));
    }
    if (track.hasStss) {
      const k = [];
      samples.forEach((s, i) => { if (s.key) k.push(i + 1); });
      tables.push(full('stss', 0, [k.length, ...k]));
    }
    const stsc = [];
    chunks.forEach((c, i) => {
      const last = stsc[stsc.length - 1];
      if (!last || last[1] !== c.count) stsc.push([i + 1, c.count, 1]);
    });
    tables.push(full('stsc', 0, [stsc.length, ...stsc.flat()]));
    if (track.pcm) {
      // 원본 stsz 값을 그대로 유지 (QuickTime PCM은 1로 기록되기도 함)
      const original = child(child(child(mdia, 'minf'), 'stbl'), 'stsz');
      tables.push(full('stsz', 0, [view(original.body).getUint32(4), stts[0][0]]));
    } else {
      tables.push(full('stsz', 0, [0, samples.length, ...samples.map((s) => s.size)]));
    }
    const offsets = new Uint8Array(8 + chunks.length * 8), ov = view(offsets);
    ov.setUint32(4, chunks.length);
    chunks.forEach((c, i) => ov.setBigUint64(8 + i * 8, BigInt(co64Base + c.offset)));
    tables.push(box('co64', offsets));

    const newMinf = box('minf', ...children(minf.body).map((b) => (b.type === 'stbl' ? box('stbl', ...tables) : b.raw)));
    const newMdia = box('mdia', ...children(mdia.body).map((b) => {
      if (b.type === 'mdhd') return withDuration(b, 16, 24, units);
      if (b.type === 'minf') return newMinf;
      return b.raw;
    }));
    const out = [];
    for (const b of children(trak.body)) {
      if (b.type === 'tkhd') out.push(withDuration(b, 20, 28, movieDur));
      else if (b.type === 'mdia') {
        const entries = timeline ? timeline.flatMap(e=>[e.duration,e.time,0x10000]) : [];
        if (!timeline) {
          if (track.delay > 0) entries.push(Math.round(track.delay * movie.movieTimescale), 0xffffffff, 0x10000);
          entries.push(Math.round(units / track.timescale * movie.movieTimescale), track.mediaTime, 0x10000);
        }
        if (timeline || track.delay > 0 || track.mediaTime !== 0)
          out.push(box('edts', full('elst', 0, [entries.length / 3, ...entries])));
        out.push(newMdia);
      }
      // edts/tref 등 나머지는 버림
    }
    return box('trak', ...out);
  }

  // segments: [{start,end}] (초). 반환: { blob, duration }
  function cut(movie, segments, {marked = false} = {}) {
    const { parts, duration, edits } = marked ? planMarked(movie, segments) : plan(movie, segments);
    const audio = parts.some(p=>p.a.length) ? movie.audio : null;
    const tracks = [movie.video, audio].filter(Boolean);
    const lists = tracks.map(() => []), chunks = tracks.map(() => []);
    const data = []; // 원본 파일에서 가져올 [시작, 끝]
    let size = 0;

    const addChunk = (t, samples) => {
      if (!samples.length) return;
      chunks[t].push({ offset: size, count: samples.reduce((n, s) => n + s.count, 0) });
      for (const s of samples) {
        lists[t].push(s);
        const last = data[data.length - 1];
        if (last && last[1] === s.offset) last[1] += s.size;
        else data.push([s.offset, s.offset + s.size]);
        size += s.size;
      }
    };
    // 약 1초 단위로 영상/소리를 번갈아 배치
    for (const part of parts) {
      const queues = [part.v, part.a].slice(0, tracks.length);
      const pos = queues.map(() => 0), elapsed = queues.map(() => 0);
      for (let limit = 1; queues.some((q, t) => pos[t] < q.length); limit++) {
        queues.forEach((q, t) => {
          const from = pos[t];
          while (pos[t] < q.length && elapsed[t] < limit) elapsed[t] += q[pos[t]++].dur / tracks[t].timescale;
          addChunk(t, q.slice(from, pos[t]));
        });
      }
    }

    const movieDur = duration * movie.movieTimescale;
    const makeMoov = (base) => box('moov',
      withDuration(movie.mvhd, 16, 24, movieDur),
      ...tracks.map((tr, t) => buildTrack(movie, tr, lists[t], chunks[t], base, edits?.[t])));
    const ftyp = movie.ftyp || box('ftyp', new TextEncoder().encode('isom'), words([512]), new TextEncoder().encode('isomiso2mp41'));
    const mdatHead = new Uint8Array(16), mv = view(mdatHead);
    mv.setUint32(0, 1);
    mdatHead.set(new TextEncoder().encode('mdat'), 4);
    mv.setBigUint64(8, BigInt(16 + size));
    const base = ftyp.length + makeMoov(0).length + 16;
    const blob = new Blob(
      [ftyp, makeMoov(base), mdatHead, ...data.map(([a, b]) => movie.file.slice(a, b))],
      { type: 'video/mp4' });
    return { blob, duration };
  }

  return { parse, cut, plan, planMarked, children, read };
})();
