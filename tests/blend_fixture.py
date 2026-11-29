"""Build a .blend fixture covering what the RigBridge .blend importer must read, plus Blender's own
evaluation of it, for scripts/verify-blend.mjs.

blender --background --factory-startup --python tests/blend_fixture.py -- tests/out/fixture.blend tests/out/fixture.expected.json [--compress]

Expected JSON: rest matrices (Bone.matrix_local) of every bone of "Hero", for every action the
armature-space pose matrices (PoseBone.matrix) at every half frame of the action's range, the evaluated
model meshes and camera at two frames per action, every F-Curve sampled with FCurve.evaluate(), and the
camera's vertical field of view.
"""
import json
import math
import sys

import bpy
from mathutils import Matrix

out_blend, out_json, *flags = sys.argv[sys.argv.index("--") + 1:]

bpy.ops.wm.read_factory_settings(use_empty=True)
scene = bpy.context.scene
scene.render.fps = 24


def make_armature(name, bones, location=(0, 0, 0), rotation=(0, 0, 0)):
    arm = bpy.data.armatures.new(name)
    obj = bpy.data.objects.new(name, arm)
    scene.collection.objects.link(obj)
    obj.location = location
    obj.rotation_euler = rotation
    bpy.context.view_layer.objects.active = obj
    bpy.ops.object.mode_set(mode="EDIT")
    for b in bones:
        eb = arm.edit_bones.new(b["name"])
        eb.head, eb.tail, eb.roll = b["head"], b["tail"], math.radians(b.get("roll", 0))
        eb.use_deform = b.get("deform", True)
    for b in bones:
        if b.get("parent"):
            eb = arm.edit_bones[b["name"]]
            eb.parent = arm.edit_bones[b["parent"]]
            eb.use_connect = b.get("connect", False)
    bpy.ops.object.mode_set(mode="OBJECT")
    return obj


hero = make_armature("Hero", [
    {"name": "root", "head": (0, 0, 0), "tail": (0, 0.3, 0)},
    {"name": "hips", "head": (0, 0, 1), "tail": (0, 0, 1.2), "parent": "root", "roll": 12},
    {"name": "spine", "head": (0, 0, 1.2), "tail": (0, 0.05, 1.6), "parent": "hips", "connect": True},
    {"name": "head", "head": (0, 0.05, 1.6), "tail": (0, 0.05, 1.85), "parent": "spine", "connect": True, "roll": -35},
    {"name": "arm.L", "head": (0.2, 0, 1.5), "tail": (0.5, 0.1, 1.4), "parent": "spine", "roll": 90},
    {"name": "arm.R", "head": (-0.2, 0, 1.5), "tail": (-0.5, 0.1, 1.4), "parent": "spine", "roll": -90},
    {"name": "hand.L", "head": (0.5, 0.1, 1.4), "tail": (0.62, 0.1, 1.35), "parent": "arm.L", "connect": True},
    {"name": "tail", "head": (0, 0.1, 1.0), "tail": (0, 0.6, 0.6), "parent": "hips", "roll": 170},
    {"name": "ctrl_ik", "head": (0.6, -0.2, 1.0), "tail": (0.6, -0.2, 1.2), "deform": False},
    {"name": 'odd "name"', "head": (0, -0.2, 0), "tail": (0, -0.2, 0.1), "parent": "root"},
    # IK chain (built like a Mixamo arm: straight rest pose, "IK seed" limit, pole, copy rotation on the end)
    {"name": "ik_upper", "head": (0.3, 0, 1.3), "tail": (0.6, 0, 1.3), "parent": "spine"},
    {"name": "ik_lower", "head": (0.6, 0, 1.3), "tail": (0.9, 0, 1.3), "parent": "ik_upper", "connect": True},
    {"name": "ik_end", "head": (0.9, 0, 1.3), "tail": (1.0, 0, 1.3), "parent": "ik_lower", "connect": True},
    {"name": "ik_goal", "head": (0.85, -0.05, 1.3), "tail": (0.85, -0.05, 1.4), "parent": "root", "deform": False},
    {"name": "ik_pole", "head": (0.6, 0.4, 1.3), "tail": (0.6, 0.45, 1.3), "parent": "root", "deform": False},
], location=(1, 2, 0), rotation=(0, 0, math.radians(30)))
make_armature("Prop", [{"name": "grip", "head": (0, 0, 0), "tail": (0, 0, 0.2)}])

