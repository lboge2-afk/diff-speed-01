// diff-speed WASM core (AssemblyScript, --runtime stub).
//
// Input: the raw cases.json bytes live in linear memory at INPUT_BASE (JS
// writes them there with fs.readSync into a Buffer view — zero copy).
// JS scans the bytes for each case's old/new string ranges and splits them
// into lines (escaped form), then writes each case's line ranges as
// (start, end, hasNL) int32 triples into memory and calls diffCase.
// diffCase returns the patch, as the JSON-escaped bytes of the patch string,
// written to OUT_BASE; the return value is its byte length, or -1 when the
// case needs the JS fallback (a gap too big for the fixed V buffer).
//
// Lines are compared and hashed in ESCAPED form: JSON escaping is canonical
// (one string -> one byte sequence), so equal strings have equal escaped
// bytes. A line's trailing newline is the 2-byte escape \n; hasNL (from the
// JS scan) says whether the line ends with one, so a literal trailing \n
// (backslash + n) is never confused with a real newline.
//
// The algorithm mirrors solve.js exactly: common prefix, then common
// suffix, unique-line anchors (runs >= ANCHOR_MIN_RUN) with an LIS, exact
// greedy Myers (deletion preferred on ties) on the gaps, then the same
// patch builder (changes, hunks, written). Deterministic: fixed counts,
// no clock, no randomness.

export const INPUT_BASE: i32 = 0;
export const OUT_BASE: i32 = 33_554_432; // 32 MiB
// Answers buffer for runAll: patches are written straight into the
// answers.json stream here (no per-patch copy, no Buffer.concat).
// V ends at 44,040,192 + 2,097,152*4 = 52,428,800; the answers region
// runs 8 MiB from there, leaving ~6 MiB of free tail to the 64 MiB end.
export const ANSWERS_BASE: i32 = 52_428_800;
export const ANSWERS_END: i32 = ANSWERS_BASE + 8_388_608;

// Line-triple tables (same as the JS driver used): (start, end, hasNL).
export const OLD_LINES: i32 = 16_777_216;
export const NEW_LINES: i32 = 17_825_792;
const MAX_LINES: i32 = (NEW_LINES - OLD_LINES) / 12; // 87381 triples

const ANCHOR_MIN_RUN: i32 = 6;

// Hash table for line interning: open addressing, linear probing.
// Array-of-structs: slot s is 16 bytes at HT_BASE + s*16 holding
// (hash, start, end, id); id -1 means empty. One cache line holds a whole
// slot (and 4 consecutive slots), vs the old struct-of-arrays layout
// which touched a different cache line per field array on every probe.
const HT_BITS: i32 = 17;
const HT_SIZE: i32 = 1 << HT_BITS; // 131072
const HT_MASK: i32 = HT_SIZE - 1;
const HT_BASE: i32 = 35_651_584; // 34 MiB

// Working scratch (Int32Arrays, reused across calls).
const SCRATCH: i32 = 37_748_736; // 36 MiB
const COUNT_A: i32 = SCRATCH;
const COUNT_B: i32 = SCRATCH + 262_144;
const POS_B: i32 = SCRATCH + 524_288;
const LIS_PI: i32 = SCRATCH + 786_432;
const LIS_PJ: i32 = SCRATCH + 1_048_576;
const LIS_TAILS: i32 = SCRATCH + 1_310_720;
const LIS_TAILIDX: i32 = SCRATCH + 1_572_864;
const LIS_PREV: i32 = SCRATCH + 1_835_008;
const ANCH_I: i32 = SCRATCH + 2_097_152;
const ANCH_J: i32 = SCRATCH + 2_359_296;
const ANCH_LEN: i32 = SCRATCH + 2_621_440;
const A_IDS: i32 = SCRATCH + 2_883_584;
const B_IDS: i32 = SCRATCH + 3_145_728;
const RUN_KIND: i32 = SCRATCH + 3_407_872;
const RUN_COUNT: i32 = SCRATCH + 3_670_016;
const REV_KIND: i32 = SCRATCH + 3_932_160;
const REV_COUNT: i32 = SCRATCH + 4_194_304;
const CH_O: i32 = SCRATCH + 4_456_448;
const CH_P: i32 = SCRATCH + 4_718_592;
const CH_D: i32 = SCRATCH + 4_980_736;
const CH_I: i32 = SCRATCH + 5_242_880;
const SCRATCH_END: i32 = SCRATCH + 5_505_024;

// V buffer for the Myers gaps: one flat Int32Array; Vs[d] lives at
// offset d*d + 4*d and has length 2*d + 5.
const V_BASE: i32 = 44_040_192; // 42 MiB
const V_CELLS: i32 = 2_097_152; // 8 MiB -> D up to ~1440

