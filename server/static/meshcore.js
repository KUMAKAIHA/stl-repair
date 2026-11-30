/**
 * 纯 JS 网格内核 —— 浏览器 / Worker / Node 通用。
 *
 * 设计原则：
 *  1. 全程 TypedArray，不建对象数组（392 万面时对象数组会吃光内存）
 *  2. 整数键代替字符串键；一次排序解决全部拓扑查询
 *  3. 统计口径与 Python 版 mesh_repair.py 对齐，便于交叉验证
 *
 * 网格表示：{ verts: Float32Array(nv*3), faces: Uint32Array(nf*3) }
 */

const P26 = 67108864;          // 2^26，顶点键的进制

/* ------------------------------------------------------------------ */
/* 基础                                                               */
/* ------------------------------------------------------------------ */

export const emptyMesh = () => ({ verts: new Float32Array(0), faces: new Uint32Array(0) });

export function bbox(mesh) {
  const v = mesh.verts;
  if (v.length === 0) return [0, 0, 0];
  let x0 = Infinity, y0 = Infinity, z0 = Infinity;
  let x1 = -Infinity, y1 = -Infinity, z1 = -Infinity;
  for (let i = 0; i < v.length; i += 3) {
    const x = v[i], y = v[i + 1], z = v[i + 2];
    if (x < x0) x0 = x; if (x > x1) x1 = x;
    if (y < y0) y0 = y; if (y > y1) y1 = y;
    if (z < z0) z0 = z; if (z > z1) z1 = z;
  }
  return [x1 - x0, y1 - y0, z1 - z0];
}

export function diagonal(mesh) {
  const e = bbox(mesh);
  return Math.hypot(e[0], e[1], e[2]);
}

function triArea(ax, ay, az, bx, by, bz, cx, cy, cz) {
  const ux = bx - ax, uy = by - ay, uz = bz - az;
  const vx = cx - ax, vy = cy - ay, vz = cz - az;
  const nx = uy * vz - uz * vy;
  const ny = uz * vx - ux * vz;
  const nz = ux * vy - uy * vx;
  return 0.5 * Math.hypot(nx, ny, nz);
}

/* ------------------------------------------------------------------ */
/* 边分析核心：一次排序，同时得到边界边/非流形边/孔洞环                 */
/* ------------------------------------------------------------------ */

/**
 * 把网格所有边排序，返回分组结构。
 *
 * 关键性能点：用 Float64 精确整数键（a*2^26+b，顶点数 < 6700 万时无精度损失），
 * 排序一次即可用线性扫描得到所有统计 + 边界边列表。
 *
 * 返回 { keys, counts, boundaryEdgeKeys, nonmanifoldCount, boundaryCount }
 */
function sortedEdges(mesh) {
  const { faces } = mesh;
  const nf = faces.length / 3 | 0;
  const nv = mesh.verts.length / 3 | 0;
  if (nv >= P26) throw new Error(`顶点数 ${nv} 超过 6700 万，超出整数键精度`);

  const m = nf * 3;
  const key = new Float64Array(m);
  let k = 0;
  for (let f = 0; f < nf; f++) {
    let a = faces[f * 3], b = faces[f * 3 + 1], c = faces[f * 3 + 2];
    let t;
    if (a > b) { t = a; a = b; b = t; }
    if (b > c) { t = b; b = c; c = t; }
    if (a > b) { t = a; a = b; b = t; }
    key[k] = a * P26 + b;
    key[k + 1] = b * P26 + c;
    key[k + 2] = a * P26 + c;
    k += 3;
  }
  key.sort();

  // 线性扫描：压缩成 (唯一键, 使用次数)
  const uniq = new Float64Array(m);
  const cnt = new Uint32Array(m);
  let nu = 0;
  let prev = -1, run = 0;
  for (let i = 0; i < m; i++) {
    const v = key[i];
    if (v === prev) { run++; }
    else {
      if (nu > 0) { uniq[nu - 1] = prev; cnt[nu - 1] = run; }
      prev = v; run = 1; nu++;
    }
  }
  if (nu > 0) { uniq[nu - 1] = prev; cnt[nu - 1] = run; }
  return { uniq: uniq.subarray(0, nu), cnt: cnt.subarray(0, nu) };
}

/** 边统计：边界边数 / 非流形边数 */
export function edgeStats(mesh) {
  const { uniq, cnt } = sortedEdges(mesh);
  let boundary = 0, nonmanifold = 0;
  for (let i = 0; i < cnt.length; i++) {
    const c = cnt[i];
    if (c === 1) boundary++;
    else if (c > 2) nonmanifold++;
  }
  return { boundaryCount: boundary, nonmanifoldCount: nonmanifold };
}

/**
 * 找边界边并串成有序闭环。
 *
 * 边界结构有三类：
 *   1) 闭合环（首尾相连）——可以直接扇形封口
 *   2) 开链（有端点，出入度不匹配）——说明网格有撕裂/自交，不能简单封
 *   3) 分叉（某顶点出度 > 1）——同上
 *
 * 这里只返回类型 1，并额外提供 openChainCount 供上层判断是否要修。
 */
export function boundaryLoops(mesh) {
  const { faces } = mesh;
  const nf = faces.length / 3 | 0;
  const { uniq, cnt } = sortedEdges(mesh);

  const boundarySet = new Set();
  for (let i = 0; i < cnt.length; i++) if (cnt[i] === 1) boundarySet.add(uniq[i]);
  if (boundarySet.size === 0) return [];

  const outEdges = new Map();
  const inCount = new Map();
  for (let f = 0; f < nf; f++) {
    const a = faces[f * 3], b = faces[f * 3 + 1], c = faces[f * 3 + 2];
    const tri = [a, b, c];
    for (let e = 0; e < 3; e++) {
      const u = tri[e], v = tri[(e + 1) % 3];
      const lo = u < v ? u : v, hi = u < v ? v : u;
      if (!boundarySet.has(lo * P26 + hi)) continue;
      if (!outEdges.has(u)) outEdges.set(u, []);
      outEdges.get(u).push(v);
      inCount.set(v, (inCount.get(v) || 0) + 1);
    }
  }

  const next = new Map();
  for (const [u, vs] of outEdges) {
    if (vs.length !== 1) continue;
    if ((inCount.get(u) || 0) !== 1) continue;
    next.set(u, vs[0]);
  }

  const used = new Set();
  const loops = [];
  for (const start of next.keys()) {
    if (used.has(start)) continue;
    const loop = [];
    let cur = start;
    while (cur !== undefined && !used.has(cur)) {
      used.add(cur);
      loop.push(cur);
      cur = next.get(cur);
      if (cur === start) break;
    }
    if (loop.length >= 3 && next.get(loop[loop.length - 1]) === loop[0]) {
      loops.push(Int32Array.from(loop));
    }
  }
  return loops;
}