ROT_MODES = {"hips": "XYZ", "spine": "QUATERNION", "head": "ZXY", "arm.L": "XYZ", "arm.R": "AXIS_ANGLE",
             "hand.L": "XYZ", "tail": "YZX", "root": "XYZ", 'odd "name"': "XYZ"}
for n, m in ROT_MODES.items():
    hero.pose.bones[n].rotation_mode = m

hero.animation_data_create()


def fcurve(action, bone, prop, index, keys, interp="BEZIER", handles="AUTO_CLAMPED", smoothing="NONE", **kw):
    dp = 'pose.bones["%s"].%s' % (bpy.utils.escape_identifier(bone), prop)
    fc = action.fcurve_ensure_for_datablock(hero, dp, index=index, group_name=bone)
    fc.auto_smoothing = smoothing
    fc.keyframe_points.add(len(keys))
    for kp, k in zip(fc.keyframe_points, keys):
        kp.co = k[:2]
        kp.interpolation = k[2] if len(k) > 2 else interp
        kp.handle_left_type = kp.handle_right_type = handles
        for attr, v in kw.items():
            setattr(kp, attr, v)
    return fc


def new_action(name, start=None, end=None, cyclic=False):
    act = bpy.data.actions.new(name)
    act.use_fake_user = True
    hero.animation_data.action = act
    if start is not None:
        act.use_frame_range = True
        act.frame_range = (start, end)
        act.use_cyclic = cyclic
    return act


def done(act, cycles=False):
    for layer in act.layers:
        for strip in layer.strips:
            for bag in strip.channelbags:
                for fc in bag.fcurves:
                    if cycles:
                        fc.modifiers.new("CYCLES")
                    fc.update()


# 1. Exactly representable: XYZ euler + location, AUTO_CLAMPED / LINEAR / CONSTANT keys.
a = new_action("exact")
fcurve(a, "hips", "location", 2, [(0, 0), (6, -0.1), (12, 0.05), (20, 0)])
fcurve(a, "hips", "rotation_euler", 0, [(0, 0), (10, 0.4, "LINEAR"), (15, -0.2, "CONSTANT"), (20, 0.1)])
fcurve(a, "arm.L", "rotation_euler", 1, [(0, 0.3), (5, 1.2), (14, -0.7), (20, 0.3)])
fcurve(a, "arm.L", "rotation_euler", 2, [(2, 0.0), (18, 2.5)])
fcurve(a, 'odd "name"', "location", 0, [(0, 0), (20, 0.5)])
done(a)

# 2. Needs baking: quaternion / other euler orders / axis angle, free & vector handles, easing, smoothing.
a = new_action("convert")
for i, keys in enumerate([[(0, 1), (8, 0.8), (16, 0.6)], [(0, 0), (8, 0.5), (16, 0.2)], [(0, 0), (16, 0.6)], [(0, 0), (8, -0.3), (16, 0.4)]]):
    fcurve(a, "spine", "rotation_quaternion", i, keys)
fcurve(a, "head", "rotation_euler", 0, [(0, 0), (16, 0.6)])
fcurve(a, "head", "rotation_euler", 2, [(0, 1.0), (16, -0.5)])
fcurve(a, "arm.R", "rotation_axis_angle", 0, [(0, 0), (16, 1.5)])
fcurve(a, "arm.R", "rotation_axis_angle", 1, [(0, 1), (16, 0)])
fcurve(a, "arm.R", "rotation_axis_angle", 3, [(0, 0), (16, 1)])
fc = fcurve(a, "hand.L", "rotation_euler", 0, [(0, 0), (8, 1), (16, 0)], handles="VECTOR")
fcurve(a, "hand.L", "rotation_euler", 1, [(0, 0), (8, 1), (16, -0.5)], handles="AUTO", smoothing="CONT_ACCEL")
fcurve(a, "tail", "rotation_euler", 0, [(0, 0), (16, 1)])
# every easing type x every easing mode
eases = ["BACK", "BOUNCE", "CIRC", "CUBIC", "ELASTIC", "EXPO", "QUAD", "QUART", "QUINT", "SINE"]
for (bone, idx), mode in zip([("hips", 0), ("hips", 1), ("tail", 0), ("tail", 1)], ["AUTO", "EASE_IN", "EASE_OUT", "EASE_IN_OUT"]):
    fcurve(a, bone, "location", idx, [(i * 1.6, (i % 3) * 0.1 - 0.05, eases[i]) for i in range(10)] + [(16, 0)], easing=mode)