const KEEP: i32 = 0;
const DELETE: i32 = 1;
const INSERT: i32 = 2;
const CONTEXT: i32 = 3;

let nIds: i32 = 0;

function load8(p: i32): i32 { return load<u8>(p); }
function load32(p: i32): i32 { return load<i32>(p); }
function store32(p: i32, v: i32): void { store<i32>(p, v); }

/** O(1) hash: first 8 bytes XOR last 8 bytes, plus length, splitmix
 * finalizer. Only places lines in the table (bytesEqual verifies on match),
 * so it is output-neutral; the ID assignment order (first-seen) is
 * unchanged. Measured -3.6 ms warmed runAll vs FNV (research-exp/hash).
 * First-8-only was +6 ms (collisions); first+last keeps the entropy.
 * Short lines (<8 bytes) are zero-padded from their OWN bytes only --
 * reading past the line end would make the hash context-dependent and
 * produce duplicate IDs / a wrong diff. */
function hashLine(start: i32, end: i32): i32 {
  const len = end - start;
  let h: u64;
  if (len >= 8) {
    h = load<u64>(start) ^ load<u64>(end - 8);
  } else {
    h = 0;
    for (let i = 0; i < len; i++) h |= (load<u8>(start + i) as u64) << (8 * i);
  }
  h ^= (len as u64) * 0x9E3779B97F4A7C15;
  h ^= h >> 33;
  h *= 0xFF51AFD7ED558CCD;
  h ^= h >> 33;
  return (h & 0xFFFFFFFF) as i32;
}

/** Do the bytes [s1,e1) equal [s2,e2)? 8 bytes at a time, then the tail. */
function bytesEqual(s1: i32, e1: i32, s2: i32, e2: i32): bool {
  if (e1 - s1 != e2 - s2) return false;
  const len = e1 - s1;
  let p1 = s1, p2 = s2;
  const end8 = s1 + (len & ~7);
  while (p1 < end8) {
    if (load<u64>(p1) != load<u64>(p2)) return false;
    p1 += 8; p2 += 8;
  }
  while (p1 < e1) {
    if (load8(p1) != load8(p2)) return false;
    p1++; p2++;
  }
  return true;
}

/** Intern the line [start,end): return its ID, creating it when new. */
function intern(start: i32, end: i32): i32 {
  const h = hashLine(start, end);
  let slot = h & HT_MASK;
  while (true) {
    const base = HT_BASE + slot * 16;
    const id = load32(base + 12);
    if (id == -1) {
      store32(base, h);
      store32(base + 4, start);
      store32(base + 8, end);
      store32(base + 12, nIds);
      nIds++;
      return nIds - 1;
    }
    if (load32(base) == h &&
        bytesEqual(start, end, load32(base + 4), load32(base + 8))) {
      return id;
    }
    slot = (slot + 1) & HT_MASK;
  }
}

function clearHT(): void {
  memory.fill(HT_BASE, 0xFF, HT_SIZE * 16); // every slot id = -1 (0xFFFFFFFF)
  nIds = 0;
}

/** V offset for step d: Vs[d] starts at d*d + 4*d. */
function vOff(d: i32): i32 { return d * d + 4 * d; }

/** Read V_{d}[k] (the furthest x on diagonal k after d edits). */
function vAt(d: i32, k: i32): i32 {
  return load32(V_BASE + (vOff(d) + k + d + 2) * 4);
}

/** Write V_{d}[k]. */
function vSet(d: i32, k: i32, v: i32): void {
  store32(V_BASE + (vOff(d) + k + d + 2) * 4, v);
}

/**
 * Exact greedy Myers on ID slices A[a0..a1) and B[b0..b1), writing the runs
 * (kind,count) to RUN_KIND/RUN_COUNT at `runAt`, returning the run count.
 * A faithful port of solve.js editRuns: d=0 special-cased, the same guards
 * (canRemove/canAdd from the previous V values and the bounds), the same
 * deletion-preferred tie-break, the same backtrack. Returns -1 when the gap
 * is too big for the V buffer.
 */
