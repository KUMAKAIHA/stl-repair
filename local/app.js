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
  built: {},              // 几何缓存 { before: {...}, after: {...} }
};

/* ================= 3D 场景 ================= */
const canvas = $('#view');
const renderer = new THREE.WebGLRenderer({ canvas, antialias: false });
// 先按 1 倍像素比渲染；加载大模型后再按需调整（见 setRenderQuality）。
// 2 倍像素比意味着 4 倍像素量，这台机器是软件渲染（无独显），
// 190 万面时单帧从 300ms 涨到 1.2 秒，切换视图就"卡爆"。
let renderPixelRatio = 1;
const setRenderQuality = (fancy) => {
  const target = fancy ? Math.min(devicePixelRatio, 2) : 1;
  if (target === renderPixelRatio) return;
  renderPixelRatio = target;
  renderer.setPixelRatio(target);
  resize();
};
renderer.setPixelRatio(renderPixelRatio);
renderer.setClearColor(0x0f1420, 1);
const scene = new THREE.Scene();
const camera = new THREE.PerspectiveCamera(45, 1, 0.001, 1e6);
scene.add(new THREE.HemisphereLight(0xffffff, 0x334155, 2.1));
const key = new THREE.DirectionalLight(0xffffff, 2.4); key.position.set(1, 1.4, 1); scene.add(key);
const rim = new THREE.DirectionalLight(0x7dd3fc, 1.1); rim.position.set(-1.2, -.6, -.8); scene.add(rim);
const group = new THREE.Group(); scene.add(group);
const controls = new OrbitControls(camera, canvas);
// 关掉惯性阻尼。
// 开着的话 controls.update() 每帧都会把相机挪一点点 → 触发 change →
// 请求重绘 → 再 update…，等于永远 60fps 重绘。192 万面（570 万顶点）
// 在无独显的机器上单帧 200~400ms，主线程被占满，点击切换要等 1.5~2.9 秒。
// 关掉后画面静止即停，切换视图立刻响应。
controls.enableDamping = false;

const material = new THREE.MeshStandardMaterial({
  color: 0x8fb4d8, metalness: .16, roughness: .48, side: THREE.DoubleSide,
  polygonOffset: true, polygonOffsetFactor: 1, polygonOffsetUnits: 1,
});

/** 按需渲染控制。resize / 相机 / 内容变化时才重绘。 */
let needsRender = true;
const requestRender = () => { needsRender = true; };

function resize() {
  const w = $('#canvasWrap').clientWidth, h = $('#canvasWrap').clientHeight;
  if (!w || !h) return;
  renderer.setSize(w, h, false);
  camera.aspect = w / h; camera.updateProjectionMatrix();
  requestRender();
}
new ResizeObserver(resize).observe($('#canvasWrap'));
resize();

// 相机移动（拖拽/缩放/惯性）时重绘。
// 没有这个监听，「按需渲染」会导致拖了模型画面不动。
controls.addEventListener('change', requestRender);

// 按需渲染循环：静止时不占 CPU。
// 早先无条件 60fps 重绘，192 万面（570 万顶点）在无独显的机器上单帧
// 就要 200~400ms，主线程被渲染占满，切换视图要等 1.5~2.9 秒。
(function loop() {
  requestAnimationFrame(loop);
  if (!needsRender) return;      // 静止时完全不渲染
  needsRender = false;
  controls.update();
  renderer.render(scene, camera);
})();
function clearGroup(dispose = true) {
  while (group.children.length) {
    const o = group.children.pop();
    if (!dispose) continue;          // 只从场景移除，几何留作缓存
    // 缓存里的对象由 disposeEntry 负责释放，这里只处理临时对象
    o.geometry?.dispose();
    if (o.material && o.material !== material) o.material.dispose();
  }
}

/** 显示一组三角形（扁平 position 数组）+ 可选孔洞边界线 */
/**
 * 构建一组可渲染对象（网格 + 孔洞边界线），并缓存它的包围盒中心。
 *
 * 注意不要每次切换视图都重建：190 万面 = 580 万顶点，
 * computeVertexNormals + 上传 70MB 缓冲要好几秒，主线程直接卡死。
 * 这里只在首次构建时算一次，之后切换只是换 group 的子节点。
 */
