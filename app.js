'use strict';
const $ = (id) => document.getElementById(id);
const video = $('video');
const state = { movie: null, db: null, hits: [], segments: [], markFrom: null, url: null, busy: false, auto: true, source: 'serve', motion: null, pose: null };
const analyzed = () => ({ serve: state.pose, video: state.motion, sound: state.db })[state.source];
const SERVE_LEAD = 2; // 서브 버튼을 누른 시점보다 2초 앞부터 살림

// 코트 네 모서리를 눌러 베이스라인 위치를 알려줌 (영상별로 저장)
const COURT_STEPS = ['가까운 쪽 베이스라인의 왼쪽 끝', '가까운 쪽 베이스라인의 오른쪽 끝', '먼 쪽 베이스라인의 왼쪽 끝', '먼 쪽 베이스라인의 오른쪽 끝'];
const courtKey = () => `court:${state.movie.file.name}:${state.movie.file.size}`;
let picking = null;

function courtHelp() {
  $('courtHelp').textContent = picking ? `${picking.length + 1}/4 화면에서 ${COURT_STEPS[picking.length]}을 누르세요.`
    : state.court ? '코트 선 표시 완료: 베이스라인 뒤에서 팔을 든 동작만 서브로 봅니다.'
    : '표시하지 않으면 스매시도 서브로 볼 수 있습니다. 서브 영상이 잘 보이는 장면에서 누르세요.';
}

function drawCourt() {
  const c = $('courtCanvas'), g = c.getContext('2d');
  c.width = video.videoWidth; c.height = video.videoHeight;
  g.drawImage(video, 0, 0);
  const r = Math.max(5, c.width / 100);
  g.fillStyle = g.strokeStyle = '#ff2d55'; g.lineWidth = r / 2;
  picking.forEach(([x, y], i) => {
    g.beginPath(); g.arc(x * c.width, y * c.height, r, 0, 7); g.fill();
    if (i % 2) { g.beginPath(); g.moveTo(picking[i - 1][0] * c.width, picking[i - 1][1] * c.height); g.lineTo(x * c.width, y * c.height); g.stroke(); }
  });
}

function startCourt() {
  video.pause();
  picking = [];
  $('courtCanvas').hidden = false;
  drawCourt();
  courtHelp();
}

function pickCourt(e) {
  const r = e.currentTarget.getBoundingClientRect();
  picking.push([(e.clientX - r.left) / r.width, (e.clientY - r.top) / r.height]);
  drawCourt();
  if (picking.length === 4) {
    state.court = { points: picking, aspect: video.videoWidth / video.videoHeight };
    localStorage.setItem(courtKey(), JSON.stringify(state.court));
    picking = null;
    $('courtCanvas').hidden = true;
    update();
  }
  courtHelp();
}

// 직접 표시한 구간은 영상별로 저장해 두어, 앱이 꺼져도 이어서 작업할 수 있게 함
const storeKey = () => `marks:${state.movie.file.name}:${state.movie.file.size}`;
function remember() {
  if (state.movie) localStorage.setItem(storeKey(), JSON.stringify(state.segments.filter((s) => s.manual)));
}

const fmt = (t) => {
  const s = Math.round(t * 10) / 10, m = Math.floor(s / 60);
  return `${m}:${(s - m * 60).toFixed(1).padStart(4, '0')}`;
};
const active = () => state.segments.filter((s) => s.on);

function status(text, progress, isError) {
  $('status').hidden = !text;
  $('statusText').textContent = text || '';
  $('statusText').className = isError ? 'error' : '';
  $('bar').hidden = progress == null;
  if (progress != null) $('bar').value = progress;
}

async function load(file) {
  if (state.busy) return;
  state.busy = true;
  $('editor').hidden = true;
  Object.assign(state, { movie: null, db: null, motion: null, pose: null, hits: [], segments: [] });
  setMark(null);
  $('saveMsg').textContent = '';
  try {
    status('영상 정보를 읽는 중…', 0);
    state.movie = await MP4.parse(file);
    if (state.url) URL.revokeObjectURL(state.url);
    video.src = state.url = URL.createObjectURL(file);
    video.playbackRate = video.defaultPlaybackRate;
    state.segments = JSON.parse(localStorage.getItem(storeKey()) || '[]');
    state.court = JSON.parse(localStorage.getItem(courtKey()) || 'null');
    picking = null;
    $('courtCanvas').hidden = true;
    courtHelp();
    $('editor').hidden = false;
    status(null);
    update();
  } catch (e) {
    console.error(e);
    status(e.message, null, true);
  } finally {
    state.busy = false;
  }
  if (state.auto && state.movie) analyze();
}