# elastic / back with non-default amplitude, period, overshoot
fcurve(a, "tail", "location", 2, [(0, 0, "ELASTIC"), (6, 0.3, "ELASTIC"), (11, 0.05, "BACK"), (16, 0.2)], amplitude=0.8, period=2.0, back=2.5, easing="EASE_IN_OUT")
fcurve(a, "hips", "location", 2, [(0, 0, "ELASTIC"), (8, 0.3, "ELASTIC"), (16, 0)], amplitude=0.1, period=0, easing="EASE_OUT")
done(a)
fc = next(f for f in a.layers[0].strips[0].channelbags[0].fcurves if f.data_path.endswith('"hand.L"].rotation_euler') and f.array_index == 0)
fc.keyframe_points[1].handle_right_type = "FREE"
fc.keyframe_points[1].handle_right = (10, 1.6)
fc.update()

def curves_of(act):
    return list(act.layers[0].strips[0].channelbags[0].fcurves)


# 3. Cyclic action: default CYCLES curves (exact, cycle-aware handles) and a closing curve without cycles but
#    with linear extrapolation outside its keys.
a = new_action("loop", 0, 24, cyclic=True)
fcurve(a, "hips", "location", 2, [(0, 0), (6, -0.05), (12, 0), (18, -0.05), (24, 0)])
fcurve(a, "arm.L", "rotation_euler", 0, [(0, 0.5), (12, -0.5), (24, 0.5)])
fcurve(a, "hand.L", "rotation_euler", 2, [(6, 0.1, "LINEAR"), (12, 0.4, "LINEAR"), (18, 0.1, "LINEAR")])
done(a, cycles=True)
for f in curves_of(a):
    if f.data_path.endswith('"hand.L"].rotation_euler'):
        f.modifiers.remove(f.modifiers[0])
        f.extrapolation = "LINEAR"
        f.update()

# 3b. Every Cycles mode, evaluated before and after the keyed range (non-cyclic action, wider manual range).
a = new_action("cycles", -10, 34)
fcurve(a, "root", "location", 1, [(0, 0), (10, -0.4)])
fcurve(a, "arm.L", "rotation_euler", 0, [(0, 0), (4, 0.6), (10, 0.2)])
fcurve(a, "hips", "location", 2, [(0, 0), (5, 0.1), (10, 0)])
done(a, cycles=True)
for f in curves_of(a):
    m = f.modifiers[0]
    if f.data_path.endswith('"root"].location'):
        m.mode_before = m.mode_after = "REPEAT_OFFSET"
    elif f.data_path.endswith('"arm.L"].rotation_euler'):
        m.mode_before = m.mode_after = "MIRROR"
    else:
        m.cycles_before, m.cycles_after = 1, 2
    f.update()

# 3c. Not representable in RigBridge (root motion that never closes in a loop, scale): only the warnings are checked.
a = new_action("unrepresentable", 0, 24, cyclic=True)
fcurve(a, "root", "location", 1, [(0, 0), (24, -1.0)])
fcurve(a, "hips", "scale", 0, [(0, 1), (24, 1.5)])
done(a)

# 4. A muted curve must not count.
a = new_action("muted", 0, 10)
fcurve(a, "hips", "rotation_euler", 1, [(0, 0), (10, 0.5)])
fcurve(a, "hips", "rotation_euler", 2, [(0, 0), (10, 9.0)]).mute = True
done(a)

