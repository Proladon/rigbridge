"""
RigBridge -> Blender importer (reference implementation).

Rebuilds the armature, every action (exact keyframes, interpolation and loop setup) and the
optional viewmodel camera from a *.rigbridge.json file. Works on Blender 4.4+ / 5.x (slotted
actions) and falls back to the legacy Action API on older versions.

Inside Blender (Python console, Text Editor, or an AI agent via Blender MCP `execute_blender_code`):

    import runpy
    rb = runpy.run_path(r"C:/path/to/rigbridge_import.py")
    rig_object = rb["build"](r"C:/path/to/my.rigbridge.json")

Command line:

    blender --python rigbridge_import.py -- my.rigbridge.json
"""

import json
import math
import sys

import bpy
from mathutils import Matrix

ROTATION = ("rotation_euler_deg", "rotation_euler", math.radians)
LOCATION = ("location_m", "location", float)
CHANNELS = (LOCATION, ROTATION)


def load(src):
    if isinstance(src, dict):
        return src
    with open(src, "r", encoding="utf-8") as f:
        return json.load(f)


def _new_fcurve(action, obj, data_path, index, group):
    if hasattr(action, "fcurve_ensure_for_datablock"):  # Blender 4.4+
        return action.fcurve_ensure_for_datablock(obj, data_path, index=index, group_name=group)
    fc = action.fcurves.find(data_path, index=index)
    return fc or action.fcurves.new(data_path, index=index, action_group=group)


def _write_keys(fc, keys, conv, loop):
    """Keys: [frame, value] or [frame, value, interpolation]. AUTO_CLAMPED handles, smoothing NONE."""
    kps = fc.keyframe_points
    start = len(kps)
    kps.add(len(keys))
    for kp, k in zip(list(kps)[start:], keys):
        frame, value = float(k[0]), conv(float(k[1]))
        kp.co = (frame, value)
        kp.handle_left = (frame - 1.0, value)
        kp.handle_right = (frame + 1.0, value)
        kp.interpolation = k[2] if len(k) > 2 else "BEZIER"
        kp.handle_left_type = "AUTO_CLAMPED"
        kp.handle_right_type = "AUTO_CLAMPED"
    fc.auto_smoothing = "NONE"
    if loop and not any(m.type == "CYCLES" for m in fc.modifiers):
        fc.modifiers.new("CYCLES")  # must exist before update() so handles are cycle-aware
    fc.update()


def _build_armature(A, name, collection):
    arm = bpy.data.armatures.new(name)
    obj = bpy.data.objects.new(name, arm)
    collection.objects.link(obj)
    view_layer = bpy.context.view_layer
    if bpy.context.object and bpy.context.object.mode != "OBJECT":
        bpy.ops.object.mode_set(mode="OBJECT")
    for o in view_layer.objects:
        o.select_set(False)
    view_layer.objects.active = obj
    obj.select_set(True)

    bpy.ops.object.mode_set(mode="EDIT")
    ebs = arm.edit_bones
    for b in A["bones"]:
        eb = ebs.new(b["name"])
        eb.head = b["head"]
        eb.tail = b["tail"]
        eb.roll = math.radians(b.get("roll_deg", 0.0))
        eb.use_deform = bool(b.get("deform", True))
    for b in A["bones"]:
        if b.get("parent"):
            eb = ebs[b["name"]]
            eb.parent = ebs[b["parent"]]
            eb.use_connect = bool(b.get("connect", False))
    bpy.ops.object.mode_set(mode="OBJECT")

    for pb in obj.pose.bones:
        pb.rotation_mode = "XYZ"
    return obj