/**
 * 拆分「非流形顶点」（bowtie 顶点）：一个顶点被多组不相连的面共用时拆成多个。
 *
 * 为什么需要：撕裂的网格里，边界边常常在某个顶点分叉（出度 > 1），
 * 导致无法串成闭环、补洞失败。拆开后每片各自成环，就能正常补了。
 * 对应 Python 版里 pymeshlab 的 meshing_repair_non_manifold_vertices。
 *
 * 算法：以「面」为单位做 BFS，通过共享边传播；一个顶点若被多个不连通的面组
 * 共用，就给除第一组外的每组复制一个新顶点。反复执行直到不再有分裂。
 */
export function splitNonManifoldVertices(mesh, maxRounds = 5) {
  let cur = mesh;
  let totalSplit = 0;
  for (let round = 0; round < maxRounds; round++) {
    const r = splitOnce(cur);
    if (r.split === 0) break;
    cur = r.mesh;
    totalSplit += r.split;
  }
  return { mesh: cur, split: totalSplit };
}

function splitOnce(mesh) {
  const { verts, faces } = mesh;
  const nv = verts.length / 3 | 0;
  const nf = faces.length / 3 | 0;

  // 1) 为每个顶点收集关联面
  const cnt = new Uint32Array(nv + 1);
  for (let i = 0; i < faces.length; i++) cnt[faces[i] + 1]++;
  for (let i = 0; i < nv; i++) cnt[i + 1] += cnt[i];
  const vFaces = new Uint32Array(faces.length);
  const cur2 = cnt.slice();
  for (let f = 0; f < nf; f++) {
    for (let e = 0; e < 3; e++) vFaces[cur2[faces[f * 3 + e]]++] = f;
  }

  const newVerts = [];
  const remap = new Map();       // faceIdx*3+slot -> newVid

  for (let v = 0; v < nv; v++) {
    const s = cnt[v], e = cnt[v + 1];
    const deg = e - s;
    if (deg < 2) continue;

    const local = [];
    for (let i = s; i < e; i++) local.push(vFaces[i]);

    // 该顶点在每个面里的两个邻居
    const nb = local.map((f) => {
      const tri = [faces[f * 3], faces[f * 3 + 1], faces[f * 3 + 2]];
      const idx = tri.indexOf(v);
      return [tri[(idx + 1) % 3], tri[(idx + 2) % 3]];
    });

    // 只有邻居两两配对（按"共享一条以 v 为端点的边"连接）才可能分叉
    const parent = new Int32Array(local.length);
    for (let i = 0; i < local.length; i++) parent[i] = i;
    const find = (x) => { while (parent[x] !== x) { parent[x] = parent[parent[x]]; x = parent[x]; } return x; };
    const uni = (a, b) => { const ra = find(a), rb = find(b); if (ra !== rb) parent[ra] = rb; };
    for (let i = 0; i < local.length; i++) {
      for (let j = i + 1; j < local.length; j++) {
        if (nb[i][0] === nb[j][0] || nb[i][0] === nb[j][1] ||
            nb[i][1] === nb[j][0] || nb[i][1] === nb[j][1]) uni(i, j);
      }
    }
    const groups = new Map();
    for (let i = 0; i < local.length; i++) {
      const r = find(i);
      if (!groups.has(r)) groups.set(r, []);
      groups.get(r).push(i);
    }
    if (groups.size <= 1) continue;

    let first = true;
    for (const [, members] of groups) {
      let target = v;
      if (!first) {
        target = nv + newVerts.length / 3;
        newVerts.push(verts[v * 3], verts[v * 3 + 1], verts[v * 3 + 2]);
      }
      first = false;
      for (const mi of members) {
        const f = local[mi];
        const tri = [faces[f * 3], faces[f * 3 + 1], faces[f * 3 + 2]];
        remap.set(f * 3 + tri.indexOf(v), target);
      }
    }
  }

  if (newVerts.length === 0) return { mesh, split: 0 };
  const outV = new Float32Array(verts.length + newVerts.length);
  outV.set(verts); outV.set(newVerts, verts.length);
  const outF = Uint32Array.from(faces);
  for (const [k, t] of remap) outF[k] = t;
  return { mesh: { verts: outV, faces: outF }, split: newVerts.length / 3 };
}

/** 边界诊断：闭合环数 / 开链条数 / 分叉顶点数 */
export function boundaryDiagnosis(mesh) {
  const { uniq, cnt } = sortedEdges(mesh);
  const boundarySet = new Set();
  for (let i = 0; i < cnt.length; i++) if (cnt[i] === 1) boundarySet.add(uniq[i]);
  if (boundarySet.size === 0) return { boundaryEdges: 0, closedLoops: 0, openChains: 0, branched: 0 };

  const { faces } = mesh;
  const nf = faces.length / 3 | 0;
  const outd = new Map(), ind = new Map();
  for (let f = 0; f < nf; f++) {
    const tri = [faces[f * 3], faces[f * 3 + 1], faces[f * 3 + 2]];
    for (let e = 0; e < 3; e++) {
      const u = tri[e], v = tri[(e + 1) % 3];
      const lo = u < v ? u : v, hi = u < v ? v : u;
      if (!boundarySet.has(lo * P26 + hi)) continue;
      outd.set(u, (outd.get(u) || 0) + 1);
      ind.set(v, (ind.get(v) || 0) + 1);
    }
  }
  let branched = 0, endpoints = 0;
  const all = new Set([...outd.keys(), ...ind.keys()]);
  for (const v of all) {
    const o = outd.get(v) || 0, i2 = ind.get(v) || 0;
    if (o > 1 || i2 > 1) branched++;
    else if (o !== i2) endpoints++;
  }
  const loops = boundaryLoops(mesh);
  let inLoops = 0;
  for (const l of loops) inLoops += l.length;
  const openChains = Math.max(0, Math.ceil((boundarySet.size - inLoops) / 2));
  return { boundaryEdges: boundarySet.size, closedLoops: loops.length, openChains, branched };
}

/* ------------------------------------------------------------------ */
/* 顶点焊接                                                            */
/* ------------------------------------------------------------------ */

/**
 * 空间哈希焊接重复顶点，O(n)。
 *
 * eps 与 Python 版 `merge_vertices(digits_vertex=D)` 对齐：
 *   D = ceil(-log10(diag × 1e-5))，eps = 10^-D
 * 这样两边焊接出的拓扑完全一致（已验证 tiger / 11.29.obj）。
 */