function editRuns(a0: i32, a1: i32, b0: i32, b1: i32, runAt: i32): i32 {
  const n = a1 - a0;
  const m = b1 - b0;
  if (n == 0 && m == 0) return 0;
  // d = 0: the snake from (0, 0) on diagonal 0.
  if (vOff(0) + 5 > V_CELLS) return -1;
  for (let i = 0; i < 5; i++) store32(V_BASE + i * 4, -1);
  let x = 0;
  let y = 0;
  while (x < n && y < m && load32(A_IDS + (a0 + x) * 4) == load32(B_IDS + (b0 + y) * 4)) { x++; y++; }
  vSet(0, 0, x);
  if (x == n && y == m) {
    if (n == 0) return 0;
    store32(RUN_KIND + runAt * 4, KEEP);
    store32(RUN_COUNT + runAt * 4, n);
    return 1;
  }
  let D = -1;
  for (let d = 1; d <= n + m; d++) {
    if (vOff(d) + 2 * d + 5 > V_CELLS) return -1;
    const base = V_BASE + vOff(d) * 4;
    for (let i = 0; i < 2 * d + 5; i++) store32(base + i * 4, -1);
    for (let k = -d; k <= d; k += 2) {
      const delX = vAt(d - 1, k - 1);
      const insX = vAt(d - 1, k + 1);
      const canRemove = delX >= 0 && delX < n;
      const canAdd = insX >= 0 && insX - (k + 1) < m;
      const del = canRemove ? delX : -2;
      const ins = canAdd ? insX - 1 : -2;
      if (del == -2 && ins == -2) continue;
      let xx = del >= ins ? del + 1 : ins + 1;
      let yy = xx - k;
      while (xx < n && yy < m && load32(A_IDS + (a0 + xx) * 4) == load32(B_IDS + (b0 + yy) * 4)) { xx++; yy++; }
      vSet(d, k, xx);
      if (xx == n && yy == m) { D = d; break; }
    }
    if (D >= 0) break;
  }
  if (D < 0) return -1;
  // Backtrack from (n, m) at d = D.
  let rc = 0; // rev run count
  let xx = n;
  let kk = n - m;
  for (let d = D; d >= 1; d--) {
    const delX = vAt(d - 1, kk - 1);
    const insX = vAt(d - 1, kk + 1);
    const canRemove = delX >= 0 && delX < n;
    const canAdd = insX >= 0 && insX - (kk + 1) < m;
    const del = canRemove ? delX : -2;
    const ins = canAdd ? insX - 1 : -2;
    let xPre: i32;
    let prevK: i32;
    let prevX: i32;
    let isDel: bool;
    if (del >= ins) {
      xPre = del + 1;
      isDel = true;
      prevK = kk - 1;
      prevX = xPre - 1;
    } else {
      xPre = ins + 1;
      isDel = false;
      prevK = kk + 1;
      prevX = xPre;
    }
    const snake = xx - xPre;
    if (snake > 0) {
      store32(REV_KIND + rc * 4, KEEP);
      store32(REV_COUNT + rc * 4, snake);
      rc++;
    }
    store32(REV_KIND + rc * 4, isDel ? DELETE : INSERT);
    store32(REV_COUNT + rc * 4, 1);
    rc++;
    xx = prevX;
    kk = prevK;
  }
  if (xx > 0) {
    store32(REV_KIND + rc * 4, KEEP);
    store32(REV_COUNT + rc * 4, xx);
    rc++;
  }
  // Reverse, merging adjacent runs of one kind.
  let out = 0;
  for (let i = rc - 1; i >= 0; i--) {
    const kind = load32(REV_KIND + i * 4);
    const count = load32(REV_COUNT + i * 4);
    if (out > 0 && load32(RUN_KIND + (runAt + out - 1) * 4) == kind) {
      store32(RUN_COUNT + (runAt + out - 1) * 4, load32(RUN_COUNT + (runAt + out - 1) * 4) + count);
    } else {
      store32(RUN_KIND + (runAt + out) * 4, kind);
      store32(RUN_COUNT + (runAt + out) * 4, count);
      out++;
    }
  }
  return out;
}

/** Write `len` bytes from `src` to `dst`, return dst+len (bulk copy). */
function copyBytes(dst: i32, src: i32, len: i32): i32 {
  memory.copy(dst, src, len);
  return dst + len;
}

/** Write a non-negative integer in decimal to dst; handles negatives too. */
function writeInt(dst: i32, v: i32): i32 {
  let out = dst;
  let n = v;
  if (n < 0) { store<u8>(out, 45); out++; n = -n; }
  if (n == 0) { store<u8>(out, 48); return out + 1; }
  let tmp: i32 = out + 12;
  let digits = 0;
  while (n > 0) { tmp--; store<u8>(tmp, 48 + (n % 10)); n = (n / 10) | 0; digits++; }
  return copyBytes(out, tmp, digits);
}

/** Store one byte, return the next pointer. */
function w8(out: i32, b: i32): i32 { store<u8>(out, b); return out + 1; }

/**
 * Write one patch line: op char, then the line's escaped bytes.
 * When the line has no trailing newline, also write the % line.
 * linesPtr: (start,end,hasNL) triples; idx: the line index.
 * Returns the new output pointer.
 */