// 분석은 자동 편집에서만 (긴 영상은 시간이 걸림)
async function analyze() {
  if (state.busy || !state.movie || analyzed()) return;
  state.busy = true;
  const source = state.source;
  // 분석 중에 휴대폰 화면이 꺼지면 작업이 멈출 수 있어 켜 둠
  const lock = await navigator.wakeLock?.request('screen').catch(() => null);
  let ok = false;
  try {
    if (source !== 'sound') {
      if (!Motion.supported()) throw new Error('이 브라우저는 화면 분석을 지원하지 않습니다.');
      if (source === 'serve') status('자세 인식 도구를 불러오는 중… (처음에는 약 25MB를 받습니다)', 0);
      $('scanCard').hidden = false;
      const scanner = source === 'serve' ? Serve : Motion;
      const result = await scanner.capture($('scan'), state.url, state.movie.duration,
        (p) => status(`${source === 'serve' ? '서브 자세' : '화면'} 분석 중… ${Math.round(p * 100)}%`, p));
      if (source === 'serve') { state.pose = result; state.motion = result.motion; }
      else state.motion = result;
    } else {
      state.db = await Detect.envelope(state.movie, (p) => status(`타구음 분석 중… ${Math.round(p * 100)}%`, p));
    }
    ok = true;
    status(null);
    update();
  } catch (e) {
    console.error(e);
    status(e.message + ' 다른 편집 방식을 사용해 주세요.', null, true);
  } finally {
    $('scanCard').hidden = true;
    state.busy = false;
    lock?.release().catch(() => {});
  }
  // 분석 중에 방식을 바꿨다면 이어서 분석
  if (state.auto && (ok || state.source !== source)) analyze();
}

function setMode(mode) {
  // 분석 중에도 직접 편집으로 바꿀 수 있음
  state.auto = mode !== 'manual';
  if (state.auto) state.source = mode;
  $('skip').checked = state.auto;
  $('modeServe').className = mode === 'serve' ? 'on' : '';
  $('modeAuto').className = mode === 'video' ? 'on' : '';
  $('modeSound').className = mode === 'sound' ? 'on' : '';
  $('modeManual').className = mode === 'manual' ? 'on' : '';
  $('autoSettings').hidden = !state.auto;
  $('hitsRow').hidden = mode !== 'sound';
  $('courtCard').hidden = mode !== 'serve';
  status(null);
  update();
  if (state.auto) analyze();
}

function setMark(time) {
  state.markFrom = time;
  $('markStart').disabled = time != null;
  $('markEnd').disabled = time == null;
}

function endMark() {
  if (state.markFrom == null) return;
  const start = Math.max(0, state.markFrom - SERVE_LEAD);
  const end = Math.min(state.movie.duration, video.currentTime + 0.5);
  setMark(null);
  if (end - start >= SERVE_LEAD) {
    state.segments.push({ start, end, on: true, manual: true });
    state.segments.sort((a, b) => a.start - b.start);
    remember();
  }
  render();
}

function settings() {
  return { sens: +$('sens').value, maxGap: +$('gap').value, pre: +$('pre').value, post: +$('post').value, minHits: +$('minHits').value };
}

// 설정이 바뀌면 자동 구간만 다시 만들고, 직접 손댄 구간은 유지
function update() {
  const o = settings();
  $('vSens').textContent = o.sens;
  $('vGap').textContent = o.maxGap + '초';
  $('vPre').textContent = o.pre + '초';
  $('vPost').textContent = o.post + '초';
  $('vHits').textContent = o.minHits + '회';
  if (!state.movie) return;
  state.hits = state.auto && state.source === 'sound' && state.db ? Detect.findHits(state.db, 33 - o.sens * 3) : [];
  const serving = state.auto && state.source === 'serve' && state.pose;
  if (serving) state.hits = Serve.findServes(state.pose.lifts, o.sens, state.court);
  const manual = state.segments.filter((s) => s.manual);
  const found = !state.auto ? []
    : state.source === 'serve' ? (serving ? Serve.segments(state.pose, state.hits, state.movie.duration, o) : [])
    : state.source === 'sound' ? Detect.segments(state.hits, state.movie.duration, o)
    : state.motion ? Motion.segments(state.motion, state.movie.duration, o) : [];
  const auto = found
    .filter((a) => !manual.some((m) => a.start < m.end && m.start < a.end))
    .map((a) => ({ ...a, on: true }));
  state.segments = [...auto, ...manual].sort((a, b) => a.start - b.start);
  render();
}

