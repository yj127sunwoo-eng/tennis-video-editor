// 사람의 자세를 보고 서브를 찾는다. (MediaPipe Pose Landmarker, 기기 안에서 실행)
'use strict';
const Serve = (() => {
  const STEP = 0.25; // 0.25초마다 자세를 확인
  const RETRY_GAP = 5;
  // 자세와 소리의 기준을 별도로 조절해 작은 타구를 잡되 주변 소음은 제한한다.
  const autoDefaults = Object.freeze({sens: 7, soundThreshold: 21, soundGap: 2.2});
  let loading = null;

  function loadModel() {
    loading = loading || (async () => {
      const base = new URL('pose/', location.href).href;
      const { FilesetResolver, PoseLandmarker } = await import(base + 'vision_bundle.mjs');
      const files = await FilesetResolver.forVisionTasks(base.slice(0, -1));
      const create = (delegate) => PoseLandmarker.createFromOptions(files, {
        baseOptions: { modelAssetPath: base + 'pose_landmarker_full.task', delegate },
        runningMode: 'IMAGE', numPoses: 4, minPoseDetectionConfidence: 0.4,
      });
      return create('GPU').catch(() => create('CPU'));
    })().catch((e) => {
      loading = null;
      console.error(e);
      throw new Error(location.protocol === 'file:'
        ? '서브 자세 분석은 index.html을 직접 열면 안 됩니다. "PC에서 실행" 파일이나 앱 주소로 열어 주세요.'
        : '자세 인식 도구를 불러오지 못했습니다. 인터넷 연결을 확인해 주세요.');
    });
    return loading;
  }

  // 한 사람의 팔이 머리보다 얼마나 높이 올라갔는지 (몸통 길이의 배수, 내려가 있으면 음수)
  function armLift(p) {
    const seen = (i) => (p[i].visibility ?? 1) > 0.5;
    if (![0, 11, 12, 23, 24].every(seen)) return -1;
    const torso = (p[23].y + p[24].y) / 2 - (p[11].y + p[12].y) / 2;
    if (torso <= 0) return -1; // 허리를 숙였거나 잘못 읽은 자세
    let best = -1;
    for (const [shoulder, elbow, wrist] of [[11, 13, 15], [12, 14, 16]]) {
      if (seen(wrist) && seen(elbow) && p[elbow].y < p[shoulder].y) best = Math.max(best, (p[0].y - p[wrist].y) / torso);
    }
    return best;
  }

  // 발 위치 (발목이 안 보이면 몸통 길이로 어림)
  function footOf(p) {
    const ankles = [27, 28].filter((i) => (p[i].visibility ?? 1) > 0.5);
    const hipX = (p[23].x + p[24].x) / 2, hipY = (p[23].y + p[24].y) / 2;
    const torso = hipY - (p[11].y + p[12].y) / 2;
    if (!ankles.length) return [hipX, hipY + 1.5 * torso, torso];
    return [ankles.reduce((n, i) => n + p[i].x, 0) / ankles.length, Math.max(...ankles.map((i) => p[i].y)), torso];
  }

  // court: { points: [가까운 왼쪽, 가까운 오른쪽, 먼 왼쪽, 먼 오른쪽], aspect: 가로/세로 }, 좌표는 0~1
  // 발이 어느 한쪽 베이스라인의 바깥(코트 반대편)에 있으면 서브 위치. 선 위 약간 안쪽까지 허용
  function behindBaseline(x, y, torso, court) {
    const k = court.aspect;
    const [a, b, c, d] = court.points.map(([px, py]) => [px * k, py]);
    const outside = (p, q, inner) => {
      const side = ([px, py]) => ((q[0] - p[0]) * (py - p[1]) - (q[1] - p[1]) * (px - p[0])) / Math.hypot(q[0] - p[0], q[1] - p[1]);
      const inward = Math.sign(side(inner));
      return side([x * k, y]) * inward < 0.25 * torso;
    };
    const middle = (p, q) => [(p[0] + q[0]) / 2, (p[1] + q[1]) / 2];
    return outside(a, b, middle(c, d)) || outside(c, d, middle(a, b));
  }

  // 확대해서 볼 영역: 두 베이스라인을 각각 좌우 절반으로 나눔. 선수는 작게 찍히므로 확대해야 읽힘
  function regions(court) {
    const out = [];
    const [a, b, c, d] = court.points;
    for (const [p, q] of [[a, b], [c, d]]) {
      const w = Math.min(0.6, Math.abs(q[0] - p[0]) * 0.65 + 0.02);
      const h = Math.min(0.7, w * court.aspect * 0.65);
      for (const f of [0.25, 0.75]) {
        const cx = p[0] + (q[0] - p[0]) * f, cy = p[1] + (q[1] - p[1]) * f;
        out.push([Math.max(0, Math.min(1 - w, cx - w / 2)), Math.max(0, Math.min(1 - h, cy - h * 0.7)), w, h]);
      }
    }
    return out;
  }

  // 먼 베이스라인을 수평으로 맞춘 뒤 머리 위와 몸통 높이의 변화를 따로 잰다.
  // 단식/복식 코트 폭에 따른 선수 키 차이를 감안해 두 높이를 넓게 잡는다.
  function farTracker(court) {
    const [a,b] = court.points.slice(2);
    const dx = (b[0]-a[0])*court.aspect, dy = b[1]-a[1];
    const span = Math.hypot(dx,dy);
    if (span < 0.03) return () => null;
    const canvas = Object.assign(document.createElement('canvas'),{width:288,height:80});
    const ctx = canvas.getContext('2d',{willReadFrequently:true});
    let prev;
    return el => {
      const k = 240 / (span * el.videoHeight);
      ctx.setTransform(1,0,0,1,24,72);
      ctx.rotate(-Math.atan2(dy,dx));
      ctx.scale(k,k);
      ctx.translate(-a[0]*el.videoWidth,-a[1]*el.videoHeight);
      ctx.drawImage(el,0,0);
      const pixels = ctx.getImageData(0,0,288,80).data;
      const bands = new Uint16Array(72);
      if (prev) {
        for (let y=2;y<66;y++) for(let x=0;x<288;x++) {
          const i=(y*288+x)*4;
          if (Math.abs(pixels[i+1]-prev[i+1])>23) bands[(y<24?0:y<36?24:48)+Math.floor(x/12)]++;
        }
      }
      prev=pixels;
      let peak=0, position=12, total=0;
      for (let i=1;i<23;i++) {
        const count = j => bands[j-1]+bands[j]+bands[j+1];
        const top=count(i), head=count(i+24), body=count(i+48);
        total+=bands[i];
        const score=Math.min(top,head*2,body);
        if (score>peak) { peak=score; position=i; }
      }
      return [peak,position,total];
    };
  }

  // 화면을 훑으며 움직임과 팔 높이를 함께 기록
  async function capture(video, url, duration, onProgress, court) {
    const model = await loadModel();
    const canvas = document.createElement('canvas');
    const g = canvas.getContext('2d');
    const lifts = [];
    const far = [], track = farTracker(court);
    let spent = 0.5; // 첫 분석은 오래 걸리므로 천천히 시작해야 앞부분 서브를 놓치지 않음
    const views = regions(court);
    let turn = 0, calls = 0, lastPose = -1, lastRegion = -1, followUntil = -1;
    const inspect = (el, t, changes, width, height) => {
      const begin = performance.now();
      const people = []; // [팔 높이, 발 x, 발 y, 몸통 길이] — 좌표는 전체 화면 기준
      turn++;
      const signal = track(el);
      if (signal) far.push([t,...signal]);
      // 머리 위 움직임이 보인 곳은 좌우 순서와 관계없이 더 좁게 확대한다.
      let focus;
      if (signal && signal[0] >= 5 && signal[2] < 180) {
        const [a,b] = court.points.slice(2);
        const f = (signal[1]+0.5-2)/20;
        const w = Math.min(0.6,Math.abs(b[0]-a[0])*0.43+0.01);
        const h = Math.min(0.7,w*court.aspect*0.85);
        const x=a[0]+f*(b[0]-a[0]), y=a[1]+f*(b[1]-a[1]);
        focus=[Math.max(0,Math.min(1-w,x-w/2)),Math.max(0,Math.min(1-h,y-h*0.8)),w,h];
      }
      // 이미 계산한 화면 차이에서 가까운 선수의 머리 높이 움직임을 찾는다.
      const activity = ([x,y,w,h]) => {
        let n = 0;
        const end = Math.min(width, Math.ceil((x+w)*width));
        for (let row=Math.floor((y+h*0.09)*height); row<(y+h*0.43)*height; row++)
          for (let col=Math.floor(x*width); col<end; col++) n+=changes[row*width+col];
        return n;
      };
      const left = activity(views[0]), right = activity(views[1]);
      const near = left === right ? turn % 2 : Number(right > left);
      // 먼 쪽 추적과 움직임 분석은 매번 유지하고 비싼 자세 분석만 한 영역으로 제한한다.
      const distant = focus && signal[1]>=3 && signal[1]<=20;
      const region = distant && (turn%2 || Math.max(left,right)<6) ? (signal[1]<12 ? 2 : 3) :
        Math.max(left,right)>=6 ? near : t-lastPose>=0.75 ? turn%4 : -1;
      // 팔이 올라가기 시작하면 같은 쪽도 바로 다시 본다.
      if (region >= 0 && (t-lastPose>=0.45 || t<followUntil || (region!==lastRegion && region>=2 && signal?.[0]>=35))) {
        const target = region>=2 && distant ? focus : views[region];
        lastRegion = region;
        lastPose = t;
        calls++;
        const [x,y,w,h] = target;
        const sw = el.videoWidth * w, sh = el.videoHeight * h, scale = Math.min(3, 640 / sw);
        if (canvas.width !== Math.round(sw*scale)) canvas.width = Math.round(sw*scale);
        if (canvas.height !== Math.round(sh*scale)) canvas.height = Math.round(sh*scale);
        g.drawImage(el, el.videoWidth * x, el.videoHeight * y, sw, sh, 0, 0, canvas.width, canvas.height);
        for (const person of model.detect(canvas).landmarks) {
          const lift = armLift(person);
          if (lift > 0) followUntil = t+0.65;
          const [fx, fy, torso] = footOf(person);
          const px=x+fx*w, py=y+fy*h, size=torso*h;
          if (lift > -1 || (size>0 && behindBaseline(px,py,size,court))) people.push([lift,px,py,size]);
        }
      }
      lifts.push([t, people]);
      spent = spent * 0.8 + 0.2 * (performance.now() - begin) / 1000;
    };
    // 분석 속도에 맞춰 재생 속도를 조절해야 장면을 건너뛰지 않음
    const rate = () => Math.min(10.5, Math.max(0.5, STEP / spent));
    const motion = await Motion.capture(video, url, duration, onProgress, { step: STEP, inspect, rate });
    return { lifts, motion, far, calls };
  }

  // 팔이 머리 위로 올라간 장면이 1.2초 안에 두 번 이상이거나, 한 번이라도 확실히 높으면 서브.
  // (먼 쪽 선수는 작아서 한 번만 읽히는 일이 많음) 베이스라인 뒤에 선 사람만 (코트 안의 스매시는 제외)
  function findServes(lifts, sens, court) {
    const threshold = 0.5 - 0.06 * sens, need = sens >= 8 ? 1 : 2;
    const up = [];
    for (const [t, people] of lifts) {
      const arms = people.filter(([lift, x, y, torso]) => lift > threshold && (!court || behindBaseline(x, y, torso, court)));
      if (arms.length) up.push([t, arms.some(([lift]) => lift > threshold + 0.3)]);
    }
    const serves = [];
    let lastUp = -100;
    for (const [t, strong] of up) {
      if (!strong && up.filter(([u]) => u >= t && u - t <= 1.2).length < need) continue;
      // 팔을 든 상태가 이어지는 동안은 한 번만 셈
      if (t - lastUp > 3) serves.push(t);
      lastUp = t;
    }
    return serves;
  }

  // 서브 앞 pre초부터, 움직임이 멈출 때까지
  function segments({ motion }, serves, duration, { maxGap, pre, post }) {
    const active = Motion.segments(motion, duration, { sens: 5, maxGap, pre: 0, post: 0 });
    const out = [];
    for (const serve of serves) {
      const run = active.find((r) => r.start <= serve + 3 && r.end >= serve);
      const rallyEnd = run ? Math.min(Math.max(run.end, serve + 3), serve + 60) : serve + 6;
      const start = Math.max(0, serve - pre), end = Math.min(duration, rallyEnd + post);
      const p = out[out.length - 1];
      if (p && start <= p.end) p.end = Math.max(p.end, end); else out.push({ start, end });
    }
    return out;
  }

  // 먼 쪽 토스 뒤 같은 자리에서 스윙이 커지는지 확인한다.
  // 카메라 앞을 지나가는 사람처럼 넓고 오래 이어지는 변화는 제외한다.
  function farServes({far = [], motion}, sens) {
    const result = [];
    if (!far.length || !motion.length) return result;
    const sorted = Float32Array.from(motion).sort();
    const quiet = sorted[Math.floor(sorted.length * 0.3)];
    const threshold = 25 - 2 * sens;
    for (let i=0; i<far.length; i++) {
      const [t, peak, x, total] = far[i];
      if (peak < threshold || peak > 100 || total > 140 || x < 3 || x > 20) continue;
      if (t - (result.at(-1) ?? -10) < 3.5) continue;
      const k = Math.floor(t / Motion.BIN);
      if (Math.min(...motion.subarray(Math.max(0,k-2), k+1)) > quiet) continue;
      // 실제 토스는 작은 변화로 시작해 짧게 커졌다가 다시 사라진다.
      let toss = null, count = 1, blocked = false;
      for (let j=i-1; j>=0 && t-far[j][0]<=1.9; j--) {
        const [u,p,pos,sum] = far[j];
        if (Math.abs(pos-x)>2) continue;
        if (sum>155 || p>100 || (t-u>1.35 && p>=threshold)) blocked=true;
        if (t-u<=1.3 && p>=4) {
          count++;
          // 빠른 재생에서는 짧은 스윙의 최고점이 두 프레임 사이에 올 수 있다.
          if (t-u>=0.4 && p<=Math.min(28,peak) && (p<=peak*0.85 || count>=3)) toss=u;
        }
      }
      if (toss === null || blocked || (count<3 && peak<40)) continue;
      let settled = false;
      for (let j=i+1; j<far.length && far[j][0]-t<=1.2; j++) {
        const [,p,pos,sum] = far[j];
        if (Math.abs(pos-x)>2 || p<6) { settled=true; break; }
        if (p>115 || sum>170) break;
      }
      if (settled) result.push(toss);
    }
    return result;
  }

  // 화면 위치는 선수가 바라보는 방향에 맞춰 듀스/애드로 바꾼다.
  function serviceSide(x, y, torso, court) {
    const aspect = court.aspect;
    const lines = court.points.map(([px, py]) => [px * aspect, py]);
    for (const end of [0, 1]) {
      const [a, b] = lines.slice(end * 2, end * 2 + 2);
      const inner = lines[(1 - end) * 2];
      const dx = b[0] - a[0], dy = b[1] - a[1];
      const cross = ([px, py]) => dx * (py - a[1]) - dy * (px - a[0]);
      const point = [x * aspect, y];
      const side = ((point[0] - a[0]) * dx + (y - a[1]) * dy) / (dx * dx + dy * dy);
      if (side < -0.1 || side > 1.1 || Math.abs(side - 0.5) < 0.04) continue;
      if (cross(point) * Math.sign(cross(inner)) < 0.25 * torso * Math.hypot(dx, dy)) {
        return {end, deuce: (side > 0.5) === (end === 0)};
      }
    }
    return null;
  }

  function reviewServiceOrder(data, serves, farStarts, court, hits) {
    const {lifts = [], far = []} = data;
    const anchors = [];
    const hints = [];
    const hasHit = time => hits.some(t => t >= time - 0.2 && t <= time + 1.4);
    for (const [time, people] of lifts) {
      for (const [lift, x, y, torso] of people) {
        const slot = serviceSide(x, y, torso, court);
        if (!slot || lift <= 0) continue;
        const event = {time, ...slot, strength:lift};
        hints.push(event);
        const start = serves.find(t => Math.abs(t - time) <= 0.6);
        if (start !== undefined && lift >= 0.16) anchors.push({...event, time:start});
        else if (slot.end === 0 && lift >= 0.13 && hasHit(time)) anchors.push(event);
      }
    }
    for (const time of farStarts) {
      const frame = far.find(([t]) => t === time);
      if (!frame || Math.abs(frame[2] - 11.5) < 1) continue;
      anchors.push({time, end:1, deuce:frame[2] < 11.5, strength:0.3});
    }
    for (const [time, peak, x, total] of far) {
      if (peak < 12 || peak > 85 || total > 120 || x < 3 || x > 20 || Math.abs(x - 11.5) < 1) continue;
      hints.push({time, end:1, deuce:x < 11.5, strength:peak / 100});
    }
    // 첫 서브 폴트나 렛 뒤에는 같은 쪽에서 다시 칠 수 있다. 같은 위치의 가까운
    // 신호는 서브 차례를 넘기지 않고, 타구음과 자세가 가까이 관측된 것만 보태 본다.
    const distant = far.filter(([,peak,x,total]) => peak >= 8 && peak <= 85 &&
      total <= 120 && x >= 3 && x <= 20 && Math.abs(x - 11.5) >= 1);
    for (const [time,peak,x] of distant) {
      if (!hasHit(time)) continue;
      if (!distant.some(([t,,position]) => t > time && t - time <= 1.1 && Math.abs(position-x) <= 2)) continue;
      const deuce = x < 11.5;
      const nearby = anchors.find(a => a.end === 1 && Math.abs(a.time-time) < 6);
      if (nearby) {
        if (nearby.deuce === deuce && !hasHit(nearby.time)) nearby.time = time;
      } else {
        anchors.push({time,end:1,deuce,strength:peak/100});
      }
    }
    anchors.sort((a,b) => a.time - b.time || b.strength - a.strength);
    const events = anchors.filter((event,i) => i === 0 || event.time - anchors[i-1].time >= 4);
    const supported = new Set();
    const recovered = [];
    const legalGap = (a,b) => b.time - a.time >= 7 && b.time - a.time <= 42;
    const quietSwing = h => {
      if (h.end !== 1 || !data.motion.length) return false;
      const frame = distant.find(([time]) => time === h.time);
      if (!frame) return false;
      const track = distant.filter(([t,,x]) => t >= h.time && t <= h.time + 1.6 &&
        Math.abs(x - frame[2]) <= 2 && (x < 11.5) === h.deuce);
      if (track.filter(([,peak])=>peak >= 14).length < 2) return false;
      const i = Math.floor(h.time / Motion.BIN);
      const before = data.motion.subarray(Math.max(0,i-4),i);
      const after = data.motion.subarray(i,i+7);
      return before.length >= 3 && Math.max(...after) > Math.max(...before)*2 + 0.002;
    };
    const confirmsAnchor = a => a.end === 0 ? hasHit(a.time)
      : hits.some(t => t >= a.time - 0.2 && t <= a.time + 2.2);
    for (let i = 1; i + 1 < events.length; i++) {
      const [a,b,c] = events.slice(i - 1, i + 2);
      if (a.end === b.end && b.end === c.end && a.deuce === c.deuce && a.deuce !== b.deuce &&
          legalGap(a,b) && legalGap(b,c)) supported.add(b.time);
    }

    // 같은 서버가 같은 쪽에서 다시 관측되면 중간 반대쪽을 찾는다.
    // 앞에 번갈아 친 서브가 세 번 관측된 경우에만, 네 번째 포인트 후보와 다음 듀스 시작도 확인한다.
    for (let i = 1; i < events.length; i++) {
      const a = events[i-1], b = events[i], previous = events.slice(Math.max(0,i-3),i);
      const sameEnd = a.end === b.end && a.deuce === b.deuce;
      const nextGame = a.end !== b.end && b.deuce && a.deuce && previous.length === 3 &&
        previous[0].deuce && !previous[1].deuce && previous.every((p,j) =>
          p.end === a.end && (!j || legalGap(previous[j-1],p)));
      if ((!sameEnd && !nextGame) || b.time - a.time < 14 || b.time - a.time > 65) continue;
      const candidates = hints.filter(h => h.end === a.end && h.deuce !== a.deuce &&
        legalGap(a,h) && legalGap(h,b) && !anchors.some(p => Math.abs(p.time - h.time) < 3) &&
        (hasHit(h.time) || (sameEnd && confirmsAnchor(a) && confirmsAnchor(b) &&
          (h.end === 0 ? h.strength >= 0.32 : quietSwing(h)))));
      if (!candidates.length) continue;
      const best = candidates.reduce((current,h) => h.strength > current.strength ? h : current);
      // 같은 자리에서 먼저 작은 동작이 보였으면 폴트나 렛 뒤 재서브일 수 있다.
      // 한 프레임의 잡음으로 앞부분이 늘어나지 않게 같은 위치의 연속 관측을 확인한다.
      const position = best.end === 1 && far.find(([t]) => t === best.time)?.[2];
      const earlier = position && distant.find(([t,,x]) => best.time - t >= 2 && best.time - t <= 6 &&
        Math.abs(x - position) <= 2 && (x < 11.5) === best.deuce && legalGap(a,{time:t}) &&
        distant.filter(([u,,otherX]) => u >= t && u <= t + 1.4 &&
          Math.abs(otherX - position) <= 2 && (otherX < 11.5) === best.deuce).length >= 3);
      if (earlier) recovered.push(earlier[0]);
      recovered.push(best.time);
    }
    return {supported:[...supported], recovered};
  }

  function restoreServicePoints(ranges, data, order, duration, options) {
    const missing = [...order.supported, ...order.recovered]
      .filter(t => !ranges.some(r => r.start < t + 2 && r.end > t - 2))
      .sort((a,b) => a-b);
    const restored = segments(data, missing, duration, {...options,maxGap:Math.min(options.maxGap,2)});
    return mergeRanges([...ranges, ...restored]);
  }

  // 서브 자세가 보이지 않아도 연속 타구나 움직임을 동반한 강한 타구를 살린다.
  function combined(data, serves, db, duration, options) {
    const { sens, maxGap, pre, post } = options;
    const soundGap = Math.min(maxGap, options.soundGap ?? 2.6);
    const farStarts = farServes(data,sens);
    const soundThreshold = options.soundThreshold ?? 33 - 2 * sens;
    const raw = db ? Detect.findHits(db, soundThreshold) : [];
    const softer = db ? Detect.findHits(db, soundThreshold - 5) : [];
    const finish = ranges => options.court
      ? restoreServicePoints(ranges, data, reviewServiceOrder(data, serves, farStarts, options.court, softer),
        duration, options)
      : mergeRanges(ranges);
    const starts = [...serves,...farStarts].sort((a,b)=>a-b);
    // 소리로 랠리를 이어갈 수 있으면 걸어 다니는 동작만으로 구간이 길어지지 않게 한다.
    const pose = segments(data, starts, duration, raw.length ? {...options, maxGap: Math.min(maxGap, 2)} : options);

    // 녹음 크기가 영상마다 달라서 이 영상의 타구 후보를 기준으로 작은 잡음을 걸러낸다.
    const level = t => db[Math.round(t / Detect.HOP)];
    const levels = raw.map(level).sort((a,b) => a-b);
    const floor = levels.length < 30 ? -Infinity : levels[Math.floor(levels.length * 0.3)] - 1;
    const hits = raw.filter(t => level(t) >= floor);
    if (!hits.length) return finish(pose);

    const sorted = Float32Array.from(data.motion).sort();
    const quiet = sorted[Math.floor(sorted.length * 0.2)];
    const active = sorted[Math.floor(sorted.length * 0.8)];
    const moving = t => {
      const i = Math.floor(t / Motion.BIN);
      const nearby = data.motion.subarray(Math.max(0, i - 1), i + 6);
      return Math.max(...nearby) > quiet + Math.max(0.001, (active - quiet) * 0.5);
    };
    const strong = new Set(Detect.findHits(db, soundThreshold + 4));
    const groups = [];
    for (const t of hits) {
      const g = groups[groups.length - 1];
      if (g && t - g[g.length - 1] <= soundGap) g.push(t);
      else groups.push([t]);
    }
    const candidates = [...pose];
    let cursor = 0;
    let lastAccepted = -Infinity;
    for (const g of groups) {
      // 큰 타구 전 준비 중 공을 튀기거나 걷는 소리가 오래 붙지 않게 한다.
      const firstStrike = g.findIndex(t => level(t) >= floor + 10);
      if (firstStrike > 0 && g[firstStrike] - g[firstStrike-1] > 1.6) g.splice(0,firstStrike);
      const moves = g.some(moving);
      const loud = g.some(t => strong.has(t));
      // 조용히 기다리다가 타구와 함께 움직이기 시작하면 단발 서브도 보존.
      const i = Math.floor(g[0] / Motion.BIN);
      const before = data.motion.subarray(Math.max(0, i - 3), i);
      const after = data.motion.subarray(i, i + 4);
      const onset = before.length >= 2 && Math.max(...before) <= quiet * 1.25 &&
        Math.max(...after) > Math.max(...before) + Math.max(0.002, (active - quiet) * 0.3);
      // 첫 타구 뒤 멀리서 온 약한 리턴이 이어지면 시작을 자르지 않는다.
      while (cursor < softer.length && softer[cursor] <= g[0] + 0.25) cursor++;
      const reply = softer[cursor] - g[0] <= Math.min(1.8, maxGap);
      const acceleration = before.length && Math.min(...before) < (active+quiet)/2 &&
        Math.max(...after) > active;
      const single = moves && ((loud && level(g[0]) >= floor + 6) || (reply && acceleration));
      // 움직임이 작아져도 휴식 기준 안에 두 타구가 이어지면 랠리 끝을 보존한다.
      const continuation = g.length>=2 && g[0]-lastAccepted<=maxGap;
      if (g.length === 1 ? !single && !onset : !moves && !loud && !continuation) continue;
      lastAccepted = g[g.length-1];
      // 마지막에 약한 소리가 나고 선수가 계속 움직이면 한 타구 더 포함한다.
      let last = g[g.length - 1];
      while (cursor < softer.length && softer[cursor] <= last + 0.25) cursor++;
      const tailLimit = last + Math.min(maxGap, 3);
      for (let j = cursor; softer[j] <= tailLimit; j++) {
        if (moving(softer[j])) last = softer[j];
      }
      // 토스부터 첫 타구까지, 마지막 타구부터 공이 떨어질 때까지의 시간도 포함.
      candidates.push({
        start: Math.max(0, g[0] - pre - 1.5),
        end: Math.min(duration, last + post + 1),
      });
    }
    return finish(candidates);
  }

  function mergeRanges(ranges) {
    const out = [];
    for (const range of ranges.sort((a,b) => a.start - b.start)) {
      const prev = out[out.length - 1];
      if (prev && range.start <= prev.end) prev.end = Math.max(prev.end, range.end);
      else out.push({...range});
    }
    return out;
  }

  function editRallies(data, serves, db, duration, options) {
    let basic = options.court ? combined(data,serves,db,duration,options)
      : withoutCourt(data,db,duration,options);
    // 바닥의 색 경계로 추정한 비스듬한 코트에서는 작은 선수가 보이는 위치가 덜 정확하다.
    // 이 경우 코트 위치를 쓰지 않는 움직임·타구음 결과도 함께 보존한다.
    if (options.court?.estimated) {
      const recovered=db ? RallyModel.recover(data.motion,db,duration) : [];
      basic=mergeRanges([...basic,...withoutCourt(data,db,duration,options),...recovered]);
    }
    if (!basic.length) return basic;
    const voices = Detect.voiceActivity(db);
    const strongHits = db ? Detect.findHits(db,options.soundThreshold) : [];
    const softHits = db ? Detect.findHits(db,options.soundThreshold-7) : [];
    const sorted = Float32Array.from(data.motion).sort();
    const quiet = sorted[Math.floor(sorted.length*0.25)] || 0;
    const moving = sorted[Math.floor(sorted.length*0.65)] || quiet;
    const observed = [];
    if (options.court) {
      for (const time of serves) {
        const frame = data.lifts.find(([t])=>t===time);
        const player = frame?.[1].filter(([lift,x,y,torso])=>
          lift>0 && behindBaseline(x,y,torso,options.court)).sort((a,b)=>b[0]-a[0])[0];
        if (!player) continue;
        const [,x,y,torso]=player;
        const side=serviceSide(x,y,torso,options.court);
        if (side) observed.push({time,x,y,torso,...side});
      }
      for (const time of farServes(data,options.sens)) {
        const frame = data.far.find(([t])=>t===time);
        if (!frame || observed.some(p=>Math.abs(p.time-time)<1.5)) continue;
        observed.push({time,end:1,deuce:frame[2]<11.5});
      }
      observed.sort((a,b)=>a.time-b.time);
    }

    const expanded = basic.map(range=>{
      const serve = observed.find(s=>s.time>=range.start && s.time<=Math.min(range.end,range.start+6));
      let {start,end}=range;
      if (serve?.torso) {
        const ready = data.lifts.filter(([t,people])=>t>=serve.time-8 && t<=serve.time &&
          people.some(([,x,y])=>Math.hypot((x-serve.x)*options.court.aspect,y-serve.y)<serve.torso*0.8));
        const nearby = [];
        for (let i=ready.length-1; i>=0; i--) {
          if ((nearby.at(-1) ?? serve.time)-ready[i][0]>1.5) break;
          nearby.push(ready[i][0]);
        }
        if (nearby.length>=2) start=Math.min(start,nearby.at(-1)-0.15);
      }
      // 베이스라인 준비나 연속된 작은 공 튀김 소리가 서브보다 앞서면 처음부터 살린다.
      if (serve) {
        const strike = strongHits.find(t=>t>=serve.time-0.3 && t<=serve.time+1.6);
        const bounces=softHits.filter(t=>t>=serve.time-7 && t<serve.time-0.25 &&
          (!strike || db[Math.round(t/Detect.HOP)]<db[Math.round(strike/Detect.HOP)]-4));
        const bounceRun=[];
        for (let i=bounces.length-1; i>=0; i--) {
          if ((bounceRun.at(-1) ?? serve.time)-bounces[i]>1.4) break;
          bounceRun.push(bounces[i]);
        }
        if (bounceRun.length>=2) start=Math.min(start,bounceRun.at(-1)-0.15);
      }
      // 끝난 뒤 조용해졌다가 다시 걸어 움직이기 시작하면 그 시점을 대화 보존의 한계로 삼는다.
      const lastHit=strongHits.findLast(t=>t>=range.start && t<=range.end);
      if (lastHit!==undefined) {
        const lastBin=Math.floor(lastHit/Motion.BIN);
        const safeEnd=Math.min(range.end+5,duration);
        let settled=false, walking=safeEnd;
        for (let i=lastBin+2; i<Math.floor(safeEnd/Motion.BIN)-1; i++) {
          if (data.motion[i]<=quiet*1.2+0.001) settled=true;
          if (settled && data.motion[i]>moving && data.motion[i+1]>moving &&
              !strongHits.some(t=>t>=i*Motion.BIN-0.4 && t<(i+2)*Motion.BIN)) {
            walking=i*Motion.BIN;
            break;
          }
        }
        const nextServe=observed.find(p=>p.time>lastHit+0.7);
        const tailVoice=voices.filter(voice=>voice.start>=lastHit && voice.start<=range.end+0.8);
        const reply=softHits.some(t=>t>lastHit+0.4 && t<Math.min(range.end,walking+1));
        const singleServe=serve && Math.abs(lastHit-serve.time)<1.5 &&
          !strongHits.some(t=>t>=range.start && t<serve.time-0.4);
        if (!reply && (!nextServe || nextServe.time>=range.end)) {
          if (walking<safeEnd && walking<end) end=walking;
          if (singleServe && !tailVoice.length) {
            const ballDown = data.motion.findIndex((v,i)=>i>=lastBin+2 && i<=lastBin+5 &&
              v<=quiet*1.2+0.001 && data.motion[i+1]<=quiet*1.2+0.001);
            if (ballDown>=0) end=Math.min(end,ballDown*Motion.BIN+1);
          }
        }
        for (const voice of tailVoice) {
          if (voice.start>=lastHit && voice.start<=end+0.8 && voice.end>lastHit+0.25)
            end=Math.max(end,Math.min(voice.end+0.12,walking,safeEnd));
        }
      }
      return {start:Math.max(0,start-0.12),end:Math.min(duration,end+0.12)};
    });
    for (let i=1; i<observed.length; i++) {
      const before=observed[i-1], after=observed[i];
      if (after.time-before.time<=RETRY_GAP && before.end===after.end && before.deuce===after.deuce)
        expanded.push({start:before.time,end:after.time});
    }
    // 같은 포인트 속 로브, 가림, 짧은 연습 중단은 앞뒤 타구와 이어지는 움직임을 확인한다.
    const cuts=mergeRanges(expanded);
    for (let i=1; i<cuts.length; i++) {
      const a=cuts[i-1], b=cuts[i], gap=b.start-a.end;
      if (gap>RETRY_GAP || observed.some(p=>p.time>=b.start && p.time<=b.start+3)) continue;
      const nearEnd=strongHits.filter(t=>t>=a.end-4 && t<=a.end);
      const nearStart=strongHits.filter(t=>t>=b.start && t<=b.start+4);
      const movingBins=data.motion.subarray(Math.floor(a.end/Motion.BIN),Math.ceil(b.start/Motion.BIN));
      if (nearEnd.length && nearStart.length && movingBins.length &&
          movingBins.filter(v=>v>quiet).length>=movingBins.length*0.5) expanded.push({start:a.end,end:b.start});
    }
    return mergeRanges(expanded);
  }

  // 코트를 찾지 못하면 조용한 경기 구간을 움직임으로도 복구한다.
  function withoutCourt(data, db, duration, options) {
    const sound = combined(data, [], db, duration, options);
    const motion = Motion.segments(data.motion, duration, options);
    return mergeRanges([...sound, ...motion]);
  }

  return { autoDefaults, capture, findServes, farServes, reviewServiceOrder, restoreServicePoints, editRallies,
    segments, combined, withoutCourt, armLift, behindBaseline, regions };
})();



