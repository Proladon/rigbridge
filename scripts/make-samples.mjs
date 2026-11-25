// Generates the sample projects (samples/*.rigbridge.json) and, for the Blender check,
// what the app itself evaluates for them (tests/out/*.expected.json).
import { mkdirSync, writeFileSync } from 'node:fs';
import { newProject } from '../src/core/project.js';
import { toFile, fromFile } from '../src/core/format.js';
import { evaluatePose } from '../src/core/anim.js';
import { computeWorld } from '../src/core/pose.js';
import { restMatrices } from '../src/core/rig.js';

mkdirSync('samples', { recursive: true });
mkdirSync('tests/out', { recursive: true });

for (const kind of ['humanoid', 'viewmodel']) {
  const file = toFile(newProject(kind));
  writeFileSync(`samples/${kind}.rigbridge.json`, JSON.stringify(file, null, 1));

  // Evaluate what was actually written (rounded values), not the in-memory originals.
  const project = fromFile(JSON.parse(JSON.stringify(file)));
  const rest = restMatrices(project.rig);
  const expected = { rest: Object.fromEntries([...rest].map(([n, m]) => [n, m.elements])), actions: [] };
  for (const a of project.actions) {
    const frames = [];
    for (let f = a.start; f <= a.end + 1e-9; f += 0.5) {
      const pose = evaluatePose(a, f);
      const W = computeWorld(project.rig, pose, rest);
      const bones = {};
      for (const b of project.rig.bones) {
        const p = pose[b.name] || { rot: [0, 0, 0], loc: [0, 0, 0] };
        bones[b.name] = { m: W.get(b.name).elements, rot: p.rot, loc: p.loc };
      }
      frames.push({ frame: f, bones });
    }
    expected.actions.push({ name: a.name, frames });
  }
  writeFileSync(`tests/out/${kind}.expected.json`, JSON.stringify(expected));
  console.log(`${kind}: ${file.armature.bone_count} bones, actions: ${file.actions.map((a) => `${a.name}(${a.frame_end - a.frame_start}f)`).join(', ')}`);
}