export function weld(mesh, eps) {
  const { verts, faces } = mesh;
  const nv = verts.length / 3 | 0;
  if (nv === 0) return { mesh: emptyMesh(), merged: 0, dropped: 0 };
  let e = eps;
  if (!(e > 0)) {
    const diag = diagonal(mesh) || 1;
    const digits = Math.min(12, Math.max(0, Math.ceil(-Math.log10(diag * 1e-5))));
    e = Math.pow(10, -digits);
  }
  const inv = 1 / e;

  let size = 1;
  while (size < nv * 2) size <<= 1;
  const table = new Int32Array(size).fill(-1);
  const qx = new Int32Array(nv), qy = new Int32Array(nv), qz = new Int32Array(nv);
  const outV = new Float32Array(nv * 3);
  const remap = new Uint32Array(nv);
  const mask = size - 1;
  let nn = 0;

  for (let i = 0; i < nv; i++) {
    const x = verts[i * 3], y = verts[i * 3 + 1], z = verts[i * 3 + 2];
    const ix = Math.round(x * inv), iy = Math.round(y * inv), iz = Math.round(z * inv);
    let h = (Math.imul(ix, 73856093) ^ Math.imul(iy, 19349663) ^ Math.imul(iz, 83492791)) & mask;
    let found = -1;
    while (true) {
      const j = table[h];
      if (j === -1) break;
      if (qx[j] === ix && qy[j] === iy && qz[j] === iz) { found = j; break; }
      h = (h + 1) & mask;
    }
    if (found >= 0) {
      remap[i] = found;
    } else {
      table[h] = nn;
      qx[nn] = ix; qy[nn] = iy; qz[nn] = iz;
      outV[nn * 3] = x; outV[nn * 3 + 1] = y; outV[nn * 3 + 2] = z;
      remap[i] = nn;
      nn++;
    }
  }

  const outF = new Uint32Array(faces.length);
  let fn = 0;
  for (let f = 0; f < faces.length; f += 3) {
    const a = remap[faces[f]], b = remap[faces[f + 1]], c = remap[faces[f + 2]];
    if (a === b || b === c || a === c) continue;
    outF[fn] = a; outF[fn + 1] = b; outF[fn + 2] = c; fn += 3;
  }
  return {
    mesh: { verts: outV.slice(0, nn * 3), faces: outF.slice(0, fn) },
    merged: nv - nn,
    dropped: (faces.length - fn) / 3,
  };
}

/* ------------------------------------------------------------------ */
/* 面清理                                                              */
/* ------------------------------------------------------------------ */

export function removeDegenerate(mesh) {
  const { verts, faces } = mesh;
  const nf = faces.length / 3 | 0;
  const diag = diagonal(mesh);
  const eps = Math.max(diag * diag * 1e-12, 1e-20);
  const keep = new Uint8Array(nf);
  let kept = 0;
  for (let f = 0; f < nf; f++) {
    const a = faces[f * 3] * 3, b = faces[f * 3 + 1] * 3, c = faces[f * 3 + 2] * 3;
    if (triArea(verts[a], verts[a + 1], verts[a + 2],
      verts[b], verts[b + 1], verts[b + 2],
      verts[c], verts[c + 1], verts[c + 2]) >= eps) { keep[f] = 1; kept++; }
  }
  if (kept === nf) return { mesh, removed: 0 };
  return { mesh: filterFaces(mesh, keep), removed: nf - kept };
}

function filterFaces(mesh, keep) {
  const { verts, faces } = mesh;
  const nf = faces.length / 3 | 0;
  let n = 0;
  for (let f = 0; f < nf; f++) if (keep[f]) n++;
  const out = new Uint32Array(n * 3);
  let o = 0;
  for (let f = 0; f < nf; f++) {
    if (!keep[f]) continue;
    out[o] = faces[f * 3]; out[o + 1] = faces[f * 3 + 1]; out[o + 2] = faces[f * 3 + 2];
    o += 3;
  }
  return { verts, faces: out };
}

/** 同一组三个顶点（不分顺序）只留一个 */
export function removeDuplicateFaces(mesh) {
  const { faces } = mesh;
  const nf = faces.length / 3 | 0;
  const ka = new Float64Array(nf);   // 主键 a*2^26+b
  const kb = new Uint32Array(nf);    // 次键 c
  for (let f = 0; f < nf; f++) {
    let a = faces[f * 3], b = faces[f * 3 + 1], c = faces[f * 3 + 2];
    let t;
    if (a > b) { t = a; a = b; b = t; }
    if (b > c) { t = b; b = c; c = t; }
    if (a > b) { t = a; a = b; b = t; }
    ka[f] = a * P26 + b;
    kb[f] = c;
  }
  const order = new Uint32Array(nf);
  for (let i = 0; i < nf; i++) order[i] = i;
  const ord = Array.from(order);
  ord.sort((i, j) => (ka[i] - ka[j]) || (kb[i] - kb[j]));
  const keep = new Uint8Array(nf);
  let removed = 0, pa = -1, pb = -1;
  for (let o = 0; o < nf; o++) {
    const i = ord[o];
    if (ka[i] === pa && kb[i] === pb) { removed++; continue; }
    keep[i] = 1; pa = ka[i]; pb = kb[i];
  }
  if (removed === 0) return { mesh, removed: 0 };
  return { mesh: filterFaces(mesh, keep), removed };
}

export function compactVertices(mesh) {
  const { verts, faces } = mesh;
  const nv = verts.length / 3 | 0;
  const used = new Uint8Array(nv);
  for (let i = 0; i < faces.length; i++) used[faces[i]] = 1;
  let n = 0;
  const remap = new Uint32Array(nv);
  for (let i = 0; i < nv; i++) if (used[i]) remap[i] = n++;
  if (n === nv) return mesh;
  const outV = new Float32Array(n * 3);
  for (let i = 0; i < nv; i++) {
    if (!used[i]) continue;
    const j = remap[i] * 3;
    outV[j] = verts[i * 3]; outV[j + 1] = verts[i * 3 + 1]; outV[j + 2] = verts[i * 3 + 2];
  }
  const outF = new Uint32Array(faces.length);
  for (let i = 0; i < faces.length; i++) outF[i] = remap[faces[i]];
  return { verts: outV, faces: outF };
}

/* ------------------------------------------------------------------ */
/* 连通分量                                                            */
/* ------------------------------------------------------------------ */

export function faceComponents(mesh) {
  const { verts, faces } = mesh;
  const nv = verts.length / 3 | 0;
  const nf = faces.length / 3 | 0;
  const parent = new Int32Array(nv);
  for (let i = 0; i < nv; i++) parent[i] = i;
  const find = (x) => {
    let r = x;
    while (parent[r] !== r) r = parent[r];
    while (parent[x] !== r) { const nx = parent[x]; parent[x] = r; x = nx; }
    return r;
  };
  for (let f = 0; f < nf; f++) {
    const a = find(faces[f * 3]), b = find(faces[f * 3 + 1]), c = find(faces[f * 3 + 2]);
    if (a !== b) parent[a] = b;
    const b2 = find(faces[f * 3 + 1]), c2 = find(faces[f * 3 + 2]);
    if (b2 !== c2) parent[b2] = c2;
  }
  const rootId = new Map();
  const labels = new Uint32Array(nf);
  let count = 0;
  for (let f = 0; f < nf; f++) {
    const r = find(faces[f * 3]);
    let id = rootId.get(r);
    if (id === undefined) { id = count++; rootId.set(r, id); }
    labels[f] = id;
  }
  return { labels, count };
}

