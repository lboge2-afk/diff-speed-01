// diff-speed entry driver (WASM path, JS fallback).
//
// The fast path works on the JSON-escaped bytes directly (direct-JSON):
// cases.json is read straight into the WASM module's linear memory, the
// old/new string ranges are found by scanning for their markers and their
// closing quotes (escape-aware), each is split into lines in escaped form,
// and diff.wasm (AssemblyScript) returns each patch as JSON-escaped bytes.
// answers.json is assembled from those escaped bytes without ever
// unescaping or re-escaping a line. When the WASM cannot take a case
// (a gap too big for its V buffer, or any trap), that case falls back to
// solve.js (the exact JS anchor implementation) on the unescaped strings.
// If the WASM module itself cannot load, the whole entry falls back to
// the plain JS driver (JSON.parse + solve.js per case).

import { readFileSync, writeFileSync, openSync, readSync, fstatSync, closeSync } from 'node:fs';
import { join } from 'node:path';
import { setFlagsFromString } from 'node:v8';

// V8's incremental marking off, set before solve.js is imported so all of its work runs under it.
setFlagsFromString('--no-incremental-marking');

const INPUT_DIR = process.env.MAKEFUN_INPUT_DIR ?? '/input';
const OUTPUT_DIR = process.env.MAKEFUN_OUTPUT_DIR ?? '/output';

const INPUT_BASE = 0;
const OUT_BASE = 33_554_432;
const OLD_LINES = 16_777_216;
const NEW_LINES = 17_825_792;
const INPUT_MAX = 16_777_216;

/** A JSON string value's content range, found by its marker. Returns [contentStart, contentEnd, afterQuote). */
function findString(b: Buffer, marker: string, from: number): [number, number, number] {
  const mp = b.indexOf(marker, from);
  if (mp === -1) throw new Error('diff-speed: cases.json has no ' + marker);
  const start = mp + marker.length;
  let pos = start;
  while (true) {
    const q = b.indexOf(0x22, pos);
    if (q === -1) throw new Error('diff-speed: unterminated string in cases.json');
    let k = 0;
    let p = q - 1;
    while (p >= start && b[p] === 0x5c) { k++; p--; }
    if (k % 2 === 0) return [start, q, q + 1];
    pos = q + 1;
  }
}

const MAX_LINES = (NEW_LINES - OLD_LINES) / 12; // 87381 triples fit between the two tables
/** Split an escaped string [s, e) into (start, end, hasNL) triples written
 * straight into a preallocated Int32Array view of wasm memory (no tuple
 * arrays, no DataView calls). Returns the line count, or -1 on overflow. */
function splitLinesInto(b: Buffer, s: number, e: number, view: Int32Array): number {
  let count = 0;
  let lineStart = s;
  let prev = -2;
  let runLen = 0;
  let pos = s;
  while (true) {
    const p = b.indexOf(0x5c, pos);
    if (p === -1 || p >= e) break;
    if (p === prev + 1) runLen++; else runLen = 1;
    prev = p;
    if (p + 1 < e && b[p + 1] === 0x6e && (runLen % 2 === 1)) {
      if (count >= MAX_LINES) return -1;
      const o = count * 3;
      view[o] = lineStart; view[o + 1] = p + 2; view[o + 2] = 1;
      count++;
      lineStart = p + 2;
    }
    pos = p + 1;
  }
  if (lineStart < e) {
    if (count >= MAX_LINES) return -1;
    const o = count * 3;
    view[o] = lineStart; view[o + 1] = e; view[o + 2] = 0;
    count++;
  }
  return count;
}

/** The plain JS driver (used when the WASM module cannot load at all). */
async function jsDriver(): Promise<void> {
  const { run } = (await import(new URL('./solve.js', import.meta.url).href)) as { run: (input: unknown) => unknown };
  const cases = JSON.parse(readFileSync(join(INPUT_DIR, 'cases.json'), 'utf8')) as { id: string; input: unknown }[];
  const answers: unknown[] = [];
  for (const c of cases) answers.push(run(c.input));
  writeFileSync(join(OUTPUT_DIR, 'answers.json'), JSON.stringify(answers));
}