function buildView(pos, boundaryPos) {
  const geom = new THREE.BufferGeometry();
  geom.setAttribute('position', new THREE.BufferAttribute(pos, 3));
  geom.computeVertexNormals();
  geom.computeBoundingBox();
  const c = new THREE.Vector3();
  geom.boundingBox.getCenter(c);
  geom.translate(-c.x, -c.y, -c.z);

  const mesh = new THREE.Mesh(geom, material.clone());
  mesh.material.wireframe = state.wireframe;

  let lines = null;
  if (boundaryPos && boundaryPos.length) {
    const bg = new THREE.BufferGeometry();
    const b = new Float32Array(boundaryPos.length);
    for (let i = 0; i < boundaryPos.length; i += 3) {
      b[i] = boundaryPos[i] - c.x;
      b[i + 1] = boundaryPos[i + 1] - c.y;
      b[i + 2] = boundaryPos[i + 2] - c.z;
    }
    bg.setAttribute('position', new THREE.BufferAttribute(b, 3));
    lines = new THREE.LineSegments(bg, new THREE.LineBasicMaterial({
      color: 0xf87171, transparent: true, opacity: .95,
    }));
  }

  const size = new THREE.Vector3();
  geom.boundingBox.getSize(size);
  return { obj: mesh, lines, size: size.clone() };
}

/**
 * 显示某个视图。view 是 { pos, boundaryPos }，key 用来缓存（'before' / 'after'）。
 * 命中缓存时只做一次 group 换节点，毫秒级。
 */
function showTriangles(pos, boundaryPos, key) {
  const cacheKey = key || null;

  if (cacheKey && state.built[cacheKey] && state.built[cacheKey].posRef === pos) {
    const cached = state.built[cacheKey];
    clearGroup(false);              // 不销毁几何（还在缓存里）
    group.add(cached.obj);
    if (cached.lines) group.add(cached.lines);
    frameCamera(cached.size);       // 内部会 requestRender()
    return;
  }

  const view = buildView(pos, boundaryPos);
  if (cacheKey) {
    // 同一个 key 的旧缓存要释放掉，否则内存翻倍
    const oldEntry = state.built[cacheKey];
    if (oldEntry) disposeEntry(oldEntry);
    state.built[cacheKey] = { ...view, posRef: pos };
  }

  clearGroup(true);
  group.add(view.obj);
  if (view.lines) group.add(view.lines);
  frameCamera(view.size);         // 内部会 requestRender()
}

/** 按包围盒把相机摆到合适距离 */
function frameCamera(size) {
  const maxDim = Math.max(size.x, size.y, size.z) || 1;
  const dist = (maxDim / (2 * Math.tan(camera.fov * Math.PI / 360))) * 1.25;
  camera.position.set(dist * .72, dist * .5, dist * .78);
  camera.near = Math.max(dist / 2000, 1e-4);
  camera.far = dist * 30;
  camera.updateProjectionMatrix();
  controls.target.set(0, 0, 0);
  controls.update();
  requestRender();
}

function disposeEntry(entry) {
  entry.obj?.geometry?.dispose();
  entry.obj?.material?.dispose();
  entry.lines?.geometry?.dispose();
  entry.lines?.material?.dispose();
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
  // 保存到 localStorage：下次打开沿用上次选择的模式（默认仍是本地）
  try { window.localStorage.setItem('stlrepair-mode', mode); } catch (e) { }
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
      showTriangles(m.pos, null, 'before');
      hideProgress();
      const note = m.simplified
        ? `（预览降采样 ${m.nFaces.toLocaleString()} / ${m.fullFaces.toLocaleString()} 面）`
        : '';
      $('#fileMeta').textContent = `${state.fileSize} · ${state.beforeDiag.faces.toLocaleString()} 面 ${note}`;
      $('#workspace').scrollIntoView({ behavior: 'smooth', block: 'start' });
    } else {
      state.after = { pos: m.pos, nFaces: m.nFaces };
      setActiveView('after');
      showTriangles(m.pos, null, 'after');
      state.busy = false;
      $('#btnRepair').disabled = false;
      $('#btnRepair').textContent = '开始修复';
    }
  } else if (m.type === 'repaired') {
    renderResult(m.diag, m.logs);
    state.after = { pos: m.preview.pos, nFaces: m.preview.nFaces };
    setActiveView('after');                    // 按钮跟着切，别停在「修复前」
    showTriangles(m.preview.pos, null, 'after');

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
  // 关键：每次处理完都清空 input.value。
  // 否则用户连续选同一个文件时，<input type=file> 的 value 没变，
  // change 事件不会触发 —— 表现就是"第二次点选择文件毫无反应"。
  const inputEl = $('#fileInput');
  const resetInput = () => { try { inputEl.value = ''; } catch (e) { } };

  if (!file || state.busy) { resetInput(); return; }
  if (!/\.(stl|obj)$/i.test(file.name)) { alert('只支持 .stl / .obj'); resetInput(); return; }

  state.fileName = file.name;
  state.fileSize = fmtBytes(file.size);
  state.before = state.after = state.beforeDiag = state.afterDiag = null;
  state.jobId = null;
  // 换文件必须清掉几何缓存，否则会显示上一个模型的残留
  for (const k of Object.keys(state.built)) {
    disposeEntry(state.built[k]);
    delete state.built[k];
  }
  $('#workspace').classList.add('hidden');
  $('#resultCard').classList.add('hidden');
  $('#resultBanner').classList.add('hidden');
  $('#fileName').textContent = file.name;
  $('#fileMeta').textContent = fmtBytes(file.size);
  setProgress(4, '读取文件…');

  try {
    if (state.mode === 'server') {
      await handleServerUpload(file);
    } else {
      await handleLocalUpload(file);
    }
  } finally {
    resetInput();          // 允许再次选择同一个文件
  }
}

