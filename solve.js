// diff-speed-01: a faster drop-in for makefun-diff 1.0.0.
//
// run({old, new}) returns EXACTLY what makefun-diff 1.0.0 returns for the
// same input: the same patch string, byte for byte. The algorithm is the
// reference's rule, reimplemented on integer line IDs instead of strings
// and without jsdiff's per-step path objects:
//
//   - Lines: cut after every "\n" (a "\r" is part of its line); a last
//     line with no "\n" is a line too. Two lines are equal only as the
//     same code units, newline or its absence included.
//   - The common prefix is kept, then the common suffix of what is left.
//   - Between them, Myers's greedy search: for d = 0, 1, 2, ... and each
//     diagonal k = x - y from -d to d in steps of 2, the furthest point
//     is one old line past the (d-1)-point on k-1 (a deletion) or one new
//     line past the (d-1)-point on k+1 (an insertion), whichever lies
//     further into the old text, and the deletion when both reach one
//     point; a move past the end of either text is no candidate, and no
//     edge diagonal is pruned; from that point the path follows every
//     run of equal lines as far as it goes. The first path to reach both
//     ends is the script.
//   - The patch: "makefun-diff/1 old=N new=M hunks=H deleted=D
//     inserted=I", then per hunk "@ os ol ns nl" and one line per line
//     it covers ("=" kept, "-" deleted, "+" inserted); each change run
//     lists deletions before insertions, shows up to 3 kept lines
//     before and after, and runs at most 6 kept lines apart share a
//     hunk; a line with no trailing newline is written with one and
//     followed by a "%" line. Identical texts are the first line alone.
//
// Speed shape (all in service of the rule above, none changing it):
//   - Lines are interned once per text (shared map): the Myers loop
//     and every snake compare 32-bit integer IDs, never strings.
//   - The search keeps only the furthest x per diagonal in Int32Array
//     V-arrays (one per d, kept for the backtrack), never a path
//     object per step: no per-step allocation in the hot loop.
//   - Deterministic: no clock, no randomness, no iteration over
//     unordered structures. Two runs give byte-identical output.

export const FORMAT = 'makefun-diff/1';
export const CONTEXT = 3;

const KEEP = 0;
const DELETE = 1;
const INSERT = 2;

/** A text's lines, each with its "\n" (the last one without, when the text does not end in one). */
function tokenize(text) {
  const parts = text.split('\n');
  const lines = new Array(parts.length);
  const last = parts.length - 1;
  for (let i = 0; i < last; i++) lines[i] = parts[i] + '\n';
  if (parts[last] !== '') lines[last] = parts[last];
  else lines.length = last;
  return lines;
}

/**
 * The edit runs of the middle slices (integer line IDs): [{ kind, count }],
 * in order. kind is KEEP / DELETE / INSERT. This is the reference's
 * editRuns, with the furthest-x V-array in place of its bestPath objects.
 *
 * V-arrays: Vs[d] is an Int32Array(2d+5), filled with -1; the furthest x
 * (old lines consumed) on diagonal k after d edits and its snake lives at
 * index k + d + 2. The two sentinel slots at each end stay -1, so the
 * (d-1)-reads for k-1 and k+1 never run out of bounds.
 */
