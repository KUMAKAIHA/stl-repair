/**
 * STL / OBJ 修复 —— 前端（双模式：本地计算 / 服务器高精度）
 *
 * 本地模式：meshcore.js + meshparse.js + repair-worker.js，全部在浏览器 Worker 里跑
 * 服务器模式：调 /api/*，服务端用 MeshLab + MeshFix
 */
import * as THREE from 'three';
import { OrbitControls } from 'three/addons/controls/OrbitControls.js';
import { initViewerExtras } from './viewer-extras.js';
import { transformMesh, solveTargetLocalScale, localScaleWorldExtents } from './meshcore.js';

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
  gizmoMode: 'off',       // 预览框下方三键默认「关闭」
  wireframe: false,
  worker: null,
  jobId: null,
  busy: false,
  built: {},              // 几何缓存 { before: {...}, after: {...} }
  baseMesh: null,         // 服务端模式：修复后的原始几何（变换前）
  xformPreview: false,    // 当前预览是否处于「已变换」状态
  extras: null,           // 视图增强（地面网格 / 拖拽手柄 / 尺寸 HUD）
  workerReady: false,     // worker 里是否已有可变换的网格
  basePositions: null,    // 服务端模式的未变换几何（供本地烘焙）
  origSize: null,         // {x,y,z} 未变换时的包围盒尺寸（mm），缩放基准
  origFile: null,         // origSize 属于哪个文件（换文件才重置面板）
  originalFile: null,     // 当前模型原始 File（本地→服务器自动重试时无需重新选文件）
  epoch: 0,               // 每次换文件/模式递增；异步预览响应必须匹配，防旧任务回写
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
/*
 * Z 轴朝上（3D 打印 / CAD 的惯例）。
 *
 * three.js 默认是 Y-up，但 STL/OBJ 用户的心智模型、切片软件、
 * 以及"底面"的定义都是 XY 平面 + Z 向上。
 * 不设 up 会导致模型看起来"躺倒"、底面方向错。
 */
camera.up.set(0, 0, 1);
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
  // 非索引三角汤用 GPU 导数直接算平面法向；不再在主线程对几百万面
  // 同步 computeVertexNormals（那会卡死数秒），同时保留清晰的网格面片感。
  flatShading: true,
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

/* 视图增强：地面网格 + 拖拽手柄 + 角落尺寸 */
state.extras = initViewerExtras({
  scene, camera, renderer, canvas,
  controls, group, requestRender,
  // 真实顶点最低点求解器：手柄拖动时也要用同一套贴地
  lowestZSolver: (sc, rotDeg) => {
    const c = state.origCenter;
    if (!c) return null;
    return computeRealLowestZ(sc, rotDeg, c);
  },
  getSize: () => {
    const src = (state.showAfter && state.after) ? state.after : state.before;
    return src ? src.nFaces : 0;
  },
});

/** 手柄模式切换 */
function setGizmoMode(mode) {
  if (!state.extras) return;
  state.gizmoMode = mode || 'off';
  const bar = $('#gizmoBar');
  if (bar) bar.classList.remove('hidden');

  if (mode === 'off') {
    state.extras.setEnabled(false);
    document.querySelectorAll('#gizmoBar button').forEach(
      (b) => b.classList.toggle('active', b.dataset.gizmo === 'off'));
    return;
  }
  state.extras.setEnabled(true);
  state.extras.setMode(mode);
  document.querySelectorAll('#gizmoBar button').forEach(
    (b) => b.classList.toggle('active', b.dataset.gizmo === mode));
}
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
function buildView(pos, boundaryPos, bounds = null) {
  const geom = new THREE.BufferGeometry();
  geom.setAttribute('position', new THREE.BufferAttribute(pos, 3));
  // flatShading=true 时由 WebGL 片元导数提供法向，无需 normal attribute。
  let ctr = new THREE.Vector3();
  let size = new THREE.Vector3();
  if (bounds && bounds.centered && bounds.size) {
    // Worker 已居中并给出包围盒：直接使用元数据，主线程零大型顶点循环。
    size.set(bounds.size[0], bounds.size[1], bounds.size[2]);
    geom.boundingBox = new THREE.Box3(
      new THREE.Vector3(-size.x / 2, -size.y / 2, -size.z / 2),
      new THREE.Vector3(size.x / 2, size.y / 2, size.z / 2));
    geom.boundingSphere = new THREE.Sphere(new THREE.Vector3(0, 0, 0), size.length() / 2);
  } else {
    geom.computeBoundingBox();
  /*
   * 把几何居中到「包围盒中心 = 原点」。
   *
   * 这一步是旋转中心和手柄位置正确的**前提**：
   *   · group.rotation 绕自身原点 → 居中后就是绕几何中心旋转
   *   · 拖拽手柄挂在原点 → 视觉上就在模型正中间
   *   · 贴地只需 group.position.z = -变换后最低点
   *
   * 几何若保留原始坐标（如 min.y = -3.02），上面三件事全都会偏。
   */
    geom.boundingBox.getCenter(ctr);
    geom.translate(-ctr.x, -ctr.y, -ctr.z);
  }

  const mesh = new THREE.Mesh(geom, material.clone());
  mesh.material.wireframe = state.wireframe;

  let lines = null;
  if (boundaryPos && boundaryPos.length) {
    const bg = new THREE.BufferGeometry();
    const b = new Float32Array(boundaryPos.length);
    // 与网格同样居中，否则孔洞线会和模型错位
    for (let i = 0; i < boundaryPos.length; i += 3) {
      b[i] = boundaryPos[i] - ctr.x;
      b[i + 1] = boundaryPos[i + 1] - ctr.y;
      b[i + 2] = boundaryPos[i + 2] - ctr.z;
    }
    bg.setAttribute('position', new THREE.BufferAttribute(b, 3));
    lines = new THREE.LineSegments(bg, new THREE.LineBasicMaterial({
      color: 0xf87171, transparent: true, opacity: .95,
    }));
  }

  if (!(bounds && bounds.centered)) geom.boundingBox.getSize(size);
  return {
    obj: mesh, lines,
    size: size.clone(),
    // 几何已居中，包围盒以原点为中心
    centered: true,
  };
}

/**
 * 显示某个视图。view 是 { pos, boundaryPos }，key 用来缓存（'before' / 'after'）。
 * 命中缓存时只做一次 group 换节点，毫秒级。
 */
