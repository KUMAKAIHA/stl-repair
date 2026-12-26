/**
 * 修复 Worker：把解析 + 修复全部放到后台线程，主线程不卡。
 *
 * 消息协议：
 *   → { type: 'parse', name, buffer }
 *   ← { type: 'progress', stage, pct, detail }
 *   ← { type: 'parsed', verts, faces, stats, diag, boundary }
 *   → { type: 'repair', options }
 *   ← { type: 'repaired', verts, faces, diag, logs }
 *   ← { type: 'error', message }
 */
import * as core from './meshcore.js';
import { parseMeshFile } from './meshparse.js';

let current = null;
// 变换预览烘焙结果缓存：{ mesh, transform }
// 导出直接复用，保证预览与导出逐位一致
let xformCache = null;   // { verts, faces }
let reqEpoch = 0;

const post = (msg) => self.postMessage({ ...msg, epoch: reqEpoch });
const progress = (stage, pct, detail) => post({ type: 'progress', stage, pct, detail });

function transferable(mesh) {
  return [mesh.verts.buffer, mesh.faces.buffer];
}

self.onmessage = async (e) => {
  const msg = e.data;
  try {
    if (msg.type === 'parse') {
      reqEpoch = msg.epoch ?? 0;
      progress('parse', 5, '读取文件');
      const parsed = parseMeshFile(msg.name, msg.buffer, (stage, a, b) => {
        progress('parse', 25, `${stage} ${a?.toLocaleString?.() ?? ''} ${b?.toLocaleString?.() ?? ''}`);
      });
      let mesh = parsed.mesh;
      xformCache = null;

      progress('parse', 55, '焊接顶点');
      const w = core.weld(mesh);
      mesh = w.mesh;
      current = mesh;

      progress('parse', 75, '诊断中');
      const diag = core.diagnose(mesh);
      const boundary = core.boundaryDiagnosis(mesh);

      post({
        type: 'parsed', format: parsed.format, stats: parsed.stats,
        merged: w.merged, dropped: w.dropped,
        diag, boundary, nFaces: mesh.faces.length / 3,
      });
      // 主线程要渲染，这里发预览几何（大模型自动降采样）
      const prev = buildPreview(mesh);
      post({ type: 'preview', which: 'before', ...prev }, [prev.pos.buffer]);

    } else if (msg.type === 'repair') {
      if (msg.epoch !== undefined) reqEpoch = msg.epoch;
      if (!current) throw new Error('没有已加载的网格');
      const opt = msg.options || {};
      const logs = [];
      let mesh = current;
      xformCache = null;
      const t0 = performance.now();

      if (opt.weld) {
        progress('repair', 10, '焊接顶点');
        const r = core.weld(mesh);
        if (r.merged) logs.push(`合并重复顶点 ${r.merged.toLocaleString()} 个`);
        if (r.dropped) logs.push(`丢弃退化面 ${r.dropped} 个`);
        mesh = r.mesh;
      }
      // 近流形模型（如杯子）：已经闭合或只剩少量贴合边/小缺口。
      // 不删原面、不重铺表面，只按法向连续性把贴合薄片拆成流形并补小缺口。
      let nearRepaired = false;
      if (opt.fill) {
        const esNear = core.edgeStats(mesh);
        // 只按「是否有缺陷 + 本地算力规模」决定是否尝试候选；
        // 不按边界/非流形数量设 128/256 之类的路线阈值。能否采用由
        // repairNearManifoldSheets 内部的几何验收（水密/流形/面积/最大面）决定。
        // 不设面数硬上限：该候选为 O(n)，是否采用始终由几何验收决定。
        // 曾因 150 万/210 万魔法上限把 199.5 万面茶壶挡在最强候选之外。
        const fewDefects = esNear.boundaryCount > 0 || esNear.nonmanifoldCount > 0;
        if (fewDefects) {
          progress('repair', 24, '拆分贴合薄片（近流形修复）');
          const nr = core.repairNearManifoldSheets(mesh);
          if (nr.ok) {
            if (nr.removedFinFaces) logs.push(`剔除非流形内部寄生薄片 ${nr.removedFinFaces.toLocaleString()} 个面（边界全部由非流形边构成且 signed volume<0）`);
            logs.push(`近流形贴合修复：按顶点扇面拆分 ${nr.split.toLocaleString()} 个顶点，`
              + `移除 ${nr.purged} 个多余重叠面，补回 ${nr.filled} 处缺口`
              + (nr.pinholes ? ` + ${nr.pinholes} 个针孔` : '') + '（未移动顶点、未重铺表面）');
            mesh = nr.mesh;
            nearRepaired = true;
          } else {
            const improved = nr.boundary < esNear.boundaryCount || nr.nonmanifold < esNear.nonmanifoldCount;
            if (improved) {
              logs.push(`近流形拆分未完全达标（边界 ${esNear.boundaryCount}→${nr.boundary}、非流形 ${esNear.nonmanifoldCount}→${nr.nonmanifold}），保留改进后的中间网格继续常规清理`);
              mesh = nr.mesh;
            } else {
              logs.push(`近流形拆分未达标（边界 ${nr.boundary}、非流形 ${nr.nonmanifold}），回退常规清理`);
            }
          }
        }
      }
      if (opt.dedup && !nearRepaired) {
        progress('repair', 22, '去重复面 / 退化面');
        // 快速路径：没有重复面/退化面时跳过（大模型 dedup 要 2 秒）
        const ls = edgeStatsLight(mesh);
        if (ls.dup === 0 && ls.degen === 0) {
          logs.push('无重复面/退化面，跳过清理');
        } else {
          let r = core.removeDuplicateFaces(mesh);
          if (r.removed) logs.push(`移除重复面 ${r.removed.toLocaleString()} 个`);
          mesh = r.mesh;
          r = core.removeDegenerate(mesh);
          if (r.removed) logs.push(`移除退化面 ${r.removed.toLocaleString()} 个`);
          mesh = r.mesh;
          mesh = core.compactVertices(mesh);
        }
      }
      if (opt.fill && !nearRepaired) {
        const es0 = core.edgeStats(mesh);
        if (es0.boundaryCount === 0) {
          logs.push('网格已封闭，跳过补洞');
        } else {
          if (opt.bodies) {
            // 先清掉独立的零厚度草图残片/极小碎片，避免补洞把它们也封成壳体。
            const rd = core.filterComponents(mesh, { removePlanar: true });
            if (rd.removed) {
              logs.push(`预清理独立碎片壳体 ${rd.removed} 个（含零厚度残片）`);
              mesh = core.compactVertices(rd.mesh);
            }
          }
          progress('repair', 35, '拆分分叉顶点');
          const rs = core.splitNonManifoldVertices(mesh);
          if (rs.split) logs.push(`拆分分叉顶点 ${rs.split.toLocaleString()} 个`);
          mesh = rs.mesh;

          progress('repair', 41, '缝合零面积裂口');
          const rz = core.stitchSlitLoops(mesh);
          if (rz.snapped) {
            logs.push(`缝合裂口：合并 ${rz.snapped} 处近重合边界顶点（${rz.loops} 个退化环，移除 ${rz.droppedFaces} 个零面积面）`);
            mesh = rz.mesh;
          }

          progress('repair', 45, '补洞');
          for (let i = 0; i < 3; i++) {
            const r = core.fillHoles(mesh);
            if (r.rolledBack) { logs.push('补洞结果变差，已回滚'); break; }
            if (r.filled === 0 && r.pinholes === 0) break;
            mesh = r.mesh;
            logs.push(`补洞第 ${i + 1} 轮：${r.filled} 个大洞 + ${r.pinholes} 个针孔`);
          }
        }
      }
      if (opt.normals) {
        progress('repair', 62, '统一法向');
        // 不能用水密+总体积为正来推断绕向正确：一个水密模型局部仍有
        // 反向相邻面片时总体积仍为正。茶壶导出件仅3条冲突边即被 Bambu Studio
        // 报反向面片。因此始终做绕向一致化，再按连通壳体有符号体积翻正。
        let rn = core.reorientCoherently(mesh);
        if (rn.flippedFaces) logs.push(`朝向一致化：翻正 ${rn.flippedFaces.toLocaleString()} 个面`);
        mesh = rn.mesh;
        if (rn.conflicts > 0) {
          const cut = core.cutNonOrientableWinding(mesh);
          if (cut.removedFaces) logs.push(`检测到 ${rn.conflicts.toLocaleString()} 条不可定向绕向障碍：切开冲突处 ${cut.removedFaces.toLocaleString()} 个面，拆边界捏合顶点 ${cut.split} 个，补回 ${cut.filled} 处小口`);
          mesh = cut.mesh;
        }
        rn = core.fixNormals(mesh);
        if (rn.flippedComps) logs.push(`按壳体翻正 ${rn.flippedComps} 个壳体`);
        mesh = rn.mesh;
      }
      if (opt.bodies) {
        progress('repair', 78, '清理碎片壳体');
        const r = core.filterComponents(mesh, {
          keepLargestOnly: !!opt.largest,
          removeNegligible: true,
        });
        if (r.removed) logs.push(`移除 ${r.removed} 个碎片壳体`);
        mesh = r.mesh;
        mesh = core.compactVertices(mesh);
      }

      // STL 重载后仍保持内部拓扑：拆开的同坐标副本必须带 float32 可区分的微偏移。
      const uniq = core.ensureUniqueVertexCoordinates(mesh);
      if (uniq.moved) logs.push(`坐标去重：分离 ${uniq.moved} 个重合顶点副本（微偏移，保持流形）`);
      mesh = uniq.mesh;

      progress('repair', 88, '最终诊断');
      const diag = core.diagnose(mesh);
      current = mesh;

      // 本地模式已尽力仍不水密/流形：无条件建议到服务器继续尝试更强候选，
      // 不再按碎片数/非流形数阈值决定是否给建议（避免筛选遗漏与小模型误报）。
      let advice = null;
      const bnd = diag.boundary_edges || 0;
      const nm = diag.nonmanifold_edges || 0;
      if (bnd > 0 || nm > 0) {
        advice = {
          kind: 'server_suggest',
          parts: diag.bodies || 1, nonmanifold: nm, boundary: bnd,
          message: `本地模式修复后仍有 ${bnd} 条边界边、${nm} 条非流形边。` +
            '服务器模式可使用 MeshFix/MeshLab 等额外候选继续修复；' +
            '点击下方按钮会自动切换到服务器并上传当前原始文件，不会自动开启隐式重建。',
        };
        logs.push('已生成服务器进阶修复建议（将自动上传原始文件继续尝试）');
      }

      const prev = buildPreview(mesh);
      const stl = exportSTLBytes(mesh);
      logs.push(`完成，用时 ${((performance.now() - t0) / 1000).toFixed(1)}s`);

      post({
        type: 'repaired', diag, logs, advice,
        nFaces: mesh.faces.length / 3,
        preview: prev,
        stlBytes: stl.byteLength,
        stl,
      }, [prev.pos.buffer, stl.buffer]);

    } else if (msg.type === 'exportObj') {
      if (!current) throw new Error('没有网格');
      const cacheHit = xformCache && JSON.stringify(xformCache.transform) === JSON.stringify(msg.transform || null);
      const mesh = cacheHit
        ? xformCache.mesh
        : (msg.transform ? core.transformMesh(current, msg.transform) : current);
      const blob = core.exportOBJ(mesh);
      post({ type: 'objBlob', blob, transformed: !!msg.transform });

    } else if (msg.type === 'transformPreview') {
      /*
       * 预览用 transformMesh 烘焙，并把结果缓存到 xformCache。
       *
       * 关键：导出（exportStl/exportObj）优先复用这份缓存，
       * 保证「看到的」与「导出的」是**同一份顶点数据**，
       * 不会因为两次独立计算（迭代有多解）而产生差异。
       */
      if (!current) throw new Error('没有网格');
      const mesh = msg.transform
        ? core.transformMesh(current, msg.transform)
        : current;
      xformCache = { mesh, transform: msg.transform || null };
      const prev = buildPreview(mesh);
      post({ type: 'transformPreview', ...prev }, [prev.pos.buffer]);

    } else if (msg.type === 'exportStl') {
      // 按当前 XYZ 变换导出 STL（本地模式不下发几何，全部在 Worker 里算）
      if (!current) throw new Error('没有网格');
      // 优先复用预览烘焙结果（同一份顶点 → 预览与导出必然一致）
      const cacheHit = xformCache && JSON.stringify(xformCache.transform) === JSON.stringify(msg.transform || null);
      const mesh = cacheHit
        ? xformCache.mesh
        : (msg.transform ? core.transformMesh(current, msg.transform) : current);
      const bytes = exportSTLBytes(mesh);
      post({ type: 'stlBlob', bytes, transformed: !!msg.transform }, [bytes.buffer]);


    } else if (msg.type === 'preview') {
      // 生成预览用几何（顶点坐标 float32 交错数组）
      if (!current) throw new Error('没有网格');
      const mesh = msg.which === 'fixed' && msg.mesh ? msg.mesh : current;
      post({ type: 'preview', ...buildPreview(mesh) });
    }
  } catch (err) {
    post({ type: 'error', message: String(err && err.message || err) });
  }
};