async function main(): Promise<void> {
  let instance: WebAssembly.Instance;
  try {
    const wasmBuf = readFileSync(new URL('./diff.wasm', import.meta.url));
    instance = await WebAssembly.instantiate(await WebAssembly.compile(wasmBuf), {
      env: { abort(): void { throw new Error('diff-speed: wasm abort'); } },
    });
  } catch {
    await jsDriver();
    return;
  }
  const memory = instance.exports.memory as WebAssembly.Memory;
  const diffCase = instance.exports.diffCase as (oldPtr: number, oldCount: number, newPtr: number, newCount: number) => number;
  const memView = new DataView(memory.buffer);
  const oldView = new Int32Array(memory.buffer, OLD_LINES, MAX_LINES * 3);
  const newView = new Int32Array(memory.buffer, NEW_LINES, MAX_LINES * 3);

  // Read cases.json straight into wasm memory (zero copy).
  const inputPath = join(INPUT_DIR, 'cases.json');
  const fd = openSync(inputPath, 'r');
  const size = fstatSync(fd).size;
  if (size > INPUT_MAX) throw new Error('diff-speed: input too large for the wasm buffer');
  const inputView = new Uint8Array(memory.buffer, INPUT_BASE, size);
  let read = 0;
  while (read < size) {
    const n = readSync(fd, inputView, read, size - read, read);
    if (n === 0) break;
    read += n;
  }
  closeSync(fd);
  if (read !== size) throw new Error('diff-speed: short read of cases.json');
  const b = Buffer.from(memory.buffer, INPUT_BASE, size);

  // Lazily loaded JS fallback (only when a case needs it).
  let jsRun: ((input: unknown) => unknown) | null = null;
  async function jsPatch(oldS: number, oldE: number, newS: number, newE: number): Promise<Buffer> {
    if (jsRun === null) {
      const mod = (await import(new URL('./solve.js', import.meta.url).href)) as { run: (input: unknown) => unknown };
      jsRun = mod.run;
    }
    const oldText = JSON.parse(b.toString('utf8', oldS - 1, oldE + 1)) as string;
    const newText = JSON.parse(b.toString('utf8', newS - 1, newE + 1)) as string;
    const patch = jsRun({ old: oldText, new: newText }) as string;
    return Buffer.from(JSON.stringify(patch).slice(1, -1), 'latin1');
  }

  const patches: Buffer[] = [];
  let from = 0;
  while (true) {
    let oldRange: [number, number, number];
    let newRange: [number, number, number];
    try {
      oldRange = findString(b, '"old":"', from);
      newRange = findString(b, '"new":"', oldRange[2]);
    } catch {
      break;
    }
    from = newRange[2];
    const [os, oe] = oldRange;
    const [ns, ne] = newRange;
    const oc = splitLinesInto(b, os, oe, oldView);
    const nc = splitLinesInto(b, ns, ne, newView);
    let patch: Buffer | null = null;
    if (oc >= 0 && nc >= 0) {
      try {
        const outLen = diffCase(OLD_LINES, oc, NEW_LINES, nc);
        if (outLen >= 0) patch = Buffer.from(new Uint8Array(memory.buffer, OUT_BASE, outLen));
      } catch {
        patch = null;
      }
    }
    if (patch === null) patch = await jsPatch(os, oe, ns, ne);
    patches.push(patch);
    // Stop after the last case: the next '"old":"' search fails and breaks.
    // (The loop breaks on the findString throw above.)
  }
  if (patches.length === 0) throw new Error('diff-speed: no cases found in cases.json');

  // Assemble answers.json: ["<patch0>","<patch1>",...] from escaped bytes.
  const parts: Buffer[] = [Buffer.from('[', 'latin1')];
  for (let i = 0; i < patches.length; i++) {
    if (i > 0) parts.push(Buffer.from(',', 'latin1'));
    parts.push(Buffer.from('"', 'latin1'));
    parts.push(patches[i]);
    parts.push(Buffer.from('"', 'latin1'));
  }
  parts.push(Buffer.from(']', 'latin1'));
  writeFileSync(join(OUTPUT_DIR, 'answers.json'), Buffer.concat(parts));
}

await main();
