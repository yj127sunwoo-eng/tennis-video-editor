'use strict';
const $ = (id) => document.getElementById(id);
const video = $('video');
const state = { movie: null, db: null, hits: [], segments: [], splits: [], skippedSplits: [], markFrom: null, url: null, busy: false, auto: null, motion: null, pose: null, court: null };
const analyzed = () => !!state.motion;

// 코트 네 모서리를 눌러 베이스라인 위치를 알려줌 (영상별로 저장)
const COURT_STEPS = ['가까운 쪽 베이스라인의 왼쪽 끝', '가까운 쪽 베이스라인의 오른쪽 끝', '먼 쪽 베이스라인의 왼쪽 끝', '먼 쪽 베이스라인의 오른쪽 끝'];
const courtKey = () => `court:${state.movie.file.name}:${state.movie.file.size}`;
let picking = null;

function courtHelp() {
  $('courtHelp').textContent = picking ? `${picking.length + 1}/4 화면에서 ${COURT_STEPS[picking.length]}을 누르세요.`
    : state.court ? '코트 위치가 설정됐습니다. 위치가 맞지 않으면 다시 표시할 수 있어요.'
    : '코트 위치를 직접 보정하려면 선이 잘 보이는 장면에서 시작하세요.';
}

function drawCourt() {
  const c = $('courtCanvas'), g = c.getContext('2d');
  c.width = video.videoWidth; c.height = video.videoHeight;
  g.drawImage(video, 0, 0);
  const r = Math.max(5, c.width / 100);
  g.fillStyle = g.strokeStyle = '#e8896b'; g.lineWidth = r / 2;
  picking.forEach(([x, y], i) => {
    g.beginPath(); g.arc(x * c.width, y * c.height, r, 0, 7); g.fill();
    if (i % 2) { g.beginPath(); g.moveTo(picking[i - 1][0] * c.width, picking[i - 1][1] * c.height); g.lineTo(x * c.width, y * c.height); g.stroke(); }
  });
}

function startCourt() {
  if (state.busy || video.readyState < 2) return;
  video.pause();
  picking = [];
  $('courtCanvas').hidden = false;
  drawCourt();
  courtHelp();
}

function pickCourt(e) {
  if (!picking || state.busy) return;
  const r = e.currentTarget.getBoundingClientRect();
  picking.push([(e.clientX - r.left) / r.width, (e.clientY - r.top) / r.height]);
  drawCourt();
  if (picking.length === 4) {
    state.court = { points: picking, aspect: video.videoWidth / video.videoHeight };
    localStorage.setItem(courtKey(), JSON.stringify(state.court));
    picking = null;
    $('courtCanvas').hidden = true;
    state.pose = null; // 코트를 다시 표시하면 다시 분석
    state.motion = null;
    status(null);
    refreshControls();
    update();
  }
  courtHelp();
}

// 직접 표시한 구간은 영상별로 저장해 두어, 앱이 꺼져도 이어서 작업할 수 있게 함
const storeKey = () => `marks:${state.movie.file.name}:${state.movie.file.size}`;
const splitKey = () => `splits:${state.movie.file.name}:${state.movie.file.size}`;
function rememberSplits() {
  localStorage.setItem(splitKey(), JSON.stringify({splits:state.splits,skipped:state.skippedSplits}));
}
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

function waitForFrame(video, event) {
  if (video.error || (event === 'loadeddata' && video.readyState >= 2)) return Promise.resolve();
  return new Promise(resolve => {
    const events = [event, 'error'];
    const finish = () => {
      clearTimeout(timeout);
      for (const event of events) video.removeEventListener(event, finish);
      resolve();
    };
    const timeout = setTimeout(finish, 4000);
    for (const event of events) video.addEventListener(event, finish);
  });
}

