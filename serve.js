// 사람의 자세를 보고 서브를 찾는다. (MediaPipe Pose Landmarker, 기기 안에서 실행)
'use strict';
const Serve = (() => {
  const STEP = 0.25; // 0.25초마다 자세를 확인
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

  // 화면을 훑으며 움직임과 팔 높이를 함께 기록
  async function capture(video, url, duration, onProgress, court) {
    const model = await loadModel();
    const canvas = document.createElement('canvas');
    const g = canvas.getContext('2d');
    const lifts = [];
    let spent = 0.5; // 첫 분석은 오래 걸리므로 천천히 시작해야 앞부분 서브를 놓치지 않음
    const views = regions(court);
    // 평소에는 네 영역 중 둘씩 번갈아, 팔이 올라가면 1.5초 동안 모두 확인
    let turn = 0, closeUntil = -1;
    const inspect = (el, t) => {
      const begin = performance.now();
      const people = []; // [팔 높이, 발 x, 발 y, 몸통 길이] — 좌표는 전체 화면 기준
      turn++;
      // 가까운 쪽 하나 + 먼 쪽 하나씩 (0,2 → 1,3)
      for (const [x, y, w, h] of t < closeUntil ? views : [views[turn % 2], views[2 + (turn % 2)]]) {
        const sw = el.videoWidth * w, sh = el.videoHeight * h, scale = Math.min(3, 960 / sw);
        canvas.width = Math.round(sw * scale); canvas.height = Math.round(sh * scale);
        g.drawImage(el, el.videoWidth * x, el.videoHeight * y, sw, sh, 0, 0, canvas.width, canvas.height);
        for (const person of model.detect(canvas).landmarks) {
          const lift = armLift(person);
          if (lift <= -1) continue;
          const [fx, fy, torso] = footOf(person);
          people.push([lift, x + fx * w, y + fy * h, torso * h]);
        }
      }
      if (people.some(([lift]) => lift > 0)) closeUntil = t + 1.5;
      lifts.push([t, people]);
      spent = spent * 0.8 + 0.2 * (performance.now() - begin) / 1000;
    };
    // 분석 속도에 맞춰 재생 속도를 조절해야 장면을 건너뛰지 않음
    const rate = () => Math.min(8, Math.max(0.5, STEP / spent));
    const motion = await Motion.capture(video, url, duration, onProgress, { step: STEP, inspect, rate });
    return { lifts, motion };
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

  return { capture, findServes, segments, armLift, behindBaseline, regions };
})();
