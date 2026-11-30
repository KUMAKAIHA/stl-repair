/**
 * 本地版前端 v2：计算全部在 Web Worker 里跑，主线程只负责渲染。
 * 这样 392 万面的模型也不会把页面卡死。
 */
import * as THREE from 'three';
import { OrbitControls } from 'three/addons/controls/OrbitControls.js';

const $ = (s) => document.querySelector(s);
const state = {
  fileName: '',
  worker: null,
  before: null,     // { pos, nFaces }
  after: null,
  showAfter: false,
  wireframe: false,
  lastResult: null,
};

/* ---------------- 3D ---------------- */
const canvas = $('#c');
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
const material = new THREE.MeshStandardMaterial({
  color: 0x8fb4d8, metalness: .16, roughness: .48, side: THREE.DoubleSide,
  polygonOffset: true, polygonOffsetFactor: 1, polygonOffsetUnits: 1,
});

function resize() {
  const w = $('#viewer').clientWidth, h = $('#viewer').clientHeight;
  if (!w || !h) return;
  renderer.setSize(w, h, false);
  camera.aspect = w / h; camera.updateProjectionMatrix();
}
new ResizeObserver(resize).observe($('#viewer'));
resize();
(function animate() { requestAnimationFrame(animate); controls.update(); renderer.render(scene, camera); })();

function clearGroup() {
  while (group.children.length) {
    const o = group.children.pop();
    o.geometry?.dispose();
    if (o.material && o.material !== material) o.material.dispose();
  }
}