function writeLine(out: i32, op: i32, linesPtr: i32, idx: i32): i32 {
  const s = load32(linesPtr + idx * 12);
  const e = load32(linesPtr + idx * 12 + 4);
  const hasNL = load32(linesPtr + idx * 12 + 8);
  store<u8>(out, op);
  out = copyBytes(out + 1, s, e - s);
  if (hasNL == 1) {
    // The line's bytes already end with \n (its own newline): done.
    return out;
  }
  // No trailing newline: separator \n, then the % line: % \n.
  store<u8>(out, 92); store<u8>(out + 1, 110); // \n
  store<u8>(out + 2, 37); // '%'
  store<u8>(out + 3, 92); store<u8>(out + 4, 110); // \n
  return out + 5;
}

/**
 * The patch for one case, as JSON-escaped bytes, written to outPtr.
 * oldPtr/newPtr: (start, end, hasNL) int32 triples, oldCount/newCount lines.
 * Returns the byte length, or -1 when a gap is too big (JS fallback).
 */
export function diffCaseInto(oldPtr: i32, oldCount: i32, newPtr: i32, newCount: i32, outPtr: i32): i32 {
  clearHT();
  const n = oldCount;
  const m = newCount;
  // Common prefix, then common suffix, on escaped bytes.
  let prefix = 0;
  while (prefix < n && prefix < m) {
    const os = load32(oldPtr + prefix * 12);
    const oe = load32(oldPtr + prefix * 12 + 4);
    const ns = load32(newPtr + prefix * 12);
    const ne = load32(newPtr + prefix * 12 + 4);
    if (!bytesEqual(os, oe, ns, ne)) break;
    prefix++;
  }
  let suffix = 0;
  while (suffix < n - prefix && suffix < m - prefix) {
    const os = load32(oldPtr + (n - 1 - suffix) * 12);
    const oe = load32(oldPtr + (n - 1 - suffix) * 12 + 4);
    const ns = load32(newPtr + (m - 1 - suffix) * 12);
    const ne = load32(newPtr + (m - 1 - suffix) * 12 + 4);
    if (!bytesEqual(os, oe, ns, ne)) break;
    suffix++;
  }
  // Intern the middle lines.
  const n2 = n - prefix - suffix;
  const m2 = m - prefix - suffix;
  for (let i = 0; i < n2; i++) {
    const s = load32(oldPtr + (prefix + i) * 12);
    const e = load32(oldPtr + (prefix + i) * 12 + 4);
    store32(A_IDS + i * 4, intern(s, e));
  }
  for (let j = 0; j < m2; j++) {
    const s = load32(newPtr + (prefix + j) * 12);
    const e = load32(newPtr + (prefix + j) * 12 + 4);
    store32(B_IDS + j * 4, intern(s, e));
  }
  // Anchor runs (same as solve.js anchorRuns, ANCHOR_MIN_RUN = 4).
  memory.fill(COUNT_A, 0, nIds * 4);
  memory.fill(COUNT_B, 0, nIds * 4);
  for (let i = 0; i < n2; i++) {
    const id = load32(A_IDS + i * 4);
    store32(COUNT_A + id * 4, load32(COUNT_A + id * 4) + 1);
  }
  for (let j = 0; j < m2; j++) {
    const id = load32(B_IDS + j * 4);
    store32(COUNT_B + id * 4, load32(COUNT_B + id * 4) + 1);
  }
  memory.fill(POS_B, 0xFF, nIds * 4);
  for (let j = 0; j < m2; j++) {
    const id = load32(B_IDS + j * 4);
    if (load32(COUNT_B + id * 4) == 1) store32(POS_B + id * 4, j);
  }
  let P = 0;
  for (let i = 0; i < n2; i++) {
    const id = load32(A_IDS + i * 4);
    if (load32(COUNT_A + id * 4) == 1) {
      const j = load32(POS_B + id * 4);
      if (j >= 0) { store32(LIS_PI + P * 4, i); store32(LIS_PJ + P * 4, j); P++; }
    }
  }
  // LIS on pj (pi already increasing).
  let tailLen = 0;
  for (let i = 0; i < P; i++) {
    const j = load32(LIS_PJ + i * 4);
    let lo = 0, hi = tailLen;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (load32(LIS_TAILS + mid * 4) < j) lo = mid + 1; else hi = mid;
    }
    store32(LIS_TAILS + lo * 4, j);
    store32(LIS_TAILIDX + lo * 4, i);
    store32(LIS_PREV + i * 4, lo > 0 ? load32(LIS_TAILIDX + (lo - 1) * 4) : -1);
    if (lo == tailLen) tailLen++;
  }
  // Reconstruct the LIS into anchor runs (i, j, len), keeping len >= ANCHOR_MIN_RUN.
  let nAnch = 0;
  if (P > 0) {
    let cur = load32(LIS_TAILIDX + (tailLen - 1) * 4);
    let sp = 0;
    while (cur != -1) {
      store32(ANCH_I + sp * 4, load32(LIS_PI + cur * 4));
      store32(ANCH_J + sp * 4, load32(LIS_PJ + cur * 4));
      sp++;
      cur = load32(LIS_PREV + cur * 4);
    }
    let ri = -1, rj = -1, rlen = 0;
    for (let s = sp - 1; s >= 0; s--) {
      const i = load32(ANCH_I + s * 4);
      const j = load32(ANCH_J + s * 4);
      if (ri != -1 && ri + rlen == i && rj + rlen == j) { rlen++; }
      else {
        if (ri != -1 && rlen >= ANCHOR_MIN_RUN) {
          store32(ANCH_I + nAnch * 4, ri);
          store32(ANCH_J + nAnch * 4, rj);
          store32(ANCH_LEN + nAnch * 4, rlen);
          nAnch++;
        }
        ri = i; rj = j; rlen = 1;
      }
    }
    if (ri != -1 && rlen >= ANCHOR_MIN_RUN) {
      store32(ANCH_I + nAnch * 4, ri);
      store32(ANCH_J + nAnch * 4, rj);
      store32(ANCH_LEN + nAnch * 4, rlen);
      nAnch++;
    }
  }
  // Assemble runs: exact greedy per gap, KEEP per anchor.
  let rc = 0;
  let ai = 0, aj = 0;
  for (let a = 0; a < nAnch; a++) {
    const anI = load32(ANCH_I + a * 4);
    const anJ = load32(ANCH_J + a * 4);
    const anL = load32(ANCH_LEN + a * 4);
    const got = editRuns(ai, anI, aj, anJ, rc);
    if (got < 0) return -1;
    rc += got;
    if (rc > 0 && load32(RUN_KIND + (rc - 1) * 4) == KEEP) {
      store32(RUN_COUNT + (rc - 1) * 4, load32(RUN_COUNT + (rc - 1) * 4) + anL);
    } else {
      store32(RUN_KIND + rc * 4, KEEP);
      store32(RUN_COUNT + rc * 4, anL);
      rc++;
    }
    ai = anI + anL;
    aj = anJ + anL;
  }
  {
    const got = editRuns(ai, n2, aj, m2, rc);
    if (got < 0) return -1;
    rc += got;
  }
  // The full run list: [KEEP prefix] + runs + [KEEP suffix].
  // Build it into a second area (RUN2) so the patch builder can walk it.
  const RUN2_KIND: i32 = REV_KIND;
  const RUN2_COUNT: i32 = REV_COUNT;
  let rc2 = 0;
  if (prefix > 0) {
    store32(RUN2_KIND + rc2 * 4, KEEP);
    store32(RUN2_COUNT + rc2 * 4, prefix);
    rc2++;
  }
  for (let i = 0; i < rc; i++) {
    const kind = load32(RUN_KIND + i * 4);
    const count = load32(RUN_COUNT + i * 4);
    if (rc2 > 0 && load32(RUN2_KIND + (rc2 - 1) * 4) == kind) {
      store32(RUN2_COUNT + (rc2 - 1) * 4, load32(RUN2_COUNT + (rc2 - 1) * 4) + count);
    } else {
      store32(RUN2_KIND + rc2 * 4, kind);
      store32(RUN2_COUNT + rc2 * 4, count);
      rc2++;
    }
  }
  if (suffix > 0) {
    if (rc2 > 0 && load32(RUN2_KIND + (rc2 - 1) * 4) == KEEP) {
      store32(RUN2_COUNT + (rc2 - 1) * 4, load32(RUN2_COUNT + (rc2 - 1) * 4) + suffix);
    } else {
      store32(RUN2_KIND + rc2 * 4, KEEP);
      store32(RUN2_COUNT + rc2 * 4, suffix);
      rc2++;
    }
  }
  // The change runs (same as solve.js).
  let o = 0, p = 0;
  let deleted = 0, inserted = 0;
  let nCh = 0;
  for (let i = 0; i < rc2; i++) {
    const kind = load32(RUN2_KIND + i * 4);
    const count = load32(RUN2_COUNT + i * 4);
    if (kind == KEEP) { o += count; p += count; continue; }
    if (nCh == 0 || load32(CH_O + (nCh - 1) * 4) + load32(CH_D + (nCh - 1) * 4) != o ||
        load32(CH_P + (nCh - 1) * 4) + load32(CH_I + (nCh - 1) * 4) != p) {
      store32(CH_O + nCh * 4, o);
      store32(CH_P + nCh * 4, p);
      store32(CH_D + nCh * 4, 0);
      store32(CH_I + nCh * 4, 0);
      nCh++;
    }
    const cc = nCh - 1;
    if (kind == DELETE) {
      store32(CH_D + cc * 4, load32(CH_D + cc * 4) + count);
      o += count;
      deleted += count;
    } else {
      store32(CH_I + cc * 4, load32(CH_I + cc * 4) + count);
      p += count;
      inserted += count;
    }
  }
  // The hunks: change runs at most 2*CONTEXT kept lines apart share one.
  // Group changes into hunks; store hunk = (firstChange, lastChange) indices.
  const H_FIRST: i32 = LIS_PI;
  const H_LAST: i32 = LIS_PJ;
  let nH = 0;
  for (let ci = 0; ci < nCh; ci++) {
    if (nH > 0) {
      const prev = load32(H_LAST + (nH - 1) * 4);
      const gap = load32(CH_O + ci * 4) - (load32(CH_O + prev * 4) + load32(CH_D + prev * 4));
      if (gap <= 2 * CONTEXT) {
        store32(H_LAST + (nH - 1) * 4, ci);
        continue;
      }
    }
    store32(H_FIRST + nH * 4, ci);
    store32(H_LAST + nH * 4, ci);
    nH++;
  }
  // Write the patch (JSON-escaped) to outPtr.
  let out = outPtr;
  // Header: makefun-diff/1 old=N new=M hunks=H deleted=D inserted=I\n
  // "makefun-diff/1 old="
  out = w8(out, 109); out = w8(out, 97); out = w8(out, 107); out = w8(out, 101);
  out = w8(out, 102); out = w8(out, 117); out = w8(out, 110); out = w8(out, 45);
  out = w8(out, 100); out = w8(out, 105); out = w8(out, 102); out = w8(out, 102);
  out = w8(out, 47); out = w8(out, 49); out = w8(out, 32); out = w8(out, 111);
  out = w8(out, 108); out = w8(out, 100); out = w8(out, 61);
  out = writeInt(out, n);
  // " new="
  out = w8(out, 32); out = w8(out, 110); out = w8(out, 101); out = w8(out, 119); out = w8(out, 61);
  out = writeInt(out, m);
  // " hunks="
  out = w8(out, 32); out = w8(out, 104); out = w8(out, 117); out = w8(out, 110);
  out = w8(out, 107); out = w8(out, 115); out = w8(out, 61);
  out = writeInt(out, nH);
  // " deleted="
  out = w8(out, 32); out = w8(out, 100); out = w8(out, 101); out = w8(out, 108);
  out = w8(out, 101); out = w8(out, 116); out = w8(out, 101); out = w8(out, 100); out = w8(out, 61);
  out = writeInt(out, deleted);
  // " inserted="
  out = w8(out, 32); out = w8(out, 105); out = w8(out, 110); out = w8(out, 115);
  out = w8(out, 101); out = w8(out, 114); out = w8(out, 116); out = w8(out, 101);
  out = w8(out, 100); out = w8(out, 61);
  out = writeInt(out, inserted);
  store<u8>(out, 92); store<u8>(out + 1, 110); // \n
  out += 2;
  // Hunks.
  for (let h = 0; h < nH; h++) {
    const first = load32(H_FIRST + h * 4);
    const last = load32(H_LAST + h * 4);
    const fo = load32(CH_O + first * 4);
    const fp = load32(CH_P + first * 4);
    const lo = load32(CH_O + last * 4);
    const lp = load32(CH_P + last * 4);
    const ld = load32(CH_D + last * 4);
    const li = load32(CH_I + last * 4);
    let oldStart = fo - CONTEXT;
    if (oldStart < 0) oldStart = 0;
    const newStart = fp - (fo - oldStart);
    let after = CONTEXT;
    const remOld = n - (lo + ld);
    if (after > remOld) after = remOld;
    const oldEnd = lo + ld + after;
    const newEnd = lp + li + after;
    // Hunk header: @ oldStart+1 oldEnd-oldStart newStart+1 newEnd-newStart\n
    store<u8>(out, 64); store<u8>(out + 1, 32); // '@ '
    out += 2;
    out = writeInt(out, oldStart + 1);
    store<u8>(out, 32); out++;
    out = writeInt(out, oldEnd - oldStart);
    store<u8>(out, 32); out++;
    out = writeInt(out, newStart + 1);
    store<u8>(out, 32); out++;
    out = writeInt(out, newEnd - newStart);
    store<u8>(out, 92); store<u8>(out + 1, 110); // \n
    out += 2;
    // Lines: kept lines before each change, then deletions, then insertions,
    // then kept lines to oldEnd.
    let at = oldStart;
    for (let ci = first; ci <= last; ci++) {
      const co = load32(CH_O + ci * 4);
      const cp = load32(CH_P + ci * 4);
      const cd = load32(CH_D + ci * 4);
      const ci2 = load32(CH_I + ci * 4);
      while (at < co) { out = writeLine(out, 61, oldPtr, at); at++; }
      for (let i = 0; i < cd; i++) out = writeLine(out, 45, oldPtr, co + i);
      for (let i = 0; i < ci2; i++) out = writeLine(out, 43, newPtr, cp + i);
      at = co + cd;
    }
    while (at < oldEnd) { out = writeLine(out, 61, oldPtr, at); at++; }
  }
  return out - outPtr;
}

