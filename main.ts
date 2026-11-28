// diff-speed entry driver (all-in-WASM, v3).
//
// The whole job runs in the WASM module: cases.json is read straight into
// the module's linear memory, one `runAll` export scans every case, diffs
// it, and assembles answers.json in WASM memory. The JS only reads the
// file in, calls runAll once, and writes the result out. When the WASM
// cannot take the set (a gap too big for its V buffer, a patch bound over
// the answers region, or any load failure), the entry falls back to the
// plain JS driver (JSON.parse + solve.js) in fallback.js, which is only
// imported on that path.

import { openSync, readSync, fstatSync, closeSync, writeFileSync, readFileSync } from 'node:fs';
import { setFlagsFromString } from 'node:v8';

// V8's incremental marking off, set before anything else runs.
setFlagsFromString('--no-incremental-marking');

const INPUT_DIR = process.env.MAKEFUN_INPUT_DIR ?? '/input';
const OUTPUT_DIR = process.env.MAKEFUN_OUTPUT_DIR ?? '/output';
const INPUT_MAX = 16_777_216;

async function main(): Promise<void> {
  let instance: WebAssembly.Instance;
  try {
    const wasmBuf = readFileSync(new URL('./diff.wasm', import.meta.url));
    ({ instance } = await WebAssembly.instantiate(wasmBuf, {
      env: { abort(): void { throw new Error('diff-speed: wasm abort'); } },
    }));
  } catch {
    const mod = await import(new URL('./fallback.js', import.meta.url).href) as { fallback: (a: string, b: string) => Promise<void> };
    await mod.fallback(INPUT_DIR, OUTPUT_DIR);
    return;
  }
  const memory = instance.exports.memory as WebAssembly.Memory;
  const runAll = instance.exports.runAll as (ptr: number, len: number) => number;
  // ANSWERS_BASE is an exported const, so it arrives as a WebAssembly.Global.
  const answersBase = (instance.exports.ANSWERS_BASE as WebAssembly.Global).value as number;

  const fd = openSync(INPUT_DIR + '/cases.json', 'r');
  const size = fstatSync(fd).size;
  if (size > INPUT_MAX) {
    closeSync(fd);
    const mod = await import(new URL('./fallback.js', import.meta.url).href) as { fallback: (a: string, b: string) => Promise<void> };
    await mod.fallback(INPUT_DIR, OUTPUT_DIR);
    return;
  }
  const view = new Uint8Array(memory.buffer, 0, size);
  let read = 0;
  while (read < size) {
    const n = readSync(fd, view, read, size - read, read);
    if (n === 0) break;
    read += n;
  }
  closeSync(fd);
  if (read !== size) throw new Error('diff-speed: short read of cases.json');

  const outLen = runAll(0, size);
  if (outLen < 0) {
    const mod = await import(new URL('./fallback.js', import.meta.url).href) as { fallback: (a: string, b: string) => Promise<void> };
    await mod.fallback(INPUT_DIR, OUTPUT_DIR);
    return;
  }
  writeFileSync(OUTPUT_DIR + '/answers.json', Buffer.from(memory.buffer, answersBase, outLen));
}

await main();
