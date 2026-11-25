// Runs tests/blender_verify.py in a headless Blender for each sample. Set BLENDER to the blender executable.
import { spawnSync } from 'node:child_process';

const blender = process.env.BLENDER || 'blender';
let failed = false;
for (const kind of ['humanoid', 'viewmodel']) {
  const r = spawnSync(blender, [
    '--background', '--factory-startup', '--python', 'tests/blender_verify.py', '--',
    'blender/rigbridge_import.py', `samples/${kind}.rigbridge.json`, `tests/out/${kind}.expected.json`,
  ], { encoding: 'utf-8' });
  if (r.error) {
    console.error(`無法執行 Blender（${blender}）：${r.error.message}。請設定 BLENDER 環境變數。`);
    process.exit(2);
  }
  const lines = (r.stdout + r.stderr).split('\n').filter((l) => /^(REST|ACTION|RESULT)|Error|Traceback|File "/.test(l));
  console.log(`--- ${kind} ---\n${lines.join('\n')}`);
  if (!lines.some((l) => l.includes('RESULT PASS'))) failed = true;
}
process.exit(failed ? 1 : 0);
