// Plain JS driver for diff-speed, used only when the WASM path cannot
// take the set (load failure, a gap too big for the WASM V buffer, or a
// patch bound over the answers region). This is the v1 driver: JSON.parse
// the cases and answer each with the exact JS anchor solve.js. It is
// deliberately a separate .js file so it is never loaded (never even
// parsed) on the hot path.

import { readFileSync, writeFileSync } from 'node:fs';

export async function fallback(inputDir, outputDir) {
  const { run } = await import(new URL('./solve.js', import.meta.url).href);
  const cases = JSON.parse(readFileSync(inputDir + '/cases.json', 'utf8'));
  const answers = [];
  for (const c of cases) answers.push(run(c.input));
  writeFileSync(outputDir + '/answers.json', JSON.stringify(answers));
}