function render() {
  const list = $('list');
  list.textContent = '';
  state.segments.forEach((seg, i) => {
    const row = document.createElement('div');
    row.className = 'seg' + (seg.on ? '' : ' off');
    const check = Object.assign(document.createElement('input'), { type: 'checkbox', checked: seg.on });
    check.onchange = () => { seg.on = check.checked; seg.manual = true; remember(); render(); };
    const label = document.createElement('span');
    label.textContent = `${i + 1}. ${fmt(seg.start)} ~ ${fmt(seg.end)} (${(seg.end - seg.start).toFixed(1)}초${seg.hits ? `, 타구 ${seg.hits}` : seg.manual ? ', 직접 추가' : ''})`;
    row.append(check, label);
    const button = (text, fn) => {
      const b = document.createElement('button');
      b.textContent = text;
      b.onclick = fn;
      row.append(b);
    };
    button('▶ 보기', () => { video.currentTime = seg.start; video.play(); });
    const nudge = (key, d) => () => {
      const v = Math.min(state.movie.duration, Math.max(0, seg[key] + d));
      if (key === 'start' ? v >= seg.end : v <= seg.start) return;
      seg[key] = v; seg.manual = true;
      video.currentTime = key === 'start' ? v : Math.max(seg.start, v - 2);
      remember();
      render();
    };
    button('시작 −1초', nudge('start', -1));
    button('+1초', nudge('start', 1));
    button('끝 −1초', nudge('end', -1));
    button('+1초', nudge('end', 1));
    list.append(row);
  });
  const total = state.movie.duration;
  const kept = merged().reduce((n, s) => n + s.end - s.start, 0);
  $('summary').textContent = active().length
    ? `원본 ${fmt(total)} → 편집본 약 ${fmt(kept)} (${active().length}개 구간, ${fmt(total - kept)} 삭제)`
    : state.auto ? (analyzed() ? (state.source === 'serve' ? '서브 자세를 찾지 못했습니다. 감도를 올리거나 "움직임 자동"을 써 보세요.' : '살릴 구간이 없습니다. 감도를 올려 주세요.') :'분석이 끝나면 살릴 구간이 여기에 나타납니다.') :'영상을 재생하면서 서브 때 "서브 시작", 점수가 나면 "랠리 끝"을 누르세요.';
  $('save').disabled = $('share').disabled = !active().length;
  draw();
}

function merged() {
  const out = [];
  for (const s of active()) {
    const p = out[out.length - 1];
    if (p && s.start <= p.end) p.end = Math.max(p.end, s.end);
    else out.push({ start: s.start, end: s.end });
  }
  return out;
}

function draw() {
  const c = $('timeline');
  if (!state.movie || !c.clientWidth) return;
  c.width = c.clientWidth; c.height = c.clientHeight;
  const g = c.getContext('2d'), w = c.width, h = c.height, dur = state.movie.duration;
  g.fillStyle = 'rgba(198,232,59,.28)';
  for (const s of active()) g.fillRect(s.start / dur * w, 0, Math.max(1, (s.end - s.start) / dur * w), h);
  if (state.auto && state.source !== 'sound' && state.motion) {
    g.fillStyle = '#5f7a85';
    const top = state.motion.reduce((a, b) => Math.max(a, b), 0.001);
    for (let x = 0; x < w; x++) {
      const bar = state.motion[Math.floor(x / w * state.motion.length)] / top * h;
      g.fillRect(x, h - bar, 1, bar);
    }
  } else if (state.db) {
    g.fillStyle = '#5f7a85';
    for (let x = 0; x < w; x++) {
      let peak = -70;
      const to = Math.floor((x + 1) / w * state.db.length);
      for (let i = Math.floor(x / w * state.db.length); i < to; i++) peak = Math.max(peak, state.db[i]);
      const bar = Math.max(0, (peak + 70) / 70) * h;
      g.fillRect(x, h - bar, 1, bar);
    }
  }
  g.fillStyle = '#ffb347';
  for (const t of state.hits) g.fillRect(t / dur * w, 0, 1, 7);
  g.fillStyle = '#fff';
  g.fillRect(video.currentTime / dur * w - 1, 0, 2, h);
}

function tick() {
  if (state.movie && !$('editor').hidden) {
    if (!video.paused && $('skip').checked && state.markFrom == null) {
      const t = video.currentTime, segs = merged();
      if (segs.length && !segs.some((s) => t >= s.start - 0.3 && t < s.end)) {
        const next = segs.find((s) => s.start > t);
        if (next) video.currentTime = next.start; else video.pause();
      }
    }
    if (!video.paused) draw();
  }
  requestAnimationFrame(tick);
}
requestAnimationFrame(tick);