function showTriangles(pos, boundaryPos, key, keepCamera = false, skipCapture = false, bounds = null) {
  const cacheKey = key || null;

  if (cacheKey && state.built[cacheKey] && state.built[cacheKey].posRef === pos) {
    const cached = state.built[cacheKey];
    clearGroup(false);              // 不销毁几何（还在缓存里）
    group.add(cached.obj);
    if (cached.lines) group.add(cached.lines);
    frameCamera(cached.size, keepCamera);
    return;
  }

  const view = buildView(pos, boundaryPos, bounds);
  if (cacheKey) {
    // 同一个 key 的旧缓存要释放掉，否则内存翻倍
    const oldEntry = state.built[cacheKey];
    if (oldEntry) disposeEntry(oldEntry);
    state.built[cacheKey] = { ...view, posRef: pos };
  }

  clearGroup(true);
  group.add(view.obj);
  if (view.lines) group.add(view.lines);
  frameCamera(view.size, keepCamera);   // 内部会 requestRender()

  // 通知视图增强模块：更新角落尺寸、重建地面网格、把手柄挂到当前网格
  if (state.extras) {
    /*
     * 只有「换了文件」才重置面板与基准尺寸。
     *
     * skipCapture=true 用于「变换预览」—— 那时 pos 已经是变换后的几何，
     * 用它当基准会让 target/base 变成 1，缩放彻底失效。
     */
    if (!skipCapture) {
      const isNewFile = state.origSize == null
        || state.origFile !== state.fileName;
      let keepUserSize = false;
      if (!isNewFile && state.origSize) {
        for (const [id, ax] of [['mx', 'x'], ['my', 'y'], ['mz', 'z']]) {
          const v = Number($('#' + id)?.value);
          const o = state.origSize[ax];
          if (Number.isFinite(v) && v > 0 && o > 1e-9 && Math.abs(v - o) > 0.011) { keepUserSize = true; break; }
        }
      }
      captureOrigSize(view, isNewFile, keepUserSize);
      state.origFile = state.fileName;
    }

    // 基准尺寸变了要重算面板值？不需要 —— 同一模型的 base 不变，
    // 面板里用户填的目标 mm 仍然有效。
    state.extras.attach(view.obj);
    // 三个手柄按钮默认处于「关闭」；仅在用户主动选过旋转/缩放时启用。
    const gm = state.gizmoMode || 'off';
    state.extras.setEnabled(gm !== 'off');
    if (gm !== 'off') state.extras.setMode(gm);
    /*
     * 只有「原始几何」上来时才重放变换。
     *
     * skipCapture=true 表示这次显示的是「变换预览的结果」，
     * 它本身就是变换后的产物 —— 再调 applyXformToView 会形成
     * 无限循环（每次烘焙又触发新的烘焙），实测把 155 涨到 11200。
     */
    if (!skipCapture && state.origSize && state.origSize.x > 1e-9) {
      // 修复前/后首次切换只重建几何并沿用当前观察方向/距离；
      // 仅初次载入或用户真正改尺寸/重置时重新取景。
      applyXformToView(!keepCamera, { rotateOnly: true });
    }
    /*
     * HUD 放在 applyXformToView 之后刷新。
     * 早先是 setModelSize(view.size) 在前 —— 那是「几何自身尺寸」，
     * 会在变换应用后把刚算好的目标尺寸覆盖掉，表现就是 HUD 慢一拍。
     * refreshSizeHud 读的是面板目标值，是权威数据。
     */
    refreshSizeHud(state.lastWorldSize);
    const gb = $('#gizmoBar');
    if (gb) {
      gb.classList.remove('hidden');
      gb.querySelectorAll('button').forEach(
        (b) => b.classList.toggle('active', b.dataset.gizmo === gm));
    }
  }
  /*
   * 这里不要再清 group 的变换。
   *
   * 早先有 group.scale.set(1,1,1) / rotation.set(0,0,0)，
   * 但它排在 applyXformToView() 之后 —— 等于把刚设好的缩放旋转全抹掉。
   * 用户看到的「缩放后比例不对」「旋转后缩放失效」都是它造成的。
   * 变换的唯一真相是 extras 的代理对象，由 applyXformToView 统一管理。
   */
  updateXformInfo();
}

/** 按包围盒把相机摆到合适距离 */
/**
 * 按包围盒摆放相机。
 *
 * keepCamera=true 时保持当前视角方向和距离，只更新 near/far。
 * 「变换预览」必须用它 —— 否则缩放 2 倍后相机也自动拉远，
 * 画面大小不变，用户以为缩放没生效。
 */
