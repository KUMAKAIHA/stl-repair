/**
 * STL / OBJ 修复 —— 前端（双模式：本地计算 / 服务器高精度）
 *
 * 本地模式：meshcore.js + meshparse.js + repair-worker.js，全部在浏览器 Worker 里跑
 * 服务器模式：调 /api/*，服务端用 MeshLab + MeshFix
 */
import * as THREE from 'three';
import { OrbitControls } from 'three/addons/controls/OrbitControls.js';

const $ = (s) => document.querySelector(s);
const $$ = (s) => Array.from(document.querySelectorAll(s));

const state = {
  mode: 'local',          // 'local' | 'server'
  fileName: '',
  fileSize: '',
  beforeDiag: null,
  afterDiag: null,
  before: null,           // { pos, nFaces }
  after: null,
  showAfter: false,
  wireframe: false,
  worker: null,
  jobId: null,
  busy: false,
};

/* ================= 3D 场景 ================= */
const canvas = $('#view');
const renderer = new THREE.WebGLRenderer({ canvas, antialias: true });
renderer.setPixelRatio(Math.min(devicePixelRatio, 2));
renderer.setClearColor(0x0f1420, 1);
const scene = new THREE.Scene();
const camera = new THREE.PerspectiveCamera(45, 1, 0.001, 1e6);
scene.add(new THREE.HemisphereLight(0xffffff, 0x334155, 2.1));
const key = new THREE.DirectionalLight(0xffffff, 2.4); key.position.set(1, 1.4, 1); scene.add(key);
const rim = new THREE.DirectionalLight(0x7dd3fc, 1.1); rim.position.set(-1.2, -.6, -.8); scene.add(rim);
const group = new THREE.Group(); scene.add(group);
const controls = new OrbitControls(camera, canvas);
controls.enableDamping = true;
controls.dampingFactor = .08;

const material = new THREE.MeshStandardMaterial({
  color: 0x8fb4d8, metalness: .16, roughness: .48, side: THREE.DoubleSide,
  polygonOffset: true, polygonOffsetFactor: 1, polygonOffsetUnits: 1,
});

function resize() {
  const w = $('#canvasWrap').clientWidth, h = $('#canvasWrap').clientHeight;
  if (!w || !h) return;
  renderer.setSize(w, h, false);
  camera.aspect = w / h; camera.updateProjectionMatrix();
}
new ResizeObserver(resize).observe($('#canvasWrap'));
resize();
(function animate() { requestAnimationFrame(animate); controls.update(); renderer.render(scene, camera); })();

function clearGroup() {
  while (group.children.length) {
    const o = group.children.pop();
    o.geometry?.dispose();
    if (o.material && o.material !== material) o.material.dispose();
  }
}

/** 显示一组三角形（扁平 position 数组）+ 可选孔洞边界线 */
function showTriangles(pos, boundaryPos) {
  clearGroup();
  const geom = new THREE.BufferGeometry();
  geom.setAttribute('position', new THREE.BufferAttribute(pos, 3));
  geom.computeVertexNormals();
  geom.computeBoundingBox();
  const c = new THREE.Vector3();
  geom.boundingBox.getCenter(c);
  geom.translate(-c.x, -c.y, -c.z);

  const mesh = new THREE.Mesh(geom, material.clone());
  mesh.material.wireframe = state.wireframe;
  group.add(mesh);

  if (boundaryPos && boundaryPos.length) {
    const bg = new THREE.BufferGeometry();
    const b = new Float32Array(boundaryPos.length);
    for (let i = 0; i < boundaryPos.length; i += 3) {
      b[i] = boundaryPos[i] - c.x;
      b[i + 1] = boundaryPos[i + 1] - c.y;
      b[i + 2] = boundaryPos[i + 2] - c.z;
    }
    bg.setAttribute('position', new THREE.BufferAttribute(b, 3));
    group.add(new THREE.LineSegments(bg, new THREE.LineBasicMaterial({
      color: 0xf87171, transparent: true, opacity: .95,
    })));
  }

  const size = new THREE.Vector3();
  geom.boundingBox.getSize(size);
  const maxDim = Math.max(size.x, size.y, size.z) || 1;
  const dist = (maxDim / (2 * Math.tan(camera.fov * Math.PI / 360))) * 1.25;
  camera.position.set(dist * .72, dist * .5, dist * .78);
  camera.near = Math.max(dist / 2000, 1e-4);
  camera.far = dist * 30;
  camera.updateProjectionMatrix();
  controls.target.set(0, 0, 0);
  controls.update();
}