function exportSTLBytes(mesh) {
  // 复用 meshcore 的实现（返回 Blob，这里转成 Uint8Array 以便 transfer）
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
  return new Uint8Array(buf);
}

function buildPreview(mesh) {
  // 预览面数上限。
  // 早先设 80 万，老虎躺（192 万面）会被抽到 95 万，浮雕纹路明显变糊、
  // 用户反馈"预览很粗糙"——其实是降采样造成的，不是模型或修复的问题。
  // 实测 200 万面直接渲染不卡（首帧约 2~3 秒），所以把上限提到 200 万；
  // 只有超过 200 万的超大模型才抽稀，避免主线程卡死。
  const PREVIEW_LIMIT = 2000000;
  let mm = mesh;
  const nf0 = mesh.faces.length / 3 | 0;
  let simplified = false;
  if (nf0 > PREVIEW_LIMIT) {
    try {
      mm = core.clusterDecimate(mesh, PREVIEW_LIMIT);
      simplified = true;
    } catch (e) {
      mm = mesh;
    }
  }
  const v = mm.verts, f = mm.faces;
  const nf = f.length / 3 | 0;
  // 在 Worker 里顺便算出包围盒并原地居中：主线程拿到后可直接建 GPU 缓冲，
  // 不再对几百万顶点执行 computeBoundingBox + translate 两遍大循环
  // （Safari 主线程会因此从收到预览一直卡到载入结束）。
  let x0 = Infinity, y0 = Infinity, z0 = Infinity, x1 = -Infinity, y1 = -Infinity, z1 = -Infinity;
  const nv = v.length / 3 | 0;
  for (let i = 0; i < nv; i++) {
    const x = v[i * 3], y = v[i * 3 + 1], z = v[i * 3 + 2];
    if (x < x0) x0 = x; if (x > x1) x1 = x;
    if (y < y0) y0 = y; if (y > y1) y1 = y;
    if (z < z0) z0 = z; if (z > z1) z1 = z;
  }
  const cx = (x0 + x1) / 2, cy = (y0 + y1) / 2, cz = (z0 + z1) / 2;
  const pos = new Float32Array(nf * 9);
  for (let i = 0; i < nf; i++) {
    const a = f[i * 3] * 3, b = f[i * 3 + 1] * 3, c = f[i * 3 + 2] * 3;
    const o = i * 9;
    pos[o] = v[a] - cx; pos[o + 1] = v[a + 1] - cy; pos[o + 2] = v[a + 2] - cz;
    pos[o + 3] = v[b] - cx; pos[o + 4] = v[b + 1] - cy; pos[o + 5] = v[b + 2] - cz;
    pos[o + 6] = v[c] - cx; pos[o + 7] = v[c + 1] - cy; pos[o + 8] = v[c + 2] - cz;
  }
  return { pos, nFaces: nf, fullFaces: nf0, simplified,
    bounds: { centered: true, size: [x1 - x0, y1 - y0, z1 - z0], center: [cx, cy, cz] } };
}