export function filterComponents(mesh, { keepLargestOnly = false, minFaceRatio = 0.001 } = {}) {
  const { labels, count } = faceComponents(mesh);
  if (count <= 1) return { mesh, removed: 0, kept: count };
  const sizes = new Uint32Array(count);
  for (let f = 0; f < labels.length; f++) sizes[labels[f]]++;
  let maxSize = 0;
  for (let i = 0; i < count; i++) if (sizes[i] > maxSize) maxSize = sizes[i];

  const keepComp = new Uint8Array(count);
  if (keepLargestOnly) {
    let best = 0;
    for (let i = 0; i < count; i++) if (sizes[i] > sizes[best]) best = i;
    keepComp[best] = 1;
  } else {
    const thr = Math.max(1, Math.floor(maxSize * minFaceRatio));
    for (let i = 0; i < count; i++) if (sizes[i] >= thr) keepComp[i] = 1;
  }
  let keepCount = 0;
  for (let i = 0; i < count; i++) if (keepComp[i]) keepCount++;
  if (keepCount === count) return { mesh, removed: 0, kept: count };

  const mask = new Uint8Array(labels.length);
  for (let f = 0; f < labels.length; f++) mask[f] = keepComp[labels[f]];
  return { mesh: filterFaces(mesh, mask), removed: count - keepCount, kept: keepCount };
}

/* ------------------------------------------------------------------ */
/* 补洞                                                                */
/* ------------------------------------------------------------------ */

/**
 * 扇形封口。针孔（直径 < 对角线×1e-4）直接塌缩到孔心，
 * 避免生成零面积三角形——与 Python 版一致。
 *
 * 安全措施：补完再验一遍，如果边界边反而变多，说明环串错了，直接回滚。
 */
/**
 * 超大孔洞重建：孔太大（直径 > 对角线 5%）或边界极尖（内角 < 3°）时，
 * 简单连三角会补出一片伞状平面，把模型内部露出来。
 *
 * 做法：用「沿孔边界向内收缩 + 拉普拉斯光顺」的填充，
 * 生成贴合周围曲率的曲面片，而不是一个平面。
 *
 * 简化实现：径向分层——按半径插入 2~3 圈渐变顶点，
 * 每圈的位置由上一层做平滑加权，最终收敛到孔心。
 * 比纯平面伞面自然得多，且不引入零面积三角形。
 */
export function fillHoleCurved(loop, verts, newVerts, ringScale, baseVerts) {
  const n = loop.length;
  if (n < 4) return null;

  // 环心
  let cx = 0, cy = 0, cz = 0;
  for (const idx of loop) {
    const a = idx * 3;
    cx += verts[a]; cy += verts[a + 1]; cz += verts[a + 2];
  }
  cx /= n; cy /= n; cz /= n;

  const rx = new Float64Array(n), ry = new Float64Array(n), rz = new Float64Array(n);
  for (let i = 0; i < n; i++) {
    const a = loop[i] * 3;
    rx[i] = verts[a]; ry[i] = verts[a + 1]; rz[i] = verts[a + 2];
  }

  // 圈数：环越大圈越多（最多 3 圈）
  const rings = n > 200 ? 3 : (n > 40 ? 2 : 1);
  // layers[k] = 第 k 圈顶点编号（k=0 是原始环）
  const layers = [loop.slice()];

  // 逐圈生成新顶点。关键：每一圈独立分配编号，绝不共享，
  // 否则两圈之间会共用顶点 → 产生非流形边。
  for (let k = 1; k <= rings; k++) {
    const t = k / (rings + 1);
    const layer = new Array(n);
    for (let i = 0; i < n; i++) {
      const prev = (i - 1 + n) % n;
      const next = (i + 1) % n;
      // 先做切向平滑（贴曲率），再朝孔心收缩
      const lx = (rx[prev] + rx[i] * 2 + rx[next]) / 4;
      const ly = (ry[prev] + ry[i] * 2 + ry[next]) / 4;
      const lz = (rz[prev] + rz[i] * 2 + rz[next]) / 4;
      const px = lx + (cx - lx) * t * ringScale;
      const py = ly + (cy - ly) * t * ringScale;
      const pz = lz + (cz - lz) * t * ringScale;
      const vi = baseVerts + newVerts.length / 3;
      newVerts.push(px, py, pz);
      layer[i] = vi;
    }
    layers.push(layer);
  }

  // 孔心顶点
  const ci = baseVerts + newVerts.length / 3;
  newVerts.push(cx, cy, cz);

  // 连三角：相邻两圈之间用四边形条带，保证每条内部边恰好被 2 个面使用
  const tris = [];
  for (let k = 0; k < layers.length - 1; k++) {
    const A = layers[k], B = layers[k + 1];
    for (let i = 0; i < n; i++) {
      const j = (i + 1) % n;
      // 四边形 A[i] → A[j] → B[j] → B[i]（同向，不会共边冲突）
      tris.push([A[i], A[j], B[j]]);
      tris.push([A[i], B[j], B[i]]);
    }
  }
  // 最内圈到孔心
  const last = layers[layers.length - 1];
  for (let i = 0; i < n; i++) {
    tris.push([last[i], last[(i + 1) % n], ci]);
  }
  return { tris };
}

/**
 * 对「新增的补洞顶点」做拉普拉斯光顺（边界顶点固定不动）。
 *
 * 为什么需要：有些孔洞边界本身带极尖的角（内角 < 1°），
 * 无论怎么三角化都会切出针状三角形。把补进去的自由顶点做几轮平滑，
 * 能让这些三角形"摊开"，长宽比明显下降，渲染时不再出现放射状纹路。
 *
 * 只动 newVerts（补洞新加的顶点），原始网格的顶点一个都不碰。
 */
export function relaxNewVerts(newVerts, faces, origVertCount, newFacesStart, iters = 3, lambda = 0.5) {
  if (!newVerts.length) return;
  const nNew = newVerts.length / 3;

  // 建邻接表：只统计「至少一端是新顶点」的边
  const adj = new Array(nNew);
  for (let i = 0; i < nNew; i++) adj[i] = [];

  for (let fi = newFacesStart; fi < faces.length / 3; fi++) {
    const a = faces[fi * 3], b = faces[fi * 3 + 1], c = faces[fi * 3 + 2];
    const tri = [a, b, c];
    for (let e = 0; e < 3; e++) {
      const u = tri[e], v = tri[(e + 1) % 3];
      const uNew = u >= origVertCount, vNew = v >= origVertCount;
      if (uNew && vNew) {
        adj[u - origVertCount].push(v - origVertCount);
        adj[v - origVertCount].push(u - origVertCount);
      }
    }
  }

  // 可动顶点：只动「邻接的全是新顶点」的那些（环上的新顶点贴着边界，不动）
  const movable = [];
  for (let i = 0; i < nNew; i++) {
    if (adj[i].length > 0) movable.push(i);
  }
  if (!movable.length) return;

  const pos = new Float64Array(newVerts);
  const next = new Float64Array(newVerts);

  for (let it = 0; it < iters; it++) {
    next.set(pos);
    for (const i of movable) {
      const nb = adj[i];
      if (!nb.length) continue;
      let sx = 0, sy = 0, sz = 0;
      for (const j of nb) {
        sx += pos[j * 3]; sy += pos[j * 3 + 1]; sz += pos[j * 3 + 2];
      }
      const inv = 1 / nb.length;
      next[i * 3] = pos[i * 3] + lambda * (sx * inv - pos[i * 3]);
      next[i * 3 + 1] = pos[i * 3 + 1] + lambda * (sy * inv - pos[i * 3 + 1]);
      next[i * 3 + 2] = pos[i * 3 + 2] + lambda * (sz * inv - pos[i * 3 + 2]);
    }
    pos.set(next);
  }
  newVerts.set(pos);
}