/** Back-compat wrapper: the patch for one case, written to OUT_BASE. */
export function diffCase(oldPtr: i32, oldCount: i32, newPtr: i32, newCount: i32): i32 {
  return diffCaseInto(oldPtr, oldCount, newPtr, newCount, OUT_BASE);
}

// ---------------------------------------------------------------------------
// All-in-WASM scan: find the old/new markers, split the strings into lines,
// diff every case, and assemble answers.json in the ANSWERS region.
// The scan works on the JSON-escaped bytes exactly as the JS driver did:
// a line ends at a real newline (the 2-byte escape \n whose backslash run
// is odd); a closing quote is one whose backslash run is even.
// ---------------------------------------------------------------------------

// Markers '"old":"' and '"new":"' (7 bytes each), as u64 little-endian.
const MARKER_OLD: u64 = 0x223a22646c6f22;
const MARKER_NEW: u64 = 0x223a2277656e22;
const MARKER_MASK: u64 = 0x00ffffffffffffff;

/** Find a marker at or after `pos` (before `end`); return the position just
 * past the marker, or -1. SIMD: 16 bytes at a time, find '"' candidates with
 * i8x16.eq + bitmask, verify each with the u64 marker compare. The 8-byte
 * and 16-byte loads are safe: the input lives in the first 16 MiB of a
 * 64 MiB memory, so p+16 never leaves the memory. */