async function locateCourt(video, duration) {
  await waitForFrame(video, 'loadeddata');
  const initial = Court.detect(video);
  if (initial || video.readyState < 2 || duration < 3) return initial;
  const originalTime = video.currentTime;
  video.pause();
  try {
    // 영상 첫 프레임이 검거나 사람이 코트를 가릴 수 있다.
    for (const time of [3,12,30,60]) {
      if (time >= duration) break;
      const ready = waitForFrame(video,'seeked');
      video.currentTime = time;
      await ready;
      const court = Court.detect(video);
      if (court) return court;
    }
    return null;
  } finally {
    video.currentTime = originalTime;
  }
}

async function load(file) {
  if (state.busy || state.auto === null) return;
  state.busy = true;
  $('editor').hidden = true;
  $('fileName').textContent = '';
  Object.assign(state, { movie: null, db: null, motion: null, pose: null, court: null, hits: [], segments: [], splits: [], skippedSplits: [] });
  setMark(null);
  refreshControls();
  $('saveMsg').textContent = '';
  try {
    status('영상 정보를 읽는 중…', 0);
    state.movie = await MP4.parse(file);
    if (state.url) URL.revokeObjectURL(state.url);
    video.src = state.url = URL.createObjectURL(file);
    video.load();
    video.playbackRate = video.defaultPlaybackRate;
    state.segments = JSON.parse(localStorage.getItem(storeKey()) || '[]');
    const splitState = JSON.parse(localStorage.getItem(splitKey()) || '{}');
    state.splits = splitState.splits || [];
    state.skippedSplits = splitState.skipped || [];
    state.court = JSON.parse(localStorage.getItem(courtKey()) || 'null');
    picking = null;
    $('courtCanvas').hidden = true;
    courtHelp();
    $('editor').hidden = false;
    $('fileName').textContent = file.name;
    status(null);
    update();
  } catch (e) {
    console.error(e);
    state.movie = null;
    $('editor').hidden = true;
    status(e.message, null, true);
  } finally {
    state.busy = false;
    refreshControls();
  }
}

// 분석은 자동 편집에서만 (긴 영상은 시간이 걸림)
async function analyze() {
  if (state.busy || !state.auto || !state.movie || analyzed()) return;
  state.busy = true;
  refreshControls();
  // 분석 중에 휴대폰 화면이 꺼지면 작업이 멈출 수 있어 켜 둠
  const lock = await navigator.wakeLock?.request('screen').catch(() => null);
  try {
    if (!Motion.supported()) throw new Error('이 브라우저는 화면 분석을 지원하지 않습니다.');
    status('코트 위치 확인 중…', 0);
    if (!state.court) {
      state.court = await locateCourt(video,state.movie.duration);
      courtHelp();
    }
    if (state.movie.audio && !state.db) {
      try {
        state.db = await Detect.envelope(state.movie, p =>
          status(`소리 분석 중… ${Math.round(p*100)}%`, p*0.1));
      } catch (error) {
        console.warn('소리 분석을 건너뜁니다.', error);
      }
    }
    const scan = $('scan');
    let started = performance.now();
    let shown = -1;
    const progress = p => {
      const percent = Math.min(99, Math.floor(10 + p*90));
      if (percent === shown) return;
      shown = percent;
      const remaining = Math.max(10, Math.ceil((performance.now()-started)/10000*(1-p)/p)*10);
      const minutes = Math.floor(remaining/60);
      const seconds = remaining%60;
      const time = minutes > 0 ? `${minutes}분${seconds ? ` ${seconds}초` : ''}` : `${seconds}초`;
      const estimate = p >= 0.06 ? ` · 약 ${time} 남음` : ' · 남은 시간 계산 중';
      status(`경기 장면 찾는 중… ${percent}%${estimate}`, percent/100);
    };
    status('경기 장면 찾는 중… 화면을 켜 두세요.', 0.1);
    if (state.court) {
      try {
        state.pose = await Serve.capture(scan, state.url, state.movie.duration, progress, state.court);
        state.motion = state.pose.motion;
      } catch (error) {
        console.warn('자세 분석을 건너뜁니다.', error);
        started = performance.now();
        shown = -1;
      }
    }
    if (!state.motion) state.motion = await Motion.capture(scan, state.url, state.movie.duration, progress);
    status('분석이 끝났어요. 남길 장면을 확인해 주세요.');
    update();
  } catch (e) {
    console.error(e);
    status(e.message + ' 수동 편집을 이용할 수 있어요.', null, true);
  } finally {
    state.busy = false;
    refreshControls();
    lock?.release().catch(() => {});
  }
}