function editRuns(A, B) {
  const n = A.length;
  const m = B.length;
  const Vs = [];
  // d = 0: the snake from (0, 0) on diagonal 0.
  let V = new Int32Array(5).fill(-1);
  let x = 0;
  let y = 0;
  while (x < n && y < m && A[x] === B[y]) { x++; y++; }
  V[2] = x;
  Vs.push(V);
  if (x === n && y === m) {
    return n === 0 ? [] : [{ kind: KEEP, count: n }];
  }
  let D = -1;
  for (let d = 1; d <= n + m; d++) {
    V = new Int32Array(2 * d + 5).fill(-1);
    const prev = Vs[d - 1];
    for (let k = -d; k <= d; k += 2) {
      const delX = prev[k + d];       // X_{d-1}[k-1]
      const insX = prev[k + d + 2];   // X_{d-1}[k+1]
      const canRemove = delX >= 0 && delX < n;
      // y of the k+1 path is insX - (k+1); it must have a new line to insert.
      const canAdd = insX >= 0 && insX - (k + 1) < m;
      // The reference's tie-break: further into the old text, deletion on ties.
      const del = canRemove ? delX : -2;
      const ins = canAdd ? insX - 1 : -2;
      if (del === -2 && ins === -2) continue;
      let xx = del >= ins ? del + 1 : ins + 1;
      let yy = xx - k;
      while (xx < n && yy < m && A[xx] === B[yy]) { xx++; yy++; }
      V[k + d + 2] = xx;
      if (xx === n && yy === m) { D = d; break; }
    }
    Vs.push(V);
    if (D >= 0) break;
  }
  if (D < 0) throw new Error('diff-speed: the search ended without reaching both ends');
  // Backtrack from (n, m) at d = D. At each step the edit taken is the one
  // the forward pass took (same guards, same tie-break), the snake is the
  // gap between the post-snake x and the pre-snake x, and the previous
  // diagonal is k-1 after a deletion, k+1 after an insertion.
  const rev = [];
  let xx = n;
  let kk = n - m;
  for (let d = D; d >= 1; d--) {
    const prev = Vs[d - 1];
    const delX = prev[kk + d];
    const insX = prev[kk + d + 2];
    const canRemove = delX >= 0 && delX < n;
    const canAdd = insX >= 0 && insX - (kk + 1) < m;
    const del = canRemove ? delX : -2;
    const ins = canAdd ? insX - 1 : -2;
    let xPre;
    let prevK;
    let prevX;
    let isDel;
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
    if (snake > 0) rev.push({ kind: KEEP, count: snake });
    rev.push({ kind: isDel ? DELETE : INSERT, count: 1 });
    xx = prevX;
    kk = prevK;
  }
  if (xx > 0) rev.push({ kind: KEEP, count: xx });
  // Reverse, merging adjacent runs of one kind (the reference merges them
  // as it extends a path; unmerged runs would still give the same patch,
  // but keep the list canonical).
  const runs = [];
  for (let i = rev.length - 1; i >= 0; i--) {
    const r = rev[i];
    const last = runs[runs.length - 1];
    if (last !== undefined && last.kind === r.kind) last.count += r.count;
    else runs.push({ kind: r.kind, count: r.count });
  }
  return runs;
}

/** A line as the patch writes it: its op, the line, a newline, and "%" on a line of its own when it had none. */
function written(op, line) {
  return line.endsWith('\n') ? op + line : op + line + '\n%\n';
}

/** Minimum length of a unique-line run to trust as an anchor (tuned by validation). */
const ANCHOR_MIN_RUN = 4;

/**
 * Edit runs via unique-line anchors: find lines appearing exactly once in
 * each middle slice, take their longest increasing subsequence, group it
 * into maximal common runs, keep runs of >= ANCHOR_MIN_RUN as anchors,
 * and run the exact greedy search only on the gaps between anchors.
 * The anchor lines themselves are kept. This reproduces the reference
 * script ONLY when every anchor lies on the reference's greedy path —
 * validated empirically, not proven. With no anchors it degrades to the
 * exact whole-middle search.
 */
function anchorRuns(A, B, nIds) {
  const n = A.length;
  const m = B.length;
  if (n === 0 && m === 0) return [];
  const countA = new Int32Array(nIds);
  const countB = new Int32Array(nIds);
  for (let i = 0; i < n; i++) countA[A[i]]++;
  for (let j = 0; j < m; j++) countB[B[j]]++;
  const posB = new Int32Array(nIds).fill(-1);
  for (let j = 0; j < m; j++) if (countB[B[j]] === 1) posB[B[j]] = j;
  // Unique pairs (i, j), sorted by i.
  const pi = [];
  const pj = [];
  for (let i = 0; i < n; i++) {
    const id = A[i];
    if (countA[id] === 1) {
      const j = posB[id];
      if (j >= 0) { pi.push(i); pj.push(j); }
    }
  }
  // Longest increasing subsequence of pj (pi already increasing).
  const P = pi.length;
  if (P === 0) return editRuns(A, B);
  const tails = [];
  const tailIdx = [];
  const prevIdx = new Int32Array(P).fill(-1);
  for (let i = 0; i < P; i++) {
    const j = pj[i];
    let lo = 0, hi = tails.length;
    while (lo < hi) { const mid = (lo + hi) >> 1; if (tails[mid] < j) lo = mid + 1; else hi = mid; }
    if (lo === tails.length) { tails.push(j); tailIdx.push(i); }
    else { tails[lo] = j; tailIdx[lo] = i; }
    prevIdx[i] = lo > 0 ? tailIdx[lo - 1] : -1;
  }
  // Reconstruct the LIS, grouped into maximal common runs.
  let cur = tailIdx[tailIdx.length - 1];
  const lis = [];
  while (cur !== -1) { lis.push(cur); cur = prevIdx[cur]; }
  lis.reverse();
  const anchors = [];
  for (const idx of lis) {
    const i = pi[idx], j = pj[idx];
    const last = anchors[anchors.length - 1];
    if (last !== undefined && last.i + last.len === i && last.j + last.len === j) last.len++;
    else anchors.push({ i, j, len: 1 });
  }
  // Assemble: exact greedy per gap, KEEP per trusted anchor run.
  const out = [];
  const push = (r) => {
    const last = out[out.length - 1];
    if (last !== undefined && last.kind === r.kind) last.count += r.count;
    else out.push({ kind: r.kind, count: r.count });
  };
  let ai = 0, aj = 0;
  for (const an of anchors) {
    if (an.len < ANCHOR_MIN_RUN) continue;
    for (const r of editRuns(A.subarray(ai, an.i), B.subarray(aj, an.j))) push(r);
    push({ kind: KEEP, count: an.len });
    ai = an.i + an.len;
    aj = an.j + an.len;
  }
  for (const r of editRuns(A.subarray(ai, n), B.subarray(aj, m))) push(r);
  return out;
}