function findMarker(pos: i32, end: i32, isOld: bool): i32 {
  const needle = isOld ? MARKER_OLD : MARKER_NEW;
  const quote = i8x16.splat(0x22);
  let p = pos;
  const last = end - 7;
  const chunkEnd = end - 16;
  while (p <= chunkEnd) {
    let m = i8x16.bitmask(i8x16.eq(v128.load(p), quote));
    while (m != 0) {
      const q = p + ctz(m);
      if (q > last) break;
      if ((load<u64>(q) & MARKER_MASK) == needle) return q + 7;
      m &= m - 1;
    }
    p += 16;
  }
  while (p <= last) {
    if (load<u8>(p) == 0x22 && (load<u64>(p) & MARKER_MASK) == needle) return p + 7;
    p++;
  }
  return -1;
}

// Results of the last scanString call.
let scanAfter: i32 = 0; // position just past the closing quote
let scanLen: i32 = 0;   // the string's byte length (closing quote - start)

/** Scan one JSON string starting at `start` (just past its opening quote):
 * find its closing quote (escape-aware) and split it into lines, writing
 * (start, end, hasNL) triples to linesPtr. Returns the line count, or -1
 * when the string is unterminated or has more than MAX_LINES lines. */
/** SIMD scan, backslash-first: 16 bytes at a time, find backslashes and
 * quotes with i8x16.eq + bitmask. A backslash starts an escape; the next
 * byte decides it (n = real newline, \\ or " = consumed pair, anything
 * else = another escape whose following bytes are never candidates).
 * This processes ~266k backslash candidates instead of ~435k 'n'
 * candidates, and needs no walk-back: escapes are consumed left to right,
 * so `\\\\` correctly pairs and the following 'n' is literal. A quote
 * that was not consumed by an escape is the closing quote.
 * `consumedUntil` tracks how far escapes reach past a chunk end, so the
 * next chunk never re-processes a consumed byte. The scalar tail uses the
 * original bsRun logic, seeded by walking back from the tail start (the
 * true run length, derived from the bytes, so it agrees with the chunk
 * loop at the boundary). */