function refreshControls() {
  $('fileActions').hidden = state.auto === null;
  $('chooseVideo').disabled = state.busy;
  $('modeServe').disabled = $('modeManual').disabled = state.busy;
  $('modeServe').className = state.auto === true ? 'on' : '';
  $('modeManual').className = state.auto === false ? 'on' : '';
  $('modeServe').setAttribute('aria-pressed', String(state.auto === true));
  $('modeManual').setAttribute('aria-pressed', String(state.auto === false));
  $('editAction').hidden = !state.auto || !state.movie || analyzed();
  $('edit').disabled = state.busy;
  $('edit').textContent = state.busy ? '편집 중…' : '편집하기';
  $('courtStart').disabled = state.busy;
  $('autoSettings').hidden = !state.auto;
  $('segmentCard').hidden = state.auto !== true;
  $('marks').hidden = state.auto !== false;
  $('skipRow').hidden = !state.auto || !analyzed();
}

function setMode(mode) {
  if (state.busy) return;
  const automatic = mode === 'auto';
  if (state.auto !== automatic) setMark(null);
  state.auto = automatic;
  $('skip').checked = automatic;
  refreshControls();
  status(null);
  update();
}

function chooseMode(mode) {
  setMode(mode);
  if (!state.busy && !state.movie) $('file').click();
}

function setMark(time) {
  state.markFrom = time;
  $('markStart').disabled = time != null;
  $('markEnd').disabled = time == null;
}

function endMark() {
  if (state.auto || state.markFrom == null || !state.movie || video.currentTime < state.markFrom) return;
  const start = state.markFrom;
  const end = Math.min(state.movie.duration, video.currentTime);
  setMark(null);
  if (end > start) {
    state.segments.push({ start, end, on: true, manual: true });
    state.segments.sort((a, b) => a.start - b.start);
    remember();
  }
  render();
}

function settings() {
  return { ...Serve.autoDefaults, maxGap: +$('gap').value, pre: +$('pre').value, post: +$('post').value };
}

// 설정이 바뀌면 자동 구간만 다시 만들고, 직접 손댄 구간은 유지
function update() {
  const o = settings();
  $('vGap').textContent = o.maxGap + '초';
  $('vPre').textContent = o.pre + '초';
  $('vPost').textContent = o.post + '초';
  if (!state.movie) return;
  state.hits = state.auto && state.pose ? Serve.findServes(state.pose.lifts, o.sens, state.court) : [];
  const manual = state.segments.filter((s) => s.manual);
  let found = [];
  if (state.auto && analyzed()) {
    const data = state.pose || { motion: state.motion };
    found = Serve.editRallies(data, state.hits, state.db, state.movie.duration, {...o, court:state.pose ? state.court : null});
    if (!found.length) found = Motion.segments(state.motion, state.movie.duration, o);
  }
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
    : state.auto ? (analyzed() ? '경기 장면을 찾지 못했어요. 수동 편집에서 남길 장면을 고를 수 있어요.' : '편집하기를 누르면 분석을 시작합니다.') : '영상에서 “서브 시작”과 “랠리 끝”을 눌러 남길 장면을 고르세요.';
  $('save').disabled = $('share').disabled = !active().length;
  $('save').textContent = active().length ? '편집본 다운로드' : '다운로드할 구간이 아직 없습니다';
  renderSplits();
  draw();
}

function merged() {
  const out = [];
  for (const s of active().sort((a,b)=>a.start-b.start)) {
    const p = out[out.length - 1];
    if (p && s.start <= p.end) p.end = Math.max(p.end, s.end);
    else out.push({ start: s.start, end: s.end });
  }
  return out;
}