function frameCamera(size, keepCamera = false) {
  const maxDim = Math.max(size.x, size.y, size.z) || 1;
  const dist = (maxDim / (2 * Math.tan(camera.fov * Math.PI / 360))) * 1.25;

  if (keepCamera) {
    // 只调整裁剪面，不动相机位置 —— 缩放/平移效果肉眼可见
    camera.near = Math.max(dist / 2000, 1e-4);
    camera.far = Math.max(dist * 40, camera.position.length() * 6);
    camera.updateProjectionMatrix();
    requestRender();
    return;
  }

  // Z-up 下的取景方向：偏向 -Y 前方、抬高 +Z
  camera.position.set(dist * .62, -dist * .72, dist * .48);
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

/** 统一复位模型/预览/变换状态。换文件、切模式都走这里，避免残留上一个模型的
 * “修复后”按钮、几何缓存、基准尺寸或异步高模回写。 */
function resetModelState() {
  state.epoch++;
  state.before = state.after = state.beforeDiag = state.afterDiag = null;
  state.showAfter = false;
  state.gizmoMode = 'off';
  state.extras?.setEnabled?.(false);
  state.busy = false;
  state.workerReady = false;
  state.jobId = null;
  state.basePositions = null;
  state.origSize = null;
  state.origFile = null;
  state.xformPreview = false;
  for (const k of Object.keys(state.built)) {
    disposeEntry(state.built[k]);
    delete state.built[k];
  }
  clearGroup(true);
  setActiveView('before');
  setRenderQuality(false);
  $('#loadingModel')?.classList.add('hidden');
  $('#resultCard')?.classList.add('hidden');
  $('#resultBanner')?.classList.add('hidden');
  $('#workspace')?.classList.add('hidden');
  const meta = $('#fileMeta');
  if (meta) { meta.textContent = ''; delete meta.dataset.baseText; }
  state.lastAdvice = null;
  const adv = $('#repairAdvice');
  if (adv) { adv.innerHTML = ''; adv.classList.add('hidden'); }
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
  if (m.epoch !== undefined && m.epoch !== state.epoch) return;  // 旧文件的迟到消息
  if (m.type === 'progress') {
    setProgress(m.pct, m.detail || '计算中…');
  } else if (m.type === 'parsed') {
    state.beforeDiag = m.diag;
    $('#statsBefore').innerHTML = statRows(m.diag);
    $('#defects').innerHTML = defects(m.diag, m.boundary).map(t => `<li>${t}</li>`).join('');
    $('#fileName').textContent = state.fileName;
  } else if (m.type === 'preview') {
    state.workerReady = true;
    if (m.which === 'before') {
      state.before = { pos: m.pos, nFaces: m.nFaces, bounds: m.bounds || null };
      $('#workspace').classList.remove('hidden');
      $('#transformCard').classList.remove('hidden');
      setActiveView('before');
      showTriangles(m.pos, null, 'before', false, false, m.bounds || null);
      state.busy = false;
      hideProgress();
      const note = m.simplified
        ? `（预览降采样 ${m.nFaces.toLocaleString()} / ${m.fullFaces.toLocaleString()} 面）`
        : '';
      $('#fileMeta').textContent = `${state.fileSize} · ${state.beforeDiag.faces.toLocaleString()} 面 ${note}`;
      $('#workspace').scrollIntoView({ behavior: 'smooth', block: 'start' });
    } else {
      state.after = { pos: m.pos, nFaces: m.nFaces, bounds: m.bounds || null };
      setActiveView('after');
      showTriangles(m.pos, null, 'after', false, false, m.bounds || null);
      state.busy = false;
      $('#btnRepair').disabled = false;
      $('#btnRepair').textContent = '开始修复';
    }
  } else if (m.type === 'repaired') {
    state.workerReady = true;
    renderResult(m.diag, m.logs, m.advice);
    state.after = { pos: m.preview.pos, nFaces: m.preview.nFaces, bounds: m.preview.bounds || null };
    state.basePositions = m.preview.pos;
    setActiveView('after');                    // 按钮跟着切，别停在「修复前」
    // 修复完成自动切到修复后时保持同一观察方向/距离，方便和修复前直接对照。
    showTriangles(m.preview.pos, null, 'after', true, false, m.preview.bounds || null);

    // 下载按钮统一走 exportWithTransform：带变换参数时按变换导出
    const stl = new Blob([m.stl], { type: 'model/stl' });
    const base = state.fileName.replace(/\.(stl|obj)$/i, '');
    state.localStlBlob = stl;
    state.localBase = base;
    $('#dlStl').onclick = (ev) => {
      ev.preventDefault();
      if (isIdentity(readTransform())) {
        const a = document.createElement('a');
        a.href = URL.createObjectURL(stl);
        a.download = base + '_fixed.stl';
        a.click();
        setTimeout(() => URL.revokeObjectURL(a.href), 4000);
      } else {
        exportWithTransform('stl');
      }
    };
    $('#dlObj').onclick = (ev) => {
      ev.preventDefault();
      exportWithTransform('obj');
    };
    state.busy = false;
    $('#btnRepair').disabled = false;
    $('#btnRepair').textContent = '开始修复';
    setProgress(100, `完成 · ${m.diag.faces.toLocaleString()} 面`);
    setTimeout(hideProgress, 700);
  } else if (m.type === 'stlBlob') {
    const base = state.fileName.replace(/\.(stl|obj)$/i, '') || 'model';
    const blob = new Blob([m.bytes], { type: 'model/stl' });
    const a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = base + (m.transformed ? '_fixed_xform' : '_fixed') + '.stl';
    a.click();
    setTimeout(() => URL.revokeObjectURL(a.href), 4000);
  } else if (m.type === 'objBlob') {
    const base = state.fileName.replace(/\.(stl|obj)$/i, '') || 'model';
    const a = document.createElement('a');
    a.href = URL.createObjectURL(m.blob);
    a.download = base + (m.transformed ? '_fixed_xform' : '_fixed') + '.obj';
    a.click();
    setTimeout(() => URL.revokeObjectURL(a.href), 4000);
  } else if (m.type === 'error') {
    if (m.epoch !== undefined && m.epoch !== state.epoch) return;
    hideProgress();
    alert('本地计算失败：' + m.message);
    state.busy = false;
    $('#btnRepair').disabled = false;
    $('#btnRepair').textContent = '开始修复';
  }
}

/* ================= 结果渲染 ================= */
function renderResult(d, logs, advice) {
  state.afterDiag = d;
  state.lastAdvice = advice || null;
  $('#statsAfter').innerHTML = statRows(d);
  const residual = defects(d).filter(t => !/未发现明显缺陷/.test(t) && !/独立壳体/.test(t));
  $('#defectsAfter').innerHTML = defects(d).map(t => `<li>${t}</li>`).join('');
  $('#resultCard').classList.remove('hidden');
  // 日志先写入，不能放在任何可能提前 return 的建议分支之后。
  $('#logBox').textContent = (logs || []).join('\n');
  const logDet = $('#logDetails');
  if (logDet && logs && logs.length) logDet.open = true;

  /*
   * 修复建议（不自动执行）。
   * 保细节隐式重建用邻域切平面连续外推封闭缺口；不再输出粗体素台阶。
   * 极小纹理仍可能被平滑，所以只提示，由用户自己决定。
   */
  const advBox = $('#repairAdvice');
  if (advBox) {
    if (advice && (advice.kind === 'voxel_suggest' || advice.kind === 'server_suggest')) {
      const toServer = advice.kind === 'server_suggest';
      advBox.innerHTML = `
        <b>${toServer ? '建议：转到服务器继续修复' : '建议：可尝试「保细节隐式重建」'}</b>
        <p>${advice.message}</p>
        <p class="adv-note">
          ${toServer
            ? '将自动切换到服务器模式并上传当前原始文件，使用更强的候选继续尝试，无需重新选择文件。'
            : '连续隐式重建保留可信原表面，在缺口处按邻域切平面平滑推测封闭，<b>不再产生粗体素马赛克</b>；极小纹理仍可能被平滑，建议预览确认后再导出。'}
        </p>
        <button type="button" id="btnApplyVoxel" class="ghost-btn">
          ${toServer ? '转到服务器并自动上传修复' : '勾选保细节隐式重建并重新修复'}
        </button>`;
      advBox.classList.remove('hidden');
      const btn = $('#btnApplyVoxel');
      if (btn) {
        btn.onclick = async () => {
          if (btn.disabled) return;
          const cb = $('#oVoxel');
          if (cb && !toServer) cb.checked = true;
          if (state.mode === 'local') {
            // 本地模式收到“切到服务器+体素重建”建议：保留同一个 File，
            // 自动切模式→上传→服务器诊断预览→开始修复；无需用户再次选文件。
            const file = state.originalFile;
            if (!file) { alert('原始文件引用已失效，请重新选择文件'); return; }
            btn.disabled = true;
            applyMode('server');
            const uploaded = await handleFile(file);
            if (uploaded && state.mode === 'server' && state.before) {
              await runRepair();
            }
            return;
          }
          const rb = $('#btnRepair');
          if (rb) rb.click();
        };
      }
    } else {
      advBox.innerHTML = '';
      advBox.classList.add('hidden');
    }
  }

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
  // 换文件：视图按钮、几何缓存、基准尺寸、状态令牌全部复位。
  resetModelState();
  state.originalFile = file;
  state.busy = true;       // 解析/首屏完成前不允许重复选文件或切模式
  $('#transformCard').classList.add('hidden');
  $('#fileName').textContent = file.name;
  $('#fileMeta').textContent = fmtBytes(file.size);
  setProgress(4, '读取文件…');

  try {
    if (state.mode === 'server') {
      return await handleServerUpload(file);
    } else {
      await handleLocalUpload(file);
      return true;
    }
  } finally {
    resetInput();          // 允许再次选择同一个文件
  }
}

async function handleLocalUpload(file) {
  const buf = await file.arrayBuffer();
  setProgress(10, '本地解析中（在浏览器 Worker 里跑，页面不会卡）…');
  ensureWorker().postMessage({ type: 'parse', name: file.name, buffer: buf, epoch: state.epoch }, [buf]);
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
    const epoch = state.epoch;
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
      if (epoch !== state.epoch) return resolve(false);
      if (xhr.status !== 200) {
        let msg = xhr.statusText;
        try { msg = JSON.parse(xhr.responseText).detail || msg; } catch (e) { }
        state.busy = false;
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
      finishServerUpload(meta, epoch).then(resolve);
    };

    xhr.onerror = () => {
      clearInterval(parseTimer);
      if (epoch !== state.epoch) return resolve(false);
      state.busy = false;
      hideProgress();
      alert('上传失败：网络错误');
      resolve(false);
    };

    xhr.open('POST', '/api/upload');
    setProgress(2, '准备上传…');
    xhr.send(fd);
  });
}