const isPhone = matchMedia('(pointer: coarse)').matches;
const outputName = () => state.movie.file.name.replace(/\.[^.]+$/, '') + '_편집본.mp4';

// 휴대폰의 공유 창 (아이폰은 여기서 "비디오 저장"을 누르면 사진첩에 들어감)
async function share() {
  const msg = $('saveMsg');
  try {
    const { blob } = MP4.cut(state.movie, merged());
    await navigator.share({ files: [new File([blob], outputName(), { type: 'video/mp4' })] });
    msg.textContent = '';
  } catch (e) {
    if (e.name !== 'AbortError') { console.error(e); msg.textContent = '공유할 수 없습니다. "편집본 저장"을 눌러 주세요.'; }
  }
}

async function save() {
  const name = outputName();
  const msg = $('saveMsg');
  $('save').disabled = true;
  try {
    let handle = null;
    if (window.showSaveFilePicker && !isPhone) {
      handle = await showSaveFilePicker({ suggestedName: name, types: [{ description: 'MP4 영상', accept: { 'video/mp4': ['.mp4'] } }] });
      // 원본 위에 덮어쓰면 원본이 사라지므로 막음
      const target = await handle.getFile();
      const src = state.movie.file;
      if (target.name === src.name && target.size === src.size && target.lastModified === src.lastModified) {
        throw new Error('원본 파일에는 저장할 수 없습니다. 다른 이름을 골라 주세요.');
      }
    }
    msg.textContent = '저장 중… 창을 닫지 마세요.';
    const { blob, duration } = MP4.cut(state.movie, merged());
    if (handle) await blob.stream().pipeTo(await handle.createWritable());
    else {
      const a = Object.assign(document.createElement('a'), { href: URL.createObjectURL(blob), download: name });
      a.click();
      setTimeout(() => URL.revokeObjectURL(a.href), 600000);
    }
    msg.textContent = `완료! 편집본 길이 ${fmt(duration)}` + (handle ? '' : ' (다운로드 폴더 확인)');
  } catch (e) {
    if (e.name === 'AbortError') msg.textContent = '';
    else { console.error(e); msg.textContent = '저장 실패: ' + e.message; }
  } finally {
    $('save').disabled = !active().length;
  }
}

$('file').onchange = (e) => { if (e.target.files[0]) load(e.target.files[0]); e.target.value = ''; };
addEventListener('dragover', (e) => { e.preventDefault(); $('drop').classList.add('over'); });
addEventListener('dragleave', (e) => { if (!e.relatedTarget) $('drop').classList.remove('over'); });
addEventListener('drop', (e) => {
  e.preventDefault();
  $('drop').classList.remove('over');
  if (e.dataTransfer.files[0]) load(e.dataTransfer.files[0]);
});
for (const id of ['sens', 'gap', 'pre', 'post', 'minHits']) $(id).oninput = update;
$('save').onclick = save;
$('share').onclick = share;
$('share').hidden = !(isPhone && navigator.canShare?.({ files: [new File([''], 'a.mp4', { type: 'video/mp4' })] }));
// 인터넷 주소로 열었을 때만: 한 번 연 뒤에는 인터넷 없이도 실행
if ('serviceWorker' in navigator && location.protocol !== 'file:') navigator.serviceWorker.register('sw.js');
$('timeline').onclick = (e) => {
  const r = e.currentTarget.getBoundingClientRect();
  video.currentTime = (e.clientX - r.left) / r.width * state.movie.duration;
};
video.addEventListener('seeked', draw);
addEventListener('resize', draw);
$('markStart').onclick = () => { setMark(video.currentTime); video.play(); };
$('markEnd').onclick = endMark;
video.addEventListener('ended', endMark);
$('back').onclick = () => { video.currentTime -= 5; };
$('forward').onclick = () => { video.currentTime += 5; };
$('speed').onclick = () => {
  const rate = { 1: 1.5, 1.5: 2, 2: 1 }[video.playbackRate] || 1;
  video.playbackRate = video.defaultPlaybackRate = rate;
  $('speed').textContent = `재생 속도 ${rate}배`;
};
$('modeManual').onclick = () => setMode('manual');
$('courtStart').onclick = startCourt;
$('courtCanvas').onclick = pickCourt;
$('modeServe').onclick = () => setMode('serve');
$('modeAuto').onclick = () => setMode('video');
$('modeSound').onclick = () => setMode('sound');
update();
