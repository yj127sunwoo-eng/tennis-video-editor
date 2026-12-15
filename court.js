'use strict';
const Court = (() => {
  const width = 320, height = 180;

  // 고정 카메라 영상에서 밝은 코트 선의 교차점을 찾는다.
  function detect(video) {
    if (!video.videoWidth || !video.videoHeight) return null;
    const canvas = Object.assign(document.createElement('canvas'), { width, height });
    const ctx = canvas.getContext('2d');
    ctx.drawImage(video, 0, 0, width, height);
    return find(ctx.getImageData(0, 0, width, height).data, video.videoWidth / video.videoHeight);
  }

  function find(rgba, aspect) {
    const luma = Float32Array.from({ length: width * height }, (_, i) =>
      (rgba[4*i] + 2*rgba[4*i+1] + rgba[4*i+2]) / 4);
    const at = (x,y) => luma[y * width + x];
    const row = (y, left, right) => {
      let bright = 0;
      for (let x = left; x < right; x++) {
        if (at(x,y) - Math.max(at(x,y-2), at(x,y+2)) >= 6) bright++;
      }
      return bright / (right-left);
    };
    const strongest = (from, to, rating) => {
      let result = null;
      for (let value = from; value <= to; value++) {
        const score = rating(value);
        if (!result || score > result.score) result = { value, score };
      }
      return result;
    };
    const near = strongest(113, 169, y => row(y, 30, 290));
    if (near.score < 0.32) return null;
    const yNear = near.value;
    const service = strongest(yNear-26, yNear-11, y => row(y, 88, 232));
    if (service.score < 0.25) return null;
    const yService = service.value;
    const rise = yNear-yService;
    function side(isLeft) {
      let best = null;
      for (let base = isLeft ? 0 : 215; base <= (isLeft ? 105 : 319); base += 2) {
        for (let inset = 12; inset <= 86; inset += 2) {
          const top = base + (isLeft ? inset : -inset);
          if (isLeft ? top > 131 : top < 189) continue;
          let sum = 0, count = 0;
          for (let dy = 3; dy < rise+9; dy++) {
            const x = Math.round(base + (top - base) * dy / rise), y = yNear-dy;
            if (x < 3 || x > 316) continue;
            const line = Math.max(at(x-1,y),at(x,y),at(x+1,y));
            if (line - Math.max(at(x-3,y),at(x+3,y)) >= 8) sum++;
            count++;
          }
          const score = sum / Math.max(1,count);
          if (count >= rise && (!best || score > best.score)) best = { base, top, score };
        }
      }
      return best;
    }
    const left = side(true), right = side(false);
    if (!left || !right || Math.min(left.score,right.score) < 0.28 ||
        Math.max(left.score,right.score) < 0.56) return null;
    const xAt = (s,y) => s.base + (s.top-s.base)*(yNear-y)/rise;
    const far = strongest(yNear-Math.round(2.05*rise), yNear-Math.round(1.5*rise), y => {
      const l = Math.ceil(xAt(left,y)), r = Math.floor(xAt(right,y));
      if (r-l<50) return 0;
      return row(y,l,r);
    });
    if (!far || far.score < 0.16) return null;
    const yFar = far.value;
    return {
      points: [[left.base,yNear],[right.base,yNear],[xAt(left,yFar),yFar],[xAt(right,yFar),yFar]]
        .map(([x,y]) => [x/width,y/height]),
      aspect
    };
  }

  return { detect, find };
})();
