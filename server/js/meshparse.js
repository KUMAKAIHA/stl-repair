/**
 * OBJ / STL 解析器（纯 JS，TypedArray，无第三方依赖）
 *
 * 性能要点：
 *  - OBJ：一次线性扫描记录行偏移，再原地解析数字，避免产生百万级字符串
 *  - STL：二进制直接按 DataView 读；ASCII 走正则回退
 */

import { emptyMesh } from './meshcore.js';

const TAB = 9, LF = 10, CR = 13, SP = 32, SLASH = 47, MINUS = 45, DOT = 46;
const ZERO = 48, NINE = 57;
const V_CHAR = 118, F_CHAR = 102;   // 'v', 'f'

/* ------------------------------------------------------------------ */
/* OBJ                                                                 */
/* ------------------------------------------------------------------ */

/**
 * 解析 OBJ。
 * 支持：v / vt / vn、f 的 v、v/vt、v//vn、v/vt/vn 四种写法，
 *      多边形自动扇形三角化，负索引。
 */
export function parseOBJ(buf, onProgress) {
  const len = buf.length;

  // 1) 扫描行首，记录 v / f 的内容起点
  const vStarts = [];
  const fStarts = [];
  let i = 0;
  while (i < len) {
    const c = buf[i];
    if (c === V_CHAR) {
      const c2 = buf[i + 1];
      if (c2 === SP || c2 === TAB) vStarts.push(i + 2);
    } else if (c === F_CHAR) {
      const c2 = buf[i + 1];
      if (c2 === SP || c2 === TAB) fStarts.push(i + 2);
    }
    while (i < len && buf[i] !== LF) i++;
    i++;
  }
  if (onProgress) onProgress('扫描完成', vStarts.length, fStarts.length);

  // 2) 解析顶点（Float32Array 足够，和 Python 版一致）
  const nv = vStarts.length;
  const verts = new Float32Array(nv * 3);
  for (let j = 0; j < nv; j++) {
    let k = vStarts[j], n = 0;
    while (k < len && n < 3) {
      const c = buf[k];
      if (c === LF || c === CR) break;
      if (c === SP || c === TAB) { k++; continue; }
      // 支持科学计数法（Rhino 会导出 7.1E-05 这种）
      let sign = 1, intPart = 0, fracPart = 0, fracDiv = 1;
      let expSign = 1, expVal = 0, has = false, inFrac = false, inExp = false;
      while (k < len) {
        const d = buf[k];
        if (d === MINUS) { if (inExp) expSign = -1; else sign = -1; k++; continue; }
        if (d === 43) { k++; continue; }                 // '+'
        if (d === DOT) { inFrac = true; k++; continue; }
        if (d === 69 || d === 101) { inExp = true; k++; continue; }   // 'E' / 'e'
        if (d >= ZERO && d <= NINE) {
          const digit = d - ZERO;
          if (inExp) expVal = expVal * 10 + digit;
          else if (inFrac) { fracDiv *= 10; fracPart += digit / fracDiv; }
          else intPart = intPart * 10 + digit;
          has = true; k++; continue;
        }
        break;
      }
      if (has) {
        let v = sign * (intPart + fracPart);
        if (inExp && expVal) v *= Math.pow(10, expSign * expVal);
        verts[j * 3 + n++] = v;
      }
      while (k < len && buf[k] !== SP && buf[k] !== TAB && buf[k] !== LF && buf[k] !== CR) k++;
    }
  }
  if (onProgress) onProgress('顶点解析完成', nv);

  // 3) 解析面（两趟：先数三角形，再填数组）
  const idx = new Int32Array(64);
  const parseFace = (start) => {
    let k = start, cnt = 0;
    while (k < len) {
      const c = buf[k];
      if (c === SP || c === TAB) { k++; continue; }
      if (c === LF || c === CR) break;
      if (c < ZERO || c > NINE) {
        if (c === MINUS) {
          // 负索引
        } else {
          while (k < len && buf[k] !== SP && buf[k] !== TAB && buf[k] !== LF && buf[k] !== CR) k++;
          continue;
        }
      }
      let val = 0, neg = false, has = false;
      while (k < len) {
        const d = buf[k];
        if (d === MINUS) { neg = true; k++; continue; }
        if (d >= ZERO && d <= NINE) { val = val * 10 + (d - ZERO); has = true; k++; continue; }
        break;
      }
      if (has && cnt < 64) idx[cnt++] = neg ? -val : val;
      // 跳过 /vt /vn
      while (k < len && buf[k] !== SP && buf[k] !== TAB && buf[k] !== LF && buf[k] !== CR) k++;
    }
    return cnt;
  };

  let triCount = 0;
  let maxPoly = 0;
  for (let j = 0; j < fStarts.length; j++) {
    const n = parseFace(fStarts[j]);
    if (n > maxPoly) maxPoly = n;
    if (n >= 3) triCount += n - 2;
  }

  const faces = new Uint32Array(triCount * 3);
  let ti = 0, negCount = 0;
  for (let j = 0; j < fStarts.length; j++) {
    const n = parseFace(fStarts[j]);
    if (n < 3) continue;
    for (let q = 0; q < n; q++) {
      if (idx[q] < 0) { idx[q] = nv + idx[q]; negCount++; }
      else idx[q] -= 1;
    }
    for (let q = 1; q < n - 1; q++) {
      faces[ti++] = idx[0];
      faces[ti++] = idx[q];
      faces[ti++] = idx[q + 1];
    }
  }
  if (onProgress) onProgress('面解析完成', triCount, maxPoly);

  return { mesh: { verts, faces }, stats: { vertices: nv, faces: triCount, maxPoly, negCount } };
}