function updateSplit(time, action) {
  if (!state.movie || state.busy || !Number.isFinite(time) || time<=0 || time>=state.movie.duration) return;
  if (action==='add' && !state.splits.some(t=>Math.abs(time-t)<1)) {
    state.splits.push(time);
    state.splits.sort((a,b)=>a-b);
  }
  if (action==='remove') state.splits=state.splits.filter(t=>t!==time);
  if (action==='skip') state.skippedSplits.push(time);
  rememberSplits();
  renderSplits();
}

function renderSplits() {
  const ranges = merged(), list = $('splitList');
  $('splitReview').hidden = !ranges.length;
  list.textContent = '';
  const row = (text, buttons) => {
    const element = document.createElement('div');
    element.className = 'row';
    const label = document.createElement('span');
    label.textContent = text;
    element.append(label);
    for (const [title,action] of buttons) {
      const button = document.createElement('button');
      button.textContent = title;
      button.onclick = action;
      element.append(button);
    }
    list.append(element);
  };
  const seek = time => () => { video.pause(); video.currentTime=time; };
  for (const time of state.splits) row(`${fmt(time)}에서 나눔`,[
    ['영상 보기',seek(time)],['나누기 취소',()=>updateSplit(time,'remove')]
  ]);
  if (!state.auto || !analyzed()) return;
  for (let i=1; i<ranges.length; i++) {
    const before=ranges[i-1], after=ranges[i];
    if (after.start-before.end<35 || before.end<12 || state.movie.duration-after.start<12) continue;
    const time=after.start;
    if (state.splits.some(t=>t>=before.end-1 && t<=after.start+1) ||
        state.skippedSplits.some(t=>Math.abs(t-time)<4)) continue;
    row(`${fmt(time)}부터 새 세트나 경기인가요?`,[
      ['영상 보기',seek(time)],['여기서 나누기',()=>updateSplit(time,'add')],['이어서 저장',()=>updateSplit(time,'skip')]
    ]);
  }
}

function outputGroups() {
  const ranges=merged(), groups=[];
  const edges=[0,...state.splits,state.movie.duration];
  for (let i=1; i<edges.length; i++) {
    const parts=ranges.map(r=>({start:Math.max(r.start,edges[i-1]),end:Math.min(r.end,edges[i])}))
      .filter(r=>r.end-r.start>=0.05);
    if (parts.length) groups.push(parts);
  }
  return groups;
}

