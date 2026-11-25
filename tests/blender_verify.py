"""Rebuild a RigBridge file with the reference importer and compare Blender's evaluation to the app's.

blender --background --factory-startup --python tests/blender_verify.py -- blender/rigbridge_import.py samples/x.rigbridge.json tests/out/x.expected.json
"""
import json
import math
import runpy
import sys

import bpy

importer, data_path, expected_path = sys.argv[sys.argv.index("--") + 1:]
rb = runpy.run_path(importer)
obj = rb["build"](data_path)
exp = json.load(open(expected_path, encoding="utf-8"))
scene = bpy.context.scene


def mat_diff(bm, elements):
    # three.js elements are column-major
    return max(abs(bm[r][c] - elements[c * 4 + r]) for r in range(4) for c in range(4))


rest_err = max(mat_diff(obj.data.bones[n].matrix_local, m) for n, m in exp["rest"].items())
print("REST max matrix diff: %.2e" % rest_err)

worst = {"rest": rest_err}
ok = rest_err < 1e-4
for a in exp["actions"]:
    rb["use_action"](obj, a["name"])
    m_err = ch_err = 0.0
    where = None
    for fr in a["frames"]:
        f = fr["frame"]
        scene.frame_set(int(math.floor(f)), subframe=f - math.floor(f))
        for name, e in fr["bones"].items():
            pb = obj.pose.bones[name]
            d = mat_diff(pb.matrix, e["m"])
            c = max(max(abs(pb.rotation_euler[i] - e["rot"][i]) for i in range(3)),
                    max(abs(pb.location[i] - e["loc"][i]) for i in range(3)))
            if d > m_err:
                m_err, where = d, (f, name)
            ch_err = max(ch_err, c)
    print("ACTION %-10s pose matrix diff %.2e  channel diff %.2e  worst at %s" % (a["name"], m_err, ch_err, where))
    ok = ok and m_err < 1e-3 and ch_err < 1e-3
print("RESULT", "PASS" if ok else "FAIL")