function scanString(start: i32, end: i32, linesPtr: i32): i32 {
  let count = 0;
  let lineStart = start;
  let p = start;
  let consumedUntil = start;
  const bsSplat = i8x16.splat(0x5C);
  const qSplat = i8x16.splat(0x22);
  const chunkEnd = end - 16;
  while (p <= chunkEnd) {
    const v = v128.load(p);
    const bs = i8x16.bitmask(i8x16.eq(v, bsSplat));
    const qq = i8x16.bitmask(i8x16.eq(v, qSplat));
    let cand = bs | qq;
    while (cand != 0) {
      const b = ctz(cand);
      const pos = p + b;
      if (((bs >> b) & 1) != 0) {
        // Backslash at pos: the next byte decides the escape.
        if (pos + 1 < end) {
          const nx = load<u8>(pos + 1);
          if (nx == 0x6E) {
            // \n: a real newline, the line ends after the 'n'.
            if (count >= MAX_LINES) return -1;
            store<i32>(linesPtr + count * 12, lineStart);
            store<i32>(linesPtr + count * 12 + 4, pos + 2);
            store<i32>(linesPtr + count * 12 + 8, 1);
            count++;
            lineStart = pos + 2;
            if (pos + 2 > consumedUntil) consumedUntil = pos + 2;
          } else if (nx == 0x5C || nx == 0x22) {
            // \\ or \": the next byte is a candidate too; consume it.
            if (b + 1 < 16) cand &= ~(1 << (b + 1));
            if (pos + 2 > consumedUntil) consumedUntil = pos + 2;
          }
          // Any other escape (\r, \t, \u, ...): its following bytes are
          // never backslash/quote candidates, so nothing to skip.
        }
      } else {
        // A quote not consumed by an escape: the closing quote.
        if (lineStart < pos) {
          if (count >= MAX_LINES) return -1;
          store<i32>(linesPtr + count * 12, lineStart);
          store<i32>(linesPtr + count * 12 + 4, pos);
          store<i32>(linesPtr + count * 12 + 8, 0);
          count++;
        }
        scanAfter = pos + 1;
        scanLen = pos - start;
        return count;
      }
      cand &= cand - 1;
    }
    const nextP = p + 16;
    p = nextP > consumedUntil ? nextP : consumedUntil;
  }
  // Scalar tail (<16 bytes left), bsRun seeded from the run at the tail start.
  let bsRun = 0;
  {
    let j = p - 1;
    while (j >= start && load<u8>(j) == 0x5C) { bsRun++; j--; }
  }
  while (p < end) {
    const b = load<u8>(p);
    if (b == 0x5c) { bsRun++; p++; continue; }
    if (b == 0x22 && (bsRun & 1) == 0) {
      if (lineStart < p) {
        if (count >= MAX_LINES) return -1;
        store<i32>(linesPtr + count * 12, lineStart);
        store<i32>(linesPtr + count * 12 + 4, p);
        store<i32>(linesPtr + count * 12 + 8, 0);
        count++;
      }
      scanAfter = p + 1;
      scanLen = p - start;
      return count;
    }
    if (b == 0x6e && (bsRun & 1) == 1) {
      if (count >= MAX_LINES) return -1;
      store<i32>(linesPtr + count * 12, lineStart);
      store<i32>(linesPtr + count * 12 + 4, p + 1);
      store<i32>(linesPtr + count * 12 + 8, 1);
      count++;
      lineStart = p + 1;
    }
    bsRun = 0;
    p++;
  }
  return -1;
}