/* ================= 工具 ================= */
const fmtBytes = (n) => n < 1024 ? n + ' B' : n < 1048576 ? (n / 1024).toFixed(1) + ' KB' : (n / 1048576).toFixed(2) + ' MB';
const volStr = (v) => {
  if (!v) return '0';
  const c = v / 1000;
  return c >= 1 ? c.toFixed(2) : (c >= 1e-4 ? c.toFixed(4) : c.toExponential(2));
};

function statRows(d) {
  if (!d) return '';
  const yes = (b) => b ? '<span class="ok">是</span>' : '<span class="no">否</span>';
  return `
    <div><span>三角面</span><b>${d.faces.toLocaleString()}</b></div>
    <div><span>顶点</span><b>${d.vertices.toLocaleString()}</b></div>
    <div><span>水密封闭</span><b>${yes(d.watertight)}</b></div>
    <div><span>孔洞</span><b class="${d.holes ? 'no' : ''}">${d.holes}</b></div>
    <div><span>非流形边</span><b class="${d.nonmanifold_edges ? 'no' : ''}">${d.nonmanifold_edges}</b></div>
    <div><span>法向一致</span><b>${yes(d.winding_consistent !== false)}</b></div>
    <div><span>壳体</span><b class="${d.bodies > 1 ? 'warnnum' : ''}">${d.bodies}</b></div>
    <div><span>尺寸</span><b>${(d.bbox || []).map(x => Math.round(x * 100) / 100).join(' × ')}</b></div>
    <div><span>体积 cm³</span><b>${volStr(d.volume)}</b></div>`;
}

function defects(d, extra) {
  const out = [];
  if (!d.watertight) {
    if (d.boundary_edges > 0) {
      let s = `网格不封闭：${d.holes} 处孔洞（${d.boundary_edges} 条边界边）`;
      if (extra && extra.branched > 0) s += `；含 ${extra.branched} 个分叉顶点`;
      out.push(s);
    } else out.push('网格不封闭（存在开放边界或裂缝）');
  }
  if (d.nonmanifold_edges > 0) out.push(`非流形边 ${d.nonmanifold_edges} 条`);
  if (d.degenerate_faces > 0) out.push(`退化面 ${d.degenerate_faces} 个（面积≈0）`);
  if (d.bodies > 1) out.push(`包含 ${d.bodies} 个独立壳体`);
  if (d.volume < 0) out.push('体积为负（整体法向朝内）');
  if (!out.length) out.push('未发现明显缺陷，网格健康');
  return out;
}

function setProgress(pct, text) {
  $('#progress').classList.remove('hidden');
  $('#progress .bar i').style.width = pct + '%';
  $('#progressText').textContent = text;
}
const hideProgress = () => $('#progress').classList.add('hidden');

/* ================= 模式切换 ================= */
function applyMode(mode) {
  state.mode = mode;
  $$('#modeSwitch button').forEach(b => b.classList.toggle('active', b.dataset.mode === mode));
  $$('.server-only').forEach(el => el.classList.toggle('hidden', mode !== 'server'));
  const isLocal = mode === 'local';
  $('#heroBadge').textContent = isLocal ? '本机计算 · 文件不外传' : '服务器计算 · 高精度';
  $('#heroBadge').className = 'badge' + (isLocal ? '' : ' server');
  $('#modeHint').textContent = isLocal
    ? '当前：本地模式 —— 在你的浏览器里算，模型不会上传。'
    : '当前：服务器模式 —— 上传到服务器，用 MeshLab + MeshFix 高精度修复。';
  $('#modeHint').className = 'mode-hint' + (isLocal ? '' : ' server');
  // 服务器模式的大文件提示
  if (!isLocal) {
    $('#dzSub').innerHTML = '支持二进制 / ASCII STL、OBJ（含四边形与多对象），单文件最大 <span id="maxMb">1 GB</span>';
  } else {
    $('#dzSub').innerHTML = '支持二进制 / ASCII STL、OBJ（含四边形与多对象），建议 ≤ 300 MB（受浏览器内存限制）';
  }
  window.localStorage?.setItem('stlrepair-mode', mode);
}