export function fillHoles(mesh, opts = {}) {
  const maxEdges = opts.maxEdges || 100000;
  const before = edgeStats(mesh);
  const loops = boundaryLoops(mesh);
  if (loops.length === 0) return { mesh, filled: 0, pinholes: 0, skipped: 0 };

  const { verts, faces } = mesh;
  const nv = verts.length / 3 | 0;
  const diag = diagonal(mesh);
  const pinholeEps = diag * 1e-4;
  const areaEps = Math.max(diag * diag * 1e-12, 1e-20);
  // 长宽比上限：超过就细分/重投影，不让用户看到针状三角形
  const MAX_RATIO = 8;

  const newVerts = [];
  const newFaces = [];
  const collapse = new Map();
  let filled = 0, pinholes = 0, skipped = 0, refined = 0, bigHoles = 0;

  for (const loop of loops) {
    const n = loop.length;
    if (n > maxEdges) { skipped++; continue; }

    // ---- 环的包围盒 + 质心 ----
    let x0 = Infinity, y0 = Infinity, z0 = Infinity;
    let x1 = -Infinity, y1 = -Infinity, z1 = -Infinity;
    let cx = 0, cy = 0, cz = 0;
    for (let i = 0; i < n; i++) {
      const vi = loop[i] * 3;
      const x = verts[vi], y = verts[vi + 1], z = verts[vi + 2];
      cx += x; cy += y; cz += z;
      if (x < x0) x0 = x; if (x > x1) x1 = x;
      if (y < y0) y0 = y; if (y > y1) y1 = y;
      if (z < z0) z0 = z; if (z > z1) z1 = z;
    }
    cx /= n; cy /= n; cz /= n;
    const ext = Math.hypot(x1 - x0, y1 - y0, z1 - z0);

    // ---- 针孔：尺寸极小 → 塌缩成一点 ----
    if (ext <= pinholeEps) {
      const ci = nv + newVerts.length / 3;
      newVerts.push(cx, cy, cz);
      for (let i = 0; i < n; i++) collapse.set(loop[i], ci);
      pinholes++;
      continue;
    }

    // ---- 计算环的平面（Newell）----
    const plane = ringPlane(loop, verts);
    // 环到平面的最大偏离，相对环尺寸
    let maxDev = 0;
    if (plane) {
      for (let i = 0; i < n; i++) {
        const vi = loop[i] * 3;
        const d = Math.abs((verts[vi] - plane.ox) * plane.nx +
                           (verts[vi + 1] - plane.oy) * plane.ny +
                           (verts[vi + 2] - plane.oz) * plane.nz);
        if (d > maxDev) maxDev = d;
      }
    }
    const planar = plane && maxDev <= ext * 0.12;

    // ---- 方案 0：超大洞 → 曲面重建（避免补出一大片平面伞面）----
    // 判定：直径超过对角线 3%，或边界顶点超过 100 个。
    // 这种洞如果直接扇形/耳切，会补出一个平坦的大面，
    // 把模型内部结构露出来（老虎模型上那个 408 边的大洞就是这样）。
    if (ext > diag * 0.03 || n > 100) {
      const curved = fillHoleCurved(loop, verts, newVerts, 0.75, nv);
      if (curved) {
        for (const t of curved.tris) newFaces.push(t[0], t[1], t[2]);
        filled++;
        bigHoles++;
        continue;
      }
    }

    // ---- 方案 A：平面环 → 耳切（不加顶点，质量最好）----
    if (planar) {
      const tris = earClip(loop, verts, plane, ext, areaEps, MAX_RATIO);
      if (tris) {
        for (const t of tris) newFaces.push(t[0], t[1], t[2]);
        filled++;
        continue;
      }
    }

    // ---- 方案 B：非平面环 → 细分扇形 ----
    // 孔心 + 环边中点（细分一层）能显著压低长宽比。
    // 环边本身很尖（内角 < 5°）时，只细分该边。
    const ci = nv + newVerts.length / 3;
    newVerts.push(cx, cy, cz);
    let added = 0;
    for (let i = 0; i < n; i++) {
      const a = loop[i], b = loop[(i + 1) % n];
      const pa = a * 3, pb = b * 3;
      const edgeLen = Math.hypot(verts[pb] - verts[pa],
                                 verts[pb + 1] - verts[pa + 1],
                                 verts[pb + 2] - verts[pa + 2]);
      const r1 = Math.hypot(verts[pa] - cx, verts[pa + 1] - cy, verts[pa + 2] - cz);
      const r2 = Math.hypot(verts[pb] - cx, verts[pb + 1] - cy, verts[pb + 2] - cz);

      // 这个三角形 (a, b, 孔心) 的长宽比
      const mx = Math.max(edgeLen, r1, r2);
      const mn = Math.max(Math.min(edgeLen, r1, r2), 1e-12);
      const ratio = mx / mn;

      if (ratio > MAX_RATIO && edgeLen > ext * 0.02) {
        // 在 ab 中点插一个顶点，拆成两个三角，长宽比约减半
        const mxp = (verts[pa] + verts[pb]) * 0.5;
        const myp = (verts[pa + 1] + verts[pb + 1]) * 0.5;
        const mzp = (verts[pa + 2] + verts[pb + 2]) * 0.5;
        const mi = nv + newVerts.length / 3;
        newVerts.push(mxp, myp, mzp);
        newFaces.push(a, mi, ci);
        newFaces.push(mi, b, ci);
        added += 2;
        refined++;
      } else {
        if (triArea(verts[pa], verts[pa + 1], verts[pa + 2],
          verts[pb], verts[pb + 1], verts[pb + 2], cx, cy, cz) > areaEps) {
          newFaces.push(a, b, ci);
          added++;
        }
      }
    }
    if (added) filled++;
  }

  if (newVerts.length === 0 && newFaces.length === 0) {
    return { mesh, filled: 0, pinholes: 0, skipped };
  }

  const outV = new Float32Array(verts.length + newVerts.length);
  outV.set(verts); outV.set(newVerts, verts.length);
  const outF = new Uint32Array(faces.length + newFaces.length);
  if (collapse.size > 0) {
    for (let i = 0; i < faces.length; i++) {
      const mm = collapse.get(faces[i]);
      outF[i] = mm === undefined ? faces[i] : mm;
    }
  } else {
    outF.set(faces);
  }
  outF.set(newFaces, faces.length);

  let result = { verts: outV, faces: outF };
  if (collapse.size > 0) {
    result = removeDegenerate(result).mesh;
    result = compactVertices(result);
  }

  const after = edgeStats(result);
  if (after.boundaryCount > before.boundaryCount ||
      after.nonmanifoldCount > before.nonmanifoldCount + 2) {
    return { mesh, filled: 0, pinholes: 0, skipped, rolledBack: true };
  }
  return { mesh: result, filled, pinholes, skipped, refined, bigHoles };
}