async function handleLocalUpload(file) {
  const buf = await file.arrayBuffer();
  setProgress(10, '本地解析中（在浏览器 Worker 里跑，页面不会卡）…');
  ensureWorker().postMessage({ type: 'parse', name: file.name, buffer: buf }, [buf]);
}

/**
 * 上传 + 服务器端解析。
 *
 * 三个阶段耗时完全不同，提示必须分开，否则会误导：
 *   1) 上传：走网络，有真实字节进度（XHR 的 upload.onprogress）
 *   2) 服务器解析 + 诊断：大头，662MB OBJ 要 40+ 秒，此时网络早已结束
 *   3) 预览几何：服务器打包二进制并传回
 * 早先全程只显示"上传到服务器…"，用户在解析阶段等了半分钟还以为在上传。
 */
function handleServerUpload(file) {
  return new Promise((resolve) => {
    const fd = new FormData();
    fd.append('file', file);

    const xhr = new XMLHttpRequest();
    let uploadDone = false;

    const t0 = Date.now();
    // 解析阶段没有真实进度，用「已用时间」表达，别假装百分比
    const parseTimer = setInterval(() => {
      if (!uploadDone) return;
      const el = ((Date.now() - t0) / 1000).toFixed(0);
      setProgress(55, `服务器解析与诊断中… 已用 ${el} 秒`);
    }, 1000);

    xhr.upload.onprogress = (ev) => {
      if (!ev.lengthComputable) return;
      const pct = ev.loaded / ev.total;
      // 上传只占整个流程前 45% 的进度条
      setProgress(Math.round(pct * 45), `上传中 ${(pct * 100).toFixed(0)}% · ${fmtBytes(ev.loaded)} / ${fmtBytes(ev.total)}`);
      if (pct >= 1) {
        uploadDone = true;
        setProgress(48, '上传完成，服务器解析中…');
      }
    };

    xhr.onload = () => {
      clearInterval(parseTimer);
      if (xhr.status !== 200) {
        let msg = xhr.statusText;
        try { msg = JSON.parse(xhr.responseText).detail || msg; } catch (e) { }
        hideProgress();
        // 507 = 磁盘空间不足（服务端预判），提示要能让人知道下一步做什么
        if (xhr.status === 507) {
          alert('服务器磁盘空间不足\n\n' + msg);
        } else if (xhr.status === 413) {
          alert('文件太大\n\n' + msg);
        } else {
          alert('上传失败：' + msg);
        }
        return resolve(false);
      }
      let meta;
      try {
        meta = JSON.parse(xhr.responseText);
      } catch (e) {
        hideProgress();
        alert('返回数据解析失败');
        return resolve(false);
      }
      finishServerUpload(meta).then(resolve);
    };

    xhr.onerror = () => {
      clearInterval(parseTimer);
      hideProgress();
      alert('上传失败：网络错误');
      resolve(false);
    };

    xhr.open('POST', '/api/upload');
    setProgress(2, '准备上传…');
    xhr.send(fd);
  });
}

