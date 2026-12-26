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
export function splitNonManifoldVertices(mesh, maxRounds = Infinity) {
  let cur = mesh;
  let totalSplit = 0;
  // split 数严格单调增加且顶点数有限，自然收敛；不再写死最多5轮。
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
 * 把「多张曲面贴合在同一条边上」的非流形网格拆成真正流形的薄片。
 *
 * 杯子这类模型的真实拓扑已经闭合，只剩少量 4 面共边：每条边其实是两对
 * 面沿同一几何边贴合。这里不删面、不重建、不移动顶点，而是：
 *   1. 每条普通二面边直接配成一对；
 *   2. 非流形边按「正/反绕向 + 面法向最连续」把入射面配成若干对；
 *   3. 在每个顶点处只把同一对（或普通二面边）两侧的面归为同一扇面，
 *      不同扇面使用各自的顶点副本。
 * 全过程不改变三角形几何，只复制受影响顶点的索引；配不成对的奇数边
 * 会成为真实边界，交给本地补洞。配对/扇面选择越准确，后面的孔越少。
 */
export function separateNonManifoldSheets(mesh, maxRounds = Infinity) {
  let verts = mesh.verts;
  let faces = mesh.faces;
  let totalNew = 0, totalPaired = 0, totalNmSeen = 0, rounds = 0;
  // STL 不保存顶点索引，只保存三角形坐标：完全同坐标的顶点副本在重新载入时
  // 会再次合并，非流形边会“复活”。Formware 也会把修复后的顶点移动几微米；
  // 这里让拆出的副本沿自身曲面法向分开约 1 微米/毫米对角线，既能在 float32
  // STL 中保持独立身份，又不改变外形（约 0.001mm，远小于打印精度）。
  let sheetDiag = 1;
  {
    let mnx = Infinity, mny = Infinity, mnz = Infinity, mxx = -Infinity, mxy = -Infinity, mxz = -Infinity;
    for (let i = 0; i < verts.length; i += 3) {
      const x = verts[i], y = verts[i + 1], z = verts[i + 2];
      if (x < mnx) mnx = x; if (x > mxx) mxx = x;
      if (y < mny) mny = y; if (y > mxy) mxy = y;
      if (z < mnz) mnz = z; if (z > mxz) mxz = z;
    }
    sheetDiag = Math.hypot(mxx - mnx, mxy - mny, mxz - mnz) || 1;
  }
  const sheetEps = Math.max(sheetDiag * 5e-6, 1e-4);
  const SENT = -2147483648;
  for (let round = 0; round < maxRounds; round++) {
    const nv = verts.length / 3 | 0;
    const nf = faces.length / 3 | 0;
    if (nf === 0) break;
    const nrm = new Float32Array(nf * 3);
    for (let f = 0; f < nf; f++) {
      const a = faces[f * 3] * 3, b = faces[f * 3 + 1] * 3, c = faces[f * 3 + 2] * 3;
      const ux = verts[b] - verts[a], uy = verts[b + 1] - verts[a + 1], uz = verts[b + 2] - verts[a + 2];
      const wx = verts[c] - verts[a], wy = verts[c + 1] - verts[a + 1], wz = verts[c + 2] - verts[a + 2];
      let nx = uy * wz - uz * wy, ny = uz * wx - ux * wz, nz = ux * wy - uy * wx;
      const l = Math.hypot(nx, ny, nz) || 1;
      nrm[f * 3] = nx / l; nrm[f * 3 + 1] = ny / l; nrm[f * 3 + 2] = nz / l;
    }
    const pair = new Int32Array(nf * 3).fill(-1);
    const first = new Map();
    const nmInc = new Map();
    // 第一遍：普通边直接配对；三面以上边记录全部入射面槽位。
    for (let f = 0; f < nf; f++) {
      const a = faces[f * 3], b = faces[f * 3 + 1], c = faces[f * 3 + 2];
      for (let s = 0; s < 3; s++) {
        const enc = f * 3 + s;
        const u = s === 0 ? a : (s === 1 ? b : c);
        const w = s === 0 ? b : (s === 1 ? c : a);
        const lo = u < w ? u : w, hi = u < w ? w : u;
        const key = lo * P26 + hi;
        const val = first.get(key);
        if (val === undefined) {
          first.set(key, enc);
        } else if (val >= 0) {
          const pf = Math.floor(val / 3);
          pair[val] = f; pair[enc] = pf;
          // 负值同时记住「第一个、第二个」入射槽位：后来若出现第三个面，
          // 必须撤销刚才的二面配对并把两个原面都放进非流形组重新配对。
          first.set(key, -(val * 16777216 + enc + 1));
        } else if (val !== SENT) {
          const packed = -val - 1;
          const pe = Math.floor(packed / 16777216);
          const secondEnc = packed - pe * 16777216;
          const pf = Math.floor(pe / 3);
          pair[pe] = -1; pair[secondEnc] = -1;
          nmInc.set(key, [pe, secondEnc, enc]);
          totalNmSeen++;
          first.set(key, SENT);
        } else {
          const arr = nmInc.get(key);
          if (arr) arr.push(enc);
        }
      }
    }
    // 非流形边：正反向一一配对，尽量选法向最连续的组合（同一张曲面）。
    for (const arr of nmInc.values()) {
      const fw = [], bw = [];
      for (const enc of arr) {
        const f = Math.floor(enc / 3), s = enc % 3;
        const a = faces[f * 3], b = faces[f * 3 + 1], c = faces[f * 3 + 2];
        const u = s === 0 ? a : (s === 1 ? b : c);
        const w = s === 0 ? b : (s === 1 ? c : a);
        (u < w ? fw : bw).push({ enc, f });
      }
      const cand = [];
      for (const A of fw) for (const B of bw) {
        const dot = nrm[A.f * 3] * nrm[B.f * 3] + nrm[A.f * 3 + 1] * nrm[B.f * 3 + 1] + nrm[A.f * 3 + 2] * nrm[B.f * 3 + 2];
        cand.push({ score: dot, A, B });
      }
      cand.sort((p, q) => q.score - p.score);
      for (const { A, B } of cand) {
        if (pair[A.enc] >= 0 || pair[B.enc] >= 0) continue;
        pair[A.enc] = B.f; pair[B.enc] = A.f; totalPaired++;
      }
    }
    // 建立顶点→入射面 CSR
    const cnt = new Uint32Array(nv + 1);
    for (let i = 0; i < faces.length; i++) cnt[faces[i] + 1]++;
    let maxDeg = 0;
    for (let i = 0; i < nv; i++) { cnt[i + 1] += cnt[i]; if (cnt[i + 1] - cnt[i] > maxDeg) maxDeg = cnt[i + 1] - cnt[i]; }
    const vFaces = new Uint32Array(faces.length);
    const cur = cnt.slice();
    for (let f = 0; f < nf; f++) {
      vFaces[cur[faces[f * 3]]++] = f;
      vFaces[cur[faces[f * 3 + 1]]++] = f;
      vFaces[cur[faces[f * 3 + 2]]++] = f;
    }
    const posIn = new Int32Array(nf).fill(-1);
    const parent = new Int32Array(Math.max(2, maxDeg));
    const target = new Int32Array(Math.max(2, maxDeg));
    const outF = Uint32Array.from(faces);
    const newV = [];
    let roundNew = 0;
    const find = (x) => { while (parent[x] !== x) { parent[x] = parent[parent[x]]; x = parent[x]; } return x; };
    for (let vid = 0; vid < nv; vid++) {
      const s = cnt[vid], e = cnt[vid + 1], deg = e - s;
      if (deg < 2) continue;
      for (let i = 0; i < deg; i++) {
        parent[i] = i; target[i] = -1;
        posIn[vFaces[s + i]] = i;
      }
      for (let i = 0; i < deg; i++) {
        const f = vFaces[s + i], base = f * 3;
        const a = faces[base], b = faces[base + 1], c = faces[base + 2];
        let e0, e1;
        if (a === vid) { e0 = 0; e1 = 2; } else if (b === vid) { e0 = 0; e1 = 1; } else { e0 = 1; e1 = 2; }
        for (let k = 0; k < 2; k++) {
          const p = pair[base + (k === 0 ? e0 : e1)];
          if (p < 0) continue;
          const j = posIn[p];
          if (j < 0) continue;
          let ra = find(i), rb = find(j);
          if (ra !== rb) parent[ra] = rb;
        }
      }
      let copies = 0;
      for (let i = 0; i < deg; i++) {
        const r = find(i);
        if (target[r] < 0) {
          if (copies === 0) target[r] = vid;
          else {
            target[r] = nv + newV.length / 3;
            // 该扇面（group）内入射面的平均法向，作为副本的微小分离方向。
            let ax = 0, ay = 0, az = 0;
            for (let mi = 0; mi < deg; mi++) {
              if (find(mi) !== r) continue;
              const ff = vFaces[s + mi];
              ax += nrm[ff * 3]; ay += nrm[ff * 3 + 1]; az += nrm[ff * 3 + 2];
            }
            let al = Math.hypot(ax, ay, az);
            if (al < 1e-8) { ax = 1; ay = 0; az = 0; al = 1; }
            newV.push(verts[vid * 3] + ax / al * sheetEps,
              verts[vid * 3 + 1] + ay / al * sheetEps,
              verts[vid * 3 + 2] + az / al * sheetEps);
            roundNew++;
          }
          copies++;
        }
      }
      if (copies > 1) {
        for (let i = 0; i < deg; i++) {
          const f = vFaces[s + i], base = f * 3;
          const a = faces[base], b = faces[base + 1], c = faces[base + 2];
          const slot = a === vid ? 0 : (b === vid ? 1 : 2);
          outF[base + slot] = target[find(i)];
        }
      }
      for (let i = 0; i < deg; i++) posIn[vFaces[s + i]] = -1;
    }
    rounds++;
    if (roundNew === 0) break;
    totalNew += roundNew;
    const outV = new Float32Array(verts.length + newV.length);
    outV.set(verts); outV.set(newV, verts.length);
    verts = outV; faces = outF;
  }
  return { mesh: { verts, faces }, split: totalNew, paired: totalPaired, nmSeen: totalNmSeen, rounds };
}

/**
 * 去除“寄生式内部薄片”：仅沿普通二面边连通时，某些面片只通过非流形边
 * 挂在正常闭合壳体上，自身开放且 signed volume < 0。燕子的 343 面内翼膜
 * 就是这种情况；强行拆分后补面会把内部膜封成额外壳体，造成内部异常。
 * 判据纯几何：开放边界全部来自非流形边、带负体积、不是闭合主壳；
 * 不使用面数/面积占比等任意阈值。普通开放壳（如另一片待补洞表面）保留。
 */
export function removeParasiticFinSheets(mesh) {
  const { verts, faces } = mesh;
  const nf = faces.length / 3 | 0;
  if (nf === 0) return { mesh, removedFaces: 0 };
  // 第一遍：普通二面边做面并查集；边值编码避免给每条普通边建数组。
  const em = new Map();
  const parent = new Int32Array(nf);
  for (let i = 0; i < nf; i++) parent[i] = i;
  const find = (x) => { while (parent[x] !== x) { parent[x] = parent[parent[x]]; x = parent[x]; } return x; };
  const unite = (a, b) => { a = find(a); b = find(b); if (a !== b) parent[a] = b; };
  for (let f = 0; f < nf; f++) {
    for (let s = 0; s < 3; s++) {
      const u = faces[f * 3 + s], w = faces[f * 3 + (s + 1) % 3];
      const lo = u < w ? u : w, hi = u < w ? w : u;
      const key = lo * P26 + hi;
      const val = em.get(key);
      if (val === undefined) em.set(key, f + 1);                  // 第一面：正数
      else if (typeof val === 'number' && val >= 0) {             // 第二面：负编码，暂不联合
        const a = val - 1;
        em.set(key, -(a * P26 + f + 1));
      } else if (typeof val === 'number') {                       // 第三面：升级为数组（非流形）
        const packed = -val - 1;
        const a = Math.floor(packed / P26), b = packed - a * P26;
        em.set(key, [a, b, f]);
      } else {
        val.push(f);
      }
    }
  }
  // 只有最终仍为普通二面边（负编码）才联合；若后来升级为三面共边，
  // 两张片不能通过该非流形边连通，否则寄生薄片会被误并入主壳。
  for (const val of em.values()) {
    if (typeof val === 'number' && val < 0) {
      const packed = -val - 1;
      const a = Math.floor(packed / P26), b = packed - a * P26;
      unite(a, b);
    }
  }
  const rootBit = new Uint8Array(nf);
  const roots = [];
  for (let f = 0; f < nf; f++) { const r = find(f); if (!rootBit[r]) { rootBit[r] = 1; roots.push(r); } }
  const boundaryByNm = new Int32Array(nf);   // 来自非流形边的入射次数
  const pureBoundary = new Int32Array(nf);  // 真正的开放边界（原图 only1 face）
  for (const val of em.values()) {
    if (Array.isArray(val)) {
      for (const f of val) boundaryByNm[find(f)]++;
    } else if (typeof val === 'number' && val >= 0) {
      pureBoundary[find(val - 1)]++;
    }
  }
  const vol = new Float64Array(nf);
  for (let f = 0; f < nf; f++) {
    const a = faces[f * 3] * 3, b = faces[f * 3 + 1] * 3, c = faces[f * 3 + 2] * 3;
    vol[find(f)] += (verts[a] * (verts[b + 1] * verts[c + 2] - verts[b + 2] * verts[c + 1])
      - verts[a + 1] * (verts[b] * verts[c + 2] - verts[b + 2] * verts[c])
      + verts[a + 2] * (verts[b] * verts[c + 1] - verts[b + 1] * verts[c])) / 6;
  }
  const dropRoot = new Uint8Array(nf);
  let removedFaces = 0;
  for (const r of roots) {
    if (pureBoundary[r] === 0 && boundaryByNm[r] > 0 && vol[r] < 0) {
      dropRoot[r] = 1;
    }
  }
  if (!roots.some(r => dropRoot[r])) return { mesh, removedFaces: 0 };
  const keep = new Uint32Array(nf);
  let kept = 0;
  const outF = new Uint32Array(nf * 3);
  for (let f = 0; f < nf; f++) {
    if (dropRoot[find(f)]) { removedFaces++; continue; }
    outF[kept * 3] = faces[f * 3]; outF[kept * 3 + 1] = faces[f * 3 + 1]; outF[kept * 3 + 2] = faces[f * 3 + 2];
    kept++;
  }
  const out = compactVertices({ verts, faces: outF.slice(0, kept * 3) });
  return { mesh: out, removedFaces };
}

/**
 * 浏览器端近流形杯子等模型的完整修复：
 *   1) 按法向连续性配对非流形边并拆开顶点扇面（不移动任何顶点）；
 *   2) 只删除拆分后仍多余的面（每条边保留一对正/反面），打开极小缺口；
 *   3) 用本地的耳切/扇形补洞把缺口闭合。
 * 返回 ok=true 时网格已水密、无非流形边，面积与原始几乎一致。
 */
export function repairNearManifoldSheets(mesh, opts = {}) {
  const area0 = area(mesh);
  const maxA0 = Math.max(...Array.from({ length: 1 }, () => maxFaceArea(mesh)), 1e-30);
  const fin = removeParasiticFinSheets(mesh);
  const sep = separateNonManifoldSheets(fin.mesh, opts.rounds || Infinity);
  let { verts, faces } = sep.mesh;
  const nf = faces.length / 3 | 0;
  // 第二遍：找残留 >2 面共边，正反绕向各保留一个面，其余删除。
  const em = new Map();
  for (let f = 0; f < nf; f++) {
    const tri = [faces[f * 3], faces[f * 3 + 1], faces[f * 3 + 2]];
    for (let s = 0; s < 3; s++) {
      const u = tri[s], w = tri[(s + 1) % 3];
      const lo = u < w ? u : w, hi = u < w ? w : u;
      const key = lo * P26 + hi;
      let a = em.get(key);
      if (!a) { a = []; em.set(key, a); }
      a.push({ f, dir: u < w ? 1 : 0 });
    }
  }
  const drop = new Set();
  for (const a of em.values()) {
    if (a.length <= 2) continue;
    const k0 = a.find((x) => x.dir === 0), k1 = a.find((x) => x.dir === 1);
    for (const x of a) if (x !== k0 && x !== k1) drop.add(x.f);
  }
  if (drop.size) {
    const outF = new Uint32Array((nf - drop.size) * 3);
    let q = 0;
    for (let f = 0; f < nf; f++) {
      if (drop.has(f)) continue;
      outF[q++] = faces[f * 3]; outF[q++] = faces[f * 3 + 1]; outF[q++] = faces[f * 3 + 2];
    }
    const outV = new Float32Array(verts.length + 0);
    outV.set(verts);
    const m = compactVertices({ verts: outV, faces: outF });
    verts = m.verts; faces = m.faces;
  }
  let cur = { verts, faces };
  let filled = 0, pinholes = 0, rolledBack = false;
  for (let r = 0; r < 3; r++) {
    const fr = fillHoles(cur);
    if (fr.rolledBack) { rolledBack = true; break; }
    if (fr.filled === 0 && fr.pinholes === 0) break;
    filled += fr.filled; pinholes += fr.pinholes;
    cur = fr.mesh;
  }
  const es = edgeStats(cur);
  const area1 = area(cur);
  const ok = !rolledBack && es.boundaryCount === 0 && es.nonmanifoldCount === 0
    && area1 >= area0 * 0.90 && area1 <= area0 * 1.10
    && maxFaceArea(cur) <= Math.max(maxA0 * 25, maxA0 + 1e-9);
  return {
    mesh: cur, ok,
    split: sep.split, paired: sep.paired, rounds: sep.rounds, removedFinFaces: fin.removedFaces,
    purged: drop.size, filled, pinholes, rolledBack,
    boundary: es.boundaryCount, nonmanifold: es.nonmanifoldCount, area: area1,
  };
}

function maxFaceArea(mesh) {
  const V = mesh.verts, F = mesh.faces;
  let mx = 0;
  for (let i = 0; i + 2 < F.length; i += 3) {
    const a = F[i] * 3, b = F[i + 1] * 3, c = F[i + 2] * 3;
    const ar = triArea(V[a], V[a + 1], V[a + 2], V[b], V[b + 1], V[b + 2], V[c], V[c + 1], V[c + 2]);
    if (ar > mx) mx = ar;
  }
  return mx;
}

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
  let auto = false;
  if (!(e > 0)) {
    // 同一次修复里 parse 已经自适应焊过，repair 再调用时不要重复换容差。
    if (mesh.__weldDone) return { mesh, merged: 0, dropped: 0 };
    e = chooseWeldEps(mesh);
    auto = true;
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
  const outMesh = { verts: outV.slice(0, nn * 3), faces: outF.slice(0, fn) };
  if (auto) {
    // 不参与 structured clone / 导出，只在同一次本地修复的对象上留标记。
    try { Object.defineProperty(outMesh, '__weldDone', { value: true, enumerable: false }); } catch { }
  }
  return {
    mesh: outMesh,
    merged: nv - nn,
    dropped: (faces.length - fn) / 3,
  };
}

/**
 * 自适应焊接容差。
 *
 * 固定用「对角线 × 1.2e-4」对三角汤很有效，但 Rhino 等已经共享顶点的
 * 模型会被过度合并：0.08mm 的容差把正常的小三角压成退化面，产生一批
 * 4 面共享边的假非流形。这里在几个候选容差里按「残余边界 + 12×非流形
 * 边 + 0.05×被吞掉的面」选最干净的一个；对原本只能靠粗焊才能减少裂缝
 * 的模型（如未命名.stl），默认容差仍会胜出。
 */
function chooseWeldEps(mesh) {
  const diag = diagonal(mesh) || 1;
  const def = Math.max(diag * 1.2e-4, 1e-6);
  // 取消 >80万面直接放弃试焊的硬开关；每个候选都由同一几何评分比较。
  const exact = Math.min(1e-4, def * 0.01);
  const cands = [exact, def * 0.01, def * 0.03, def * 0.1, def * 0.35, def];
  let bestE = def, bestScore = Infinity;
  const seen = [];
  for (const e of cands) {
    if (seen.some(x => Math.abs(x - e) <= 1e-12 * Math.max(x, e))) continue;
    seen.push(e);
    const w = weld(mesh, e);
    const es = edgeStats(w.mesh);
    const score = es.boundaryCount + 12 * es.nonmanifoldCount + 0.05 * w.dropped;
    if (score < bestScore) { bestScore = score; bestE = e; }
  }
  return bestE;
}

/* ------------------------------------------------------------------ */
/* 面清理                                                              */
/* ------------------------------------------------------------------ */

export function removeDegenerate(mesh) {
  const { verts, faces } = mesh;
  const nf = faces.length / 3 | 0;
  const diag = diagonal(mesh);
  // 只删真正的零面积面。细长但非零的三角面是封闭裂缝的一部分：
  // 用 diag²×1e-12 当阈值会把它们删掉并重新撕开边界（Rhino 模型上实测 +21 条边界）。
  const eps = Math.max(diag * diag * 1e-20, 1e-24);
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

export function filterComponents(mesh, { keepLargestOnly = false, minFaceRatio = 0, removePlanar = false, removeNegligible = false } = {}) {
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
    if (removeNegligible) {
      // 不按“面数小于0.1%”之类主观占比筛碎片，而以 float32 可分辨的物理体积
      // 为准：体积相对主壳小到 float32 机器精度量级的闭壳只是拓扑残渣。
      // 这是一个数值显著性判据，不是任意业务阈值；有实际体积的零件会保留。
      const { verts, faces } = mesh;
      const vols = new Float64Array(count);
      for (let f = 0; f < labels.length; f++) {
        const a = faces[f * 3] * 3, b = faces[f * 3 + 1] * 3, c = faces[f * 3 + 2] * 3;
        vols[labels[f]] += (verts[a] * (verts[b + 1] * verts[c + 2] - verts[b + 2] * verts[c + 1])
          - verts[a + 1] * (verts[b] * verts[c + 2] - verts[b + 2] * verts[c])
          + verts[a + 2] * (verts[b] * verts[c + 1] - verts[b + 1] * verts[c])) / 6;
      }
      let maxVol = 0;
      for (let i = 0; i < count; i++) maxVol = Math.max(maxVol, Math.abs(vols[i]));
      const float32Eps = 2 ** -23;   // IEEE-754 float32 机器精度（不是可调筛选阈值）
      const volTol = maxVol * float32Eps;
      for (let i = 0; i < count; i++) {
        if (keepComp[i] && Math.abs(vols[i]) <= volTol) keepComp[i] = 0;
      }
      // 至少保留体积最大的主体。
      if (!keepComp.some(Boolean)) keepComp[labels[0]] = 1;
    }
    if (removePlanar) {
      /*
       * 零厚度独立残片不是可打印实体，也会被补洞误当成真实大孔。
       * 不再按「面数占比 <5%」等主观比例筛壳：只按 float32 数值精度判断
       * 包围盒某方向厚度是否为零（相对模型对角线由机器精度导出），
       * 并始终保留主分量；真正有非零厚度的薄壁件不会被误删。
       */
      const diag = diagonal(mesh);
      const { verts, faces } = mesh;
      const mn = new Float64Array(count * 3).fill(Infinity);
      const mx = new Float64Array(count * 3).fill(-Infinity);
      for (let f = 0; f < labels.length; f++) {
        const c = labels[f];
        for (let k = 0; k < 3; k++) {
          const a = faces[f * 3 + k] * 3;
          for (let j = 0; j < 3; j++) {
            const x = verts[a + j];
            if (x < mn[c * 3 + j]) mn[c * 3 + j] = x;
            if (x > mx[c * 3 + j]) mx[c * 3 + j] = x;
          }
        }
      }
      const zeroTol = diag * Number.EPSILON * 16;
      for (let i = 0; i < count; i++) {
        if (!keepComp[i] || sizes[i] >= maxSize) continue;
        const dx = mx[i * 3] - mn[i * 3], dy = mx[i * 3 + 1] - mn[i * 3 + 1], dz = mx[i * 3 + 2] - mn[i * 3 + 2];
        if (Math.min(dx, dy, dz) <= zeroTol) keepComp[i] = 0;
      }
    }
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
 * 大孔曲面填充。
 *
 * 常规扇形补洞是「孔心 → 环上每个点」，孔一大就补出**一整片平面**：
 * 老虎模型上那个 408 边、直径 23.9mm 的孔就是这样被补成一张平伞面，
 * 渲染出来是一块带放射状棱线的假平面，还挡住/露出了本不该看到的内部结构。
 *
 * 这里改成径向分层：从边界向内插 2~3 圈，每圈先做切向平滑（贴合周围曲率）
 * 再朝孔心收缩，最后收敛到孔心。补出来的是**贴合曲面**而非平面。
 *
 * @param loop      边界环（顶点索引）
 * @param verts     顶点数组
 * @param newVerts  新增顶点池（会被 append）
 * @param base      新顶点的全局起始编号
 * @returns 三角形数组 [[a,b,c], ...] 或 null
 */
/**
 * 补洞三角化：优先「耳切」，失败退回「扇形」。
 *
 * 为什么不用径向分层/扇形：
 *   两种都会让所有三角形汇聚到孔心，形成**放射状条纹**。
 *   孔一大，这个条纹在渲染里非常明显（老虎躺碗内壁就是这样）。
 *
 * 耳切只用边界顶点，不引入孔心，三角形沿边界排布，没有放射结构。
 * 孔洞近似平面时效果最好；非平面孔投影后切，略微失真但无条纹。
 */
export function triangulateLoop(loop, verts) {
  const n = loop.length;
  if (n < 3) return null;
  if (n === 3) return [[loop[0], loop[1], loop[2]]];

  // Newell 法向
  let nx = 0, ny = 0, nz = 0, ox = 0, oy = 0, oz = 0;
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
  if (nl < 1e-14) return null;
  nx /= nl; ny /= nl; nz /= nl;
  ox /= n; oy /= n; oz /= n;

  // 局部正交基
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
    const a = loop[i] * 3;
    const dx = verts[a] - ox, dy = verts[a + 1] - oy, dz = verts[a + 2] - oz;
    px[i] = dx * ux + dy * uy + dz * uz;
    py[i] = dx * vx + dy * vy + dz * vz;
  }

  // 逆时针
  let sa = 0;
  for (let i = 0; i < n; i++) {
    const j2 = (i + 1) % n;
    sa += px[i] * py[j2] - px[j2] * py[i];
  }
  const order = [];
  for (let i = 0; i < n; i++) order.push(i);
  if (sa < 0) order.reverse();

  const out = [];
  const alive = order.slice();
  let guard = 0;
  const maxGuard = n * n + 1000;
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
      if (cross <= 0) continue;
      let inside = false;
      for (const o2 of alive) {
        if (o2 === ia || o2 === ib || o2 === ic) continue;
        const dx = px[o2], dy = py[o2];
        const d1 = (dx - bx) * (ay - by) - (ax - bx) * (dy - by);
        const d2 = (dx - cx2) * (by - cy2) - (bx - cx2) * (dy - cy2);
        const d3 = (dx - ax) * (cy2 - ay) - (cx2 - ax) * (dy - ay);
        const hasNeg = d1 < 0 || d2 < 0 || d3 < 0;
        const hasPos = d1 > 0 || d2 > 0 || d3 > 0;
        if (!(hasNeg && hasPos)) { inside = true; break; }
      }
      if (inside) continue;
      out.push([loop[ia], loop[ib], loop[ic]]);
      alive.splice(i, 1);
      clipped = true;
      break;
    }
    if (!clipped) return null;   // 切不动，交给扇形
  }
  if (alive.length !== 3) return null;
  out.push([loop[alive[0]], loop[alive[1]], loop[alive[2]]]);
  return out;
}