/* ================= 本地模式：Worker ================= */
function ensureWorker() {
  if (state.worker) return state.worker;
  const w = new Worker('/static/repair-worker.js', { type: 'module' });
  w.onmessage = onWorkerMessage;
  w.onerror = (e) => {
    console.error('worker error', e);
    setProgress(0, '本地计算出错：' + (e.message || '未知错误'));
    state.busy = false;
    $('#btnRepair').disabled = false;
    $('#btnRepair').textContent = '开始修复';
  };
  state.worker = w;
  return w;
}

function onWorkerMessage(e) {
  const m = e.data;
  if (m.type === 'progress') {
    setProgress(m.pct, m.detail || '计算中…');
  } else if (m.type === 'parsed') {
    state.beforeDiag = m.diag;
    $('#statsBefore').innerHTML = statRows(m.diag);
    $('#defects').innerHTML = defects(m.diag, m.boundary).map(t => `<li>${t}</li>`).join('');
    $('#fileName').textContent = state.fileName;
  } else if (m.type === 'preview') {
    if (m.which === 'before') {
      state.before = { pos: m.pos, nFaces: m.nFaces };
      $('#workspace').classList.remove('hidden');
      showTriangles(m.pos);
      hideProgress();
      const note = m.simplified
        ? `（预览降采样 ${m.nFaces.toLocaleString()} / ${m.fullFaces.toLocaleString()} 面）`
        : '';
      $('#fileMeta').textContent = `${state.fileSize} · ${state.beforeDiag.faces.toLocaleString()} 面 ${note}`;
      $('#workspace').scrollIntoView({ behavior: 'smooth', block: 'start' });
    } else {
      state.after = { pos: m.pos, nFaces: m.nFaces };
      state.showAfter = true;
      showTriangles(m.pos);
      state.busy = false;
      $('#btnRepair').disabled = false;
      $('#btnRepair').textContent = '开始修复';
    }
  } else if (m.type === 'repaired') {
    renderResult(m.diag, m.logs);
    state.after = { pos: m.preview.pos, nFaces: m.preview.nFaces };
    state.showAfter = true;
    showTriangles(m.preview.pos);

    const stl = new Blob([m.stl], { type: 'model/stl' });
    const base = state.fileName.replace(/\.(stl|obj)$/i, '');
    $('#dlStl').href = URL.createObjectURL(stl);
    $('#dlStl').download = base + '_repaired.stl';
    $('#dlObj').onclick = (ev) => {
      ev.preventDefault();
      ensureWorker().postMessage({ type: 'exportObj' });
    };
    state.busy = false;
    $('#btnRepair').disabled = false;
    $('#btnRepair').textContent = '开始修复';
    setProgress(100, `完成 · ${m.diag.faces.toLocaleString()} 面`);
    setTimeout(hideProgress, 700);
  } else if (m.type === 'objBlob') {
    const base = state.fileName.replace(/\.(stl|obj)$/i, '');
    const a = document.createElement('a');
    a.href = URL.createObjectURL(m.blob);
    a.download = base + '_repaired.obj';
    a.click();
  } else if (m.type === 'error') {
    hideProgress();
    alert('本地计算失败：' + m.message);
    state.busy = false;
    $('#btnRepair').disabled = false;
    $('#btnRepair').textContent = '开始修复';
  }
}