/* ------------------------------------------------------------------ */
/* STL                                                                 */
/* ------------------------------------------------------------------ */

export function parseSTL(buf) {
  // 二进制判断：84 + n*50 == len，或者头 5 字节不是 "solid"
  const dv = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
  if (buf.length >= 84) {
    const n = dv.getUint32(80, true);
    if (n > 0 && 84 + n * 50 === buf.length) {
      return parseBinarySTL(buf, n);
    }
  }
  // 看开头
  const head = new TextDecoder().decode(buf.subarray(0, 5)).toLowerCase();
  if (head === 'solid') {
    const ascii = parseAsciiSTL(buf);
    if (ascii.mesh.faces.length > 0) return ascii;
  }
  // 再试二进制（允许尾部多余字节）
  if (buf.length > 84) {
    const n = dv.getUint32(80, true);
    if (n > 0 && 84 + n * 50 <= buf.length) return parseBinarySTL(buf, n);
  }
  throw new Error('无法解析 STL（既不是二进制也不是 ASCII）');
}

function parseBinarySTL(buf, n) {
  const dv = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
  // STL 每个三角面 3 个独立顶点（三角汤）——先原样读，焊接交给 weld()
  const verts = new Float32Array(n * 9);
  const faces = new Uint32Array(n * 3);
  let o = 84;
  let vi = 0;
  for (let i = 0; i < n; i++) {
    o += 12;   // 跳过法向
    for (let k = 0; k < 3; k++) {
      verts[vi] = dv.getFloat32(o, true);
      verts[vi + 1] = dv.getFloat32(o + 4, true);
      verts[vi + 2] = dv.getFloat32(o + 8, true);
      o += 12; vi += 3;
    }
    faces[i * 3] = i * 3;
    faces[i * 3 + 1] = i * 3 + 1;
    faces[i * 3 + 2] = i * 3 + 2;
    o += 2;
  }
  return { mesh: { verts, faces }, stats: { vertices: n * 3, faces: n, binary: true } };
}

function parseAsciiSTL(buf) {
  const text = new TextDecoder().decode(buf);
  const verts = [];
  const re = /vertex\s+([-+\d.eE]+)\s+([-+\d.eE]+)\s+([-+\d.eE]+)/g;
  let m;
  while ((m = re.exec(text)) !== null) {
    verts.push(parseFloat(m[1]), parseFloat(m[2]), parseFloat(m[3]));
  }
  const nv = verts.length / 3;
  const nf = Math.floor(nv / 3);
  const vertsArr = new Float32Array(nv * 3);
  vertsArr.set(verts);
  const faces = new Uint32Array(nf * 3);
  for (let i = 0; i < nf; i++) {
    faces[i * 3] = i * 3;
    faces[i * 3 + 1] = i * 3 + 1;
    faces[i * 3 + 2] = i * 3 + 2;
  }
  return { mesh: { verts: vertsArr, faces }, stats: { vertices: nv, faces: nf, binary: false } };
}

/* ------------------------------------------------------------------ */
/* 统一入口                                                            */
/* ------------------------------------------------------------------ */

export function parseMeshFile(name, arrayBuffer, onProgress) {
  const buf = new Uint8Array(arrayBuffer);
  const ext = (name.split('.').pop() || '').toLowerCase();
  if (ext === 'obj') return { ...parseOBJ(buf, onProgress), format: 'OBJ' };
  if (ext === 'stl') return { ...parseSTL(buf), format: 'STL' };
  // 无扩展名：看内容
  const head = new TextDecoder().decode(buf.subarray(0, 512)).trim().toLowerCase();
  if (head.startsWith('solid') && /facet|vertex/.test(head)) {
    return { ...parseSTL(buf), format: 'STL' };
  }
  if (/^(v|f|o|g)\s/m.test(head)) return { ...parseOBJ(buf, onProgress), format: 'OBJ' };
  if (buf.length > 84) {
    const n = new DataView(buf.buffer).getUint32(80, true);
    if (n > 0 && 84 + n * 50 === buf.length) return { ...parseSTL(buf), format: 'STL' };
  }
  throw new Error('无法识别文件格式（只支持 .stl / .obj）');
}