function draw() {
  const c = $('timeline');
  if (!state.movie || !c.clientWidth) return;
  c.width = c.clientWidth; c.height = c.clientHeight;
  const g = c.getContext('2d'), w = c.width, h = c.height, dur = state.movie.duration;
  g.fillStyle = 'rgba(200,207,138,.3)';
  for (const s of active()) g.fillRect(s.start / dur * w, 0, Math.max(1, (s.end - s.start) / dur * w), h);
  if (state.auto && state.motion) {
    g.fillStyle = '#5c8270';
    const top = state.motion.reduce((a, b) => Math.max(a, b), 0.001);
    for (let x = 0; x < w; x++) {
      const bar = state.motion[Math.floor(x / w * state.motion.length)] / top * h;
      g.fillRect(x, h - bar, 1, bar);
    }
  } else if (state.db) {
    g.fillStyle = '#5c8270';
    for (let x = 0; x < w; x++) {
      let peak = -70;
      const to = Math.floor((x + 1) / w * state.db.length);
      for (let i = Math.floor(x / w * state.db.length); i < to; i++) peak = Math.max(peak, state.db[i]);
      const bar = Math.max(0, (peak + 70) / 70) * h;
      g.fillRect(x, h - bar, 1, bar);
    }
  }
  g.fillStyle = '#d4906a';
  for (const t of state.hits) g.fillRect(t / dur * w, 0, 1, 7);
  g.fillStyle = '#efeadf';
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
const outputName = (index,total) => state.movie.file.name.replace(/\.[^.]+$/, '') +
  (total>1 ? `_편집본_${index+1}.mp4` : '_편집본.mp4');

// 휴대폰의 공유 창 (아이폰은 여기서 "비디오 저장"을 누르면 사진첩에 들어감)
async function share() {
  const msg = $('saveMsg');
  try {
    const groups=outputGroups();
    const files=groups.map((parts,i)=>{
      const {blob}=MP4.cut(state.movie,parts,{marked:true});
      return new File([blob],outputName(i,groups.length),{type:'video/mp4'});
    });
    await navigator.share({ files });
    msg.textContent = '';
  } catch (e) {
    if (e.name !== 'AbortError') { console.error(e); msg.textContent = '공유할 수 없습니다. "편집본 다운로드"를 눌러 주세요.'; }
  }
}

let downloadUrls = [];
// 누르면 바로 브라우저의 다운로드 폴더에 저장 (원본은 그대로)
function save() {
  const msg = $('saveMsg');
  try {
    if (state.auto && state.busy) return;
    for (const url of downloadUrls) URL.revokeObjectURL(url);
    downloadUrls=[];
    const groups=outputGroups();
    msg.textContent=groups.length>1 ? '저장할 파일을 누르세요.' : '';
    for (const [i,parts] of groups.entries()) {
      const name=outputName(i,groups.length), {blob,duration}=MP4.cut(state.movie,parts,{marked:true});
      const href=URL.createObjectURL(blob);
      downloadUrls.push(href);
      const link=Object.assign(document.createElement('a'),{href,download:name,textContent:`${name} (${fmt(duration)})`});
      if (groups.length===1) link.click();
      const line=document.createElement('div');
      line.append(link);
      msg.append(line);
    }
  } catch (e) {
    console.error(e);
    msg.textContent = '다운로드 실패: ' + e.message;
  }
}

$('chooseVideo').onclick = () => $('file').click();
$('edit').onclick = analyze;
$('file').onchange = (e) => { if (e.target.files[0]) load(e.target.files[0]); e.target.value = ''; };
addEventListener('dragover', (e) => {
  e.preventDefault();
  if (state.auto !== null && !state.busy) $('drop').classList.add('over');
});
addEventListener('dragleave', (e) => { if (!e.relatedTarget) $('drop').classList.remove('over'); });
addEventListener('drop', (e) => {
  e.preventDefault();
  $('drop').classList.remove('over');
  if (e.dataTransfer.files[0]) load(e.dataTransfer.files[0]);
});
for (const id of ['gap', 'pre', 'post']) $(id).oninput = update;
$('save').onclick = save;
$('share').onclick = share;
$('addSplit').onclick = () => updateSplit(video.currentTime,'add');
$('share').hidden = !(isPhone && navigator.canShare?.({ files: [new File([''], 'a.mp4', { type: 'video/mp4' })] }));
// 인터넷 주소로 열었을 때만: 한 번 연 뒤에는 인터넷 없이도 실행
if ('serviceWorker' in navigator && location.protocol !== 'file:') navigator.serviceWorker.register('sw.js');
$('timeline').onclick = (e) => {
  const r = e.currentTarget.getBoundingClientRect();
  video.currentTime = (e.clientX - r.left) / r.width * state.movie.duration;
};
video.addEventListener('seeked', draw);
addEventListener('resize', draw);
$('markStart').onclick = () => {
  if (state.auto !== false || !state.movie || video.readyState < 2) return;
  setMark(video.currentTime);
  video.play().catch(() => {});
};
$('markEnd').onclick = endMark;
video.addEventListener('ended', endMark);
$('speed').onchange = (e) => {
  video.playbackRate = video.defaultPlaybackRate = Number(e.target.value);
};
$('modeManual').onclick = () => chooseMode('manual');
$('courtStart').onclick = startCourt;
$('courtCanvas').onclick = pickCourt;
$('modeServe').onclick = () => chooseMode('auto');
refreshControls();
update();