/* ================= 结果渲染 ================= */
function renderResult(d, logs) {
  state.afterDiag = d;
  $('#statsAfter').innerHTML = statRows(d);
  const residual = defects(d).filter(t => !/未发现明显缺陷/.test(t) && !/独立壳体/.test(t));
  $('#defectsAfter').innerHTML = defects(d).map(t => `<li>${t}</li>`).join('');
  $('#resultCard').classList.remove('hidden');

  const b = state.beforeDiag, a = d;
  const banner = $('#resultBanner');
  const bodies = a.bodies > 1 ? ` · 多零件：${a.bodies} 个壳体` : '';
  const alreadyClean = b && b.watertight && b.winding_consistent !== false &&
    b.boundary_edges === 0 && b.nonmanifold_edges === 0;
  const fixedSomething = b && (
    (b.boundary_edges > a.boundary_edges) ||
    (b.nonmanifold_edges > a.nonmanifold_edges) ||
    (!b.watertight && a.watertight));

  if (a.watertight && residual.length === 0) {
    banner.className = 'result-banner';
    const holesFixed = b ? Math.max(0, (b.holes || 0) - (a.holes || 0)) : 0;
    banner.innerHTML = fixedSomething
      ? `✅ 修复完成 · 补上 <b>${holesFixed}</b> 处孔洞 · ${b.faces.toLocaleString()} → <b>${a.faces.toLocaleString()}</b> 面 · 水密=是${bodies}`
      : `✅ 网格健康（水密、法向一致、0 孔洞）· 已做标准清理 · ${a.faces.toLocaleString()} 面${bodies}`;
  } else if (a.watertight) {
    banner.className = 'result-banner';
    banner.innerHTML = `✅ 已修复为水密网格 · ${a.faces.toLocaleString()} 面 · 仍保留：${residual.join('；')}${bodies}`;
  } else {
    banner.className = 'result-banner warn';
    banner.innerHTML = `⚠️ 部分修复：仍有 ${a.boundary_edges} 条边界边、${a.nonmanifold_edges} 条非流形边` +
      (state.mode === 'local' ? ' · 撕裂型网格建议切到服务器模式（含 MeshFix 兜底）' : '');
  }
  banner.classList.remove('hidden');
  $('#logBox').textContent = (logs || []).join('\n');
}

/* ================= 文件处理 ================= */
async function handleFile(file) {
  if (!file || state.busy) return;
  if (!/\.(stl|obj)$/i.test(file.name)) { alert('只支持 .stl / .obj'); return; }

  state.fileName = file.name;
  state.fileSize = fmtBytes(file.size);
  state.before = state.after = state.beforeDiag = state.afterDiag = null;
  state.jobId = null;
  $('#workspace').classList.add('hidden');
  $('#resultCard').classList.add('hidden');
  $('#resultBanner').classList.add('hidden');
  $('#fileName').textContent = file.name;
  $('#fileMeta').textContent = fmtBytes(file.size);
  setProgress(4, '读取文件…');

  if (state.mode === 'server') {
    await handleServerUpload(file);
  } else {
    await handleLocalUpload(file);
  }
}

async function handleLocalUpload(file) {
  const buf = await file.arrayBuffer();
  setProgress(10, '本地解析中（在浏览器 Worker 里跑，页面不会卡）…');
  ensureWorker().postMessage({ type: 'parse', name: file.name, buffer: buf }, [buf]);
}

async function handleServerUpload(file) {
  setProgress(10, '上传到服务器…');
  const fd = new FormData();
  fd.append('file', file);
  let meta;
  try {
    const res = await fetch('/api/upload', { method: 'POST', body: fd });
    if (!res.ok) throw new Error((await res.json().catch(() => ({}))).detail || res.statusText);
    meta = await res.json();
  } catch (e) {
    hideProgress();
    alert('上传失败：' + e.message);
    return;
  }
  state.jobId = meta.id;
  state.beforeDiag = meta.before;
  $('#statsBefore').innerHTML = statRows(meta.before);
  $('#defects').innerHTML = defects(meta.before).map(t => `<li>${t}</li>`).join('');
  $('#workspace').classList.remove('hidden');
  $('#fileMeta').textContent = `${fmtBytes(meta.size)} · ${meta.format} · ${meta.before.faces.toLocaleString()} 面`;

  setProgress(60, '加载预览…');
  try {
    const res = await fetch(`/api/geometry/${meta.id}?which=before`);
    if (!res.ok) throw new Error('geometry ' + res.status);
    const buf = await res.arrayBuffer();
    const { pos } = decodeGeometry(buf);
    state.before = { pos, nFaces: pos.length / 9 };
    showTriangles(pos, decodeBoundary(buf));
  } catch (e) {
    console.warn('preview failed', e);
  }
  hideProgress();
  $('#workspace').scrollIntoView({ behavior: 'smooth', block: 'start' });
}