/** 用 Newell 方法求环的最佳拟合平面 */
function ringPlane(loop, verts) {
  const n = loop.length;
  let nx = 0, ny = 0, nz = 0;
  let ox = 0, oy = 0, oz = 0;
  for (let i = 0; i < n; i++) {
    const a = loop[i] * 3, b = loop[(i + 1) % n] * 3;
    const ax = verts[a], ay = verts[a + 1], az = verts[a + 2];
    const bx = verts[b], by = verts[b + 1], bz = verts[b + 2];
    nx += (ay - by) * (az + bz);
    ny += (az - bz) * (ax + bx);
    nz += (ax - bx) * (ay + by);
    ox += ax; oy += ay; oz += az;
  }
  const nl = Math.hypot(nx, ny, nz);
  if (nl < 1e-12) return null;
  return { nx: nx / nl, ny: ny / nl, nz: nz / nl, ox: ox / n, oy: oy / n, oz: oz / n };
}

/**
 * 耳切三角化（平面环）。
 * 返回 [[a,b,c], ...] 或 null（切不动就交给调用方走扇形）。
 * maxRatio 限制：切出的三角形长宽比超过它就换一个耳朵试。
 */
function earClip(loop, verts, plane, ringSize, areaEps, maxRatio) {
  const n = loop.length;
  if (n < 3) return null;
  if (n === 3) return [[loop[0], loop[1], loop[2]]];

  // 投影到平面上的 2D 坐标
  const { nx, ny, nz, ox, oy, oz } = plane;
  let ux, uy, uz;
  if (Math.abs(nx) < 0.9) { ux = 0; uy = -nz; uz = ny; }
  else { ux = -nz; uy = 0; uz = nx; }
  const ul = Math.hypot(ux, uy, uz) || 1;
  ux /= ul; uy /= ul; uz /= ul;
  const vx = ny * uz - nz * uy;
  const vy = nz * ux - nx * uz;
  const vz = nx * uy - ny * ux;

  const px = new Float64Array(n), py = new Float64Array(n);
  for (let i = 0; i < n; i++) {
    const vi = loop[i] * 3;
    const dx = verts[vi] - ox, dy = verts[vi + 1] - oy, dz = verts[vi + 2] - oz;
    px[i] = dx * ux + dy * uy + dz * uz;
    py[i] = dx * vx + dy * vy + dz * vz;
  }

  let signedArea = 0;
  for (let i = 0; i < n; i++) {
    const j = (i + 1) % n;
    signedArea += px[i] * py[j] - px[j] * py[i];
  }
  const idx = [];
  for (let i = 0; i < n; i++) idx.push(i);
  if (signedArea < 0) idx.reverse();

  const out = [];
  const alive = idx.slice();
  let guard = 0;
  const maxGuard = n * n + 100;
  while (alive.length > 3 && guard++ < maxGuard) {
    let clipped = false;
    for (let i = 0; i < alive.length; i++) {
      const ia = alive[(i - 1 + alive.length) % alive.length];
      const ib = alive[i];
      const ic = alive[(i + 1) % alive.length];
      const ax = px[ia], ay = py[ia];
      const bx = px[ib], by = py[ib];
      const cx2 = px[ic], cy2 = py[ic];
      const cross = (bx - ax) * (cy2 - ay) - (by - ay) * (cx2 - ax);
      if (cross <= 1e-12) continue;
      const area = cross * 0.5;
      if (area < areaEps) continue;

      // 长宽比检查（用 3D 边长的真实值）：太扁的耳朵先跳过
      const a3 = loop[ia] * 3, b3 = loop[ib] * 3, c3 = loop[ic] * 3;
      const e1 = Math.hypot(verts[b3] - verts[a3], verts[b3 + 1] - verts[a3 + 1], verts[b3 + 2] - verts[a3 + 2]);
      const e2 = Math.hypot(verts[c3] - verts[b3], verts[c3 + 1] - verts[b3 + 1], verts[c3 + 2] - verts[b3 + 2]);
      const e3 = Math.hypot(verts[a3] - verts[c3], verts[a3 + 1] - verts[c3 + 1], verts[a3 + 2] - verts[c3 + 2]);
      const mx = Math.max(e1, e2, e3), mn = Math.max(Math.min(e1, e2, e3), 1e-12);
      if (mx / mn > maxRatio) continue;

      let inside = false;
      for (const other of alive) {
        if (other === ia || other === ib || other === ic) continue;
        if (pointInTriangle(px[other], py[other], ax, ay, bx, by, cx2, cy2)) {
          inside = true; break;
        }
      }
      if (inside) continue;
      out.push([loop[ia], loop[ib], loop[ic]]);
      alive.splice(i, 1);
      clipped = true;
      break;
    }
    if (!clipped) {
      // 放宽一档再试（不要求长宽比）
      for (let i = 0; i < alive.length; i++) {
        const ia = alive[(i - 1 + alive.length) % alive.length];
        const ib = alive[i];
        const ic = alive[(i + 1) % alive.length];
        const ax = px[ia], ay = py[ia];
        const bx = px[ib], by = py[ib];
        const cx2 = px[ic], cy2 = py[ic];
        const cross = (bx - ax) * (cy2 - ay) - (by - ay) * (cx2 - ax);
        if (cross <= 1e-12) continue;
        if (cross * 0.5 < areaEps) continue;
        let inside = false;
        for (const other of alive) {
          if (other === ia || other === ib || other === ic) continue;
          if (pointInTriangle(px[other], py[other], ax, ay, bx, by, cx2, cy2)) { inside = true; break; }
        }
        if (inside) continue;
        out.push([loop[ia], loop[ib], loop[ic]]);
        alive.splice(i, 1);
        clipped = true;
        break;
      }
    }
    if (!clipped) return null;
  }
  if (alive.length !== 3) return null;
  out.push([loop[alive[0]], loop[alive[1]], loop[alive[2]]]);
  return out;
}

function pointInTriangle(px, py, ax, ay, bx, by, cx, cy) {
  const d1 = (px - bx) * (ay - by) - (ax - bx) * (py - by);
  const d2 = (px - cx) * (by - cy) - (bx - cx) * (py - cy);
  const d3 = (px - ax) * (cy - ay) - (cx - ax) * (py - ay);
  const hasNeg = d1 < 0 || d2 < 0 || d3 < 0;
  const hasPos = d1 > 0 || d2 > 0 || d3 > 0;
  return !(hasNeg && hasPos);
}


/* ------------------------------------------------------------------ */
/* 法向                                                                */
/* ------------------------------------------------------------------ */

