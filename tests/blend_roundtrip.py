"""Rebuild a RigBridge file with the reference importer and report its preview camera, for scripts/verify-blend.mjs.

blender --background --factory-startup --python tests/blend_roundtrip.py -- blender/rigbridge_import.py x.rigbridge.json out.json

Output: the camera's matrix in the armature's space with the armature in its rest pose, vertical FOV (deg), clip start.
"""
import json
import math
import runpy
import sys

import bpy

importer, data_path, out = sys.argv[sys.argv.index("--") + 1:]
bpy.ops.wm.read_factory_settings(use_empty=True)
obj = runpy.run_path(importer)["build"](data_path)
obj.data.pose_position = "REST"
bpy.context.view_layer.update()
cam = next(o for o in bpy.data.objects if o.type == "CAMERA")
with open(out, "w", encoding="utf-8") as fh:
    json.dump({
        "matrix": [list(r) for r in obj.matrix_world.inverted() @ cam.matrix_world],
        "fov": math.degrees(cam.data.angle_y),
        "clip_start": cam.data.clip_start,
    }, fh)
print("ROUNDTRIP written")