/** 解码服务端二进制几何：magic(4) nFaces(u32) nLines(u32) + positions + lines */
function decodeGeometry(buf) {
  const dv = new DataView(buf);
  const magic = String.fromCharCode(...new Uint8Array(buf, 0, 4));
  if (magic !== 'MGR1') throw new Error('bad geometry payload');
  const nFaces = dv.getUint32(4, true);
  const nLines = dv.getUint32(8, true);
  const pos = new Float32Array(buf, 12, nFaces * 9);
  const lineOff = 12 + nFaces * 9 * 4;
  const lines = nLines ? new Float32Array(buf, lineOff, nLines * 6) : null;
  return { pos, lines, nFaces, nLines };
}
function decodeBoundary(buf) {
  try {
    const d = decodeGeometry(buf);
    return d.lines ? d.lines : null;
  } catch { return null; }
}

/* ================= 修复 ================= */
async function runRepair() {
  if (state.busy) return;
  if (!state.before) { alert('请先选择模型'); return; }
  state.busy = true;
  const btn = $('#btnRepair');
  btn.disabled = true;
  btn.textContent = '修复中…';

  if (state.mode === 'server') {
    await runServerRepair();
  } else {
    btn.textContent = '本地计算中…';
    ensureWorker().postMessage({
      type: 'repair',
      options: {
        weld: true,
        dedup: $('#oClean').checked,
        fill: $('#oFill').checked,
        normals: $('#oNormals').checked,
        bodies: $('#oBodies').checked,
        largest: $('#oLargest').checked,
      },
    });
  }
}

async function runServerRepair() {
  const btn = $('#btnRepair');
  const started = Date.now();
  let pct = 30;
  const timer = setInterval(() => { pct = Math.min(pct + 1.5, 92); }, 900);

  try {
    const opts = {
      fill_holes: $('#oFill').checked,
      fix_normals: $('#oNormals').checked,
      remove_duplicates: $('#oClean').checked,
      remove_degenerate: $('#oClean').checked,
      merge_vertices: $('#oClean').checked,
      remove_small_bodies: $('#oBodies').checked,
      keep_largest_only: $('#oLargest').checked,
      voxel_remesh: $('#oVoxel').checked,
      decimate_to: Number($('#oDecimate').value) || 0,
      smooth_iters: Number($('#oSmooth').value) || 0,
    };
    const fd = new FormData();
    fd.append('options', JSON.stringify(opts));
    const res = await fetch(`/api/repair/${state.jobId}`, { method: 'POST', body: fd });
    if (!res.ok) throw new Error((await res.json().catch(() => ({}))).detail || res.statusText);
    const acc = await res.json();

    const final = await pollStatus(state.jobId, (s) => {
      if (s.worker_state === 'queued') {
        const pos = s.queue_position || 1;
        setProgress(25, `排队中 · 前面还有 ${Math.max(0, pos - 1)} 个任务`);
        btn.textContent = `排队中（第 ${pos} 位）`;
      } else {
        const el = ((Date.now() - started) / 1000).toFixed(0);
        setProgress(pct, `服务器修复中… 已用 ${el} 秒`);
        btn.textContent = `修复中… ${el}s`;
      }
    });
    clearInterval(timer);

    state.afterDiag = final.after;
    renderResult(final.after, final.logs || []);
    setProgress(94, '加载修复后预览…');

    const res2 = await fetch(`/api/geometry/${state.jobId}?which=after`);
    if (res2.ok) {
      const buf = await res2.arrayBuffer();
      const { pos } = decodeGeometry(buf);
      state.after = { pos, nFaces: pos.length / 9 };
      state.showAfter = true;
      showTriangles(pos, decodeBoundary(buf));
    }

    // 日志单独取（status 响应可能不带）
    try {
      const lg = await fetch(`/api/logs/${state.jobId}`).then(r => r.json());
      $('#logBox').textContent = (lg.logs || final.logs || []).join('\n');
    } catch { }

    const base = state.fileName.replace(/\.(stl|obj)$/i, '');
    $('#dlStl').href = `/api/download/${state.jobId}?fmt=stl`;
    $('#dlStl').download = base + '_repaired.stl';
    $('#dlObj').href = `/api/download/${state.jobId}?fmt=obj`;
    $('#dlObj').download = base + '_repaired.obj';

    setProgress(100, `完成 · ${final.after.faces.toLocaleString()} 面`);
    setTimeout(hideProgress, 700);
  } catch (e) {
    clearInterval(timer);
    hideProgress();
    alert('服务器修复失败：' + e.message);
  } finally {
    state.busy = false;
    btn.disabled = false;
    btn.textContent = '开始修复';
  }
}