async function fetchGeometryPayload(jobId, which, lod, epoch) {
  const res = await fetch(`/api/geometry/${jobId}?which=${which}&lod=${lod}`);
  if (!res.ok) throw new Error('geometry ' + res.status);
  const buf = await res.arrayBuffer();
  if (epoch !== state.epoch) return null;
  const d = decodeGeometry(buf);
  return { pos: d.pos, boundaryPos: d.lines, nFaces: d.pos.length / 9 };
}

function setPreviewNote(note) {
  const el = $('#fileMeta');
  if (!el) return;
  const base = el.dataset.baseText || '';
  el.textContent = base + (note || '');
}

/** 低模先到先显示；高模由后台异步拉取并准备，不阻塞首屏和按钮。
 * 所有回调都校验 epoch，旧文件/旧模式的迟到响应直接丢弃。 */
function scheduleFullPreview(which, jobId, epoch, shownFaces, totalFaces) {
  if (!(totalFaces > shownFaces)) {
    setPreviewNote(` · 预览 ${shownFaces.toLocaleString()} 面`);
    return;
  }
  setPreviewNote(` · 快速预览 ${shownFaces.toLocaleString()} 面 · 后台细化高清预览…`);
  (async () => {
    // 先把控制权还给浏览器：低模已经画出来，按钮可点击、切换不卡。
    await new Promise(r => setTimeout(r, 0));
    if (epoch !== state.epoch) return;
    try {
      const full = await fetchGeometryPayload(jobId, which, 'full', epoch);
      if (!full || epoch !== state.epoch) return;
      if (!(full.nFaces > shownFaces)) {
        setPreviewNote(` · 预览 ${full.nFaces.toLocaleString()} 面`);
        return;
      }
      // 切到当前可见视图时才构建并替换；若用户已切到另一个视图，只更新缓存。
      const visible = state.showAfter ? 'after' : 'before';
      state[which] = full;
      if (visible === which) {
        await new Promise(r => requestAnimationFrame(() => setTimeout(r, 0)));
        if (epoch !== state.epoch) return;
        // 等下一帧期间用户可能切走；再次确认仍看该视图，绝不把另一视图覆盖掉。
        if ((state.showAfter ? 'after' : 'before') === which) {
          state.basePositions = full.pos;
          showTriangles(full.pos, full.boundaryPos, which, true);
        }
      }
      setPreviewNote(` · 预览 ${full.nFaces.toLocaleString()} 面` + (full.nFaces < totalFaces ? '（预览降采样）' : ''));
    } catch (e) {
      console.warn('hq preview failed', e);
      if (epoch === state.epoch) setPreviewNote(` · 快速预览 ${shownFaces.toLocaleString()} 面`);
    }
  })();
}