def _build_camera(obj, cam_info, collection):
    """Bone camera (looks along the bone, or `matrix` relative to the bone head) or, with bone null, a camera at
    `matrix` in the armature object's space."""
    bone_name = cam_info.get("bone")
    bone = obj.data.bones.get(bone_name) if bone_name else None
    matrix = cam_info.get("matrix")
    if (bone_name and bone is None) or (bone is None and not matrix):
        return None
    cd = bpy.data.cameras.new(obj.name + "_camera")
    cd.sensor_fit = "VERTICAL"
    cd.angle_y = math.radians(cam_info.get("fov_deg", 60.0))
    cd.clip_start = cam_info.get("clip_start", 0.01)
    cam = bpy.data.objects.new(obj.name + "_camera", cd)
    collection.objects.link(cam)
    cam.parent = obj
    cam.matrix_parent_inverse = Matrix.Identity(4)
    local = Matrix(matrix) if matrix else Matrix.Rotation(math.radians(90.0), 4, "X")
    if bone is None:
        cam.matrix_basis = local
        return cam
    cam.parent_type = "BONE"
    cam.parent_bone = bone.name
    # Bone parenting starts at the bone tail; move back to the head.
    cam.matrix_basis = Matrix.Translation((0.0, -bone.length, 0.0)) @ local
    return cam


def build(src, name=None, collection=None, make_camera=True, set_scene=True, fill_missing=True):
    """Create the armature object + actions. Returns the armature object.

    fill_missing: give every action a rest-pose key for channels that only other actions animate,
    so switching actions in Blender never leaves stale values behind.
    """
    data = load(src)
    if data.get("format") != "rigbridge":
        raise ValueError("Not a RigBridge file (format != 'rigbridge')")
    if data.get("version") != 1:
        raise ValueError("Unsupported RigBridge version: %r" % data.get("version"))

    A = data["armature"]
    scene = bpy.context.scene
    collection = collection or scene.collection
    obj = _build_armature(A, name or A.get("name") or "Armature", collection)

    every_channel = set()
    for a in data.get("actions", []):
        for bone, ch in a.get("bones", {}).items():
            for key, path, _ in CHANNELS:
                for axis in ch.get(key, {}):
                    every_channel.add((bone, path, "xyz".index(axis)))

    obj.animation_data_create()
    created = []
    for a in data.get("actions", []):
        act = bpy.data.actions.new(a["name"])
        act.use_fake_user = True
        obj.animation_data.action = act
        start, end, loop = a["frame_start"], a["frame_end"], bool(a.get("loop", False))
        written = set()
        for bone, ch in a.get("bones", {}).items():
            if bone not in obj.pose.bones:
                continue
            for key, path, conv in CHANNELS:
                for axis, keys in ch.get(key, {}).items():
                    idx = "xyz".index(axis)
                    dp = 'pose.bones["%s"].%s' % (bpy.utils.escape_identifier(bone), path)
                    _write_keys(_new_fcurve(act, obj, dp, idx, bone), keys, conv, loop)
                    written.add((bone, path, idx))
        if fill_missing:
            for bone, path, idx in sorted(every_channel - written):
                if bone in obj.pose.bones:
                    dp = 'pose.bones["%s"].%s' % (bpy.utils.escape_identifier(bone), path)
                    _write_keys(_new_fcurve(act, obj, dp, idx, bone), [[start, 0.0]], float, loop)
        act.use_frame_range = True
        act.frame_range = (start, end)
        if hasattr(act, "use_cyclic"):
            act.use_cyclic = loop
        track = obj.animation_data.nla_tracks.new()
        track.name = a["name"]
        track.strips.new(a["name"], int(start), act)
        track.mute = True
        created.append((act, a))

    if created:
        act, a = created[0]
        obj.animation_data.action = act
        if set_scene:
            scene.render.fps = int(round(a.get("fps", 30)))
            scene.frame_start = int(a["frame_start"])
            scene.frame_end = int(a["frame_end"])

    if make_camera and A.get("camera"):
        _build_camera(obj, A["camera"], collection)
    return obj


def use_action(obj, action_name):
    """Make one of the imported actions the active one (handles action slots on 4.4+)."""
    act = bpy.data.actions[action_name]
    obj.animation_data.action = act
    if hasattr(obj.animation_data, "action_slot") and obj.animation_data.action_slot is None and len(act.slots):
        obj.animation_data.action_slot = act.slots[0]
    return act


if __name__ == "__main__":
    argv = sys.argv[sys.argv.index("--") + 1:] if "--" in sys.argv else []
    if not argv:
        print("usage: blender --python rigbridge_import.py -- file.rigbridge.json")
    else:
        result = build(argv[0])
        print("RigBridge: built", result.name, "with", len(result.data.bones), "bones")