function pollStatus(jobId, onTick) {
  return new Promise((resolve, reject) => {
    let miss = 0;
    const tick = async () => {
      let s;
      try {
        const r = await fetch(`/api/repair/${jobId}/status`);
        if (!r.ok) throw new Error((await r.json().catch(() => ({}))).detail || r.statusText);
        s = await r.json();
        miss = 0;
      } catch (e) {
        if (++miss > 12) return reject(e);
        return setTimeout(tick, 2000);
      }
      onTick(s);
      if (s.worker_state === 'done' || s.status === 'repaired') {
        // 补一次 logs
        if (!s.logs) {
          try {
            const lg = await fetch(`/api/logs/${jobId}`).then(r => r.json());
            s.logs = lg.logs;
          } catch { }
        }
        return resolve(s);
      }
      if (s.worker_state === 'error' || s.status === 'failed') {
        return reject(new Error(s.error || '修复失败'));
      }
      setTimeout(tick, 1200);
    };
    tick();
  });
}

/* ================= 事件绑定 ================= */
const drop = $('#dropzone');
$('#pickBtn').addEventListener('click', (e) => { e.stopPropagation(); $('#fileInput').click(); });
drop.addEventListener('click', () => $('#fileInput').click());
$('#fileInput').addEventListener('change', (e) => handleFile(e.target.files[0]));
['dragenter', 'dragover'].forEach(ev => drop.addEventListener(ev, (e) => { e.preventDefault(); drop.classList.add('over'); }));
['dragleave', 'drop'].forEach(ev => drop.addEventListener(ev, (e) => { e.preventDefault(); drop.classList.remove('over'); }));
drop.addEventListener('drop', (e) => handleFile(e.dataTransfer.files[0]));

$('#btnRepair').addEventListener('click', runRepair);
$('#btnWire').addEventListener('click', () => {
  state.wireframe = !state.wireframe;
  group.traverse(o => { if (o.isMesh) o.material.wireframe = state.wireframe; });
});
$('#btnReset').addEventListener('click', () => {
  if (state.showAfter && state.after) showTriangles(state.after.pos);
  else if (state.before) showTriangles(state.before.pos);
});
$$('.seg button').forEach(btn => btn.addEventListener('click', () => {
  const v = btn.dataset.view;
  if (v === 'after' && !state.after) { alert('请先执行修复'); return; }
  $$('.seg button').forEach(b => b.classList.remove('active'));
  btn.classList.add('active');
  state.showAfter = v === 'after';
  const target = v === 'after' ? state.after : state.before;
  if (target) showTriangles(target.pos);
}));

$$('#modeSwitch button').forEach(btn => btn.addEventListener('click', async () => {
  if (state.busy) { alert('正在处理中，请稍候再切换模式'); return; }
  const mode = btn.dataset.mode;
  if (mode === state.mode) return;
  applyMode(mode);
  // 切换模式后清空当前结果（两种模式的数据源不同）
  if (state.fileName) {
    $('#workspace').classList.add('hidden');
    $('#resultCard').classList.add('hidden');
    $('#resultBanner').classList.add('hidden');
    state.before = state.after = state.beforeDiag = state.afterDiag = null;
    state.jobId = null;
    hideProgress();
  }
}));

/* 初始化 */
(function init() {
  const saved = window.localStorage?.getItem('stlrepair-mode');
  applyMode(saved === 'server' ? 'server' : 'local');   // 默认本地模式
  fetch('/api/health').then(r => r.json()).then(h => {
    $('#ver').textContent = `MeshLab ${h.meshlab ? '✓' : '—'} · MeshFix ${h.meshfix ? '✓' : '—'} · ${h.pool?.workers || 0} 路并行`;
    const mb = $('#maxMb');
    if (mb) mb.textContent = `${h.max_upload_mb} MB`;
  }).catch(() => {});
})();
