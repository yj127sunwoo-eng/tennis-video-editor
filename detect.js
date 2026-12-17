// 소리에서 "공 치는 소리"를 찾아 경기 구간을 만든다.
'use strict';
const Detect = (() => {
  const HOP = 0.01; // 10ms 단위 에너지

  function aacConfig(entry) {
    // 'esds' 박스를 찾아 AudioSpecificConfig를 꺼냄
    let p = -1;
    for (let i = 4; i < entry.length - 4; i++) {
      if (entry[i] === 0x65 && entry[i + 1] === 0x73 && entry[i + 2] === 0x64 && entry[i + 3] === 0x73) { p = i + 8; break; }
    }
    if (p < 0) return null;
    const next = () => {
      const tag = entry[p++];
      let len = 0, b;
      do { b = entry[p++]; len = (len << 7) | (b & 0x7f); } while (b & 0x80);
      return { tag, len };
    };
    while (p < entry.length) {
      const { tag, len } = next();
      if (tag === 3) { const flags = entry[p + 2]; p += 3 + (flags & 0x80 ? 2 : 0) + (flags & 0x20 ? 2 : 0); }
      else if (tag === 4) p += 13;
      else if (tag === 5) return entry.slice(p, p + len);
      else p += len;
    }
    return null;
  }

  // 1.5kHz 이상만 남겨 말소리·바람 소리를 줄이고, 10ms마다 에너지를 누적
  function makeMeter(duration) {
    const sum = new Float64Array(Math.ceil(duration / HOP) + 10);
    const voice = new Float64Array(sum.length);
    const n = new Uint32Array(sum.length);
    let rate = 0, b0, b1, b2, a1, a2, x1 = 0, x2 = 0, y1 = 0, y2 = 0;
    let upper = 0, lower = 0, upperStep, lowerStep;
    return {
      push(mono, sampleRate, time) {
        if (rate !== sampleRate) {
          rate = sampleRate;
          const w = 2 * Math.PI * 1500 / rate, al = Math.sin(w) / Math.SQRT2, c = Math.cos(w), a0 = 1 + al;
          b0 = (1 + c) / 2 / a0; b1 = -(1 + c) / a0; b2 = b0; a1 = -2 * c / a0; a2 = (1 - al) / a0;
          upperStep = 1-Math.exp(-2*Math.PI*1450/rate);
          lowerStep = 1-Math.exp(-2*Math.PI*190/rate);
        }
        for (let i = 0; i < mono.length; i++) {
          const x = mono[i], y = b0 * x + b1 * x1 + b2 * x2 - a1 * y1 - a2 * y2;
          x2 = x1; x1 = x; y2 = y1; y1 = y;
          upper += upperStep*(x-upper);
          lower += lowerStep*(x-lower);
          const band = upper-lower;
          const k = Math.floor((time + i / rate) / HOP);
          if (k >= 0 && k < sum.length) { sum[k] += y * y; voice[k] += band*band; n[k]++; }
        }
      },
      result() {
        const db = new Float32Array(Math.ceil(duration / HOP));
        db.voice = new Float32Array(db.length);
        for (let i = 0; i < db.length; i++) {
          db[i] = n[i] ? 10 * Math.log10(sum[i] / n[i] + 1e-10) : -100;
          db.voice[i] = n[i] ? 10 * Math.log10(voice[i] / n[i] + 1e-10) : -100;
        }
        return db;
      },
    };
  }

  // 영상과 소리가 번갈아 저장된 파일도 가까운 샘플을 묶어 읽는다.
  async function forEachSample(file, samples, fn) {
    let i = 0;
    while (i < samples.length) {
      let j = i + 1, end = samples[i].offset + samples[i].size;
      const start = samples[i].offset;
      while (j < samples.length) {
        const next = samples[j];
        if (next.offset < end || next.offset - end > 65536 || next.offset + next.size - start > 2e6) break;
        end = next.offset + next.size;
        j++;
      }
      const buf = await MP4.read(file, start, end);
      for (; i < j; i++) await fn(samples[i], buf.subarray(samples[i].offset - start, samples[i].offset - start + samples[i].size), i);
    }
  }

  async function analyzePcm(movie, meter, onProgress) {
    const a = movie.audio, total = a.samples.length;
    const v = new DataView(a.entry.buffer, a.entry.byteOffset);
    const version = v.getUint16(16);
    const channels = version === 2 ? v.getUint32(48) : v.getUint16(24);
    const rate = version === 2 ? v.getFloat64(40) : v.getUint16(32);
    const width = a.frameBytes / channels;
    const flags = version === 2 ? v.getUint32(60) : 0;
    const little = version === 2 ? !(flags & 2) : a.format === 'sowt';
    const float = a.format === 'fl32' || !!(flags & 1);
    await forEachSample(movie.file, a.samples, async (s, data, i) => {
      const d = new DataView(data.buffer, data.byteOffset, data.byteLength);
      const mono = new Float32Array(s.count);
      for (let f = 0; f < s.count; f++) {
        const o = f * a.frameBytes; // 첫 번째 채널만 사용
        if (float) mono[f] = d.getFloat32(o, little);
        else if (width === 2) mono[f] = d.getInt16(o, little) / 32768;
        else if (width === 3) mono[f] = (little ? data[o + 2] << 24 | data[o + 1] << 16 | data[o] << 8 : data[o] << 24 | data[o + 1] << 16 | data[o + 2] << 8) / 2147483648;
        else mono[f] = d.getInt32(o, little) / 2147483648;
      }
      meter.push(mono, rate, s.time);
      if (i % 500 === 0) onProgress(i / total);
    });
  }

  async function analyzeAac(movie, meter, onProgress) {
    const a = movie.audio;
    const description = aacConfig(a.entry);
    if (!description) throw new Error('지원하지 않는 소리 형식입니다 (' + a.format + ').');
    let objectType = description[0] >> 3;
    if (objectType === 31) objectType = 32 + (((description[0] & 7) << 3) | (description[1] >> 5));
    const view = new DataView(a.entry.buffer, a.entry.byteOffset);
    const config = {
      codec: 'mp4a.40.' + objectType,
      sampleRate: view.getUint16(32) || a.timescale,
      numberOfChannels: view.getUint16(24) || 2,
      description,
    };
    if (!(await AudioDecoder.isConfigSupported(config)).supported) throw new Error('이 브라우저에서 해석할 수 없는 소리 형식입니다.');
    let failure = null;
    const decoder = new AudioDecoder({
      output(data) {
        const mono = new Float32Array(data.numberOfFrames);
        data.copyTo(mono, { planeIndex: 0, format: 'f32-planar' });
        meter.push(mono, data.sampleRate, data.timestamp / 1e6);
        data.close();
      },
      error(e) { failure = e; },
    });
    decoder.configure(config);
    const total = a.samples.length;
    await forEachSample(movie.file, a.samples, async (s, data, i) => {
      if (failure) throw failure;
      decoder.decode(new EncodedAudioChunk({ type: 'key', timestamp: Math.round(s.time * 1e6), data }));
      while (decoder.decodeQueueSize > 64 && !failure) await new Promise((r) => decoder.addEventListener('dequeue', r, { once: true }));
      if (i % 500 === 0) onProgress(i / total);
    });
    await decoder.flush();
    decoder.close();
    if (failure) throw failure;
  }

  // 반환: 10ms 단위 dB 배열
  async function envelope(movie, onProgress) {
    if (!movie.audio) throw new Error('영상에 소리가 없어 자동 분석을 할 수 없습니다.');
    const meter = makeMeter(movie.duration);
    if (movie.audio.pcm) await analyzePcm(movie, meter, onProgress);
    else {
      if (typeof AudioDecoder === 'undefined') throw new Error('이 브라우저는 소리 분석을 지원하지 않습니다. 휴대폰 운영체제와 브라우저를 최신 버전으로 업데이트해 주세요.');
      await analyzeAac(movie, meter, onProgress);
    }
    onProgress(1);
    return meter.result();
  }

  // 감도를 바꿔도 영상별 주변 소음은 그대로 사용한다.
  const floorCache = new WeakMap();
  const block = 50; // 0.5초
  function noiseFloor(db) {
    if (floorCache.has(db)) return floorCache.get(db);
    const floors = [];
    for (let b = 0; b * block < db.length; b++) {
      const around = Array.from(db.subarray(Math.max(0, (b - 4) * block), (b + 5) * block)).sort((x, y) => x - y);
      floors.push(around[around.length >> 1]);
    }
    floorCache.set(db, floors);
    return floors;
  }

  // 주변 소음보다 threshold(dB) 이상 크고, 갑자기 커지는 지점 = 타구음
  function findHits(db, threshold) {
    const floors = noiseFloor(db);
    const hits = [];
    let lastHit = -100, lastLevel = -200;
    for (let i = 3; i < db.length - 3; i++) {
      const v = db[i];
      if (v < -65 || v - floors[(i / block) | 0] < threshold) continue;
      if (v - Math.min(db[i - 1], db[i - 2], db[i - 3]) < 9) continue;
      if (v < db[i + 1] || v < db[i + 2]) continue;
      const t = i * HOP;
      if (t - lastHit < 0.25) { // 울림: 더 큰 쪽만 남김
        if (v > lastLevel) { hits[hits.length - 1] = t; lastHit = t; lastLevel = v; }
        continue;
      }
      hits.push(t); lastHit = t; lastLevel = v;
    }
    return hits;
  }

  // 말소리 대역이 일정 시간 이어지는 부분을 찾는다. 발화 내용은 판독하지 않는다.
  function voiceActivity(db) {
    if (!db?.voice) return [];
    const floor = noiseFloor(db.voice), out = [];
    for (let i=0; i<db.voice.length; i+=5) {
      let voiced = 0;
      for (let j=i; j<i+5 && j<db.voice.length; j++) {
        const value = db.voice[j];
        if (value > -55 && value > floor[Math.floor(j/block)]+6 && value > db[j]+4) voiced++;
      }
      if (voiced < 3) continue;
      const start=i*HOP, end=Math.min(db.length,i+5)*HOP, last=out.at(-1);
      if (last && start-last.end<=0.25) { last.end=end; last.voiced+=voiced*HOP; }
      else out.push({start,end,voiced:voiced*HOP});
    }
    return out.filter(run=>run.voiced>=0.18);
  }

  // 타구음을 랠리로 묶고 앞뒤 여유를 붙임
  function segments(hits, duration, { maxGap, minHits, pre, post }) {
    const groups = [];
    for (const t of hits) {
      const g = groups[groups.length - 1];
      if (g && t - g[g.length - 1] <= maxGap) g.push(t); else groups.push([t]);
    }
    const out = [];
    for (const g of groups) {
      if (g.length < minHits) continue;
      const start = Math.max(0, g[0] - pre), end = Math.min(duration, g[g.length - 1] + post);
      const prev = out[out.length - 1];
      if (prev && start <= prev.end) { prev.end = end; prev.hits += g.length; }
      else out.push({ start, end, hits: g.length });
    }
    return out;
  }

  return { HOP, envelope, findHits, segments, voiceActivity };
})();
