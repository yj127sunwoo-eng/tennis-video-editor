'use strict';
const Court = (() => {
  const width = 320, height = 180;

  // 고정 카메라 영상에서 밝은 코트 선의 교차점을 찾는다.
  function detect(video) {
    if (!video.videoWidth || !video.videoHeight) return null;
    const canvas = Object.assign(document.createElement('canvas'), { width, height });
    const ctx = canvas.getContext('2d');
    ctx.drawImage(video, 0, 0, width, height);
    const rgba = ctx.getImageData(0, 0, width, height).data;
    const aspect = video.videoWidth / video.videoHeight;
    return find(rgba, aspect) || findColoredCourt(rgba, aspect);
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

  // 비스듬한 영상에서는 붉은 바닥과 녹색 코트의 경계에서도 네 변을 찾는다.
  function findColoredCourt(rgba, aspect) {
    const colors = new Int8Array(width * height);
    for (let i = 0; i < colors.length; i++) {
      const r = rgba[i*4], g = rgba[i*4+1], b = rgba[i*4+2];
      colors[i] = r > g+12 ? -1 : g >= r-6 && g > b+15 ? 1 : 0;
    }
    const color = (x,y) => colors[y*width+x];
    const edge = (x,y,dx,dy,from) =>
      color(x-2*dx,y-2*dy) === from && color(x-3*dx,y-3*dy) === from &&
      color(x+2*dx,y+2*dy) === -from && color(x+3*dx,y+3*dy) === -from;
    const line = (points, minSpan, minSlope, maxSlope, tolerance = 1.8, minimum = 7) => {
      let best = [];
      for (let i=0; i<points.length; i++) {
        for (let j=i+1; j<points.length; j++) {
          const [x,y]=points[i], [xx,yy]=points[j];
          if (xx-x < minSpan*0.65) continue;
          const slope=(yy-y)/(xx-x);
          if (slope<minSlope || slope>maxSlope) continue;
          const inliers=points.filter(([u,v])=>Math.abs(v-y-slope*(u-x))<=tolerance);
          if (inliers.length>best.length) best=inliers;
        }
      }
      if (best.length<minimum || best.at(-1)[0]-best[0][0]<minSpan) return null;
      const unique = new Map(best);
      if (unique.size<minimum) return null;
      const samples=[...unique], n=samples.length;
      const x=samples.reduce((sum,p)=>sum+p[0],0)/n, y=samples.reduce((sum,p)=>sum+p[1],0)/n;
      const slope=samples.reduce((sum,p)=>sum+(p[0]-x)*(p[1]-y),0)/
        samples.reduce((sum,p)=>sum+(p[0]-x)**2,0);
      return {slope, offset:y-slope*x};
    };
    const nearPoints=[], farPoints=[];
    for (let x=18; x<width-15; x+=5) {
      for (let y=height-12; y>Math.floor(height*0.63); y--) {
        if (edge(x,y,0,1,1)) { nearPoints.push([x,y]); break; }
      }
    }
    const near=line(nearPoints,115,-0.28,0.28);
    if (!near) return null;
    const at=(l,x)=>l.offset+l.slope*x;
    for (let x=68; x<width-60; x+=4) {
      const lower=Math.min(Math.round(at(near,x)-12),Math.floor(height*0.71));
      for (let y=lower; y>Math.floor(height*0.43); y--) {
        if (edge(x,y,0,1,-1)) { farPoints.push([x,y]); break; }
      }
    }
    const far=line(farPoints,48,-0.16,0.16);
    if (!far) return null;
    const leftPoints=[], rightPoints=[];
    for (let y=Math.floor(height*0.5); y<height-8; y+=2) {
      let leftEdge=null, rightEdge=null;
      for (let x=8; x<width-8; x+=2) {
        if (y < at(far,x)+2 || y > at(near,x)-2) continue;
        if (leftEdge===null && edge(x,y,1,0,-1)) leftEdge=x;
        if (edge(x,y,1,0,1)) rightEdge=x;
      }
      if (leftEdge!==null) leftPoints.push([y,leftEdge]);
      if (rightEdge!==null) rightPoints.push([y,rightEdge]);
    }
    const left=line(leftPoints,8,-14,-0.35,3,5), right=line(rightPoints,18,0.3,14);
    if (!left || !right) return null;
    const intersection=(horizontal,side)=>{
      const x=(side.offset+side.slope*horizontal.offset)/(1-side.slope*horizontal.slope);
      return [x,at(horizontal,x)];
    };
    const points=[intersection(near,left),intersection(near,right),intersection(far,left),intersection(far,right)];
    const [a,b,c,d]=points;
    if (points.some(([x,y])=>!Number.isFinite(x) || x < -0.22*width || x > 1.22*width || y<0 || y>=height) ||
        b[0]-a[0] < width*0.48 || d[0]-c[0] < width*0.18 || d[0]-c[0] > (b[0]-a[0])*0.82 ||
        a[1]<=c[1]+10 || b[1]<=d[1]+10) return null;
    return {points:points.map(([x,y])=>[x/width,y/height]),aspect,estimated:true};
  }

  return { detect, find, findColoredCourt };
})();
