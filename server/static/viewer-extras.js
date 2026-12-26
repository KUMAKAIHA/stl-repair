/* ==========================================================================
 * 视图增强：地面网格 + 拖拽手柄 + 角落尺寸显示
 *
 * 独立成模块，避免 app.js 继续膨胀。app.js 只需 import 后调 init。
 * ========================================================================== */
import * as THREE from 'three';
import { TransformControls } from 'three/addons/controls/TransformControls.js';

/**
 * 初始化视图增强功能。
 *
 * @param {object} ctx
 *   ctx.scene         THREE.Scene
 *   ctx.camera        THREE.PerspectiveCamera
 *   ctx.renderer      THREE.WebGLRenderer
 *   ctx.canvas        HTMLCanvasElement
 *   ctx.controls      OrbitControls（用于拖手柄时临时禁用）
 *   ctx.group         THREE.Group（模型容器）
 *   ctx.requestRender 触发重绘
 *   ctx.getSize       () => {x,y,z}  当前（变换后）模型尺寸
 *   @returns {{ setModelSize, setEnabled, dispose }}
 */
export function initViewerExtras(ctx) {
  const { scene, camera, renderer, canvas, controls, group, requestRender, getSize } = ctx;

  /* ---------------- 地面网格（固定 256 × 256） ---------------- */

  /*
   * 固定尺寸网格，对应 Bambu Lab 打印床 256×256mm。
   *
   * 不随模型缩放 —— 这样它就是一个稳定的"打印床"参照：
   *   模型比它小 → 能放进打印机
   *   模型比它大 → 明显超床，一眼看出来
   *
   * 早先按模型尺寸动态适配，导致模型放大 14 倍后地面看着像消失了，
   * 而且每次改数字都可能重建网格。
   */
  const GRID_SIZE = 256;          // 总边长（Bambu 打印床 256mm）
  /*
   * 每格 16mm → 16×16 格。
   * 这个密度在「零件只有 10mm」和「零件铺满床」两种情况下都能看清：
   * 再密会糊成一片，再疏就看不出是床。
   */
  const GRID_DIVISIONS = 16;

  let grid = null;
  let groundPlane = null;
  let axes = null;
  let currentAxisLen = 10;   // 坐标轴长度，随模型尺寸更新

  function buildGrid() {
    if (grid) { scene.remove(grid); grid.geometry.dispose(); grid.material.dispose(); }
    if (groundPlane) {
      scene.remove(groundPlane);
      groundPlane.geometry.dispose();
      groundPlane.material.dispose();
    }

    /*
     * Z-up：地面在 XY 平面，z = 0。
     *
     * GridHelper 默认铺在 XZ 平面（Y-up 惯例），
     * 绕 X 轴转 90° 后才会铺到 XY 平面。
     */
    grid = new THREE.GridHelper(GRID_SIZE, GRID_DIVISIONS, 0x3f5b80, 0x24334d);
    grid.rotation.x = Math.PI / 2;      // XZ → XY
    grid.position.z = 0;
    grid.material.transparent = true;
    grid.material.opacity = 0.9;
    grid.material.depthWrite = false;
    grid.renderOrder = -1;
    scene.add(grid);

    // 半透明实体地面：只有线条时在深色背景上看不出"地平面"
    const pg = new THREE.PlaneGeometry(GRID_SIZE, GRID_SIZE);
    groundPlane = new THREE.Mesh(pg, new THREE.MeshBasicMaterial({
      color: 0x0b1220,
      transparent: true,
      opacity: 0.55,
      side: THREE.DoubleSide,
      depthWrite: false,
    }));
    // PlaneGeometry 本身就在 XY 平面，无需旋转
    groundPlane.position.z = -0.001;
    groundPlane.renderOrder = -2;
    scene.add(groundPlane);

    // 打印床边框：让 256 的边界更明确
    const edges = new THREE.EdgesGeometry(new THREE.PlaneGeometry(GRID_SIZE, GRID_SIZE));
    const frame = new THREE.LineSegments(edges, new THREE.LineBasicMaterial({
      color: 0x4a6b96, transparent: true, opacity: 0.9,
    }));
    frame.position.z = 0.001;
    frame.renderOrder = 1;
    scene.add(frame);

    axisHelperOf(currentAxisLen);   // 长度随模型缩放
  }

  function axisHelperOf(len) {
    if (axes) { scene.remove(axes); axes.geometry?.dispose(); axes.material?.dispose(); }
    axes = new THREE.AxesHelper(len);
    axes.material.transparent = true;
    axes.material.opacity = 0.8;
    axes.position.z = 0.01;
    scene.add(axes);
    return axes;
  }

  /* ---------------- 拖拽手柄 ---------------- */
  const tc = new TransformControls(camera, canvas);
  tc.setSize(1.05);              // 稍微放大，圆环好抓
  tc.setSpace('world');
  tc.setMode('rotate');          // 默认就是旋转
  tc.enabled = false;            // 手柄默认关闭，用户点旋转/缩放后才启用
  tc.setRotationSnap(Math.PI / 12);   // 默认吸附 15°

  /*
   * 只保留绕 X / Y / Z 三个轴的旋转。
   *
   * TransformControls 的旋转 gizmo 有四个 handle：
   *   X / Y / Z  —— 三个正交圆环（我们要的）
   *   E          —— 外圈黄色大环 = 自由旋转（绕视线任意轴）
   * 以及 XYZE（中心点 = 自由旋转的另一种入口）。
   *
   * 用户要的是「只允许 XYZ 方向旋转」，所以把 E 和 XYZE 的
   * 显示与拾取都关掉。只改 visible 不够 —— picker 是独立的不可见
   * 拾取网格，必须一并禁用，否则还能被拖到。
   */
  function killFreeRotate() {
    const gizmo = tc._gizmo;
    if (!gizmo) return;

    for (const kind of ['gizmo', 'picker']) {
      const root = gizmo[kind] && gizmo[kind].rotate;
      if (!root) continue;

      // three.js 每帧按 handle.name 重算 visible，单纯设 false 会被覆盖。
      // 正确做法：从父节点的 children 里真正移除。
      const doomed = [];
      root.traverse((o) => {
        if (o.name === 'E' || o.name === 'XYZE') doomed.push(o);
      });
      for (const o of doomed) {
        o.visible = false;
        o.raycast = () => { };        // 双保险：即便被重新挂上也不参与拾取
        if (o.parent) o.parent.remove(o);
        o.traverse?.((c) => { c.visible = false; c.raycast = () => { }; });
      }
    }
  }

  killFreeRotate();
  // 模式切换 / 重新 attach 后再压一遍（three.js 可能重建 gizmo 状态）
  tc.addEventListener('change', killFreeRotate);

  /*
   * 手柄默认渲染在最上层，但 three.js 的 TransformControls 里
   * gizmo 材质是 depthTest:false —— 意味着模型会挡住手柄的"拾取射线"
   * 之外的视觉。实际拖不动的常见原因是：手柄绘制在模型内部，
   * 鼠标点在圆环的可见位置上，但射线先打到了模型。
   * 这里把 helper 的 renderOrder 提到最高，并保证射线检测只看 gizmo。
   */
  const tcHelper = tc.getHelper();
  tcHelper.renderOrder = 99999;
  tcHelper.traverse((o) => { if (o.material) o.material.depthTest = false; });
  tcHelper.visible = true;
  scene.add(tcHelper);

  // 拖手柄时禁用 OrbitControls，否则会和旋转视角打架
  tc.addEventListener('dragging-changed', (e) => {
    if (controls) controls.enabled = !e.value;

    /*
     * 拖拽开始时重置增量基准：
     *   proxy 归零、lastScale 对齐当前 group.scale、uniformRatio 复位。
     * 否则上一轮拖拽残留的倍率会在第一帧叠加，表现为"一上来就跳一下"。
     */
    if (e.value) {
      group.userData.baseScale = group.scale.clone();
      group.userData.baseQuat = group.quaternion.clone();
      proxy.scale.set(1, 1, 1);
      proxy.rotation.set(0, 0, 0);
      proxy.updateMatrix();
      lastScale.set(1, 1, 1);
      uniformRatio = 1;
    }
    requestRender();
  });

  let mode = 'rotate';          // rotate | scale（不再有 translate）
  let attached = null;

  // 以下是拖拽/缩放状态，必须在使用前声明（let 有暂时性死区）
  let uniformScale = true;                  // 恢复等比缩放复选框原默认值
  let uniformRatio = 1;                    // 等比模式下的统一倍率
  const lastScale = new THREE.Vector3(1, 1, 1);

  /**
   * 手柄操作的代理对象。
   *
   * 不直接挂视图 mesh：mesh 在 group 里，group 里还有孔洞边界线，
   * 直接改 mesh 的矩阵会漏掉边界线，而且 mesh 每帧被重建（切视图时）。
   * 用代理对象后，代理的变换统一应用到整个 group。
   */
  const proxy = new THREE.Object3D();
  scene.add(proxy);

  /**
   * 把当前视图里的网格对象挂到手柄上。
   * 每次 showTriangles 之后由外部调用 —— 此时已有新几何，
   * 需要把代理归零，避免上一轮变换叠加到新视图上。
   */
  function attach(target) {
    attached = target || null;
    if (attached) {
      proxy.position.set(0, 0, 0);
      proxy.rotation.set(0, 0, 0);
      proxy.scale.set(1, 1, 1);
      tc.attach(proxy);
      tcHelper.visible = tc.enabled;
    } else {
      tc.detach();
      tcHelper.visible = false;
    }
    requestRender();
  }

  /** 代理变换 → 应用到整个 group（模型 + 孔洞线一起动） */
  /**
   * 手柄拖动时把代理的值搬到 group。
   *
   * 注意：这里会解除 matrixAutoUpdate=false，改回由 position/quaternion/scale
   * 自动合成 —— 手柄操作是「在模型自身坐标系里」动，语义上就该用默认顺序。
   * 只有面板输入（世界轴缩放）才手写矩阵。
   */
  /**
   * 拖动过程中是否允许精确贴地。
   *
   * false = 只做「角点法」快速估算（O(1)），拖动流畅
   * true  = 遍历真实顶点精确贴地（约 50ms，仅在松手后调用一次）
   */
  let preciseDrop = false;

  /**
   * 精确贴地：遍历真实顶点，只调整 group.position.y。
   *
   * 注意不能走 applyProxyToGroup —— 那个函数会用 proxy.rotation
   * 覆盖 group.rotation，而面板路径下 proxy.rotation 是单位值，
   * 会把刚设好的旋转清掉（实测导致预览不随旋转变化）。
   */
  function dropPrecisely() {
    const low = currentLowestZ(true);
    if (!Number.isFinite(low)) return;
    group.position.z = -low;
    group.updateMatrixWorld(true);
    proxy.position.copy(group.position);
    proxy.updateMatrix();
    proxy.updateMatrixWorld(true);
    requestRender();
  }

  function applyProxyToGroup() {
    /*
     * 手柄拖动 → group（绕几何中心）。
     *
     * proxy.position 只是「手柄显示位置」（贴地后的模型中心），
     * 不能参与几何变换 —— 否则会把抬升量也旋转进去，模型浮空。
     *
     * 所以：
     *   旋转/缩放  ← proxy 的增量
     *   平移       ← 由贴地重新计算
     */
    /*
     * 手柄增量 与 面板基准 分开保存，每次 change 都重新合成 ——
     * 绝不在 group 上累乘/覆盖（那会导致缩放指数膨胀、旋转丢失）。
     *
     *   group.scale    = baseScale ⊙ proxy.scale
     *   group.quaternion = baseQuat ∘ proxy.quat
     */
    if (!group.userData.baseScale) {
      group.userData.baseScale = group.scale.clone();
      group.userData.baseQuat = group.quaternion.clone();
    }
    const bs = group.userData.baseScale;
    const bq = group.userData.baseQuat;

    /*
     * 等比模式下三轴用同一个倍率（uniformRatio），
     * 否则各轴用各自的 proxy.scale —— 那会被手柄的抖动放大。
     */
    if (uniformScale && mode === 'scale') {
      group.scale.set(
        bs.x * uniformRatio,
        bs.y * uniformRatio,
        bs.z * uniformRatio,
      );
    } else {
      group.scale.set(
        bs.x * proxy.scale.x,
        bs.y * proxy.scale.y,
        bs.z * proxy.scale.z,
      );
    }
    group.quaternion.copy(bq).multiply(proxy.quaternion);
    group.updateMatrixWorld(true);

    /*
     * 旋转改变了最低点，必须重新贴地。
     *
     * 拖动过程中走角点法（O(1)）—— 172 万顶点的精确算法要 50ms，
     * 鼠标每动一次都算会让拖动卡死。
     * 松手后 dropPrecisely() 再算一次真实顶点，保证最终位置精确。
     */
    const low = currentLowestZ(preciseDrop);
    if (Number.isFinite(low)) {
      group.position.z = -low;
      group.updateMatrixWorld(true);
    }

    // 手柄跟着新的模型中心走
    proxy.position.copy(group.position);
    proxy.updateMatrix();
    proxy.updateMatrixWorld(true);

    requestRender();
    return;

    // eslint-disable-next-line no-unreachable
    if (!group.matrixAutoUpdate) {
      const pos = new THREE.Vector3();
      const quat = new THREE.Quaternion();
      const scl = new THREE.Vector3();
      group.matrix.decompose(pos, quat, scl);

      // 叠加手柄的旋转（手柄转的是「当前姿态之上的增量」）
      const q = quat.clone().multiply(proxy.quaternion);
      // 平移直接加
      const finalPos = pos.clone().add(proxy.position);

      group.matrixAutoUpdate = true;
      group.position.copy(finalPos);
      group.quaternion.copy(q);
      group.scale.copy(scl);      // 保留面板设的缩放
      group.updateMatrixWorld(true);
    } else {
      group.position.copy(proxy.position);
      group.quaternion.copy(proxy.quaternion);
      group.scale.copy(proxy.scale);
      group.updateMatrixWorld(true);
    }
    requestRender();
  }

  /**
   * 从面板参数设置代理（唯一的参数入口）。
   *
   * 之前面板直接写 group、手柄写 proxy，两边各改各的，互相覆盖。
   * 现在都走这里：面板 → proxy → group，只有一条链。
   */
  /**
   * 按「目标包围盒尺寸」设置模型，并保证旋转后仍然贴地。
   *
   * 为什么不用简单矩阵乘法：
   *   three.js 的 Object3D 存在 TRS 分解（平移/四元数/缩放），
   *   「旋转 + 沿世界轴的非均匀缩放」这种组合会产生剪切（shear），
   *   无法用 TRS 表示。硬塞矩阵会被 decompose 弄坏，模型看起来是歪的。
   *
   * 所以用**实测迭代**：
   *   1. 用当前比例试一次
   *   2. 量出真实世界包围盒
   *   3. 按「目标 / 实测」修正比例，重复 2~3 次收敛
   *
   * 这样无论旋转多少度，最终包围盒的 XYZ 都精确等于用户输入的 mm。
   *
   * @param {number[]} targetSize  目标世界包围盒尺寸 [x,y,z]
   * @param {number[]} rotateDeg   绕 XYZ 的旋转角度（度）
   * @param {object}   opts        { dropToGround, baseSize }
   */
  /**
   * 设置变换：按「目标世界包围盒尺寸(mm)」缩放 + 绕 XYZ 旋转 + 贴地。
   *
   * 关键设计：缩放用「轴置换」换算，不做迭代拟合。
   *
   * three.js 的 group.scale 作用在模型**自身轴**上。模型绕 Y 转 90° 后，
   * 自身 Z 轴指向世界 X，此时想沿世界 X 拉长，就得改 scale.z 而不是 scale.x。
   * 对 90° 整数倍的旋转，世界轴与自身轴只差一个置换表，直接查表换算，
   * 一次到位。这比「量包围盒逐步逼近」快得多也稳得多。
   */
  /**
   * 按「自身轴倍率 + 旋转」设置 group 矩阵（GPU 预览，零顶点运算）。
   *
   * 与导出用的 transformMesh 数学完全等价：
   *   three.js: world = T · R · S · v
   *   bake:     out   = R·S·v + const
   * 同一 localScale、同一 rotation → 结果相同。
   *
   * @param {number[]} localScale  [sx,sy,sz] 自身轴倍率
   * @param {number[]} rotateDeg   绕 XYZ 旋转角度
   * @param {object}   opts        { baseSize, dropToGround }
   */
  function setFromParams(localScale, rotateDeg, opts = {}) {
    const sc = [0, 1, 2].map((i) => {
      const v = Number(localScale[i]);
      return Number.isFinite(v) && v > 0 ? Math.min(1e4, Math.max(1e-4, v)) : 1;
    });
    const rot = [0, 1, 2].map((i) => {
      const v = Number(rotateDeg[i]);
      return Number.isFinite(v) ? v * Math.PI / 180 : 0;
    });

    const q = new THREE.Quaternion()
      .setFromEuler(new THREE.Euler(rot[0], rot[1], rot[2], 'XYZ'));

    /*
     * 几何已居中（包围盒中心 = 原点），所以：
     *   缩放、旋转都绕模型中心进行 —— 正是用户期望的
     *   group.position 只需承担「贴地」这一件事
     */
    group.matrixAutoUpdate = true;
    group.scale.set(sc[0], sc[1], sc[2]);
    group.quaternion.copy(q);
    group.position.set(0, 0, 0);

    /*
     * 记录「面板基准」：手柄增量会叠在它上面。
     * 面板一改，基准就换成新值，proxy 归零（见下方）。
     */
    group.userData.baseScale = group.scale.clone();
    group.userData.baseQuat = group.quaternion.clone();

    /*
     * 贴地：把变换后最低点压到 y = 0。
     *
     * 优先用调用方传入的「真实顶点最低点」——
     * 角点法只对填满包围盒的模型（立方体）成立，
     * 弯曲/中空的模型角点落在空处，会算出偏小的值导致浮空
     * （实测圆管绕 Z 转 45° 浮空 1.746mm）。
     */
    if (opts.dropToGround) {
      const low = (Number.isFinite(opts.lowestZ) && opts.lowestZ !== null)
        ? opts.lowestZ
        : cornersMinZ(opts.baseSize || lastBaseSize, sc, rot);
      if (Number.isFinite(low)) group.position.z = -low;
    }

    group.updateMatrixWorld(true);

    /*
     * 手柄 proxy 要跟到「模型中心的世界位置」。
     *
     * 几何已居中，group 的局部原点就是模型中心；
     * 贴地后 group.position.y = 4.41，所以手柄也必须移到那里，
     * 否则它停在世界原点（模型底部/地面），看起来像"旋转中心不对"。
     *
     * proxy 的 rotation/scale 保持单位值 —— 手柄拖的是增量。
     */
    proxy.position.copy(group.position);
    proxy.rotation.set(0, 0, 0);
    proxy.scale.set(1, 1, 1);
    proxy.updateMatrix();
    proxy.updateMatrixWorld(true);

    lastAppliedScale = sc.slice();
    requestRender();
  }

  /**
   * 按 group 当前的 scale + rotation 算最低 y。
   * 优先用外部注册的真实顶点求解器（弯曲模型必须用这个）。
   */
  function currentLowestZ(precise = true) {
    if (!lastBaseSize) return 0;
    const e = new THREE.Euler().setFromQuaternion(group.quaternion, 'XYZ');
    const sc = [group.scale.x, group.scale.y, group.scale.z];

    // 精确模式：遍历真实顶点（慢但准）；拖动中用角点法（快）
    if (precise && lowestZSolver) {
      const rotDeg = [e.x * 180 / Math.PI, e.y * 180 / Math.PI, e.z * 180 / Math.PI];
      const v = lowestZSolver(sc, rotDeg);
      if (Number.isFinite(v) && v !== null) return v;
    }
    return cornersMinZ(lastBaseSize, sc, [e.x, e.y, e.z]);
  }

  /** 注册「真实顶点最低点」求解器（由 app.js 提供） */
  function setLowestZSolver(fn) { lowestZSolver = fn; }

  /**
   * 变换后包围盒的最低 y。
   *
   * 几何居中后，8 个角点就是 ±base/2 缩放再旋转。
   * 线性变换在盒上的最小值必在角点取得，所以与遍历全部顶点等价。
   * 旋转矩阵与 transformMesh 完全同一展开式（three.js Euler XYZ）。
   */
  /**
   * 变换后包围盒的最低 **Z**（Z 是高低方向）。
   *
   * 取旋转矩阵第三行（m20/m21/m22）—— 那是世界 z 分量。
   * 早先取第二行算的是 y，方向根本不对。
   */
  function cornersMinZ(base, sc, rot) {
    if (!base) return 0;

    const cx = Math.cos(rot[0]), sx = Math.sin(rot[0]);
    const cy = Math.cos(rot[1]), sy = Math.sin(rot[1]);
    const cz = Math.cos(rot[2]), sz = Math.sin(rot[2]);

    // R = Rx·Ry·Rz（与 three.js Matrix4.makeRotationFromEuler 一致）
    const m20 = sx * sz - cx * sy * cz;
    const m21 = sx * cz + cx * sy * sz;
    const m22 = cx * cy;

    const hx = base.x / 2, hy = base.y / 2, hz = base.z / 2;
    let minZ = Infinity;
    for (let i = 0; i < 8; i++) {
      const x0 = ((i & 1) ? hx : -hx) * sc[0];
      const y0 = ((i & 2) ? hy : -hy) * sc[1];
      const z0 = ((i & 4) ? hz : -hz) * sc[2];
      const wz = m20 * x0 + m21 * y0 + m22 * z0;
      if (wz < minZ) minZ = wz;
    }
    return Number.isFinite(minZ) ? minZ : 0;
  }












  /**
   * 让模型贴地。
   *
   * 做法：算当前 group 的世界空间包围盒，把它的 min.y 挪到地面高度。
   * 直接补偿 group.position.y —— 对任意旋转角度都成立，
   * 不需要按轴分别算投影。
   */
  /**
   * 贴地：把模型底面压到 y = 0。
   *
   * 直接给矩阵左乘一个平移（premultiply），
   * 因为 matrixAutoUpdate=false 时改 position 无效。
   */
  function dropToGround() {
    if (!group.children.length) return 0;
    group.updateMatrixWorld(true);
    const bb = new THREE.Box3().setFromObject(group);
    if (bb.isEmpty()) return 0;
    const dy = -bb.min.y;
    if (Math.abs(dy) > 1e-9) {
      const T = new THREE.Matrix4().makeTranslation(0, dy, 0);
      group.matrix.premultiply(T);
      group.updateMatrixWorld(true);
    }
    requestRender();
    return dy;
  }


  /**
   * 量当前（含变换后）的世界包围盒。
   *
   * 不用 Box3.setFromObject：它依赖每个 mesh 的 geometry.boundingBox，
   * 而频繁改 group.matrix 时那个缓存可能是 null / 过期，
   * 结果拿到 null 尺寸。这里直接遍历顶点矩阵变换，稳且准。
   *
   * 对大模型（百万面）每次迭代遍历会慢，所以只在「面板改参数」
   * 这种低频操作里用；拖手柄时走另一条不测量化的路径。
   */
  function measureSize() {
    if (!group.children.length) return null;

    group.updateMatrixWorld(true);
    const m = new THREE.Matrix4();
    const v = new THREE.Vector3();

    let x0 = Infinity, y0 = Infinity, z0 = Infinity;
    let x1 = -Infinity, y1 = -Infinity, z1 = -Infinity;
    let any = false;

    for (const child of group.children) {
      const g = child.geometry;
      if (!g || !g.attributes || !g.attributes.position) continue;

      m.copy(child.matrixWorld);
      const attr = g.attributes.position;
      const arr = attr.array;
      const stride = attr.itemSize || 3;
      const count = attr.count;

      for (let i = 0; i < count; i++) {
        v.set(arr[i * stride], arr[i * stride + 1], arr[i * stride + 2]);
        v.applyMatrix4(m);
        if (v.x < x0) x0 = v.x; if (v.x > x1) x1 = v.x;
        if (v.y < y0) y0 = v.y; if (v.y > y1) y1 = v.y;
        if (v.z < z0) z0 = v.z; if (v.z > z1) z1 = v.z;
        any = true;
      }
    }

    if (!any) return null;
    const clean = (v) => (Number.isFinite(v) ? v : null);
    const out = {
      x: clean(x1 - x0), y: clean(y1 - y0), z: clean(z1 - z0),
      // Z 是高低方向
      minZ: clean(z0), maxZ: clean(z1),
      // 保留 y 极值以备它用
      minY: clean(y0), maxY: clean(y1),
    };
    // 全为 null 等于没量到
    if (out.x === null && out.y === null && out.z === null) return null;
    return out;
  }


  function setMode(next) {
    if (next === 'translate') return;    // 明确不支持平移
    mode = next;
    tc.setMode(next);
    requestRender();
  }

  /**
   * 等比缩放：把手柄的缩放限制成三轴同步。
   *
   * TransformControls 没有内置的 uniform scale，这里在 change 事件里
   * 把三个分量统一成同一个值（取变化最大的那个轴）。
   */
  let lastBaseSize = null;          // 未变换时的包围盒尺寸
  let lastBaseMin = null;           // 未变换时的包围盒左下角（原始坐标）
  let lowestZSolver = ctx.lowestZSolver || null;   // 真实顶点最低点求解器（由 app.js 注入）
  let lastAppliedScale = [1, 1, 1];
  let lastAxisMap = [0, 1, 2];      // 世界轴 i → 自身轴 lastAxisMap[i]

  function setUniformScale(on) {
    uniformScale = !!on;
    lastScale.set(1, 1, 1);
  }

  // 在 applyProxyToGroup 之前把 scale 归一
  /*
   * 等比缩放：只记录「统一倍率」，不直接改写 proxy.scale。
   *
   * 早先在这里 s3.set(v, v, v) 强制三轴相等 —— 改写 proxy 又触发
   * 新的 change 事件，形成正反馈；三轴互相拉扯，手感就是一抖一抖。
   *
   * 现在只算出一个标量 uniformRatio，由 applyProxyToGroup 统一使用。
   */
  let suppressChange = false;

  tc.addEventListener('change', () => {
    if (suppressChange) return;

    if (!uniformScale || mode !== 'scale') {
      lastScale.copy(proxy.scale);
      uniformRatio = 1;
      return;
    }

    const s3 = proxy.scale;
    /*
     * 取三轴均值作为统一倍率。
     *
     * 手柄在等比模式下会给三个轴略有差异的值（实测差 0.4%），
     * 只取"变化最大的那个轴"会把这点差异放大到最终尺寸上。
     * 取均值能让三轴严格相等，且不会引入系统性偏大/偏小。
     */
    const avg = (s3.x + s3.y + s3.z) / 3;
    uniformRatio = Math.max(1e-4, Number.isFinite(avg) ? avg : 1);
    lastScale.copy(s3);
  });

  /** 设置旋转吸附角度（度）。传 0 或 null 表示不吸附 */
  function setRotationSnap(deg) {
    const d = Number(deg) || 0;
    tc.setRotationSnap(d > 0 ? (d * Math.PI / 180) : null);
  }

  /** 读当前吸附角度（度） */
  function getRotationSnap() {
    return tc.rotationSnap ? Math.round(tc.rotationSnap * 180 / Math.PI) : 0;
  }

  function setEnabled(on) {
    tc.enabled = !!on;
    tcHelper.visible = !!on && !!attached;
    requestRender();
  }

  /* ---------------- 角落尺寸显示 ---------------- */
  // 用 DOM 覆盖层，比在 canvas 里画文字省事，也能直接用 CSS 排版
  const sizeBox = document.createElement('div');
  sizeBox.className = 'model-size-hud';
  sizeBox.innerHTML = `
    <div class="sz-row"><span class="sz-axis x">X</span><b id="szX">—</b></div>
    <div class="sz-row"><span class="sz-axis y">Y</span><b id="szY">—</b></div>
    <div class="sz-row"><span class="sz-axis z">Z</span><b id="szZ">—</b></div>
    <div class="sz-sep"></div>
    <div class="sz-row sz-total"><span>包围盒</span><b id="szBox">—</b></div>
  `;
  const wrap = canvas.parentElement;
  if (wrap) wrap.appendChild(sizeBox);

  const elX = sizeBox.querySelector('#szX');
  const elY = sizeBox.querySelector('#szY');
  const elZ = sizeBox.querySelector('#szZ');
  const elBox = sizeBox.querySelector('#szBox');

  function fmt(v) {
    if (!Number.isFinite(v)) return '—';
    const a = Math.abs(v);
    if (a >= 1000) return v.toFixed(0);
    if (a >= 100) return v.toFixed(1);
    if (a >= 1) return v.toFixed(2);
    return v.toPrecision(3);
  }

  /** 刷新尺寸显示；size 来自变换后的实际几何包围盒 */
  let lastSize = null;

  /**
   * 刷新尺寸 HUD。
   * @param {object|null} size  {x,y,z}
   * @param {object} [opt]      { rebuildGrid = true }
   *   网格是固定 256×256，只建一次，rebuildGrid 已不再影响网格。
   *   每改一个数字就重建网格既浪费又会闪。
   */
  function setModelSize(size, opt = {}) {
    lastSize = size || null;
    // 注意：不在这里设 lastBaseSize。
    // setModelSize 会被「刷新 HUD」频繁调用，传进来的是变换后的实测值。
    // base 只由 setBaseSize() 显式设置（加载新几何时）。
    if (!size) {
      elX.textContent = elY.textContent = elZ.textContent = '—';
      elBox.textContent = '—';
      return;
    }
    elX.textContent = fmt(size.x);
    elY.textContent = fmt(size.y);
    elZ.textContent = fmt(size.z);
    elBox.textContent = `${fmt(size.x)} × ${fmt(size.y)} × ${fmt(size.z)}`;

    // 网格是固定的 256×256，只建一次，不随模型尺寸变化
    if (!grid) buildGrid();

    // 坐标轴长度跟随模型最大边（约 0.6 倍），小件不会被轴线淹没
    const maxDim = Math.max(size.x, size.y, size.z) || 1;
    const wantLen = maxDim * 0.6;
    if (Math.abs(wantLen - currentAxisLen) / Math.max(currentAxisLen, 1e-9) > 0.3) {
      currentAxisLen = wantLen;
      axisHelperOf(currentAxisLen);
    }
    requestRender();
  }

  /* ---------------- 拖拽结束回调 ---------------- */
  // 手柄拖动过程中实时更新尺寸显示
  tc.addEventListener('change', () => {
    applyProxyToGroup();
    // 拖动中实时量 group 的包围盒，HUD 跟着变
    if (attached) {
      const bb = new THREE.Box3().setFromObject(group);
      const sz = bb.getSize(new THREE.Vector3());
      elX.textContent = fmt(sz.x);
      elY.textContent = fmt(sz.y);
      elZ.textContent = fmt(sz.z);
      elBox.textContent = `${fmt(sz.x)} × ${fmt(sz.y)} × ${fmt(sz.z)}`;
    }
  });

  /** 拖拽结束后把「对象变换」折算成数值，供面板同步 */
  /**
   * 手柄的增量状态（proxy）。
   * 注意：这是「相对基准的增量」，不是模型的真实姿态。
   */
  function readObjectTransform() {
    if (!attached) return null;
    return {
      position: proxy.position.clone(),
      rotation: proxy.rotation.clone(),
      scale: proxy.scale.clone(),
    };
  }

  /**
   * 模型的**真实**变换状态（group）。
   *
   * 面板同步必须用这个：group.scale 是「基准 × 增量」的合成结果，
   * group.quaternion 是模型的真实朝向。
   * 用 proxy 的话拿到的是增量（scale 恒为 1、rotation 从 0 开始），
   * 会导致面板 mm 被还原、角度算错。
   */
  function readGroupTransform() {
    if (!group.children.length) return null;
    return {
      position: group.position.clone(),
      quaternion: group.quaternion.clone(),
      scale: group.scale.clone(),
    };
  }

  function resetObjectTransform() {
    proxy.position.set(0, 0, 0);
    proxy.rotation.set(0, 0, 0);
    proxy.scale.set(1, 1, 1);
    proxy.updateMatrix();
    applyProxyToGroup();
  }

  return {
    attach, setMode, setEnabled, setModelSize, readObjectTransform,
    resetObjectTransform, setRotationSnap, getRotationSnap, setUniformScale,
    setFromParams, dropToGround, dropPrecisely, measureSize, setLowestZSolver,
    readGroupTransform,
    getGroupQuaternion: () => group.quaternion.clone(),
    get appliedScale() { return lastAppliedScale.slice(); },
    setBaseSize(s, mn) {
      lastBaseSize = s ? { x: s.x, y: s.y, z: s.z } : null;
      lastBaseMin = mn ? { x: mn.x, y: mn.y, z: mn.z } : { x: 0, y: 0, z: 0 };
    },
    get lastSize() { return lastSize; },
    get spacing() { return GRID_SIZE / GRID_DIVISIONS; },
    get gridSize() { return GRID_SIZE; },
    get helper() { return tcHelper; },
    get transformControls() { return tc; },
  };
}