async function finishServerUpload(meta, epoch = state.epoch) {
  if (epoch !== state.epoch) return false;
  state.jobId = meta.id;
  state.beforeDiag = meta.before;
  $('#statsBefore').innerHTML = statRows(meta.before);
  $('#defects').innerHTML = defects(meta.before).map(t => `<li>${t}</li>`).join('');
  $('#workspace').classList.remove('hidden');
  $('#transformCard').classList.remove('hidden');
  const shallow = meta.before && meta.before.shallow ? ' · 快速诊断' : '';
  const metaEl = $('#fileMeta');
  metaEl.dataset.baseText = `${fmtBytes(meta.size)} · ${meta.format} · ${meta.before.faces.toLocaleString()} 面${shallow}`;
  metaEl.textContent = metaEl.dataset.baseText;

  setProgress(75, '加载快速预览…');
  try {
    const low = await fetchGeometryPayload(meta.id, 'before', 'low', epoch);
    if (!low || epoch !== state.epoch) return false;
    state.before = low;
    state.basePositions = low.pos;      // 供本地烘焙
    setActiveView('before');
    showTriangles(low.pos, low.boundaryPos, 'before');
    state.busy = false;
    hideProgress();
    $('#workspace').scrollIntoView({ behavior: 'smooth', block: 'start' });
    scheduleFullPreview('before', meta.id, epoch, low.nFaces, meta.before.faces);
  } catch (e) {
    console.warn('preview failed', e);
    if (epoch === state.epoch) {
      state.busy = false;
      hideProgress();
      alert('预览加载失败：' + e.message);
    }
    return false;
  }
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
  const epoch = state.epoch;
  const btn = $('#btnRepair');
  btn.disabled = true;
  btn.textContent = '修复中…';

  if (state.mode === 'server') {
    await runServerRepair();
  } else {
    btn.textContent = '本地计算中…';
    ensureWorker().postMessage({
      type: 'repair',
      epoch,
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
  '连续隐式重建': '连续隐式重建',
  '平滑': '平滑',
  '减面': '减面',
  '导出': '导出文件',
  '完成': '完成',
};

async function runServerRepair() {
  const btn = $('#btnRepair');
  const epoch = state.epoch;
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
    renderResult(final.after, final.logs || [], final.advice);
    // 修复结果已就绪：立即恢复按钮，别让用户对着"完成"干等预览。
    // 大模型（190 万面）预览要 20+ 秒，之前按钮一直 disabled、文案还是"完成"，
    // 看起来像卡死。
    state.busy = false;
    btn.disabled = false;
    btn.textContent = '开始修复';
    if (epoch !== state.epoch) return;
    setProgress(94, '修复完成 · 正在加载修复后快速预览…');

    try {
      // 先拿低模让结果立刻可见，再后台升级高清预览；按钮此时已经恢复。
      let geo = null;
      try {
        geo = await fetchGeometryPayload(state.jobId, 'after', 'low', epoch);
      } catch (eLow) {
        console.warn('low after preview failed, fallback full', eLow);
      }
      if (!geo && epoch === state.epoch) {
        geo = await fetchGeometryPayload(state.jobId, 'after', 'full', epoch);
      }
      if (geo && epoch === state.epoch) {
        state.after = geo;
        state.basePositions = geo.pos;    // 供本地烘焙
        setActiveView('after');
        showTriangles(geo.pos, geo.boundaryPos, 'after', true);
        scheduleFullPreview('after', state.jobId, epoch, geo.nFaces, final.after.faces);
      }
    } catch (ePreview) {
      console.warn('after preview failed', ePreview);
    }
    if (epoch !== state.epoch) return;

    // 日志单独取（status 响应可能不带）
    try {
      const lg = await fetch(`/api/logs/${state.jobId}`).then(r => r.json());
      $('#logBox').textContent = (lg.logs || final.logs || []).join('\n');
    } catch { }

    $('#dlStl').onclick = (ev) => { ev.preventDefault(); exportWithTransform('stl'); };
    $('#dlObj').onclick = (ev) => { ev.preventDefault(); exportWithTransform('obj'); };
    $('#dlStl').removeAttribute('href');
    $('#dlObj').removeAttribute('href');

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

/* ================= 变换（旋转 + 按 mm 缩放） ================= */
/*
 * 设计要点：预览不重算几何。
 *
 * 旋转和缩放都能用 three.js 的矩阵表达：直接设 group.rotation / group.scale，
 * 由 GPU 在绘制时应用。几百万面也是零额外开销 —— 顶点数组一个字节都不动。
 *
 * 只有「导出」才需要把变换烘焙成真实坐标（worker / 服务端做），
 * 因为 STL/OBJ 里没有变换矩阵这个概念。
 */

const DEG = Math.PI / 180;

/** 读面板：缩放输入的是目标尺寸 mm，返回倍率 */
function readTransform() {
  const okNum = (v, d) => (Number.isFinite(v) && v > 0 ? v : d);
  const orig = state.origSize || {};
  // 原始尺寸本身可能就是脏的（首帧还没量出来），逐轴消毒
  const origArr = [okNum(orig.x, 1), okNum(orig.y, 1), okNum(orig.z, 1)];

  const mm = ['mx', 'my', 'mz'].map((id, i) => {
    const el = $('#' + id);
    if (!el) return origArr[i];
    return okNum(Number(el.value), origArr[i]);
  });
  const ratio = mm.map((t, i) => {
    const r = origArr[i] > 1e-9 ? t / origArr[i] : 1;
    return Number.isFinite(r) && r > 0 ? r : 1;
  });

  const ang = ['rx', 'ry', 'rz'].map((id) => {
    const el = $('#' + id);
    const v = el ? Number(el.value) : 0;
    return Number.isFinite(v) ? v : 0;
  });

  return {
    scale: ratio,
    rotate: ang,
    translate: [0, 0, 0],
    pivot: $('#pivot')?.value || 'center',
    targetMm: mm,
    uniform: !!$('#uniformScale')?.checked,
  };
}

/** 当前变换是否等于「不变」 */
function isIdentity(t) {
  return t.scale.every((v) => Math.abs(v - 1) < 1e-4)
    && t.rotate.every((v) => Math.abs(v) < 1e-9);
}

/** 面板下方的说明文字 */
function updateXformInfo() {
  const el = $('#xformInfo');
  if (!el) return;
  const t = readTransform();

  const sizeChanged = t.targetMm.some((v, i) => {
    const o = [state.origSize?.x, state.origSize?.y, state.origSize?.z][i];
    return o > 1e-9 && Math.abs(v - o) > 0.011;
  });
  const rotChanged = t.rotate.some((v) => Math.abs(v) > 1e-9);

  if (!sizeChanged && !rotChanged) {
    el.textContent = '当前：未变换（导出与修复结果一致）';
    el.className = 'mode-hint';
    return;
  }

  const parts = [];
  if (sizeChanged) {
    parts.push(`尺寸 ${t.targetMm.map((v) => v.toFixed(2)).join(' × ')} mm`);
  }
  if (rotChanged) {
    parts.push(`旋转 ${t.rotate.map((v) => v + '°').join(' / ')}`);
  }
  el.textContent = '当前：' + parts.join(' · ');
  el.className = 'mode-hint server';
}

/* ---------------- 预览：只改 group 的矩阵（GPU，零顶点运算） ---------------- */

/**
 * 遍历真实顶点，算变换后包围盒的最低 y（相对几何中心）。
 *
 * 只做一次线性遍历，不分配大对象、不重建几何。
 * 172 万顶点约 50ms，远快于重建 BufferGeometry 的 2.6 秒。
 *
 * 返回 null 表示没有可用顶点（此时退回角点法）。
 */
function computeRealLowestZ(sc, rot, center) {
  const pos = state.before?.pos || state.basePositions
    || (state.after?.pos);
  if (!pos) return null;

  /*
   * 注意：state.before.pos 与 BufferGeometry 共用同一个 Float32Array，
   * 而 buildView 里 geom.translate(-center) 会**原地修改**它。
   * 所以这个数组已经是「中心=原点」的坐标，不能再减一次 center。
   */
  const c = { x: 0, y: 0, z: 0 };

  const rx = rot[0] * DEG, ry = rot[1] * DEG, rz = rot[2] * DEG;
  const cx = Math.cos(rx), sx = Math.sin(rx);
  const cy = Math.cos(ry), sy = Math.sin(ry);
  const cz = Math.cos(rz), sz = Math.sin(rz);

  /*
   * 取旋转矩阵第三行（世界 z 分量）—— Z 才是高低方向。
   * 早先取第二行算的是 y，导致贴地算在了错误的轴上。
   */
  const m20 = sx * sz - cx * sy * cz;
  const m21 = sx * cz + cx * sy * sz;
  const m22 = cx * cy;

  const nv = (pos.length / 3) | 0;
  let minZ = Infinity;
  for (let i = 0; i < nv; i++) {
    const x = (pos[i * 3] - c.x) * sc[0];
    const y = (pos[i * 3 + 1] - c.y) * sc[1];
    const z = (pos[i * 3 + 2] - c.z) * sc[2];
    const wz = m20 * x + m21 * y + m22 * z;
    if (wz < minZ) minZ = wz;
  }
  return Number.isFinite(minZ) ? minZ : null;
}

function applyXformToView(refitCamera = true, opts = {}) {
  const t = readTransform();
  if (!state.extras || !state.origSize) return;
  const rotateOnly = !!opts.rotateOnly;
  let localScale, worldSize;
  if (rotateOnly) {
    // 只改旋转：保持模型当前局部轴缩放（物理尺寸不被旋转扭曲）；
    // 世界包围盒随姿态变化，随后把面板 XYZ 同步为实际新值。
    const gt = state.extras.readGroupTransform?.();
    localScale = gt ? [gt.scale.x, gt.scale.y, gt.scale.z] : [1, 1, 1];
    const ext = localScaleWorldExtents(state.origSize, t.rotate, localScale);
    worldSize = { x: ext[0], y: ext[1], z: ext[2] };
  } else {
    // 改尺寸/重新贴地：面板 XYZ 是目标世界包围盒，预览/导出用同一个求解器。
    const solved = solveTargetLocalScale(state.origSize, t.rotate, t.targetMm, t.uniform);
    localScale = solved.scale;
    worldSize = { x: solved.worldSize[0], y: solved.worldSize[1], z: solved.worldSize[2] };
  }

  /*
   * 预览只改 group 的矩阵 —— GPU 在绘制时应用，顶点数组一个字节都不动。
   * 172 万面的模型改参数也是即时响应，不会卡。
   *
   * 数学与导出完全等价（都是 R·S·v），所以「看到的」就是「导出的」。
   */
  /*
   * 输入当下用「角点法」快速贴地（O(1)），保证打字/拖动不卡；
   * 停顿 250ms 后再用真实顶点精确校正一次。
   *
   * 之前每次 input 都遍历 172 万顶点（50ms），
   * 连续输入时主线程被占满 —— 这就是"输入极其卡顿"的原因。
   */
  state.extras.setFromParams(localScale, t.rotate, {
    baseSize: state.origSize,
    dropToGround: true,
    lowestZ: null,          // null → 内部退回角点法（快）
  });

  // 面板 XYZ 始终显示预览的真实世界包围盒。旋转会改变世界轴向跨度，
  // 因此旋转后同步更新；独立 XYZ 在奇异姿态不可达时也回写真实达到值。
  const setPanel = (id, v) => { const el = $('#' + id); if (el) el.value = +Number(v).toFixed(2); };
  setPanel('mx', worldSize.x); setPanel('my', worldSize.y); setPanel('mz', worldSize.z);
  state.lastWorldSize = worldSize;

  // 停顿后精确校正
  if (state._preciseTimer) clearTimeout(state._preciseTimer);
  state._preciseTimer = setTimeout(() => {
    state._preciseTimer = null;
    const tt = readTransform();
    const gtNow = state.extras.readGroupTransform?.();
    const curScale = gtNow ? [gtNow.scale.x, gtNow.scale.y, gtNow.scale.z] : localScale;
    const precise = computeRealLowestZ(curScale, tt.rotate, state.origCenter);
    if (Number.isFinite(precise)) {
      state.extras.dropPrecisely?.();
      refreshSizeHud();
    }
  }, 250);

  refreshSizeHud(worldSize);
  updateXformInfo();
  if (refitCamera) fitCameraToModel();
  requestRender();
}

/**
 * 按当前模型尺寸调整相机距离，保持观察方向不变。
 *
 * 用当前相机到目标的向量做单位方向，乘上「刚好装下模型」的距离。
 */
function fitCameraToModel() {
  /*
   * 用「原始尺寸 × 当前倍率」估算包围盒，**不调 measureSize**。
   *
   * measureSize 要遍历 516 万顶点（实测 76ms），
   * 每次 input 都调它 → 每敲一个字符卡 700ms。
   * 旋转后的世界包围盒无法精确解析，但取景只要「大致装得下」，
   * 用对角线上界（旋转不会超过它）完全够用。
   */
  const o = state.origSize;
  if (!o) return;

  /*
   * 优先用 group 的真实 scale —— 拖拽手柄时 group 已经变了，
   * 而面板值要到 mouseUp 才同步。用面板值会让相机按旧尺寸取景，
   * 表现为"拖完视角突然拉到很大"。
   */
  const gt = state.extras?.readGroupTransform?.();
  let sx, sy, sz;
  if (gt) {
    sx = o.x * gt.scale.x;
    sy = o.y * gt.scale.y;
    sz = o.z * gt.scale.z;
  } else {
    const t = readTransform();
    sx = o.x * t.scale[0];
    sy = o.y * t.scale[1];
    sz = o.z * t.scale[2];
  }
  const diag = Math.sqrt(sx * sx + sy * sy + sz * sz) || 1;

  const need = (diag / (2 * Math.tan(camera.fov * Math.PI / 360))) * 1.9;
  // Z-up：竖直方向是 z，观察中心取高度一半
  const center = new THREE.Vector3(0, 0, sz / 2);

  const dir = camera.position.clone().sub(controls.target);
  const len = dir.length();
  if (len < 1e-9) return;
  dir.normalize();

  const moved = center.distanceTo(controls.target);
  const resized = Math.abs(len - need) / Math.max(need, 1e-9);
  if (moved < diag * 0.02 && resized < 0.12) return;

  controls.target.copy(center);
  camera.position.copy(center).addScaledVector(dir, need);
  camera.near = Math.max(need / 2000, 1e-4);
  camera.far = need * 30;
  camera.updateProjectionMatrix();
  controls.update();
  requestRender();
}

/**
 * 刷新右下角尺寸 HUD。
 *
 * 用「实测世界包围盒」而不是「原始尺寸 × 倍率」——
 * 模型旋转后包围盒的投影尺寸会变（比如 100×60 转 45° 后是 113×113），
 * 用倍率算出来的数字和眼睛看到的不一致，会让人以为缩放没生效。
 */
/**
 * 刷新右下角尺寸 HUD。
 *
 * 直接显示「面板里的目标尺寸」—— 这是用户输入的值，也是导出的实际尺寸。
 * 不去 measureSize：
 *   ① showTriangles 为渲染把几何居中，量到的坐标不是模型坐标
 *   ② 量几何会有时序问题（消息还没到就量了旧几何），HUD 滞后一拍
 *
 * 只有「没有任何目标值」时（首次加载）才用 origSize 兜底。
 */
function refreshSizeHud(measured = null) {
  if (!state.extras) return;

  // 优先显示真实预览的世界包围盒（旋转后的轴向跨度/奇异姿态近似值），
  // 不再把面板里未经验证的目标数字直接当 HUD。
  if (measured && Number.isFinite(measured.x) && Number.isFinite(measured.y) && Number.isFinite(measured.z)) {
    state.extras.setModelSize(measured, { rebuildGrid: false });
    return;
  }

  const el = (id) => $('#' + id);
  const okNum = (v) => Number.isFinite(v) && v > 0;
  const mm = ['mx', 'my', 'mz'].map((id) => Number(el(id)?.value));
  if (mm.every(okNum)) {
    state.extras.setModelSize({ x: mm[0], y: mm[1], z: mm[2] },
                              { rebuildGrid: false });
    return;
  }

  if (state.origSize) {
    state.extras.setModelSize(state.origSize, { rebuildGrid: false });
  }
}

/** 记录原始尺寸（每次加载新几何时调） */
/**
 * 记录未变换的原始几何尺寸（缩放基准）。
 *
 * @param {object} size       {x,y,z}
 * @param {boolean} resetPanel 是否把面板重置成原始值
 *   只在「换了一个文件」时为 true。
 *   同一文件的「修复前/修复后」切换、重新修复，都必须保留用户已设的
 *   变换参数 —— 否则用户填好 X=155 一点修复就被打回 11。
 */
/**
 * 记录未变换的原始几何尺寸与位置（变换基准）。
 *
 * @param {object} view  buildView 的返回值：{ size: Vector3, min: {x,y,z}, ... }
 *   —— 几何保持原始坐标，所以除了尺寸还必须记住左下角，
 *      否则绕中心旋转的补偿量算错（会出现 NaN / 模型飞走）。
 */
function captureOrigSize(view, resetPanel = false, keepUserSize = false) {
  const size = view.size || view;
  state.origSize = { x: size.x, y: size.y, z: size.z };
  state.origMin = view.min ? { ...view.min } : { x: 0, y: 0, z: 0 };
  /*
   * 几何中心（原始坐标）。
   * buildView 会把几何平移到「中心=原点」，但顶点数组本身没变，
   * 所以遍历原始顶点时要减去这个中心才能与渲染坐标对齐。
   */
  // 顶点数组已被 geom.translate 原地居中，无需再记中心
  state.origCenter = { x: 0, y: 0, z: 0 };
  state.extras?.setBaseSize?.(state.origSize, state.origMin);

  const set = (id, v) => { const el = $('#' + id); if (el) el.value = +v.toFixed(2); };
  if (resetPanel) {
    set('mx', size.x); set('my', size.y); set('mz', size.z);
    ['rx', 'ry', 'rz'].forEach((id) => { const el = $('#' + id); if (el) el.value = 0; });
  } else if (!keepUserSize) {
    set('mx', size.x); set('my', size.y); set('mz', size.z);
  }
}

/* ---------------- 导出的兜底实现（浏览器端烘焙） ---------------- */

/**
 * 把扁平三角形坐标按参数烘焙成新坐标。
 * 只有本地模式导出的极端兜底会用到；主路径交给 worker。
 */

/** 导出：把变换烘焙成真实坐标后下载 */
function exportWithTransform(fmt) {
  const t = readTransform();
  const key = state.showAfter && state.after ? 'after' : 'before';
  const base = state.fileName.replace(/\.(stl|obj)$/i, '') || 'model';
  const suffix = isIdentity(t) ? '_fixed' : '_fixed_xform';

  /*
   * 导出用与预览相同的参数（倍率 + 旋转 + 贴地）。
   *
   * 预览 = three.js 的 TRS 矩阵，导出 = transformMesh 烘焙，
   * 两者数学等价（都是 R·S·v + const），所以数字一致。
   * 参数必须同源：都来自 readTransform()。
   */
  const payload = {
    scale: t.scale,
    rotate: t.rotate,
    targetMm: t.targetMm,
    uniform: t.uniform,
    drop: true,
    pivot: t.pivot,
  };

  if (state.mode === 'local') {
    // 顶点在 worker 里，交给 worker 烘焙
    ensureWorker().postMessage({
      type: fmt === 'obj' ? 'exportObj' : 'exportStl',
      transform: isIdentity(t) ? null : payload,
    });
    return;
  }

  // 服务端模式：顶点在主线程，本地烘焙后直接生成文件
  const srcPos = state.basePositions
    || (key === 'after' ? state.after?.pos : state.before?.pos);
  if (!srcPos) {
    alert('还没有可导出的几何，请先完成修复');
    return;
  }

  const res = isIdentity(t)
    ? { verts: srcPos }
    : transformMesh({ verts: srcPos, faces: null }, payload);

  downloadFromPositions(res.verts, fmt, `${base}${suffix}`);
}

/** 把内存里的顶点直接写成 STL/OBJ 并下载（服务端模式复用预览结果） */
function downloadFromPositions(pos, fmt, baseName) {
  const nTri = (pos.length / 9) | 0;

  /*
   * 最后一道保险：写出前再贴地一次。
   *
   * 变换烘焙里已经做过 drop，但服务端返回的几何可能带整体偏移，
   * 而且 showTriangles 会为了渲染做居中 —— 两者叠加会让导出文件
   * 的 minZ 不为 0。这里按最终顶点再压一次，保证
   * 「导出的模型底面就在 y=0」。
   */
  // Z 是高低方向：按 z 压到 0
  let minZ = Infinity;
  for (let i = 2; i < pos.length; i += 3) if (pos[i] < minZ) minZ = pos[i];
  let coords = pos;
  if (Number.isFinite(minZ) && Math.abs(minZ) > 1e-9) {
    coords = new Float32Array(pos);
    for (let i = 2; i < coords.length; i += 3) coords[i] -= minZ;
  }

  let blob;

  if (fmt === 'stl') {
    const buf = new ArrayBuffer(84 + nTri * 50);
    const dv = new DataView(buf);
    const enc = new TextEncoder().encode('binary STL');
    for (let i = 0; i < enc.length && i < 80; i++) dv.setUint8(i, enc[i]);
    dv.setUint32(80, nTri, true);
    let off = 84;
    for (let t = 0; t < nTri; t++) {
      // 法向留 0，切片软件会自己算
      dv.setFloat32(off, 0, true);
      dv.setFloat32(off + 4, 0, true);
      dv.setFloat32(off + 8, 0, true);
      off += 12;
      for (let k = 0; k < 3; k++) {
        dv.setFloat32(off, coords[t * 9 + k * 3], true);
        dv.setFloat32(off + 4, coords[t * 9 + k * 3 + 1], true);
        dv.setFloat32(off + 8, coords[t * 9 + k * 3 + 2], true);
        off += 12;
      }
      dv.setUint16(off, 0, true);
      off += 2;
    }
    blob = new Blob([buf], { type: 'model/stl' });
  } else {
    const lines = [];
    for (let t = 0; t < nTri; t++) {
      for (let k = 0; k < 3; k++) {
        lines.push(`v ${coords[t * 9 + k * 3]} ${coords[t * 9 + k * 3 + 1]} ${coords[t * 9 + k * 3 + 2]}`);
      }
    }
    for (let t = 0; t < nTri; t++) {
      lines.push(`f ${t * 3 + 1} ${t * 3 + 2} ${t * 3 + 3}`);
    }
    blob = new Blob([lines.join('\n')], { type: 'model/obj' });
  }

  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = `${baseName}.${fmt}`;
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 5000);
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
  // “重置视角”才重新取景；普通修复前/后切换不重置相机。
  switchView(state.showAfter && state.after ? 'after' : 'before', false);
});
/** 同步「修复前/修复后」按钮的激活态（修复完成后要自动切到「修复后」） */
function setActiveView(v) {
  $$('.seg button').forEach(b => b.classList.toggle('active', b.dataset.view === v));
  state.showAfter = v === 'after';
}

/** 切到指定视图。命中缓存时只换 group 子节点，不会重建几何。
 * 默认保持相机方向/距离（修复前后对比时不跳视角）；仅“重置视角”传 false。 */
function switchView(v, keepCamera = true) {
  if (v === 'after' && !state.after) { alert('请先执行修复'); return; }
  const target = v === 'after' ? state.after : state.before;
  if (!target) return;
  setActiveView(v);
  showTriangles(target.pos, target.boundaryPos, v, keepCamera);
}

$$('.seg button').forEach(btn => btn.addEventListener('click', () => switchView(btn.dataset.view)));

/* 拖拽手柄模式切换 */
$$('#gizmoBar button').forEach((btn) => {
  btn.addEventListener('click', () => setGizmoMode(btn.dataset.gizmo));
});

/* ---------------- 手柄拖完后同步到面板 ---------------- */
if (state.extras) {
state.extras.transformControls.addEventListener('mouseUp', () => {
    /*
     * 手柄松手 → 回写面板。
     *
     * 必须用 group 的真实状态（readGroupTransform），
     * 不能用 proxy —— proxy 只存「相对基准的增量」：
     *   proxy.scale 恒为 1  → 面板 mm 会被写成 原始尺寸（看起来被"还原"）
     *   proxy.rotation 从 0 起 → 角度不是真实值
     */
    const gt = state.extras.readGroupTransform?.();
    if (!gt) return;

    const snap = Number($('#snapDeg')?.value) || 0;
    const set = (id, v) => { const el = $('#' + id); if (el) el.value = v; };

    /* ---- 旋转：优先识别「绕单轴」的精确解 ---- */
    const deg = solveAxisRotation(gt.quaternion);
    set('rx', roundDeg(deg[0], snap));
    set('ry', roundDeg(deg[1], snap));
    set('rz', roundDeg(deg[2], snap));

    /* ---- 尺寸：同步为预览真实世界包围盒 XYZ（旋转后按新姿态的轴向跨度） ---- */
    if (state.origSize) {
      const measured = state.extras?.measureSize?.();
      if (measured) {
        set('mx', +measured.x.toFixed(2));
        set('my', +measured.y.toFixed(2));
        set('mz', +measured.z.toFixed(2));
        state.lastWorldSize = measured;
      }
    }

    // 松手后用真实顶点精确贴地
    state.extras?.dropPrecisely?.();
    refreshSizeHud(state.lastWorldSize);
    updateXformInfo();
    fitCameraToModel();
  });

/**
 * 把四元数还原成「绕 XYZ 的旋转角度」，尽量识别成单轴。
 *
 * 为什么需要专门处理：
 *   直接 new Euler().setFromQuaternion(q, 'XYZ') 在角度接近 90° 时，
 *   分解结果会把旋转摊到别的轴上。用户明明只拖了 X 轴，
 *   却看到 ry/rz 也变成非零 —— 而且回填面板后再应用一次，
 *   姿态就真的变了（这就是"拽 X 轴旋转、YZ 会变化"）。
 *
 * 做法：
 *   先试「只绕某一轴」是否能拟合出这个四元数（误差 < 0.1°）；
 *   能就用那个解。否则退回标准 XYZ 欧拉分解。
 */
function solveAxisRotation(q) {
  const qn = q.clone().normalize();

  for (let axis = 0; axis < 3; axis++) {
    const comp = [qn.x, qn.y, qn.z][axis];
    const angle = 2 * Math.atan2(comp, qn.w);
    const e = [0, 0, 0];
    e[axis] = angle;
    const test = new THREE.Quaternion().setFromEuler(
      new THREE.Euler(e[0], e[1], e[2], 'XYZ'));
    if (Math.abs(test.dot(qn)) > 0.9999985) {   // ≈ 0.1° 以内
      return e.map((v) => v * 180 / Math.PI);
    }
  }

  const eul = new THREE.Euler().setFromQuaternion(qn, 'XYZ');
  return [eul.x * 180 / Math.PI, eul.y * 180 / Math.PI, eul.z * 180 / Math.PI];
}

/** 归一到 (-180, 180]，并按吸附步长取整 */
function roundDeg(deg, snap) {
  let d = deg;
  if (snap > 0) d = Math.round(d / snap) * snap;
  d = ((d + 180) % 360 + 360) % 360 - 180;
  return +d.toFixed(2);
}
}

/* ---------------- 面板输入 → 实时预览 ---------------- */
const XFORM_INPUTS = ['mx', 'my', 'mz', 'rx', 'ry', 'rz'];
XFORM_INPUTS.forEach((id) => {
  const el = $('#' + id);
  if (!el) return;
  el.addEventListener('input', () => {
    /*
     * 顺序很重要：**先**做等比同步，**再**渲染。
     *
     * 早先两者是分开注册的两个 input 监听，applyXformToView 先跑，
     * 此时 Y/Z 输入框还是旧值 → 渲染出"只有一个轴变化"的中间态，
     * 而面板数字随后才被改成正确值 —— 面板对、画面错。
     */
    if (id === 'mx' || id === 'my' || id === 'mz') {
      syncUniformMm(id);
      applyXformToView(true, { rotateOnly: false });
    } else {
      applyXformToView(true, { rotateOnly: true });
    }
  });
  if (id.startsWith('r')) {
    el.addEventListener('blur', () => {
      const snap = Number($('#snapDeg')?.value) || 0;
      const v = Number(el.value);
      if (snap > 0 && Number.isFinite(v)) {
        el.value = Math.round(v / snap) * snap;
        applyXformToView(true, { rotateOnly: true });
      }
    });
  }
});

/* 吸附步长：改变时同时作用于拖拽手柄与手动输入 */
$('#snapDeg')?.addEventListener('change', () => {
  const snap = Number($('#snapDeg').value) || 0;
  state.extras?.setRotationSnap(snap);
  // 把当前角度就地归整
  ['rx', 'ry', 'rz'].forEach((id) => {
    const el = $('#' + id);
    const v = Number(el.value);
    if (snap > 0 && Number.isFinite(v)) el.value = Math.round(v / snap) * snap;
  });
  applyXformToView(true, { rotateOnly: true });
});

/* 等比缩放：改一个尺寸框，另外两个按相同比例跟随 */
$('#uniformScale')?.addEventListener('change', () => {
  const on = $('#uniformScale').checked;
  state.extras?.setUniformScale(on);
  if (on) {
    // 开启时立刻用 X 的比例把 Y/Z 拉齐
    syncUniformMm('mx');
    applyXformToView();
  }
});

/**
 * 等比缩放联动（mm 版）。
 *
 * 基于「原始尺寸」算比例，而不是直接抄数值：
 *   原始 60×120×30，把 X 改成 120（2 倍）
 *   → Y 变 240、Z 变 60
 * 直接抄数值会得到 120×120×120，那就不是"等比"了。
 */
/*
 * 等比联动时，改写其它输入框会派发 input 事件，
 * 又反过来触发 syncUniformMm，三轴互相覆盖 → 最终变成非等比。
 * 这个标记让「被本函数改写」的那两次 input 不参与联动。
 */
let uniformSilent = false;

function syncUniformMm(srcId) {
  if (uniformSilent) return;
  if (!$('#uniformScale')?.checked) return;

  const orig = state.origSize;
  if (!orig) return;
  // 等比基准必须是“当前旋转姿态下、未缩放时的世界包围盒”，不是模型自身原始XYZ。
  // 否则旋转90°后再输 X，会把世界X写成世界Z的尺寸，面板与预览错位。
  const rotNow = ['rx', 'ry', 'rz'].map((id) => Number($('#' + id)?.value) || 0);
  const baseWorld = solveTargetLocalScale(orig, rotNow, null).rotatedBase;
  const base = { x: baseWorld[0], y: baseWorld[1], z: baseWorld[2] };

  const axisOf = { mx: 'x', my: 'y', mz: 'z' };
  const fieldOf = { x: 'mx', y: 'my', z: 'mz' };
  const srcAxis = axisOf[srcId];
  if (!srcAxis) return;

  const srcOrig = base[srcAxis];
  const srcVal = Number($('#' + srcId).value);
  if (!(srcOrig > 1e-9) || !(srcVal > 0)) return;

  const k = srcVal / srcOrig;

  /*
   * 关键：改写其它两轴期间屏蔽联动，
   * 否则它们各自派发 input 又反弹回来，三轴互相覆盖 → 变形。
   */
  uniformSilent = true;
  try {
    for (const ax of ['x', 'y', 'z']) {
      if (ax === srcAxis) continue;
      const el = $('#' + fieldOf[ax]);
      if (el) el.value = +(base[ax] * k).toFixed(2);
    }
  } finally {
    uniformSilent = false;
  }
}

$('#pivot')?.addEventListener('change', applyXformToView);

/* 归零 */
$('#btnResetXform')?.addEventListener('click', () => {
  if (state.origSize) {
    const set = (id, v) => { const el = $('#' + id); if (el) el.value = +v.toFixed(2); };
    set('mx', state.origSize.x);
    set('my', state.origSize.y);
    set('mz', state.origSize.z);
  }
  ['rx', 'ry', 'rz'].forEach((id) => { const el = $('#' + id); if (el) el.value = 0; });
  state.extras?.resetObjectTransform?.();
  applyXformToView();
});

$$('#modeSwitch button').forEach(btn => btn.addEventListener('click', async () => {
  if (state.busy) { alert('正在处理中，请稍候再切换模式'); return; }
  const mode = btn.dataset.mode;
  if (mode === state.mode) return;
  applyMode(mode);
  // 切换模式后彻底清空模型、结果、缓存、按钮和异步任务令牌（两种模式数据源不同）
  if (state.fileName) {
    resetModelState();
    $('#transformCard').classList.add('hidden');
    state.originalFile = null;
    hideProgress();
  }
}));

// 调试/自动化测试用：暴露内部状态（只读约定，不要依赖它做业务）
window.__stlrepair = { state, readTransform, exportWithTransform, renderer, scene, camera, requestRender };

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