function showPreview(prev) {
  clearGroup();
  const geom = new THREE.BufferGeometry();
  geom.setAttribute('position', new THREE.BufferAttribute(prev.pos, 3));
  geom.computeVertexNormals();
  geom.computeBoundingBox();
  const c = new THREE.Vector3();
  geom.boundingBox.getCenter(c);
  geom.translate(-c.x, -c.y, -c.z);
  const m = new THREE.Mesh(geom, material.clone());
  m.material.wireframe = state.wireframe;
  group.add(m);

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

/* ---------------- 工具 ---------------- */
const fmtBytes = (n) => n < 1024 ? n + ' B' : n < 1048576 ? (n / 1024).toFixed(1) + ' KB' : (n / 1048576).toFixed(2) + ' MB';
const volStr = (v) => {
  if (!v) return '0';
  const c = v / 1000;
  return c >= 1 ? c.toFixed(2) : (c >= 1e-4 ? c.toFixed(4) : c.toExponential(2));
};

function statRows(d) {
  const yes = (b) => b ? '<span class="ok">是</span>' : '<span class="no">否</span>';
  if (!d) return '';
  return `
    <div><span>三角面</span><b>${d.faces.toLocaleString()}</b></div>
    <div><span>顶点</span><b>${d.vertices.toLocaleString()}</b></div>
    <div><span>水密封闭</span><b>${yes(d.watertight)}</b></div>
    <div><span>孔洞</span><b class="${d.holes ? 'no' : ''}">${d.holes}</b></div>
    <div><span>非流形边</span><b class="${d.nonmanifold_edges ? 'no' : ''}">${d.nonmanifold_edges}</b></div>
    <div><span>退化面</span><b class="${d.degenerate_faces ? 'warnnum' : ''}">${d.degenerate_faces}</b></div>
    <div><span>壳体</span><b class="${d.bodies > 1 ? 'warnnum' : ''}">${d.bodies}</b></div>
    <div><span>尺寸</span><b>${d.bbox.map(x => x.toFixed(2)).join(' × ')}</b></div>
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
  if (d.degenerate_faces > 0) out.push(`退化面 ${d.degenerate_faces} 个`);
  if (d.bodies > 1) out.push(`包含 ${d.bodies} 个独立壳体`);
  if (!out.length) out.push('未发现明显缺陷，网格健康');
  return out;
}

function setProgress(pct, text) {
  $('#prog').classList.remove('hidden');
  $('#bar').style.width = pct + '%';
  $('#status').textContent = text;
}
const hideProgress = () => $('#prog').classList.add('hidden');

/* ---------------- Worker ---------------- */
function ensureWorker() {
  if (state.worker) return state.worker;
  const w = new Worker('./repair-worker.js', { type: 'module' });
  w.onmessage = onWorkerMessage;
  w.onerror = (e) => { console.error('worker error', e); setProgress(0, '计算失败：' + e.message); };
  state.worker = w;
  return w;
}

function onWorkerMessage(e) {
  const m = e.data;
  if (m.type === 'progress') {
    setProgress(m.pct, `${m.stage === 'parse' ? '解析' : '修复'}：${m.detail}`);
  } else if (m.type === 'parsed') {
    $('#before').innerHTML = statRows(m.diag);
    $('#beforeDef').innerHTML = defects(m.diag, m.boundary).map(t => `<li>${t}</li>`).join('');
    state.parseInfo = m;
    state.beforeDiag = m.diag;
  } else if (m.type === 'preview') {
    const prev = { pos: m.pos, nFaces: m.nFaces };
    if (m.which === 'before') {
      state.before = prev;
      $('#work').classList.remove('hidden');
      showPreview(prev);
      hideProgress();
      const p = state.parseInfo;
      if (p) {
        const note = m.simplified
          ? `（预览降采样 ${m.nFaces.toLocaleString()} / ${m.fullFaces.toLocaleString()} 面）`
          : '';
        $('#fmeta').textContent = `${state.fileSize || ''} · ${p.nFaces.toLocaleString()} 面 · 焊接 ${p.merged.toLocaleString()} 顶点 ${note}`;
      }
    } else {
      state.after = prev;
      state.showAfter = true;
      showPreview(prev);
      $('#go').disabled = false;
      $('#go').textContent = '开始修复';
    }
  } else if (m.type === 'repaired') {
    const d = m.diag;
    const b = state.beforeDiag, a = d;
    const residual = (defects(d) || []).filter(t =>
      !/未发现明显缺陷/.test(t) && !/独立壳体/.test(t));
    const bodies = a.bodies > 1 ? ` · 多零件：${a.bodies} 个壳体` : '';
    const alreadyClean = b && b.watertight && b.winding_consistent &&
      b.boundary_edges === 0 && b.nonmanifold_edges === 0;
    const fixedSomething = b && (
      (b.boundary_edges > a.boundary_edges) ||
      (b.nonmanifold_edges > a.nonmanifold_edges) ||
      (b.bodies > a.bodies) ||
      (!b.watertight && a.watertight));

    const banner = $('#banner');
    if (a.watertight && residual.length === 0) {
      banner.className = 'banner';
      const holesFixed = b ? Math.max(0, b.holes - a.holes) : 0;
      banner.innerHTML = fixedSomething
        ? `✅ 修复完成 · 补上 <b>${holesFixed}</b> 处孔洞 · ${b.faces.toLocaleString()} → <b>${a.faces.toLocaleString()}</b> 面 · 水密=是${bodies}`
        : `✅ 网格健康（水密、法向一致、0 孔洞）· 已做标准清理 · ${a.faces.toLocaleString()} 面${bodies}`;
    } else if (a.watertight) {
      banner.className = 'banner';
      banner.innerHTML = `✅ 已修复为水密网格 · ${a.faces.toLocaleString()} 面 · 仍保留：${residual.join('；')}${bodies}`;
    } else {
      banner.className = 'banner warn';
      banner.innerHTML = `⚠️ 部分修复：仍有 ${a.boundary_edges} 条边界边、${a.nonmanifold_edges} 条非流形边 · 撕裂型网格建议用服务器版（含 MeshFix 兜底）`;
    }

    $('#after').innerHTML = statRows(d);
    $('#afterDef').innerHTML = defects(d).map(t => `<li>${t}</li>`).join('');
    $('#result').classList.remove('hidden');

    state.after = { pos: m.preview.pos, nFaces: m.preview.nFaces };
    state.showAfter = true;
    showPreview(state.after);
    state.lastResult = m;

    const stl = new Blob([m.stl], { type: 'model/stl' });
    const base = state.fileName.replace(/\.(stl|obj)$/i, '');
    $('#dlStl').href = URL.createObjectURL(stl);
    $('#dlStl').download = base + '_repaired.stl';
    $('#dlObj').onclick = (ev) => {
      ev.preventDefault();
      ensureWorker().postMessage({ type: 'exportObj' });
    };
    $('#logbox').textContent = (m.logs || []).join('\n');
    setProgress(100, `完成 · ${d.faces.toLocaleString()} 面`);
    setTimeout(hideProgress, 700);
    $('#go').disabled = false;
    $('#go').textContent = '开始修复';
  } else if (m.type === 'objBlob') {
    const base = state.fileName.replace(/\.(stl|obj)$/i, '');
    const a = document.createElement('a');
    a.href = URL.createObjectURL(m.blob);
    a.download = base + '_repaired.obj';
    a.click();
  } else if (m.type === 'error') {
    hideProgress();
    alert('失败：' + m.message);
    $('#go').disabled = false;
    $('#go').textContent = '开始修复';
  }
}

async function handleFile(file) {
  if (!file) return;
  if (!/\.(stl|obj)$/i.test(file.name)) { alert('只支持 .stl / .obj'); return; }
  state.fileName = file.name;
  state.fileSize = fmtBytes(file.size);
  state.before = state.after = null;
  state.beforeDiag = null;
  $('#work').classList.add('hidden');
  $('#result').classList.add('hidden');
  $('#fname').textContent = file.name;
  $('#fmeta').textContent = fmtBytes(file.size);
  setProgress(3, '读取文件…');

  const buf = await file.arrayBuffer();
  setProgress(10, '解析中（在后台线程计算，页面不会卡）…');
  const w = ensureWorker();
  w.postMessage({ type: 'parse', name: file.name, buffer: buf }, [buf]);
}

function runRepair() {
  if (!state.before) return;
  const btn = $('#go');
  btn.disabled = true;
  btn.textContent = '修复中…';
  ensureWorker().postMessage({
    type: 'repair',
    options: {
      weld: $('#oWeld').checked,
      dedup: $('#oDedup').checked,
      fill: $('#oFill').checked,
      normals: $('#oNormals').checked,
      bodies: $('#oBodies').checked,
      largest: $('#oLargest').checked,
    },
  });
}

/* ---------------- 事件 ---------------- */
const drop = $('#drop');
drop.addEventListener('click', () => $('#file').click());
$('#file').addEventListener('change', (e) => handleFile(e.target.files[0]));
['dragenter', 'dragover'].forEach(ev => drop.addEventListener(ev, (e) => { e.preventDefault(); drop.classList.add('over'); }));
['dragleave', 'drop'].forEach(ev => drop.addEventListener(ev, (e) => { e.preventDefault(); drop.classList.remove('over'); }));
drop.addEventListener('drop', (e) => handleFile(e.dataTransfer.files[0]));
$('#go').addEventListener('click', runRepair);
$('#wire').addEventListener('click', () => {
  state.wireframe = !state.wireframe;
  group.traverse(o => { if (o.isMesh) o.material.wireframe = state.wireframe; });
});
$('#reset').addEventListener('click', () => {
  if (state.showAfter && state.after) showPreview(state.after);
  else if (state.before) showPreview(state.before);
});
// 修复前/后切换
document.querySelectorAll('[data-view]').forEach(b => b.addEventListener('click', () => {
  const v = b.dataset.view;
  if (v === 'after' && !state.after) { alert('请先执行修复'); return; }
  document.querySelectorAll('[data-view]').forEach(x => x.classList.toggle('active', x === b));
  showPreview(v === 'after' ? state.after : state.before);
}));