async function finishServerUpload(meta) {
  state.jobId = meta.id;
  state.beforeDiag = meta.before;
  $('#statsBefore').innerHTML = statRows(meta.before);
  $('#defects').innerHTML = defects(meta.before).map(t => `<li>${t}</li>`).join('');
  $('#workspace').classList.remove('hidden');
  const shallow = meta.before && meta.before.shallow ? ' · 快速诊断' : '';
  $('#fileMeta').textContent = `${fmtBytes(meta.size)} · ${meta.format} · ${meta.before.faces.toLocaleString()} 面${shallow}`;

  setProgress(75, '加载预览…');
  try {
    const res = await fetch(`/api/geometry/${meta.id}?which=before`);
    if (!res.ok) throw new Error('geometry ' + res.status);
    const buf = await res.arrayBuffer();
    const { pos } = decodeGeometry(buf);
    const nf = pos.length / 9;
    const bnd = decodeBoundary(buf);
    state.before = { pos, nFaces: nf, boundaryPos: bnd };
    showTriangles(pos, bnd, 'before');
    if (nf < state.beforeDiag.faces) {
      $('#fileMeta').textContent += ` · 预览 ${nf.toLocaleString()} 面`;
    }
  } catch (e) {
    console.warn('preview failed', e);
  }
  hideProgress();
  $('#workspace').scrollIntoView({ behavior: 'smooth', block: 'start' });
  return true;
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

// 修复阶段的阶段中文名（与 mesh_repair.py 里的 step() 文案对应）
const SERVER_STAGES = {
  '读取文件': '读取文件',
  '解析文件': '解析文件',
  '清理重复与退化': '清理重复面 / 退化面',
  '补洞': '补洞',
  '修复法向': '修复法向',
  '清理碎片壳体': '清理碎片壳体',
  '清理封口产生的退化面': '清理退化面',
  '体素重建': '体素重建',
  '平滑': '平滑',
  '减面': '减面',
  '导出': '导出文件',
  '完成': '完成',
};

async function runServerRepair() {
  const btn = $('#btnRepair');
  setProgress(18, '提交修复任务…');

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
        setProgress(20, `排队中 · 前面还有 ${Math.max(0, pos - 1)} 个任务`);
        btn.textContent = `排队中（第 ${pos} 位）`;
        return;
      }
      // 用子进程上报的真实阶段，而不是按时间瞎涨的假进度条
      const p = s.progress || {};
      const stage = SERVER_STAGES[p.stage] || p.stage || '服务器启动中';
      // 「完成」之后还要拉预览，别再让秒数一直涨（看着像卡住了）
      if (p.stage === '完成' || p.pct >= 100) {
        setProgress(96, '修复完成，准备预览…');
        btn.textContent = '完成';
        return;
      }
      const pct = typeof p.pct === 'number' ? Math.max(20, Math.min(95, p.pct)) : 25;
      const el = p.elapsed != null ? ` · ${Number(p.elapsed).toFixed(0)} 秒`
        : (s.elapsed != null ? ` · ${Number(s.elapsed).toFixed(0)} 秒` : '');
      setProgress(pct, `${stage}${el}`);
      btn.textContent = `${stage}…`;
    });

    state.afterDiag = final.after;
    renderResult(final.after, final.logs || []);
    // 修复结果已就绪：立即恢复按钮，别让用户对着"完成"干等预览。
    // 大模型（190 万面）预览要 20+ 秒，之前按钮一直 disabled、文案还是"完成"，
    // 看起来像卡死。
    state.busy = false;
    btn.disabled = false;
    btn.textContent = '开始修复';
    setProgress(94, '修复完成 · 正在生成预览（大模型需 20 秒左右）…');

    const res2 = await fetch(`/api/geometry/${state.jobId}?which=after`);
    if (res2.ok) {
      const buf = await res2.arrayBuffer();
      const { pos } = decodeGeometry(buf);
      const bnd2 = decodeBoundary(buf);
      state.after = { pos, nFaces: pos.length / 9, boundaryPos: bnd2 };
      setActiveView('after');
      showTriangles(pos, bnd2, 'after');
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
  // 当前显示的对象 + 缓存里的对象都要改，否则切回来又变回实心
  group.traverse(o => { if (o.isMesh) o.material.wireframe = state.wireframe; });
  for (const k of Object.keys(state.built)) {
    const e = state.built[k];
    if (e.obj) e.obj.material.wireframe = state.wireframe;
  }
  requestRender();
});
$('#btnReset').addEventListener('click', () => {
  switchView(state.showAfter && state.after ? 'after' : 'before');
});
/** 同步「修复前/修复后」按钮的激活态（修复完成后要自动切到「修复后」） */
function setActiveView(v) {
  $$('.seg button').forEach(b => b.classList.toggle('active', b.dataset.view === v));
  state.showAfter = v === 'after';
}

/** 切到指定视图。命中缓存时只换 group 子节点，不会重建几何。 */
function switchView(v) {
  if (v === 'after' && !state.after) { alert('请先执行修复'); return; }
  const target = v === 'after' ? state.after : state.before;
  if (!target) return;
  setActiveView(v);
  showTriangles(target.pos, target.boundaryPos, v);
}

$$('.seg button').forEach(btn => btn.addEventListener('click', () => switchView(btn.dataset.view)));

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