/**
 * 缝合「零面积裂口」（slit）而不是给它盖帽子。
 *
 * 边界环的 Newell 面积相对于周长² 极小，说明它不是真正的孔，而是
 * 两个面本应沿同一条边贴合、但用了两份相距不到 0.001mm 的重复顶点。
 * 直接扇形补洞会生成放射状细条、甚至留下新的边界；正确做法是只在
 * 这个退化环内部把近重合的边界顶点并成一个，让成对的边界边自然抵消。
 *
 * 真实孔洞（面积/周长² 明显更大）完全不参与合并，因此不会误伤它们。
 */
export function stitchSlitLoops(mesh, opts = {}) {
  const loops = boundaryLoops(mesh);
  if (loops.length === 0) return { mesh, snapped: 0, droppedFaces: 0, loops: 0 };
  const { verts, faces } = mesh;
  const nv = verts.length / 3 | 0;
  const diag = diagonal(mesh) || 1;
  const tol = opts.tol > 0 ? opts.tol : Math.max(diag * 3e-6, 1e-7);
  const parent = new Int32Array(nv).fill(-1);
  const find = (x) => {
    let r = x;
    while (parent[r] !== r) r = parent[r];
    while (parent[x] !== r) { const nx = parent[x]; parent[x] = r; x = nx; }
    return r;
  };
  let degenLoops = 0, snapped = 0;
  for (const lp of loops) {
    const n = lp.length;
    if (n < 3) continue;
    let nx = 0, ny = 0, nz = 0, per = 0;
    for (let i = 0; i < n; i++) {
      const a = lp[i] * 3, b = lp[(i + 1) % n] * 3;
      const ax = verts[a], ay = verts[a + 1], az = verts[a + 2];
      const bx = verts[b], by = verts[b + 1], bz = verts[b + 2];
      nx += (ay - by) * (az + bz);
      ny += (az - bz) * (ax + bx);
      nz += (ax - bx) * (ay + by);
      per += Math.hypot(bx - ax, by - ay, bz - az);
    }
    const area = 0.5 * Math.hypot(nx, ny, nz);
    if (area > 1e-3 * per * per) continue;
    degenLoops++;
    for (let i = 0; i < n; i++) if (parent[lp[i]] < 0) parent[lp[i]] = lp[i];
    // 退化裂口环通常只有 4~14 个顶点；加保护防止异常超长环拖慢主线程。
    if (n > 512) continue;
    for (let i = 0; i < n; i++) {
      const a = lp[i], ai = a * 3;
      for (let j = i + 1; j < n; j++) {
        const b = lp[j], bi = b * 3;
        const dx = verts[ai] - verts[bi], dy = verts[ai + 1] - verts[bi + 1], dz = verts[ai + 2] - verts[bi + 2];
        if (dx * dx + dy * dy + dz * dz > tol * tol) continue;
        const ra = find(a), rb = find(b);
        if (ra !== rb) { parent[Math.max(ra, rb)] = Math.min(ra, rb); snapped++; }
      }
    }
  }
  if (snapped === 0) return { mesh, snapped: 0, droppedFaces: 0, loops: degenLoops };
  const remap = (x) => parent[x] < 0 ? x : find(x);
  const outF = new Uint32Array(faces.length);
  let fn = 0;
  for (let f = 0; f < faces.length; f += 3) {
    const a = remap(faces[f]), b = remap(faces[f + 1]), c = remap(faces[f + 2]);
    if (a === b || b === c || a === c) continue;
    outF[fn] = a; outF[fn + 1] = b; outF[fn + 2] = c; fn += 3;
  }
  const out = compactVertices({ verts, faces: outF.slice(0, fn) });
  return { mesh: out, snapped, droppedFaces: (faces.length - fn) / 3, loops: degenLoops };
}