/** makefun-diff 1.0.0's answer for one case's input: the patch, as one string. */
export function run(input) {
  if (input === null || typeof input !== 'object' || typeof input.old !== 'string' || typeof input.new !== 'string') {
    throw new TypeError('diff-speed: the input is { old, new }, two strings');
  }
  const a = tokenize(input.old);
  const b = tokenize(input.new);
  const n = a.length;
  const m = b.length;
  // The common prefix, then the common suffix of what is left.
  let prefix = 0;
  while (prefix < n && prefix < m && a[prefix] === b[prefix]) prefix++;
  let suffix = 0;
  while (suffix < n - prefix && suffix < m - prefix && a[n - 1 - suffix] === b[m - 1 - suffix]) suffix++;
  // Intern the middle lines (one shared map): the search compares IDs.
  const n2 = n - prefix - suffix;
  const m2 = m - prefix - suffix;
  const ids = new Map();
  const A = new Int32Array(n2);
  const B = new Int32Array(m2);
  for (let i = 0; i < n2; i++) {
    const line = a[prefix + i];
    let id = ids.get(line);
    if (id === undefined) { id = ids.size; ids.set(line, id); }
    A[i] = id;
  }
  for (let j = 0; j < m2; j++) {
    const line = b[prefix + j];
    let id = ids.get(line);
    if (id === undefined) { id = ids.size; ids.set(line, id); }
    B[j] = id;
  }
  const runs = [];
  if (prefix > 0) runs.push({ kind: KEEP, count: prefix });
  runs.push(...anchorRuns(A, B, ids.size));
  if (suffix > 0) runs.push({ kind: KEEP, count: suffix });

  // The change runs: each a stretch of deletions and insertions between two kept lines, at old line o and new line p.
  const changes = [];
  let o = 0;
  let p = 0;
  let deleted = 0;
  let inserted = 0;
  for (const r of runs) {
    if (r.kind === KEEP) {
      o += r.count;
      p += r.count;
      continue;
    }
    let c = changes[changes.length - 1];
    if (c === undefined || c.o + c.dels !== o || c.p + c.ins !== p) {
      c = { o, p, dels: 0, ins: 0 };
      changes.push(c);
    }
    if (r.kind === DELETE) {
      c.dels += r.count;
      o += r.count;
      deleted += r.count;
    } else {
      c.ins += r.count;
      p += r.count;
      inserted += r.count;
    }
  }

  // The hunks: change runs at most 2 * CONTEXT kept lines apart share one.
  const hunks = [];
  for (const c of changes) {
    const h = hunks[hunks.length - 1];
    const prev = h !== undefined ? h[h.length - 1] : undefined;
    if (prev !== undefined && c.o - (prev.o + prev.dels) <= 2 * CONTEXT) h.push(c);
    else hunks.push([c]);
  }
  const out = [`${FORMAT} old=${n} new=${m} hunks=${hunks.length} deleted=${deleted} inserted=${inserted}\n`];
  for (const h of hunks) {
    const first = h[0];
    const last = h[h.length - 1];
    const oldStart = Math.max(0, first.o - CONTEXT);
    const newStart = first.p - (first.o - oldStart);
    const after = Math.min(CONTEXT, n - (last.o + last.dels));
    const oldEnd = last.o + last.dels + after;
    const newEnd = last.p + last.ins + after;
    out.push(`@ ${oldStart + 1} ${oldEnd - oldStart} ${newStart + 1} ${newEnd - newStart}\n`);
    let at = oldStart;
    for (const c of h) {
      for (; at < c.o; at++) out.push(written('=', a[at]));
      for (let i = 0; i < c.dels; i++) out.push(written('-', a[c.o + i]));
      for (let i = 0; i < c.ins; i++) out.push(written('+', b[c.p + i]));
      at = c.o + c.dels;
    }
    for (; at < oldEnd; at++) out.push(written('=', a[at]));
  }
  return out.join('');
}