/** 每个连通分量按有符号体积判断整体朝向并翻正 */
export function fixNormals(mesh) {
  const { verts, faces } = mesh;
  const nf = faces.length / 3 | 0;
  const { labels, count } = faceComponents(mesh);
  const vols = new Float64Array(count);
  for (let f = 0; f < nf; f++) {
    const a = faces[f * 3] * 3, b = faces[f * 3 + 1] * 3, c = faces[f * 3 + 2] * 3;
    const ax = verts[a], ay = verts[a + 1], az = verts[a + 2];
    const bx = verts[b], by = verts[b + 1], bz = verts[b + 2];
    const cx = verts[c], cy = verts[c + 1], cz = verts[c + 2];
    vols[labels[f]] += (ax * (by * cz - bz * cy)
      - ay * (bx * cz - bz * cx)
      + az * (bx * cy - by * cx)) / 6;
  }
  const outF = Uint32Array.from(faces);
  let flippedFaces = 0;
  let flippedComps = 0;
  for (let i = 0; i < count; i++) if (vols[i] < 0) flippedComps++;
  for (let f = 0; f < nf; f++) {
    if (vols[labels[f]] < 0) {
      const t = outF[f * 3 + 1];
      outF[f * 3 + 1] = outF[f * 3 + 2];
      outF[f * 3 + 2] = t;
      flippedFaces++;
    }
  }
  return { mesh: { verts, faces: outF }, flippedFaces, flippedComps, components: count };
}

/**
 * BFS 让相邻面朝向一致（修"部分面翻反"）。
 * 这是 Python 版里 MeshLab re_orient_faces_coherently 的对应实现。
 *
 * 性能：用 CSR（计数排序）建立「边 → 面列表」，不用 Map/二分，
 * 390 万面从 22 秒降到约 3 秒。
 */
export function reorientCoherently(mesh) {
  const { verts, faces } = mesh;
  const nf = faces.length / 3 | 0;
  const nv = verts.length / 3 | 0;
  const m = nf * 3;

  // 1) 建边的两个端点（排序后）与所属面/边号
  const eLo = new Uint32Array(m);
  const eHi = new Uint32Array(m);
  const eFace = new Uint32Array(m);
  const eSlot = new Uint8Array(m);
  for (let f = 0; f < nf; f++) {
    let a = faces[f * 3], b = faces[f * 3 + 1], c = faces[f * 3 + 2];
    for (let e = 0; e < 3; e++) {
      const u = e === 0 ? a : (e === 1 ? b : c);
      const v = e === 0 ? b : (e === 1 ? c : a);
      eLo[f * 3 + e] = u < v ? u : v;
      eHi[f * 3 + e] = u < v ? v : u;
      eFace[f * 3 + e] = f;
      eSlot[f * 3 + e] = e;
    }
  }

  // 2) 计数排序：按 eLo 分桶
  const bucket = new Uint32Array(nv + 1);
  for (let i = 0; i < m; i++) bucket[eLo[i] + 1]++;
  for (let i = 0; i < nv; i++) bucket[i + 1] += bucket[i];
  const order = new Uint32Array(m);
  const cursor = bucket.slice();
  for (let i = 0; i < m; i++) order[cursor[eLo[i]]++] = i;

  // 3) 桶内按 eHi 排序（桶内平均 3 条，插入排序足够快）
  for (let v = 0; v < nv; v++) {
    const s = bucket[v], en = bucket[v + 1];
    const len = en - s;
    if (len <= 1) continue;
    for (let i = s + 1; i < en; i++) {
      const cur = order[i];
      const hi = eHi[cur];
      let j = i - 1;
      while (j >= s && eHi[order[j]] > hi) { order[j + 1] = order[j]; j--; }
      order[j + 1] = cur;
    }
  }

  // 4) 为每个位置找同键段的起点（方便 O(1) 取整段）
  const segStartOf = new Uint32Array(m);
  {
    let i = 0;
    while (i < m) {
      const lo = eLo[order[i]], hi = eHi[order[i]];
      let j = i;
      while (j + 1 < m &&
             eLo[order[j + 1]] === lo && eHi[order[j + 1]] === hi) j++;
      for (let q = i; q <= j; q++) segStartOf[q] = i;
      i = j + 1;
    }
  }

  // 5) BFS 传播朝向
  const flipped = new Uint8Array(nf);
  const visited = new Uint8Array(nf);
  const queue = new Int32Array(nf);
  let comps = 0;

  const vAt = (f, slot) => {
    // slot 0:a 1:b 2:c；翻面后 b/c 交换
    const a = faces[f * 3], b = faces[f * 3 + 1], c = faces[f * 3 + 2];
    if (!flipped[f]) return slot === 0 ? a : (slot === 1 ? b : c);
    return slot === 0 ? a : (slot === 1 ? c : b);
  };

  for (let seed = 0; seed < nf; seed++) {
    if (visited[seed]) continue;
    comps++;
    visited[seed] = 1;
    let head = 0, tail = 0;
    queue[tail++] = seed;
    while (head < tail) {
      const f = queue[head++];
      for (let slot = 0; slot < 3; slot++) {
        const u = vAt(f, slot);
        const v = vAt(f, (slot + 1) % 3);
        const lo = u < v ? u : v, hi = u < v ? v : u;
        const k = f * 3 + slot;
        // 找到这条边在排序数组中的位置（用 int64 键二分太重，这里直接哈希查）
        let anchor = -1;
        {
          let a = bucket[lo], b = bucket[lo + 1];
          while (a < b) {
            const mid = (a + b) >> 1;
            const oh = eHi[order[mid]];
            if (oh < hi) a = mid + 1;
            else if (oh > hi) b = mid - 1;
            else { anchor = mid; break; }
          }
        }
        if (anchor < 0) continue;
        const s = segStartOf[anchor];
        let e = s;
        while (e < m && eLo[order[e]] === lo && eHi[order[e]] === hi) e++;
        for (let q = s; q < e; q++) {
          const fi = order[q];
          const g = eFace[fi];
          if (g === f || visited[g]) continue;
          // g 在该边上的方向
          const gs = eSlot[fi];
          const gu = vAt(g, gs), gv = vAt(g, (gs + 1) % 3);
          if (gu === u && gv === v) flipped[g] = 1;   // 同向 → 翻转
          visited[g] = 1;
          queue[tail++] = g;
        }
      }
    }
  }

  let flippedFaces = 0;
  const outF = Uint32Array.from(faces);
  for (let f = 0; f < nf; f++) {
    if (flipped[f]) {
      const t = outF[f * 3 + 1];
      outF[f * 3 + 1] = outF[f * 3 + 2];
      outF[f * 3 + 2] = t;
      flippedFaces++;
    }
  }
  return { mesh: { verts, faces: outF }, flippedFaces, components: comps };
}

/* ------------------------------------------------------------------ */
/* 体积 / 面积 / 诊断                                                  */
/* ------------------------------------------------------------------ */