# 5. Constraints (baked into FK keys): IK with pole + seed limit, copy rotation, influence driven by a custom property.
pb = hero.pose.bones["ik_lower"]
seed = pb.constraints.new("LIMIT_ROTATION")
seed.name, seed.owner_space, seed.use_limit_z = "IK seed", "LOCAL", True
seed.min_z = seed.max_z = math.radians(5)
ik = pb.constraints.new("IK")
ik.target, ik.subtarget, ik.pole_target, ik.pole_subtarget = hero, "ik_goal", hero, "ik_pole"
ik.pole_angle, ik.chain_count = math.radians(30), 2
cr = hero.pose.bones["ik_end"].constraints.new("COPY_ROTATION")
cr.target, cr.subtarget = hero, "ik_goal"
hero.pose.bones["ik_goal"]["ik"] = 1.0
drv = ik.driver_add("influence").driver
drv.type = "AVERAGE"
var = drv.variables.new()
var.name, var.type = "ik", "SINGLE_PROP"
var.targets[0].id = hero
var.targets[0].data_path = 'pose.bones["ik_goal"]["ik"]'


def prop_curve(action, path, keys):
    fc = action.fcurve_ensure_for_datablock(hero, path, index=0)
    fc.keyframe_points.add(len(keys))
    for kp, k in zip(fc.keyframe_points, keys):
        kp.co = k
    fc.update()


a = new_action("ik", 0, 20)
fcurve(a, "ik_goal", "location", 0, [(0, 0), (10, -0.25), (20, 0)])
fcurve(a, "ik_goal", "location", 2, [(0, 0), (10, 0.1), (15, 0.4), (20, 0)])  # frame 15: out of reach
for i, keys in enumerate([[(0, 1), (20, 0.8)], [(0, 0), (20, 0.4)], [(0, 0), (20, -0.3)], [(0, 0), (20, 0.2)]]):
    fcurve(a, "ik_goal", "rotation_quaternion", i, keys)
fcurve(a, "ik_pole", "location", 0, [(0, 0), (20, 0.3)])
done(a)
prop_curve(a, 'pose.bones["ik_goal"]["ik"]', [(0, 1)])
prop_curve(a, '["view"]', [(0, 1)])
a = new_action("ik_off", 0, 10)
fcurve(a, "ik_goal", "location", 0, [(0, 0), (10, -0.2)])
done(a)
prop_curve(a, 'pose.bones["ik_goal"]["ik"]', [(0, 0)])

# 6. Model: skinned tube along the IK chain (one unweighted vertex) with a Mask modifier driven by a custom
#    property, a mesh parented to a bone, and the scene camera parented to a bone.
verts, faces, xs = [], [], [round(0.3 + 0.05 * i, 3) for i in range(15)]
for x in xs:
    verts += [(x, -0.03, 1.27), (x, 0.03, 1.27), (x, 0.03, 1.33), (x, -0.03, 1.33)]
for r in range(len(xs) - 1):
    faces += [(r * 4 + k, r * 4 + (k + 1) % 4, r * 4 + 4 + (k + 1) % 4, r * 4 + 4 + k) for k in range(4)]
verts.append((0.3, 0.2, 1.0))
me = bpy.data.meshes.new("Tube")
me.from_pydata(verts, [], faces)
tube = bpy.data.objects.new("Tube", me)
scene.collection.objects.link(tube)
tube.parent = hero
groups = {n: tube.vertex_groups.new(name=n) for n in ("spine", "ik_upper", "ik_lower", "ik_end", "maskgrp")}
for i, v in enumerate(verts[:-1]):
    x = v[0]
    ws = {"ik_upper": max(0.0, min(1.0, (0.65 - x) / 0.1)), "ik_end": max(0.0, min(1.0, (x - 0.85) / 0.1))}
    ws["ik_lower"] = 1 - ws["ik_upper"] - ws["ik_end"]
    if x < 0.4:
        ws["spine"] = 0.3
    for n, w in ws.items():
        if w > 0:
            groups[n].add([i], w, "REPLACE")
    if x < 0.72:
        groups["maskgrp"].add([i], 1.0, "REPLACE")
tube.modifiers.new("Armature", "ARMATURE").object = hero
tube.modifiers.new("Mask", "MASK").vertex_group = "maskgrp"
hero["view"] = 0.0
drv = tube.driver_add('modifiers["Mask"].show_viewport').driver
drv.type, drv.expression = "SCRIPTED", "v"
var = drv.variables.new()
var.name, var.type = "v", "SINGLE_PROP"
var.targets[0].id = hero
var.targets[0].data_path = '["view"]'