/**
 * Run the whole set: scan cases.json at [inputPtr, inputPtr+inputLen),
 * diff every case, and assemble answers.json at ANSWERS_BASE.
 * Returns the answers.json byte length, or -1 when the set needs the JS
 * fallback (a case too big for the V buffer, too many lines, a patch bound
 * over the answers region, or a malformed string). Deterministic: fixed
 * counts, no clock, no randomness.
 */
export function runAll(inputPtr: i32, inputLen: i32): i32 {
  const end = inputPtr + inputLen;
  let pos = inputPtr;
  let out = ANSWERS_BASE;
  out = w8(out, 91); // '['
  let first = true;
  let nCases = 0;
  while (true) {
    const mOld = findMarker(pos, end, true);
    if (mOld < 0) break;
    const oc = scanString(mOld, end, OLD_LINES);
    if (oc < 0) return -1;
    const oldLen = scanLen;
    const mNew = findMarker(scanAfter, end, false);
    if (mNew < 0) return -1;
    const nc = scanString(mNew, end, NEW_LINES);
    if (nc < 0) return -1;
    const newLen = scanLen;
    // Patch bound: every old/new line's bytes appear at most once in the
    // patch, plus one op char and up to 5 no-newline bytes per line, plus
    // hunk headers (<= 27 bytes each, at most oc+nc+1 hunks) and the header
    // line. Checked BEFORE writing, so the answers region can never
    // overflow; a bound failure falls back to the JS driver instead.
    const bound = oldLen + newLen + 40 * (oc + nc) + 128;
    if (out + bound + 3 > ANSWERS_END) return -1;
    if (!first) out = w8(out, 44); // ','
    first = false;
    out = w8(out, 34); // '"'
    const plen = diffCaseInto(OLD_LINES, oc, NEW_LINES, nc, out);
    if (plen < 0) return -1;
    out += plen;
    out = w8(out, 34); // '"'
    nCases++;
    pos = scanAfter;
  }
  if (nCases == 0) return -1;
  out = w8(out, 93); // ']'
  return out - ANSWERS_BASE;
}