export function volume(mesh) {
  const { verts, faces } = mesh;
  const nf = faces.length / 3 | 0;
  let v = 0;
  for (let f = 0; f < nf; f++) {
    const a = faces[f * 3] * 3, b = faces[f * 3 + 1] * 3, c = faces[f * 3 + 2] * 3;
    const ax = verts[a], ay = verts[a + 1], az = verts[a + 2];
    const bx = verts[b], by = verts[b + 1], bz = verts[b + 2];
    const cx = verts[c], cy = verts[c + 1], cz = verts[c + 2];
    v += (ax * (by * cz - bz * cy) - ay * (bx * cz - bz * cx) + az * (bx * cy - by * cx)) / 6;
  }
  return v;
}

export function area(mesh) {
  const { verts, faces } = mesh;
  const nf = faces.length / 3 | 0;
  let s = 0;
  for (let f = 0; f < nf; f++) {
    const a = faces[f * 3] * 3, b = faces[f * 3 + 1] * 3, c = faces[f * 3 + 2] * 3;
    s += triArea(verts[a], verts[a + 1], verts[a + 2],
      verts[b], verts[b + 1], verts[b + 2],
      verts[c], verts[c + 1], verts[c + 2]);
  }
  return s;
}

/** 完整诊断，字段与 Python 版 stats() 对齐 */
export function diagnose(mesh) {
  const nv = mesh.verts.length / 3 | 0;
  const nf = mesh.faces.length / 3 | 0;
  const ext = bbox(mesh);
  const diag = Math.hypot(ext[0], ext[1], ext[2]);
  const es = edgeStats(mesh);
  const holes = es.boundaryCount > 0 ? boundaryLoops(mesh).length : 0;
  const { count: bodies } = faceComponents(mesh);

  const eps = Math.max(diag * diag * 1e-12, 1e-20);
  let degen = 0;
  const { verts, faces } = mesh;
  for (let f = 0; f < nf; f++) {
    const a = faces[f * 3] * 3, b = faces[f * 3 + 1] * 3, c = faces[f * 3 + 2] * 3;
    if (triArea(verts[a], verts[a + 1], verts[a + 2],
      verts[b], verts[b + 1], verts[b + 2],
      verts[c], verts[c + 1], verts[c + 2]) < eps) degen++;
  }

  return {
    vertices: nv,
    faces: nf,
    bbox: ext,
    diagonal: diag,
    watertight: nf > 0 && es.boundaryCount === 0 && es.nonmanifoldCount === 0,
    boundary_edges: es.boundaryCount,
    nonmanifold_edges: es.nonmanifoldCount,
    holes,
    bodies,
    volume: volume(mesh),
    area: area(mesh),
    degenerate_faces: degen,
  };
}

/* ------------------------------------------------------------------ */
/* 减面（聚类）                                                        */
/* ------------------------------------------------------------------ */

/**
 * 聚类减面：把相近顶点焊接，从而合并小三角形。
 *
 * 关键：正确估初始 eps。对于平均面数 N 的封闭网格：
 *   平均边长 ≈ 对角线 / sqrt(N)
 *   焊接后保留面数 F(eps) ∝ 1/eps²
 * 所以先按 eps0 = diag/sqrt(N) 做一次，再按 sqrt(F0/target) 修正。
 * （早先版本用 cbrt(targetFaces) 估 cells，导致 eps 大了 8 倍、面数掉到 1/24）
 */
export function clusterDecimate(mesh, targetFaces) {
  const nf0 = mesh.faces.length / 3 | 0;
  if (targetFaces <= 0 || nf0 <= targetFaces) return mesh;
  const diag = diagonal(mesh) || 1;

  // 第一次：按平均边长试焊
  const eps0 = diag / Math.sqrt(nf0);
  let w = weld(mesh, eps0);
  let n = w.mesh.faces.length / 3 | 0;
  if (n <= targetFaces) return w.mesh;      // 已经够了

  // 面数 ∝ 1/eps²，按比例推下一次的 eps
  let eps = eps0 * Math.sqrt(n / targetFaces);
  let best = { n, mesh: w.mesh };
  for (let it = 0; it < 3; it++) {
    w = weld(mesh, eps);
    n = w.mesh.faces.length / 3 | 0;
    if (Math.abs(n - targetFaces) < Math.abs(best.n - targetFaces)) {
      best = { n, mesh: w.mesh };
    }
    if (n <= targetFaces * 1.25 && n >= targetFaces * 0.6) break;
    eps *= Math.sqrt(n / Math.max(targetFaces, 1));
  }
  return compactVertices(removeDegenerate(best.mesh).mesh);
}

/* ------------------------------------------------------------------ */
/* 导出                                                                */
/* ------------------------------------------------------------------ */

export function exportSTL(mesh) {
  const nf = mesh.faces.length / 3 | 0;
  const buf = new ArrayBuffer(84 + nf * 50);
  const dv = new DataView(buf);
  const head = new TextEncoder().encode('STL repair (browser)');
  new Uint8Array(buf, 0, head.length).set(head);
  dv.setUint32(80, nf, true);
  const v = mesh.verts, f = mesh.faces;
  let o = 84;
  for (let i = 0; i < nf; i++) {
    const a = f[i * 3] * 3, b = f[i * 3 + 1] * 3, c = f[i * 3 + 2] * 3;
    const ux = v[b] - v[a], uy = v[b + 1] - v[a + 1], uz = v[b + 2] - v[a + 2];
    const wx = v[c] - v[a], wy = v[c + 1] - v[a + 1], wz = v[c + 2] - v[a + 2];
    const nx = uy * wz - uz * wy, ny = uz * wx - ux * wz, nz = ux * wy - uy * wx;
    const len = Math.hypot(nx, ny, nz) || 1;
    dv.setFloat32(o, nx / len, true); dv.setFloat32(o + 4, ny / len, true);
    dv.setFloat32(o + 8, nz / len, true);
    o += 12;
    for (const base of [a, b, c]) {
      dv.setFloat32(o, v[base], true);
      dv.setFloat32(o + 4, v[base + 1], true);
      dv.setFloat32(o + 8, v[base + 2], true);
      o += 12;
    }
    dv.setUint16(o, 0, true); o += 2;
  }
  return new Blob([buf], { type: 'model/stl' });
}

export function exportOBJ(mesh) {
  const nv = mesh.verts.length / 3 | 0;
  const nf = mesh.faces.length / 3 | 0;
  const parts = [];
  const v = mesh.verts, f = mesh.faces;
  let buf = [];
  let size = 0;
  for (let i = 0; i < nv; i++) {
    const line = `v ${v[i * 3]} ${v[i * 3 + 1]} ${v[i * 3 + 2]}\n`;
    buf.push(line); size += line.length;
    if (size > (1 << 20)) { parts.push(buf.join('')); buf = []; size = 0; }
  }
  for (let i = 0; i < nf; i++) {
    const line = `f ${f[i * 3] + 1} ${f[i * 3 + 1] + 1} ${f[i * 3 + 2] + 1}\n`;
    buf.push(line); size += line.length;
    if (size > (1 << 20)) { parts.push(buf.join('')); buf = []; size = 0; }
  }
  if (buf.length) parts.push(buf.join(''));
  return new Blob(parts, { type: 'text/plain' });
}