/** 轻量检查：有无重复面 / 退化面（一次遍历，不建额外大数组） */
function edgeStatsLight(mesh) {
  const { verts, faces } = mesh;
  const nf = faces.length / 3 | 0;
  // 退化面
  let degen = 0;
  const ext = core.bbox(mesh);
  const diag = Math.hypot(ext[0], ext[1], ext[2]);
  const eps = Math.max(diag * diag * 1e-20, 1e-24);
  for (let f = 0; f < nf; f++) {
    const a = faces[f * 3] * 3, b = faces[f * 3 + 1] * 3, c = faces[f * 3 + 2] * 3;
    const ux = verts[b] - verts[a], uy = verts[b + 1] - verts[a + 1], uz = verts[b + 2] - verts[a + 2];
    const wx = verts[c] - verts[a], wy = verts[c + 1] - verts[a + 1], wz = verts[c + 2] - verts[a + 2];
    const nx = uy * wz - uz * wy, ny = uz * wx - ux * wz, nz = ux * wy - uy * wx;
    if (0.5 * Math.hypot(nx, ny, nz) < eps) degen++;
  }
  // 重复面（排序后相邻比较）
  const P26 = 67108864;
  const ka = new Float64Array(nf), kb = new Uint32Array(nf);
  for (let f = 0; f < nf; f++) {
    let a = faces[f * 3], b = faces[f * 3 + 1], c = faces[f * 3 + 2], t;
    if (a > b) { t = a; a = b; b = t; }
    if (b > c) { t = b; b = c; c = t; }
    if (a > b) { t = a; a = b; b = t; }
    ka[f] = a * P26 + b; kb[f] = c;
  }
  const idx = Array.from({ length: nf }, (_, i) => i);
  idx.sort((i, j) => (ka[i] - ka[j]) || (kb[i] - kb[j]));
  let dup = 0;
  for (let i = 1; i < nf; i++) {
    if (ka[idx[i]] === ka[idx[i - 1]] && kb[idx[i]] === kb[idx[i - 1]]) dup++;
  }
  return { dup, degen };
}