cube = bpy.data.meshes.new("Knob")
cube.from_pydata([(x, y, z) for x in (-0.02, 0.02) for y in (0, 0.04) for z in (-0.02, 0.02)], [], [(0, 1, 3, 2), (4, 6, 7, 5), (0, 4, 5, 1), (2, 3, 7, 6), (0, 2, 6, 4), (1, 5, 7, 3)])
knob = bpy.data.objects.new("Knob", cube)
scene.collection.objects.link(knob)
knob.parent, knob.parent_type, knob.parent_bone = hero, "BONE", "ik_end"
knob.location = (0.02, 0, 0.01)
knob.matrix_parent_inverse = Matrix.Translation((0, -0.05, 0))

cam = bpy.data.objects.new("Cam", bpy.data.cameras.new("Cam"))
scene.collection.objects.link(cam)
cam.data.lens, cam.data.sensor_fit, cam.data.clip_start = 35, "AUTO", 0.2
cam.parent, cam.parent_type, cam.parent_bone = hero, "BONE", "head"
cam.location, cam.rotation_euler = (0, 0.1, 0.05), (math.radians(80), 0, math.radians(170))
scene.camera = cam
scene.render.resolution_x, scene.render.resolution_y = 1920, 1080

hero.animation_data.action = bpy.data.actions["exact"]

bpy.ops.wm.save_as_mainfile(filepath=out_blend, compress="--compress" in flags)

# ---- Blender's own evaluation ----
expected = {
    "armatures": [o.name for o in bpy.data.objects if o.type == "ARMATURE"],
    "bones": {b.name: {"head": list(b.head_local), "tail": list(b.tail_local), "parent": b.parent.name if b.parent else None,
                       "connect": b.use_connect, "deform": b.use_deform} for b in hero.data.bones},
    "rest": {b.name: [list(r) for r in b.matrix_local] for b in hero.data.bones},
    "actions": [],
}
frame = cam.data.view_frame(scene=scene)
expected["camera_fov"] = math.degrees(2 * math.atan((max(v.y for v in frame) - min(v.y for v in frame)) / 2 / abs(frame[0].z)))
for act in bpy.data.actions:
    for pb in hero.pose.bones:  # unkeyed channels = rest pose (RigBridge convention), not the previous action's values
        pb.location, pb.rotation_euler, pb.rotation_quaternion, pb.scale = (0, 0, 0), (0, 0, 0), (1, 0, 0, 0), (1, 1, 1)
        pb.rotation_axis_angle = (0, 0, 1, 0)
    hero.pose.bones["ik_goal"]["ik"], hero["view"] = 1.0, 0.0  # custom properties: values stored in the file
    hero.animation_data.action = act
    if hero.animation_data.action_slot is None and len(act.slots):
        hero.animation_data.action_slot = act.slots[0]
    start, end = act.frame_range
    frames = []
    f = start
    while f <= end + 1e-9:
        scene.frame_set(int(math.floor(f)), subframe=f - math.floor(f))
        fr = {"frame": f, "bones": {pb.name: [list(r) for r in pb.matrix] for pb in hero.pose.bones}}
        if f in (start, math.floor((start + end) / 2)):
            dg = bpy.context.evaluated_depsgraph_get()
            to_rig = hero.matrix_world.inverted()
            fr["meshes"] = {}
            for ob in (tube, knob):
                ev = ob.evaluated_get(dg)
                m = ev.to_mesh()
                fr["meshes"][ob.name] = {"count": len(m.vertices), "positions": [list(to_rig @ ev.matrix_world @ v.co) for v in m.vertices]}
                ev.to_mesh_clear()
            fr["camera"] = [list(r) for r in to_rig @ cam.matrix_world]
        frames.append(fr)
        f += 0.5
    curves = []
    for fc in curves_of(act):
        values, f = [], start - 3
        while f <= end + 3 + 1e-9:
            values.append([f, fc.evaluate(f)])
            f += 0.25
        curves.append({"path": fc.data_path, "index": fc.array_index, "values": values})
    expected["actions"].append({"name": act.name, "frames": frames, "curves": curves})
with open(out_json, "w", encoding="utf-8") as fh:
    json.dump(expected, fh)
print("FIXTURE written", out_blend)
