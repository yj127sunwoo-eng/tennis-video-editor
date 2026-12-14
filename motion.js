// 화면의 움직임을 보고 경기 구간을 찾는다. (카메라가 고정된 영상 기준)
'use strict';
const Motion = (() => {
  const BIN = 0.5; // 초
  const RATE = 8;  // 8배속으로 훑어봄
  const W = 160, H = 90;

  // video 요소로 영상을 빠르게 재생하며 장면 차이를 잼. 반환: BIN 단위 움직임 배열
  function capture(video, url, duration, onProgress, { step = 0.24, inspect = null, rate = () => RATE } = {}) {
    const canvas = Object.assign(document.createElement('canvas'), { width: W, height: H });
    const g = canvas.getContext('2d', { willReadFrequently: true });
    const sum = new Float64Array(Math.ceil(duration / BIN)), count = new Uint32Array(sum.length);
    let prev = null, last = -1;
    const changes = inspect ? new Uint8Array(W * H) : null;
    const gray = new Float32Array(W * H);

    function look(t) {
      g.drawImage(video, 0, 0, W, H);
      const px = g.getImageData(0, 0, W, H).data;
      let mean = 0;
      for (let i = 0; i < gray.length; i++) mean += gray[i] = 0.3 * px[i * 4] + 0.59 * px[i * 4 + 1] + 0.11 * px[i * 4 + 2];
      mean /= gray.length;
      for (let i = 0; i < gray.length; i++) gray[i] -= mean; // 밝기 변화(구름, 노출)는 무시
      if (prev) {
        let moved = 0;
        for (let i = 0; i < gray.length; i++) {
          const changed = Math.abs(gray[i] - prev[i]) > 18;
          if (changes) changes[i] = +changed;
          if (changed) moved++;
        }
        const k = Math.min(sum.length - 1, Math.floor(t / BIN));
        sum[k] += moved / gray.length; count[k]++;
      }
      else prev = new Float32Array(gray.length);
      prev.set(gray); last = t;
    }

    return new Promise((resolve, reject) => {
      const visibility = () => { if (document.hidden) video.pause(); else video.play().catch(() => {}); };
      const finish = (fn, value) => {
        document.removeEventListener('visibilitychange', visibility);
        video.onended = video.onerror = null;
        video.pause(); video.removeAttribute('src'); video.load();
        fn(value);
      };
      const frame = (_, meta) => {
        if (!video.getAttribute('src')) return;
        if (meta.mediaTime - last >= step - 0.01) {
          look(meta.mediaTime);
          if (inspect) {
            try { inspect(video, meta.mediaTime, changes, W, H); } catch (e) { return finish(reject, e); }
            const speed = rate();
            if (video.playbackRate !== speed) video.playbackRate = speed;
          }
          onProgress(Math.min(1, meta.mediaTime / duration));
        }
        video.requestVideoFrameCallback(frame);
      };
      video.onended = () => {
        const out = new Float32Array(sum.length);
        for (let i = 0; i < out.length; i++) out[i] = count[i] ? sum[i] / count[i] : out[i - 1] || 0;
        if (count.filter(Boolean).length < out.length * 0.3) finish(reject, new Error('화면을 충분히 읽지 못했습니다. 분석 중에는 이 화면을 켜 두세요.'));
        else finish(resolve, out);
      };
      video.onerror = () => finish(reject, new Error('이 기기에서 재생할 수 없는 영상이라 화면 분석을 못 했습니다.'));
      document.addEventListener('visibilitychange', visibility);
      video.muted = true;
      video.src = url;
      video.defaultPlaybackRate = video.playbackRate = rate();
      video.requestVideoFrameCallback(frame);
      video.play().catch((e) => finish(reject, e));
    });
  }

  // 앞뒤 1초를 평균내어 순간적인 흔들림을 줄임
  function smooth(series) {
    return Float32Array.from(series, (_, i) => {
      const part = series.subarray(Math.max(0, i - 2), i + 3);
      return part.reduce((a, b) => a + b, 0) / part.length;
    });
  }

  function segments(series, duration, { sens, maxGap, pre, post }) {
    const s = smooth(series), sorted = Float32Array.from(s).sort();
    const low = sorted[Math.floor(sorted.length * 0.2)], high = sorted[Math.floor(sorted.length * 0.95)];
    if (!(high - low > 0.002)) return [];
    const threshold = low + (0.75 - 0.06 * sens) * (high - low);
    const runs = [];
    for (let i = 0; i < s.length; i++) {
      if (s[i] <= threshold) continue;
      const r = runs[runs.length - 1];
      if (r && i * BIN - r.end <= maxGap) r.end = (i + 1) * BIN;
      else runs.push({ start: i * BIN, end: (i + 1) * BIN });
    }
    const out = [];
    for (const r of runs) {
      if (r.end - r.start < 2) continue; // 잠깐 지나가는 움직임은 제외
      const start = Math.max(0, r.start - pre), end = Math.min(duration, r.end + post);
      const p = out[out.length - 1];
      if (p && start <= p.end) p.end = end; else out.push({ start, end });
    }
    return out;
  }

  return { BIN, capture, segments, supported: () => 'requestVideoFrameCallback' in HTMLVideoElement.prototype };
})();