export function fillHoles(mesh, opts = {}) {
  // 默认不限制孔环边数；调用方若明确给有限预算才启用上限。
  const maxEdges = Number.isFinite(opts.maxEdges) ? opts.maxEdges : Infinity;
  const before = edgeStats(mesh);
  const loops = boundaryLoops(mesh);
  if (loops.length === 0) return { mesh, filled: 0, pinholes: 0, skipped: 0 };

  const { verts, faces } = mesh;
  const nv = verts.length / 3 | 0;
  const diag = diagonal(mesh);
  const pinholeEps = diag * 1e-4;
  const areaEps = Math.max(diag * diag * 1e-12, 1e-20);

  const newVerts = [];
  const newFaces = [];
  const collapse = new Map();
  let filled = 0, pinholes = 0, skipped = 0;

  for (const loop of loops) {
    const n = loop.length;
    if (n > maxEdges) { skipped++; continue; }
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
    const ci = nv + newVerts.length / 3;
    newVerts.push(cx, cy, cz);

    // 针孔只看尺寸；三角孔要正常封口，塌缩会把 3 个远点并成一点拉出尖刺
    if (ext <= pinholeEps) {
      for (let i = 0; i < n; i++) collapse.set(loop[i], ci);
      pinholes++;
      continue;
    }

    // 优先耳切：只用边界顶点，不引入孔心 → 不会有放射状条纹
    if (n >= 6) {
      const tris = triangulateLoop(loop, verts);
      if (tris) {
        newVerts.length -= 3;        // 收回上面预压的孔心（耳切不需要）
        // 边界环沿原有面的绕向排列；补面必须反向走同一条边，否则新面
        // 和旧面同向，闭合后整体有符号体积会错掉（本模型实测从 40 万跌到 4 万）。
        for (const t of tris) newFaces.push(t[0], t[2], t[1]);
        filled++;
        continue;
      }
    }

    let added = 0;
    for (let i = 0; i < n; i++) {
      const a = loop[i], b = loop[(i + 1) % n];
      const pa = a * 3, pb = b * 3;
      if (triArea(verts[pa], verts[pa + 1], verts[pa + 2],
        verts[pb], verts[pb + 1], verts[pb + 2], cx, cy, cz) > areaEps) {
        newFaces.push(b, a, ci);
        added++;
      }
    }
    if (added === 0) {
      // 退化“狭缝孔”：边界点几乎共线，孔心仍在直线上，扇形三角形全是零面积。
      // 不能静默计为 filled=1（旧实现会只加孤儿顶点，边界数完全不变）。
      // 沿最长边的一个确定性垂直方向把孔心抬离直线极小距离，封闭狭缝；
      // 位移取孔自身跨度的相对比例，不依赖模型绝对尺寸/单位。
      let ex = 0, ey = 0, ez = 0;
      for (let i = 1; i < n; i++) {
        const d = Math.hypot(verts[loop[i] * 3] - verts[loop[0] * 3],
          verts[loop[i] * 3 + 1] - verts[loop[0] * 3 + 1],
          verts[loop[i] * 3 + 2] - verts[loop[0] * 3 + 2]);
        if (d > ex) ex = d;
      }
      // 用首尾距离作为近似方向（取跨度最大处附近，容错足够）
      let j = 1;
      for (; j < n - 1; j++) {
        const d = Math.hypot(verts[loop[j] * 3] - verts[loop[0] * 3],
          verts[loop[j] * 3 + 1] - verts[loop[0] * 3 + 1],
          verts[loop[j] * 3 + 2] - verts[loop[0] * 3 + 2]);
        if (d >= ex * 0.99) break;
      }
      const ib = loop[Math.min(j, n - 1)] * 3, ia = loop[0] * 3;
      const dx = verts[ib] - verts[ia], dy = verts[ib + 1] - verts[ia + 1], dz = verts[ib + 2] - verts[ia + 2];
      const ax = Math.abs(dx), ay = Math.abs(dy), az = Math.abs(dz);
      // 叉乘取垂直于直线与最小轴方向，保证方向对任何直线都非零。
      let px, py, pz;
      if (ax <= ay && ax <= az) { px = 0; py = dz; pz = -dy; }
      else if (ay <= az) { px = -dz; py = 0; pz = dx; }
      else { px = dy; py = -dx; pz = 0; }
      const pl = Math.hypot(px, py, pz) || 1;
      const lift = Math.max(ext * 1e-4, Math.hypot(dx, dy, dz) * Number.EPSILON * 64);
      const ix = newVerts.length - 3;
      cx += px / pl * lift; cy += py / pl * lift; cz += pz / pl * lift;
      newVerts[ix] = cx; newVerts[ix + 1] = cy; newVerts[ix + 2] = cz;
      for (let i = 0; i < n; i++) {
        const a = loop[i], b = loop[(i + 1) % n];
        const pa = a * 3, pb = b * 3;
        if (triArea(verts[pa], verts[pa + 1], verts[pa + 2],
          verts[pb], verts[pb + 1], verts[pb + 2], cx, cy, cz) > areaEps) {
          newFaces.push(b, a, ci);
          added++;
        }
      }
    }
    if (added > 0) filled++;
    else { newVerts.length -= 3; skipped++; }
  }

  // 关键：耳切补洞只用原边界顶点、不新增孔心，newVerts 可以为空；
  // 只有「新顶点和新面都没有」才是真的什么都没补。
  // 之前仅判断 newVerts.length===0，会丢掉耳切成功的 newFaces，
  // 导致可三角化的孔被误报 filled=0、日志静默“完成”但网格仍开放。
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

  // 安全校验：补完边界边必须变少，否则回滚
  const after = edgeStats(result);
  if (after.boundaryCount > before.boundaryCount ||
      after.nonmanifoldCount > before.nonmanifoldCount + 2 ||
      area(result) > area(mesh) * 1.25 + 1) {
    return { mesh, filled: 0, pinholes: 0, skipped, rolledBack: true };
  }
  return { mesh: result, filled, pinholes, skipped };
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
  /*
   * 只有整张网格封闭（每条边恰好 2 个面）时，有符号体积才可靠。
   * 开放壳体没有内外之分，按体积把负值分量整块翻面会凭空改变外观/统计；
   * 新模型里那块负体积的零厚度残片就是这样被翻成“正体积”的。
   */
  const es = edgeStats(mesh);
  const closed = es.boundaryCount === 0 && es.nonmanifoldCount === 0;
  if (closed) for (let i = 0; i < count; i++) if (vols[i] < 0) flippedComps++;
  for (let f = 0; f < nf; f++) {
    if (closed && vols[labels[f]] < 0) {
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

  // 4) 只为恰好两个面共享的边建立对向槽位；非流形边不传播朝向。
  const pair = new Int32Array(m).fill(-1);
  {
    let i = 0;
    while (i < m) {
      const lo = eLo[order[i]], hi = eHi[order[i]];
      let j = i + 1;
      while (j < m && eLo[order[j]] === lo && eHi[order[j]] === hi) j++;
      if (j - i === 2) { pair[order[i]] = order[i + 1]; pair[order[i + 1]] = order[i]; }
      i = j;
    }
  }

  // 5) BFS 传播朝向。每条原始有向边按 parity = flipped[f] XOR sameOriginalDirection。
  // 旧实现基于“已翻面后的端点”继续比较，父面 flipped=1 时会把邻居重复取反，
  // 导致茶壶3处冲突修后变6处；这里全程用原始面槽位与翻转奇偶计算，传输可逆。
  const flipped = new Uint8Array(nf);
  const visited = new Uint8Array(nf);
  const queue = new Int32Array(nf);
  let comps = 0;
  for (let seed = 0; seed < nf; seed++) {
    if (visited[seed]) continue;
    comps++;
    visited[seed] = 1;
    flipped[seed] = 0;
    let head = 0, tail = 0;
    queue[tail++] = seed;
    while (head < tail) {
      const f = queue[head++];
      for (let slot = 0; slot < 3; slot++) {
        const enc = f * 3 + slot;
        const other = pair[enc];
        if (other < 0) continue;
        const g = Math.floor(other / 3), gs = other - g * 3;
        // 原始面中这条边的方向（翻转前）
        const fu = faces[enc], fv = faces[f * 3 + (slot + 1) % 3];
        const gu = faces[g * 3 + gs], gv = faces[g * 3 + (gs + 1) % 3];
        const sameOriginalDir = (gu === fu && gv === fv);
        const want = sameOriginalDir ? (flipped[f] ^ 1) : flipped[f];
        if (!visited[g]) {
          visited[g] = 1;
          flipped[g] = want;
          queue[tail++] = g;
        }
      }
    }
  }

  // 统计无法靠翻面消除的绕向障碍（非可定向柄/扭转）。每条普通边只数一次。
  let conflicts = 0;
  for (let enc = 0; enc < m; enc++) {
    const other = pair[enc];
    if (other < 0 || enc >= other) continue;
    const f = Math.floor(enc / 3), slot = enc - f * 3;
    const g = Math.floor(other / 3), gs = other - g * 3;
    const same = faces[g * 3 + gs] === faces[enc] && faces[g * 3 + (gs + 1) % 3] === faces[f * 3 + (slot + 1) % 3];
    const want = same ? (flipped[f] ^ 1) : flipped[f];
    if (flipped[g] !== want) conflicts++;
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
  return { mesh: { verts, faces: outF }, flippedFaces, components: comps, conflicts };
}

/**
 * 非可定向连通面的通用处理：单纯翻面无法消除扭转边时，删去残余冲突边
 * 邻接的极少量面以切开扭转，再拆分边界捏合顶点并补回小口。
 * 适用于闭合高亏格网格的局部莫比乌斯式缺陷；正常可定向网格不会进入此路径。
 */
export function cutNonOrientableWinding(mesh) {
  const r = reorientCoherently(mesh);
  if (r.conflicts === 0) return { mesh: r.mesh, flippedFaces: r.flippedFaces, removedFaces: 0, split: 0, filled: 0 };
  const out = r.mesh, F = out.faces, nf = F.length / 3 | 0;
  const em = new Map();
  for (let f = 0; f < nf; f++) {
    for (let s = 0; s < 3; s++) {
      const u = F[f * 3 + s], v = F[f * 3 + (s + 1) % 3];
      const lo = u < v ? u : v, hi = u < v ? v : u;
      const key = lo * P26 + hi;
      let a = em.get(key);
      if (!a) { a = []; em.set(key, a); }
      a.push({ f, u, v });
    }
  }
  const drop = new Uint8Array(nf);
  let removedFaces = 0;
  for (const a of em.values()) {
    if (a.length === 2 && a[0].u === a[1].u && a[0].v === a[1].v) {
      for (const x of a) if (!drop[x.f]) { drop[x.f] = 1; removedFaces++; }
    }
  }
  if (!removedFaces) return { mesh: out, flippedFaces: r.flippedFaces, removedFaces: 0, split: 0, filled: 0 };
  const kept = new Uint32Array((nf - removedFaces) * 3);
  let q = 0;
  for (let f = 0; f < nf; f++) {
    if (drop[f]) continue;
    kept[q++] = F[f * 3]; kept[q++] = F[f * 3 + 1]; kept[q++] = F[f * 3 + 2];
  }
  let m = compactVertices({ verts: out.verts, faces: kept });
  const sp = splitNonManifoldVertices(m);
  m = sp.mesh;
  const fr = fillHoles(m);
  const filled = (fr.filled || 0) + (fr.pinholes || 0);
  if (fr.mesh) m = fr.mesh;
  return { mesh: m, flippedFaces: r.flippedFaces, removedFaces, split: sp.split || 0, filled };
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

  // 诊断口径只把数值意义上的零面积（浮点噪声）记为退化；保留的细长
  // 支撑面面积虽小但非零，是封闭壳体的合法组成部分，不再误报为缺陷。
  const eps = Math.max(diag * diag * 1e-18, 1e-22);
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
/* 统一几何验收与候选评分                                              */
/* ------------------------------------------------------------------ */

/**
 * STL 不保存顶点索引，只保存 float32 坐标。内部拓扑里由补洞/拆分新增的
 * 不同顶点若恰好落到同一 float32 坐标，导出重载会被读入器合并成非流形边
 * （茶壶实测内部 nm0，但重载后一条边被4面共享）。这里在最终导出前，
 * 对坐标完全相同的后续顶点做相对模型对角线的极小分离，保持内部流形拓扑
 * 在 STL 重载后仍成立。分离尺度由模型尺寸决定，不用固定绝对阈值。
 */
export function ensureUniqueVertexCoordinates(mesh) {
  const { verts, faces } = mesh;
  const nv = verts.length / 3 | 0;
  const diag = diagonal(mesh) || 1;
  // 相对模型尺寸的微分离（约百万分之五对角线）；对约1.3单位茶壶≈6.5e-6。
  // 大于 float32 在该量级坐标的 ULP，又远小于打印/几何公差。
  const base = diag * 5e-6;
  const seen = new Set();
  const dirs = [[1,0,0],[-1,0,0],[0,1,0],[0,-1,0],[0,0,1],[0,0,-1],
                [1,1,0],[-1,1,0],[1,-1,0],[-1,-1,0],[1,0,1],[-1,0,1],[1,0,-1],[-1,0,-1]];
  let moved = 0, ordinal = 0;
  const key = (x, y, z) => `${Math.fround(x)},${Math.fround(y)},${Math.fround(z)}`;
  for (let i = 0; i < nv; i++) {
    const k3 = i * 3;
    const x = verts[k3], y = verts[k3 + 1], z = verts[k3 + 2];
    let kk = key(x, y, z);
    if (!seen.has(kk)) { seen.add(kk); continue; }
    // 只移动这一份副本；尝试不同方向/步长直到与已有坐标全不冲突。
    let placed = false;
    for (let step = 1; step <= 256 && !placed; step++) {
      const dir = dirs[(ordinal + step) % dirs.length];
      const mag = base * Math.ceil(step / dirs.length);
      const nx = Math.fround(x + dir[0] * mag), ny = Math.fround(y + dir[1] * mag), nz = Math.fround(z + dir[2] * mag);
      const nk = `${nx},${ny},${nz}`;
      if (!seen.has(nk)) {
        verts[k3] = nx; verts[k3 + 1] = ny; verts[k3 + 2] = nz;
        seen.add(nk); moved++; placed = true;
      }
    }
    ordinal++;
  }
  return { mesh: { verts, faces }, moved };
}

/**
 * 统一几何报告：修复决策不再看边界边/非流形边是否小于某个魔法数字，
 * 而是比较候选修完后的拓扑与形状指标。
 */
export function geometryReport(mesh) {
  const nf = mesh.faces.length / 3 | 0;
  const es = edgeStats(mesh);
  const ext = bbox(mesh);
  const diag = Math.hypot(ext[0], ext[1], ext[2]);
  const area0 = area(mesh);
  const vol = volume(mesh);
  const maxFace = maxFaceArea(mesh);
  let degenerate = 0;
  const V = mesh.verts, F = mesh.faces;
  const eps = Math.max(diag * diag * 1e-18, 1e-22);
  for (let f = 0; f < nf; f++) {
    const a = F[f * 3] * 3, b = F[f * 3 + 1] * 3, c = F[f * 3 + 2] * 3;
    if (triArea(V[a], V[a + 1], V[a + 2], V[b], V[b + 1], V[b + 2], V[c], V[c + 1], V[c + 2]) <= eps) degenerate++;
  }
  const closed = nf > 0 && es.boundaryCount === 0 && es.nonmanifoldCount === 0
    && degenerate === 0 && area0 > 0 && vol > 0;
  return {
    faces: nf, area: area0, volume: vol, maxFace, ext, diagonal: diag, degenerate,
    boundary: es.boundaryCount, nonmanifold: es.nonmanifoldCount, closed,
  };
}

/**
 * 候选是否安全：只允许保形范围内的修改。面积/最大面/面数/尺寸是连续的几何量，
 * 不做“边界<=N 才走某算法”的路线判断；这里只负责拒绝毁形候选。
 */
export function geometryGate(base, cand) {
  const reasons = [];
  if (cand.faces <= 0 || !(cand.area > 0)) reasons.push('empty-or-zero-area');
  const ar = base.area > 0 ? cand.area / base.area : 1;
  if (ar < 0.80 || ar > 1.25) reasons.push(`area-ratio:${ar.toFixed(3)}`);
  const maxAllowed = Math.max(base.maxFace * 25, base.maxFace + 0.10 * base.diagonal * base.diagonal);
  if (cand.maxFace > maxAllowed) reasons.push(`max-face:${cand.maxFace.toFixed(3)}>${maxAllowed.toFixed(3)}`);
  if (cand.faces < base.faces * 0.20) reasons.push(`faces:${cand.faces}<0.20*base`);
  for (let i = 0; i < 3; i++) {
    if (base.ext[i] > 1e-9) {
      const r = cand.ext[i] / base.ext[i];
      if (r > 1.25) { reasons.push(`extent-expand:${r.toFixed(3)}`); break; }
    }
  }
  return { ok: reasons.length === 0, reasons };
}

/** 分数越低越好：闭合流形是硬目标，其次才是缺陷密度与形状保真。 */
export function geometryScore(base, cand) {
  const eps = 1e-12;
  const ar = Math.max(cand.area, eps) / Math.max(base.area, eps);
  let shape = Math.abs(Math.log(ar)) * 3;
  if (base.maxFace > eps && cand.maxFace > 0) shape += Math.abs(Math.log(cand.maxFace / base.maxFace)) * 0.2;
  shape += Math.abs(Math.log(Math.max(cand.faces, 1) / Math.max(base.faces, 1))) * 0.15;
  for (let i = 0; i < 3; i++) {
    if (base.ext[i] > 1e-9) shape += Math.abs(Math.log(Math.max(cand.ext[i], 1e-12) / base.ext[i])) * 2;
  }
  if (cand.closed) return shape;
  // 未闭合：以相对缺陷密度为主要项，避免大模型被绝对数量误杀/偏袒；
  // 同时保留负体积惩罚。开放网格仍可因缺陷密度下降而胜出，但永远在闭合候选之后。
  const den = Math.max(cand.faces, 1);
  const defectDensity = (cand.boundary + 5 * cand.nonmanifold) / den;
  let open = 100 + Math.min(10, defectDensity * 50) + shape;
  if (cand.volume < 0) open += 5;
  return open;
}

/** 从原始网格与若干候选中选出通过安全闸门且分数最低的结果。 */
export function arbitrateCandidates(baseMesh, candidates) {
  const base = geometryReport(baseMesh);
  let bestMesh = baseMesh, bestReport = base, bestScore = geometryScore(base, base);
  const decisions = [{ name: 'original', accepted: true, score: bestScore, report: base }];
  for (const c of candidates || []) {
    if (!c || !c.mesh || c.mesh.faces.length === 0) {
      decisions.push({ name: c?.name || 'invalid', accepted: false, reasons: ['empty'] });
      continue;
    }
    const rep = geometryReport(c.mesh);
    const gate = geometryGate(base, rep);
    const sc = geometryScore(base, rep);
    const better = gate.ok && sc + 1e-9 < bestScore;
    decisions.push({ name: c.name || 'candidate', accepted: better, score: sc, gate, report: rep });
    if (better) { bestMesh = c.mesh; bestReport = rep; bestScore = sc; }
  }
  return { mesh: bestMesh, report: bestReport, score: bestScore, decisions };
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

/**
 * 按 XYZ 三向缩放 / 旋转 / 平移，返回新网格。
 * 顺序：缩放 → 旋转(X→Y→Z) → 平移，与 Python 版一致。
 *
 * @param {object} mesh
 * @param {{scale?:number[], rotate?:number[], translate?:number[], pivot?:string}} t
 *    scale      三轴缩放系数，默认 1
 *    rotate     绕 X/Y/Z 轴的角度（度），默认 0
 *    translate  平移量，默认 0
 *    pivot      'center'（默认）| 'origin' | 'min'
 */
/**
 * 面板“目标世界包围盒尺寸 XYZ” → 局部轴缩放倍率。
 *
 * 预览 group 与导出 transformMesh 共用本函数，保证面板 XYZ、HUD、预览、
 * 烘焙文件使用同一套变换语义。
 *   world_i = Σ_j |R_ij| · baseExt_j · localScale_j
 * - 等比模式：若目标与未缩放旋转后包围盒成同一比例，直接用统一倍率 k；
 * - 独立 XYZ：求解 3×3 线性方程，可精确达到目标世界尺寸；
 * - 旋转导致矩阵奇异/目标不可达时，退回主导轴近似，并返回真实达到的尺寸。
 *
 * @returns {{scale:number[], worldSize:number[], exact:boolean, rotatedBase:number[]}}
 */
export function solveTargetLocalScale(baseSize, rotateDeg = [0, 0, 0], targetMm = null, uniform = null) {
  const h = [Number(baseSize?.x) || 1, Number(baseSize?.y) || 1, Number(baseSize?.z) || 1];
  const rx = (Number(rotateDeg[0]) || 0) * Math.PI / 180;
  const ry = (Number(rotateDeg[1]) || 0) * Math.PI / 180;
  const rz = (Number(rotateDeg[2]) || 0) * Math.PI / 180;
  const cx = Math.cos(rx), sx = Math.sin(rx), cy = Math.cos(ry), sy = Math.sin(ry), cz = Math.cos(rz), sz = Math.sin(rz);
  const R = [
    [cy * cz, -cy * sz, sy],
    [cx * sz + sx * sy * cz, cx * cz - sx * sy * sz, -sx * cy],
    [sx * sz - cx * sy * cz, sx * cz + cx * sy * sz, cx * cy],
  ];
  const A = [0, 1, 2].map((i) => [0, 1, 2].map((j) => Math.abs(R[i][j]) * h[j]));
  const rotatedBase = [0, 1, 2].map((i) => A[i][0] + A[i][1] + A[i][2]);
  const clamp = (v) => Math.min(1e4, Math.max(1e-4, Number.isFinite(v) && v > 0 ? v : 1));
  let s = [1, 1, 1];
  let exact = false;
  if (Array.isArray(targetMm) && targetMm.length === 3) {
    const target = targetMm.map((v) => Math.max(Number(v) || 1, 1e-6));
    // 目标与“当前朝向的原始包围盒”各轴同倍率 ⇒ 等比缩放，直接取公共 k。
    const kr = target.map((v, i) => v / Math.max(rotatedBase[i], 1e-9));
    const kmin = Math.min(...kr), kmax = Math.max(...kr);
    const proportional = kmin > 0 && (kmax - kmin) <= Math.max(kmax, kmin) * 1e-5;
    if (uniform === true || (uniform === null && proportional)) {
      const k = clamp((kr[0] + kr[1] + kr[2]) / 3);
      s = [k, k, k];
      exact = true;
    } else {
      // Cramer 法则解 A·s = target（仅 3×3，成本 O(1)）。
      const det3 = (m) => m[0][0] * (m[1][1] * m[2][2] - m[1][2] * m[2][1])
        - m[0][1] * (m[1][0] * m[2][2] - m[1][2] * m[2][0])
        + m[0][2] * (m[1][0] * m[2][1] - m[1][1] * m[2][0]);
      const det = det3(A);
      const norm = Math.max(1e-12, Math.max(...A.map((r) => Math.hypot(...r))) ** 3);
      let sol = null;
      if (Number.isFinite(det) && Math.abs(det) > norm * 1e-10) {
        sol = [0, 1, 2].map((col) => {
          const M = A.map((row, i) => row.map((v, j) => (j === col ? target[i] : v)));
          return det3(M) / det;
        });
        if (!sol.every((v) => Number.isFinite(v) && v > 0)) sol = null;
      }
      if (sol) {
        s = sol.map(clamp);
        const ach = [0, 1, 2].map((i) => A[i][0] * s[0] + A[i][1] * s[1] + A[i][2] * s[2]);
        exact = ach.every((v, i) => Math.abs(v - target[i]) <= Math.max(1e-3, target[i] * 1e-4));
      }
      if (!exact) {
        // 旋转 45° 等对称姿态下，独立世界 XYZ 可能被线性变换约束为相等。
        // 回退到主导轴映射并诚实返回实际包围盒；UI 会把面板同步为实际值。
        const worldOfSelf = [0, 1, 2].map((j) => {
          const col = [0, 1, 2].map((i) => Math.abs(R[i][j]));
          return col.indexOf(Math.max(...col));
        });
        const selfOfWorld = [0, 0, 0];
        for (let i = 0; i < 3; i++) selfOfWorld[worldOfSelf[i]] = i;
        s = [0, 1, 2].map((si) => clamp(target[selfOfWorld[si]] / Math.max(h[si], 1e-9)));
      }
    }
  }
  const worldSize = [0, 1, 2].map((i) => A[i][0] * s[0] + A[i][1] * s[1] + A[i][2] * s[2]);
  return { scale: s, worldSize, exact, rotatedBase };
}

/** 已知局部轴倍率时，返回旋转后的世界包围盒尺寸（与 solveTargetLocalScale 同矩阵）。 */
export function localScaleWorldExtents(baseSize, rotateDeg = [0, 0, 0], localScale = [1, 1, 1]) {
  const h = [Number(baseSize?.x) || 1, Number(baseSize?.y) || 1, Number(baseSize?.z) || 1];
  const rx = (Number(rotateDeg[0]) || 0) * Math.PI / 180;
  const ry = (Number(rotateDeg[1]) || 0) * Math.PI / 180;
  const rz = (Number(rotateDeg[2]) || 0) * Math.PI / 180;
  const cx = Math.cos(rx), sx = Math.sin(rx), cy = Math.cos(ry), sy = Math.sin(ry), cz = Math.cos(rz), sz = Math.sin(rz);
  const R = [
    [cy * cz, -cy * sz, sy],
    [cx * sz + sx * sy * cz, cx * cz - sx * sy * sz, -sx * cy],
    [sx * sz - cx * sy * cz, sx * cz + cx * sy * sz, cx * cy],
  ];
  const s = [0, 1, 2].map((i) => Number(localScale[i]) || 1);
  return [0, 1, 2].map((i) => Math.abs(R[i][0]) * h[0] * s[0] + Math.abs(R[i][1]) * h[1] * s[1] + Math.abs(R[i][2]) * h[2] * s[2]);
}

export function transformMesh(mesh, t = {}) {
  const { verts, faces } = mesh;
  const nv = verts.length / 3 | 0;
  if (!nv) return { verts: new Float32Array(0), faces: faces || null };

  const ro = t.rotate || [0, 0, 0];
  const tr = t.translate || [0, 0, 0];
  const pivot = t.pivot || 'center';

  const rx = ro[0] * Math.PI / 180;
  const ry = ro[1] * Math.PI / 180;
  const rz = ro[2] * Math.PI / 180;
  const cx = Math.cos(rx), sx = Math.sin(rx);
  const cy = Math.cos(ry), sy = Math.sin(ry);
  const cz = Math.cos(rz), sz = Math.sin(rz);

  /* ---- 1) 一次遍历：原始包围盒 ---- */
  let x0 = Infinity, y0 = Infinity, z0 = Infinity;
  let x1 = -Infinity, y1 = -Infinity, z1 = -Infinity;
  for (let i = 0; i < nv; i++) {
    const x = verts[i * 3], y = verts[i * 3 + 1], z = verts[i * 3 + 2];
    if (x < x0) x0 = x; if (x > x1) x1 = x;
    if (y < y0) y0 = y; if (y > y1) y1 = y;
    if (z < z0) z0 = z; if (z > z1) z1 = z;
  }

  let bx = 0, by = 0, bz = 0;
  if (pivot === 'min') { bx = x0; by = y0; bz = z0; }
  else if (pivot !== 'origin') {
    bx = (x0 + x1) / 2; by = (y0 + y1) / 2; bz = (z0 + z1) / 2;
  }

  /* ---- 2) 决定自身轴倍率（O(1)，不遍历顶点） ---- */
  let useScale;
  if (t.targetMm && t.targetMm.length === 3) {
    // 与预览共用同一个世界尺寸 → 局部轴倍率求解器。
    useScale = solveTargetLocalScale({ x: x1 - x0, y: y1 - y0, z: z1 - z0 }, ro, t.targetMm, t.uniform ?? null).scale;
  } else {
    useScale = (t.scale || [1, 1, 1]).map((v) => {
      const n = Number(v);
      return Number.isFinite(n) && n > 0 ? n : 1;
    });
  }

  /* ---- 3) 一次遍历烘焙 ---- */
  const out = new Float32Array(nv * 3);
  for (let i = 0; i < nv; i++) {
    let x = (verts[i * 3] - bx) * useScale[0];
    let y = (verts[i * 3 + 1] - by) * useScale[1];
    let z = (verts[i * 3 + 2] - bz) * useScale[2];

    /*
     * 旋转顺序必须与 three.js 的 Euler('XYZ') 完全一致。
     *
     * three.js 的 'XYZ' 表示 R = Rx · Ry · Rz（先作用 Rz），
     * 即对列向量 v：先被 Rz 转，再 Ry，再 Rx。
     * 早先按 Z→Y→X 依次调用是对的，但要注意内层符号。
     *
     * 这里用与 three.js Matrix4.makeRotationFromEuler 等价的公式，
     * 逐分量展开，避免顺序歧义：
     */
    {
      const x0v = x, y0v = y, z0v = z;
      // R = Rx(x) · Ry(y) · Rz(z)
      // 第一列旋 Ry·Rz，第二列，第三列
      // 直接展开 3x3：
      const m00 = cy * cz;
      const m01 = -cy * sz;
      const m02 = sy;
      const m10 = cx * sz + sx * sy * cz;
      const m11 = cx * cz - sx * sy * sz;
      const m12 = -sx * cy;
      const m20 = sx * sz - cx * sy * cz;
      const m21 = sx * cz + cx * sy * sz;
      const m22 = cx * cy;

      x = m00 * x0v + m01 * y0v + m02 * z0v;
      y = m10 * x0v + m11 * y0v + m12 * z0v;
      z = m20 * x0v + m21 * y0v + m22 * z0v;
    }

    out[i * 3] = x + bx + tr[0];
    out[i * 3 + 1] = y + by + tr[1];
    out[i * 3 + 2] = z + bz + tr[2];
  }

  /* ---- 4) 贴地（Z 是高低方向） ---- */
  if (t.drop) {
    let minZ = Infinity;
    for (let i = 2; i < out.length; i += 3) if (out[i] < minZ) minZ = out[i];
    if (Number.isFinite(minZ) && Math.abs(minZ) > 1e-9) {
      for (let i = 2; i < out.length; i += 3) out[i] -= minZ;
    }
  }

  return { verts: out, faces: faces ? faces.slice() : null };
}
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
