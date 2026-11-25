"""
Blender -> RigBridge: export an existing armature (bones only) so you can animate it in RigBridge.

Inside Blender (select the armature first, or pass its name):

    import runpy
    rx = runpy.run_path(r"C:/path/to/rigbridge_export_armature.py")
    rx["export"](r"C:/path/to/my_rig.rigbridge.json")            # active object
    rx["export"](r"C:/path/to/my_rig.rigbridge.json", "Armature") # by name

Bone positions are written in the armature's own space (object transform ignored), exactly as
EditBone.head/.tail/.roll, so the RigBridge result imports back onto the same armature.
"""

import json
import math

import bpy


def export(path, armature_name=None):
    obj = bpy.data.objects[armature_name] if armature_name else bpy.context.object
    if obj is None or obj.type != "ARMATURE":
        raise ValueError("Select an armature object (or pass its name)")
    view_layer = bpy.context.view_layer
    if bpy.context.object and bpy.context.object.mode != "OBJECT":
        bpy.ops.object.mode_set(mode="OBJECT")
    view_layer.objects.active = obj
    obj.select_set(True)
    bpy.ops.object.mode_set(mode="EDIT")
    bones = []
    for eb in obj.data.edit_bones:
        bones.append({
            "name": eb.name,
            "parent": eb.parent.name if eb.parent else None,
            "head": [round(v, 6) for v in eb.head],
            "tail": [round(v, 6) for v in eb.tail],
            "roll_deg": round(math.degrees(eb.roll), 5),
            "connect": bool(eb.use_connect),
            "deform": bool(eb.use_deform),
        })
    bpy.ops.object.mode_set(mode="OBJECT")

    # parents first (RigBridge and Blender both expect that order)
    by_name = {b["name"]: b for b in bones}
    ordered, seen = [], set()

    def visit(b):
        if b["name"] in seen:
            return
        seen.add(b["name"])
        if b["parent"]:
            visit(by_name[b["parent"]])
        ordered.append(b)

    for b in bones:
        visit(b)

    data = {
        "format": "rigbridge",
        "version": 1,
        "generator": "rigbridge_export_armature.py",
        "armature": {"name": obj.name, "kind": "custom", "bone_count": len(ordered), "bones": ordered, "ik_chains": [], "camera": None},
        "actions": [],
    }
    with open(path, "w", encoding="utf-8") as f:
        json.dump(data, f, ensure_ascii=False, indent=1)
    return path
