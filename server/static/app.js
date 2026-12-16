/**
 * STL / OBJ 修复 —— 前端（双模式：本地计算 / 服务器高精度）
 *
 * 本地模式：meshcore.js + meshparse.js + repair-worker.js，全部在浏览器 Worker 里跑
 * 服务器模式：调 /api/*，服务端用 MeshLab + MeshFix
 */
import * as THREE from 'three';
import { OrbitControls } from 'three/addons/controls/OrbitControls.js';
import { initViewerExtras } from './viewer-extras.js';
import { transformMesh } from './meshcore.js';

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
  afterPending: false,    // 修复后全精度预览是否仍在后台加载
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
function buildView(pos, boundaryPos) {
  const geom = new THREE.BufferGeometry();
  geom.setAttribute('position', new THREE.BufferAttribute(pos, 3));
  geom.computeVertexNormals();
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
  const ctr = new THREE.Vector3();
  geom.boundingBox.getCenter(ctr);
  geom.translate(-ctr.x, -ctr.y, -ctr.z);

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

  const size = new THREE.Vector3();
  geom.boundingBox.getSize(size);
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
/**
 * 把 group 的子节点切换到指定缓存条目（零 GPU 重传）。
 *
 * 做法：所有缓存条目都挂在 group 下，只改 visible。
 * 这样 GPU 缓冲只上传一次，切换视图是纯属性赋值（微秒级）。
 */
function switchGroupTo(entry) {
  const wanted = new Set();
  if (entry.obj) wanted.add(entry.obj);
  if (entry.lines) wanted.add(entry.lines);

  // 把所有缓存条目挂到 group（首次），并按是否属于当前视图设可见性
  for (const k in state.built) {
    const e = state.built[k];
    if (!e || !e.obj) continue;
    if (!e.obj.parent) group.add(e.obj);
    if (e.lines && !e.lines.parent) group.add(e.lines);
  }
  // 只处理「本函数挂上去的」缓存对象，别碰地面网格/手柄等其它子节点
  for (const k in state.built) {
    const e = state.built[k];
    if (!e || !e.obj) continue;
    const on = wanted.has(e.obj);
    e.obj.visible = on;
    if (e.lines) e.lines.visible = on;
  }
  requestRender();
}

function showTriangles(pos, boundaryPos, key, keepCamera = false, skipCapture = false) {
  const cacheKey = key || null;

  if (cacheKey && state.built[cacheKey] && state.built[cacheKey].posRef === pos) {
    const _t0 = performance.now();
    const cached = state.built[cacheKey];
    /*
     * 零成本切换：两个视图都留在 group 里，只切换 visible。
     *
     * 原来每次 clearGroup() + group.add() 会让 three.js 把
     * 79MB 顶点缓冲重新提交给 GPU（220万面），主线程和 GPU 都要卡几秒。
     * 现在把「当前视图」的 children 置为可见、其它的隐藏，
     * GPU 缓冲只在首次 buildView 时上传一次。
     */
    switchGroupTo(cached);
    frameCamera(cached.size, keepCamera);
    /*
     * 缓存命中时也必须把 extras 挂到新对象上。
     *
     * 原来这里直接 return，手柄仍指向「切换前那个 mesh」——
     * 表现是拖拽手柄没反应、尺寸 HUD 不动，用户感觉「切换后卡住了」。
     * 这里只做 attach（轻量：改 TransformControls 的目标），
     * 不重建地面网格、不重算 origSize。
     */
    if (state.extras) {
      state.extras.attach(cached.obj);
      state.extras.setEnabled(true);
      state.extras.setMode('rotate');
      refreshSizeHud();
    }
    if (window.__STL_PERF__) {
      console.debug(`[perf] showTriangles 缓存命中(${cacheKey}) `
        + `${(performance.now() - _t0).toFixed(1)}ms · `
        + `${cached.size ? Math.round(cached.size.x) + 'mm' : ''}`);
    }
    return;
  }

  const _tb = performance.now();
  const view = buildView(pos, boundaryPos);
  if (window.__STL_PERF__) {
    console.debug(`[perf] buildView(${cacheKey}) ${(performance.now() - _tb).toFixed(1)}ms `
      + `· ${(pos.length / 9).toLocaleString()} 面`);
  }
  if (cacheKey) {
    // 同一个 key 的旧缓存要释放掉，否则内存翻倍
    const oldEntry = state.built[cacheKey];
    if (oldEntry) {
      // 先从 group 摘下来再释放，避免残留引用
      if (oldEntry.obj && oldEntry.obj.parent) {
        oldEntry.obj.parent.remove(oldEntry.obj);
      }
      if (oldEntry.lines && oldEntry.lines.parent) {
        oldEntry.lines.parent.remove(oldEntry.lines);
      }
      disposeEntry(oldEntry);
    }
    state.built[cacheKey] = { ...view, posRef: pos };
  }

  /*
   * 注意：这里不再 clearGroup(true)。
   *
   * 原来的 clearGroup(true) 会把「另一个视图」的缓存对象也从 group 摘掉
   * 并销毁材质/几何 —— 但只要用户切回去，就得重新 buildView，
   * 660 万顶点 computeVertexNormals + GPU 上传要卡好几秒。
   *
   * 现在所有缓存条目都留在 group 里，用 visible 切换。
   */
  switchGroupTo(cacheKey ? state.built[cacheKey] : view);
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
      /*
       * 同一文件修复后几何尺寸会变（本模型 515×277×388 → 279×84×385）。
       * 面板里的 mm 值若还是首次加载时的默认值（没被用户改过），必须
       * 跟着新基准更新；否则 readTransform 会把「原始尺寸/修复后尺寸」
       * 当成缩放倍率，预览和导出都会被非等比拉伸（实测面积 22.4 万→63 万）。
       * 用户手动改过的目标尺寸则保留，仍按绝对 mm 生效。
       */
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
    // 手柄默认就开放旋转，不用先点按钮
    state.extras.setEnabled(true);
    state.extras.setMode('rotate');
    /*
     * 只有「原始几何」上来时才重放变换。
     *
     * skipCapture=true 表示这次显示的是「变换预览的结果」，
     * 它本身就是变换后的产物 —— 再调 applyXformToView 会形成
     * 无限循环（每次烘焙又触发新的烘焙），实测把 155 涨到 11200。
     */
    if (!skipCapture && state.origSize && state.origSize.x > 1e-9) {
      applyXformToView(true);
    }
    /*
     * HUD 放在 applyXformToView 之后刷新。
     * 早先是 setModelSize(view.size) 在前 —— 那是「几何自身尺寸」，
     * 会在变换应用后把刚算好的目标尺寸覆盖掉，表现就是 HUD 慢一拍。
     * refreshSizeHud 读的是面板目标值，是权威数据。
     */
    refreshSizeHud();
    const gb = $('#gizmoBar');
    if (gb) {
      gb.classList.remove('hidden');
      gb.querySelectorAll('button').forEach(
        (b) => b.classList.toggle('active', b.dataset.gizmo === 'rotate'));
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
    state.workerReady = true;
    if (m.which === 'before') {
      state.before = { pos: m.pos, nFaces: m.nFaces };
      $('#workspace').classList.remove('hidden');
      $('#transformCard').classList.remove('hidden');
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
      showTriangles(m.pos, null, 'after', true);   // 保留观察角度
      state.busy = false;
      $('#btnRepair').disabled = false;
      $('#btnRepair').textContent = '开始修复';
    }
  } else if (m.type === 'repaired') {
    state.workerReady = true;
    renderResult(m.diag, m.logs, m.advice);
    state.after = { pos: m.preview.pos, nFaces: m.preview.nFaces };
    setActiveView('after');                    // 按钮跟着切，别停在「修复前」
    showTriangles(m.preview.pos, null, 'after', true);   // 保留观察角度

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
  /*
   * 日志必须在任何「提前 return」的建议分支之前写入并展开。
   * 旧代码把 logBox 赋值放在函数最底部，而本地模式修不好时会在
   * 第 637 行 return 出去，于是 Worker 明明生成了 logs、结果卡却永远空白。
   */
  $('#logBox').textContent = (logs || []).join('\n');
  const logDet = $('#logDetails');
  if (logDet && logs && logs.length) logDet.open = true;

  /*
   * 本地模式修不好时的服务器引导。
   *
   * 本地（Web Worker + 纯 JS）速度快，但没有 MeshLab 的非流形边修复
   * 和体素重建能力。遇到「非流形边极多」或「碎裂成多块」的模型，
   * 本地只能报告缺陷、无法真正修好——此时应引导用户切到服务器模式。
   */
  const advBox0 = $('#repairAdvice');
  const isLocal = state.mode === 'local';
  const hasHoles = Number(d?.holes || 0) > 0;
  const hasNonManifold = Number(d?.nonmanifold_edges || 0) > 0;
  const notWatertight = d?.watertight === false;
  const stillBroken = notWatertight || hasHoles || hasNonManifold;
  /*
   * 服务器模式是否可用：公网访问时 nginx 会把顶栏的 server 按钮整块删掉，
   * 这里用「按钮是否存在」判断，不需要额外的后端接口。
   * 公网下不能提示「切换到服务器模式」——用户根本点不到那个按钮。
   */
  const serverAvailable = !!$('#modeSwitch button[data-mode="server"]');

  if (advBox0 && isLocal && stillBroken) {
    const reasons = [];
    if (hasHoles) reasons.push(`${d.holes} 处孔洞`);
    if (hasNonManifold) reasons.push(`${Number(d.nonmanifold_edges).toLocaleString()} 条非流形边`);
    if (!hasHoles && !hasNonManifold && notWatertight) reasons.push('网格不封闭');

    advBox0.innerHTML = serverAvailable
      ? `<b>本地模式未完全修复</b>
         <p>残留 ${reasons.join('、')}。可换服务器模式重试（有 MeshLab 与体素重建）。</p>
         <button type="button" id="btnSwitchServer" class="ghost-btn">
           切换到服务器模式重新修复
         </button>`
      : `<b>本地模式未完全修复</b>
         <p>残留 ${reasons.join('、')}。此类拓扑损坏（非流形边、碎裂）本地无法处理，
            需在局域网内用服务器模式修复。</p>`;
    advBox0.classList.remove('hidden');

    const sb = $('#btnSwitchServer');
    if (sb) {
      sb.onclick = async () => {
        const btn = $('#modeSwitch button[data-mode="server"]');
        if (btn) btn.click();
        await new Promise(r => setTimeout(r, 300));
        const rb = $('#btnRepair');
        if (rb) rb.click();
      };
    }
    return;   // 优先展示这条引导，不再叠加体素建议
  }

  /*
   * 修复建议（不自动执行）。
   * 体素重建能强行封闭碎裂模型，但会把曲面细节磨平 ——
   * 锐边、铭文、薄壁都会变圆钝，所以只提示，由用户自己决定。
   */
  const advBox = $('#repairAdvice');
  if (advBox) {
    if (advice && advice.kind === 'voxel_suggest') {
      advBox.innerHTML = `
        <b>建议：可尝试「体素重建」</b>
        <p>${advice.message}</p>
        <p class="adv-note">
          体素重建是把模型重新"体素化"再生成曲面，
          <b>会磨平锐边、铭文和薄壁细节</b>，无法撤销。
          建议先下载当前结果在切片软件里对比，再决定是否重建。
        </p>
        <button type="button" id="btnApplyVoxel" class="ghost-btn">
          勾选体素重建并重新修复
        </button>`;
      advBox.classList.remove('hidden');
      const btn = $('#btnApplyVoxel');
      if (btn) {
        btn.onclick = () => {
          const cb = $('#oVoxel');
          if (cb) cb.checked = true;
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
    /*
     * 区分「真失败」和「薄壁固有缺陷」。
     *
     * 实测很多扫描/导出模型带少量「4 面共享边」——这是薄壁结构
     * （两片曲面贴合在一起），删任一侧都会让另一侧裸露成孔洞，
     * 属于几何本质，不是修复算法的问题。
     * 这类模型切片软件通常能正常处理，不该显示成「修复失败」。
     */
    const nm = a.nonmanifold_edges || 0;
    const bd = a.boundary_edges || 0;
    if (bd === 0 && nm > 0 && nm <= 100) {
      banner.innerHTML =
        `✅ 已修复：0 孔洞、法向一致 · ${a.faces.toLocaleString()} 面<br>`
        + `<span style="opacity:.85">保留 ${nm} 条非流形边 —— `
        + `这是模型自带的薄壁结构（两片曲面贴合），`
        + `强行删除会破坏外形，通常不影响切片打印</span>`;
    } else {
      banner.innerHTML =
        `⚠️ 部分修复：仍有 ${bd} 条边界边、${nm} 条非流形边`
        + (state.mode === 'local'
          ? ' · 撕裂型网格建议切到服务器模式（含 MeshFix 兜底）' : '');
    }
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
  // 换文件必须清掉几何缓存，否则会显示上一个模型的残留。
  // 注意：现在缓存对象常驻 group（靠 visible 切换），所以要先摘下来再销毁。
  for (const k of Object.keys(state.built)) {
    const e = state.built[k];
    if (e?.obj?.parent) e.obj.parent.remove(e.obj);
    if (e?.lines?.parent) e.lines.parent.remove(e.lines);
    disposeEntry(e);
    delete state.built[k];
  }
  $('#workspace').classList.add('hidden');
  $('#resultCard').classList.add('hidden');
  $('#resultBanner').classList.add('hidden');
  $('#transformCard').classList.add('hidden');
  state.xformPreview = false;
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
  $('#transformCard').classList.remove('hidden');
  const shallow = meta.before && meta.before.shallow ? ' · 快速诊断' : '';
  $('#fileMeta').textContent = `${fmtBytes(meta.size)} · ${meta.format} · ${meta.before.faces.toLocaleString()} 面${shallow}`;

  setProgress(75, '加载预览…');
  /*
   * 两级预览加载：
   *   ① lod=low  32 万面，先秒显（弱网/大模型也能马上看到形状）
   *   ② lod=full 全精度，后台补齐（268 万面模型也能看到细节）
   *
   * 原来固定 32 万面，268 万面模型只显示 12% 的面，细节全丢。
   * 现在先给快速预览，再无缝替换成全精度。
   */
  try {
    const res = await fetch(`/api/geometry/${meta.id}?which=before&lod=low`);
    if (!res.ok) throw new Error('geometry ' + res.status);
    const buf = await res.arrayBuffer();
    const { pos } = decodeGeometry(buf);
    const nf = pos.length / 9;
    const bnd = decodeBoundary(buf);
    state.before = { pos, nFaces: nf, boundaryPos: bnd };
    state.basePositions = pos;      // 供本地烘焙
    showTriangles(pos, bnd, 'before');
    if (nf < state.beforeDiag.faces) {
      $('#fileMeta').textContent += ` · 预览 ${nf.toLocaleString()} 面（加载中）`;
    }
  } catch (e) {
    console.warn('preview(low) failed', e);
  }
  hideProgress();

  // ② 后台补齐全精度预览
  (async () => {
    try {
      const r2 = await fetch(`/api/geometry/${meta.id}?which=before&lod=full`);
      if (!r2.ok) return;
      const b2 = await r2.arrayBuffer();
      const p2 = decodeGeometry(b2);
      const nf2 = p2.pos.length / 9;
      // 面数没变就不重绘（小模型 low 已经是全量）
      if (!(nf2 > state.before.nFaces * 1.05)) return;
      const bnd2 = decodeBoundary(b2);
      state.before = { pos: p2.pos, nFaces: nf2, boundaryPos: bnd2 };
      state.basePositions = p2.pos;
      showTriangles(p2.pos, bnd2, 'before');
      // 更新面数提示
      const fm = $('#fileMeta');
      if (fm) {
        fm.textContent = fm.textContent.replace(
          / · 预览 [\d,]+ 面（加载中）/, ` · 预览 ${nf2.toLocaleString()} 面`);
      }
    } catch (e) {
      console.warn('preview(full) failed', e);
    }
  })();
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
    renderResult(final.after, final.logs || [], final.advice);
    /*
     * 注意：这里不要提前把 busy 置回 false。
     *
     * 之前在这一步就恢复按钮，导致「预览还在生成」时按钮已可点击 ——
     * 用户连点会向后端重复提交修复任务（同一 job 排队多次）。
     * 按钮恢复统一放到整个流程结束（含预览）之后，见下方 finally。
     */
    btn.textContent = '完成';
    setProgress(94, '修复完成 · 正在生成预览（大模型需 20 秒左右）…');

    const res2 = await fetch(`/api/geometry/${state.jobId}?which=after&lod=low`);
    let afterLowFaces = 0;
    if (res2.ok) {
      const buf = await res2.arrayBuffer();
      const { pos } = decodeGeometry(buf);
      const bnd2 = decodeBoundary(buf);
      afterLowFaces = pos.length / 9;
      state.after = { pos, nFaces: afterLowFaces, boundaryPos: bnd2 };
      state.basePositions = pos;    // 供本地烘焙
      /*
       * 修复完成后自动切到「修复后」。
       *
       * keepCamera=true 很重要：这里如果把相机重置，用户刚在
       * 「修复前」调好的观察角度会被打回初始机位。
       * 修复前后是同一个模型的两种状态，视角应当保持一致，
       * 才能直接对比差异。
       */
      setActiveView('after');
      showTriangles(pos, bnd2, 'after', true);
    }

    // 后台补齐全精度（同理：低精度先给用户看，细节随后补齐）
    state.afterPending = true;
    (async () => {
      try {
        const r2 = await fetch(`/api/geometry/${state.jobId}?which=after&lod=full`);
        if (!r2.ok) return;
        const b2 = await r2.arrayBuffer();
        const p2 = decodeGeometry(b2);
        const nf2 = p2.pos.length / 9;
        if (!(nf2 > afterLowFaces * 1.05)) return;   // 面数没变，不必重绘
        const bnd2 = decodeBoundary(b2);
        state.after = { pos: p2.pos, nFaces: nf2, boundaryPos: bnd2 };
        state.basePositions = p2.pos;
        // 只在用户当前正看着「修复后」时才重绘，否则会打断他看「修复前」
        if (state.mode === 'server' && state.showAfter) {
          showTriangles(p2.pos, bnd2, 'after', true);
        }
      } catch (e) {
        console.warn('after preview(full) failed', e);
      } finally {
        state.afterPending = false;
      }
    })();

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
  };
}

/** 当前变换是否等于「不变」 */
function isIdentity(t) {
  // mm 输入框只保留两位小数，279.3912 会回写成 279.39，比值与 1 相差
  // 约 5e-5。这是显示舍入而非用户缩放，不能因此把导出标成 _xform。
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

function applyXformToView() {
  const t = readTransform();
  if (!state.extras || !state.origSize) return;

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
  state.extras.setFromParams(t.scale, t.rotate, {
    baseSize: state.origSize,
    dropToGround: true,
    lowestZ: null,          // null → 内部退回角点法（快）
  });

  // 停顿后精确校正
  if (state._preciseTimer) clearTimeout(state._preciseTimer);
  state._preciseTimer = setTimeout(() => {
    state._preciseTimer = null;
    const tt = readTransform();
    const precise = computeRealLowestZ(tt.scale, tt.rotate, state.origCenter);
    if (Number.isFinite(precise)) {
      state.extras.dropPrecisely?.();
      refreshSizeHud();
    }
  }, 250);

  refreshSizeHud();
  updateXformInfo();
  fitCameraToModel();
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
function refreshSizeHud() {
  if (!state.extras) return;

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
    // 修复/预览后基准变了：未自定义尺寸时把目标值同步为新几何尺寸。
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
  // 修复件必须带 _fixed 标记（与 Formware 的命名习惯一致），否则下载下来
  // 与原始文件同名，用户无法分辨哪一个是修复结果。下载“修复前”视图才用
  // _original；带自定义变换时在视图标记后再加 _xform。
  const viewTag = key === 'after' ? '_fixed' : '_original';
  const suffix = isIdentity(t) ? viewTag : `${viewTag}_xform`;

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
  switchView(state.showAfter && state.after ? 'after' : 'before');
});
/** 同步「修复前/修复后」按钮的激活态（修复完成后要自动切到「修复后」） */
function setActiveView(v) {
  $$('.seg button').forEach(b => b.classList.toggle('active', b.dataset.view === v));
  state.showAfter = v === 'after';
}

/** 切到指定视图。命中缓存时只换 group 子节点，不会重建几何。 */
function switchView(v) {
  /*
   * 注意：这里不要因为 state.after 还没加载就拒绝切换。
   *
   * 修复刚完成时，after 预览是异步加载的：先 lod=low 秒显，
   * 再 lod=full 后台补齐。用户如果在这个空窗期点「修复后」，
   * 原来会直接 alert「请先执行修复」——看起来像 bug，
   * 其实只是数据还没到。
   *
   * 现在的处理：
   *   · 已有 after 数据 → 正常切换
   *   · 还没有，但正在修复/加载 → 提示等待，不弹「请先修复」
   *   · 确实没修复过 → 才提示
   */
  if (v === 'after' && !state.after) {
    if (state.busy || state.afterPending) {
      setProgress(95, '修复后预览还在加载，请稍候…');
      setTimeout(() => { setProgress(100, '完成'); hideProgress(); }, 1200);
      return;
    }
    alert('请先执行修复');
    return;
  }
  const target = v === 'after' ? state.after : state.before;
  if (!target) return;
  setActiveView(v);
  /*
   * keepCamera=true：切换「修复前/修复后」只是换几何，
   * 不应该把相机拉回初始机位 —— 用户调整好的观察角度要保留。
   */
  showTriangles(target.pos, target.boundaryPos, v, true);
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

    /* ---- 尺寸：按 group 的真实 scale × 原始尺寸 ---- */
    if (state.origSize) {
      set('mx', +(state.origSize.x * gt.scale.x).toFixed(2));
      set('my', +(state.origSize.y * gt.scale.y).toFixed(2));
      set('mz', +(state.origSize.z * gt.scale.z).toFixed(2));
    }

    // 松手后用真实顶点精确贴地
    state.extras?.dropPrecisely?.();
    refreshSizeHud();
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
    }
    applyXformToView();
  });
  if (id.startsWith('r')) {
    el.addEventListener('blur', () => {
      const snap = Number($('#snapDeg')?.value) || 0;
      const v = Number(el.value);
      if (snap > 0 && Number.isFinite(v)) {
        el.value = Math.round(v / snap) * snap;
        applyXformToView();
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
  applyXformToView();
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

  const axisOf = { mx: 'x', my: 'y', mz: 'z' };
  const fieldOf = { x: 'mx', y: 'my', z: 'mz' };
  const srcAxis = axisOf[srcId];
  if (!srcAxis) return;

  const srcOrig = orig[srcAxis];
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
      if (el) el.value = +(orig[ax] * k).toFixed(2);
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
  // 切换模式后清空当前结果（两种模式的数据源不同）
  if (state.fileName) {
    $('#workspace').classList.add('hidden');
    $('#resultCard').classList.add('hidden');
    $('#resultBanner').classList.add('hidden');
    /*
     * logBox 也要清。
     * 否则切到本地模式后，日志区还挂着上一次「服务器模式」的处理日志，
     * 用户会以为本地模式跑了那些步骤（如「按用户指定减面到 90 万面」）。
     */
    const lb = $('#logBox');
    if (lb) lb.textContent = '';
    const det = $('#logDetails');
    if (det) det.open = false;
    state.before = state.after = state.beforeDiag = state.afterDiag = null;
    state.jobId = null;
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
