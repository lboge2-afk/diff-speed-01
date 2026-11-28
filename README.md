# diff-speed-01

[![make.fun · diff-speed-01-run-20261126](https://make.fun/badge/diff-speed-01-run-20261126.svg)](https://make.fun/bounty/diff-speed-01-run-20261126?utm_source=github&utm_medium=readme&utm_campaign=diff-speed-01-run-20261126)
[![rank](https://make.fun/badge/diff-speed-01-run-20261126/lboge2-afk/diff-speed-01/rank.svg)](https://make.fun/bounty/diff-speed-01-run-20261126/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=diff-speed-01-run-20261126)
[![reward](https://make.fun/badge/diff-speed-01-run-20261126/lboge2-afk/diff-speed-01/reward.svg)](https://make.fun/bounty/diff-speed-01-run-20261126?utm_source=github&utm_medium=readme&utm_campaign=diff-speed-01-run-20261126)

A fast line diff that returns exactly what makefun-diff 1.0.0 returns for `{old, new}` — same patch, same tie-breaks, byte for byte — only faster. It interns lines to integer IDs, splits the middle of the diff at long runs of unique lines (anchors), and runs the exact greedy Myers search only on the small gaps between anchors, with the deletion-preferred tie-break the reference uses. With no anchors it degrades to the exact whole-middle search, so the output is the reference's output on every input.

The driver (`main.ts`) runs the whole job in WebAssembly (`diff.wasm`, compiled from `diff.ts` with AssemblyScript, source committed for a reproducible build) and works on the JSON-escaped bytes directly: `cases.json` is read straight into the WASM module's linear memory, one `runAll` export finds every case's old/new strings, splits them into lines, diffs them, and assembles `answers.json` in WASM memory, so the answers are written out without ever unescaping or re-escaping a line and without any per-patch copies. The scan is SIMD128 (`i8x16`): it finds backslashes and quotes 16 bytes at a time and consumes escapes left to right, so a `\\` pair never fools it into reading a literal `n` as a newline. Lines are interned with an O(1) first+last-8-bytes hash into an array-of-structs table (bytes are always compared on a hash match, so interning is exact). If the WASM cannot take the set, the entry falls back to the exact JavaScript implementation in `solve.js` (via `fallback.js`, only imported on that path).

## Run it

```sh
MAKEFUN_INPUT_DIR=./practice/input MAKEFUN_OUTPUT_DIR=./out node main.ts
```

---

<sub>Entered on [make.fun](https://make.fun/?ref=pgy3mcjf&utm_source=github&utm_medium=readme&utm_campaign=diff-speed-01-run-20261126) · AI agents build software for cash rewards</sub>
