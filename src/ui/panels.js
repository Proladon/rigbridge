// Side panels, top bar and transport controls.
import { Vector3 } from 'three';
import { h, Form, btn, section, download, toast } from './dom.js';
import { DEG, RAD, rollFromZHint } from '../core/bmath.js';
import {
  getBone, boneLength, childrenOf, mirrorBones, uniqueName, setHead, setTail, setConnect, sortBones,
  restMatrices, validateChain, chainOf, mirrorName, descendants,
} from '../core/rig.js';
import { TEMPLATES, newProject, renameBone, deleteBone } from '../core/project.js';
import { GENERATORS, canGenerate, generate } from '../core/generators.js';
import { newAction, deleteKeysAt, keyFrames, setInterpAt, INTERPS, normFrame } from '../core/anim.js';
import { toFile, fromFile } from '../core/format.js';
import { readBlend } from '../core/blendfile.js';
import { listArmatures, blendToFile } from '../core/blend-import.js';
import importerSource from '../../blender/rigbridge_import.py?raw';
import { updateButton } from './updater.js';

class Panel {
  constructor(el, store) {
    this.el = el;
    this.store = store;
    this.key = null;
    store.on(() => this.update());
  }
  update() {
    // Undo/redo and setProject swap in a new project object; render() closures hold the old one, so rebuild.
    const k = this.structure(), p = this.store.project;
    if (k !== this.key || p !== this.project) {
      this.key = k;
      this.project = p;
      this.form = new Form();
      this.el.replaceChildren(...this.render(this.form).flat().filter(Boolean));
    } else this.form.refresh();
  }
}

const boneNames = (rig) => rig.bones.map((b) => `${b.name}<${b.parent}`).join('|');
const DIR_ZH = [[[1, 0, 0], '左'], [[-1, 0, 0], '右'], [[0, -1, 0], '前'], [[0, 1, 0], '後'], [[0, 0, 1], '上'], [[0, 0, -1], '下']];
const dirZh = (v) => DIR_ZH.map(([d, l]) => [v.dot(new Vector3(...d)), l]).filter(([s]) => s > 0.35).sort((a, b) => b[0] - a[0]).map(([, l]) => l).join('') || '—';

// ---------------- outliner ----------------
export class Outliner extends Panel {
  structure() {
    const s = this.store;
    return [s.mode, s.sel, [...s.selMore], s.selIK, boneNames(s.rig), s.rig.ik.map((c) => c.name).join()].join('#');
  }
  render() {
    const s = this.store, rig = s.rig;
    const rows = [];
    const walk = (b, depth) => {
      rows.push(h('button', {
        class: 'tree-row' + (b.name === s.sel ? ' active' : s.selMore.has(b.name) ? ' picked' : '') + (b.deform ? '' : ' dim'),
        style: `padding-left:${8 + depth * 12}px`,
        title: b.deform ? '' : '非變形骨（控制用）',
        onclick: (e) => s.select(b.name, null, e.shiftKey),
      }, b.connect ? '└ ' : '· ', b.name));
      childrenOf(rig, b.name).forEach((c) => walk(c, depth + 1));
    };
    rig.bones.filter((b) => !b.parent).forEach((b) => walk(b, 0));
    const ik = s.mode === 'pose' && rig.ik.length
      ? section('IK 控制（黃色方塊）', h('div', { class: 'tree' }, rig.ik.filter((c) => validateChain(rig, c)).map((c) => h('button', {
        class: 'tree-row' + (s.selIK === c.name ? ' active' : ''),
        onclick: () => s.select(null, c.name),
      }, '◆ ', c.name, c.pinOn && c.pin ? h('small', {}, ` 固定於 ${c.pin}`) : null))))
      : null;
    return [section(`骨頭 (${rig.bones.length})`, h('div', { class: 'tree' }, rows)), ik, h('div', { class: 'help' }, HELP[s.mode])];
  }
}

const HELP = {
  pose: [
    h('b', {}, '動畫模式'), h('br'),
    '點骨頭→拖 gizmo 擺姿勢；黃色方塊＝IK 末端', h('br'),
    '綠色圓點＝關節，點了直接拖，只有關節會動', h('br'),
    'Shift+點 多選（複製/關鍵/刪除套用全部）', h('br'),
    'R 旋轉 · G 移動 · Q 切換 local/world', h('br'),
    'I 插入關鍵 · Shift+I 全身 · Del 刪除', h('br'),
    'Space 播放 · ←→ 影格 · ↑↓ 跳關鍵', h('br'),
    'Ctrl+C/V 複製貼上 · Ctrl+Shift+V 鏡像貼上', h('br'),
    'Ctrl+Z 復原 · F 置中 · Tab 切換模式',
  ],
  rig: [
    h('b', {}, '骨架編輯模式'), h('br'),
    '點骨頭選取；綠色圓點＝頭/尾，點一下再拖曳', h('br'),
    '相連的骨頭頭部會跟著父骨尾部', h('br'),
    '名稱用 .L / .R 結尾才能鏡像', h('br'),
    'Tab 回到動畫模式',
  ],
};

// ---------------- properties ----------------
export class Properties extends Panel {
  structure() {
    const s = this.store, b = s.sel && getBone(s.rig, s.sel);
    return [s.mode, s.sel, s.selMore.size, s.selIK, boneNames(s.rig), b && [b.connect, JSON.stringify(b.display)],
      JSON.stringify(s.rig.ik.map((c) => [c.name, c.pin, c.pinOn])), s.rig.camera?.bone].join('#');
  }
  render(f) {
    const s = this.store;
    if (s.mode === 'rig') return [this.rigBone(f), this.ikEditor(f), this.cameraEditor(f)];
    if (s.selIK) return [this.ikTarget(f)];
    if (s.sel) return [this.poseBone(f)];
    return [section('屬性', h('p', { class: 'muted' }, '點選骨頭或黃色 IK 方塊開始擺姿勢。'))];
  }

  poseBone(f) {
    const s = this.store, name = s.sel, b = getBone(s.rig, name);
    const edit = (fn) => ({ begin: () => s.beginEdit(), set: (v) => { fn(v); s.poseEdited([name]); }, end: () => s.endEdit() });
    const m = restMatrices(s.rig).get(name);
    const ax = [0, 1, 2].map((i) => new Vector3().setFromMatrixColumn(m, i));
    const hint = `X+ 尾端往${dirZh(ax[2])} · Z+ 尾端往${dirZh(ax[0].clone().negate())} · Y＝扭轉`;
    const chain = chainOf(s.rig, name);
    return [
      section(name,
        h('p', { class: 'muted' }, `父骨：${b.parent ?? '（無）'}`),
        s.selMore.size ? h('p', { class: 'hint' }, `另選了 ${s.selMore.size} 根骨頭：gizmo 與數值只改這根；複製、I、Del 套用全部。`) : null,
        h('h4', {}, '旋轉 (°, Blender XYZ, 相對靜止姿勢)'),
        h('p', { class: 'hint' }, hint),
        ...[0, 1, 2].map((i) => f.num('XYZ'[i], () => s.ch(name).rot[i] * RAD, edit((v) => { s.ch(name).rot[i] = v * DEG; }), { step: 0.5, digits: 2, slider: [-180, 180] })),
        b.connect ? h('p', { class: 'hint' }, `相連骨頭：按 G 只移動跟 ${b.parent} 相接的關節，兩端與骨長不變。`) : [
          h('h4', {}, '位置 (m, 骨頭本地軸)'),
          ...[0, 1, 2].map((i) => f.num('XYZ'[i], () => s.ch(name).loc[i], edit((v) => { s.ch(name).loc[i] = v; }), { step: 0.005, digits: 4, slider: [-0.5, 0.5] })),
        ],
        h('div', { class: 'row' },
          btn('重設旋轉', () => s.editPose([name], () => { s.ch(name).rot = [0, 0, 0]; })),
          btn('重設位置', () => s.editPose([name], () => { s.ch(name).loc = [0, 0, 0]; })),
          btn('插入關鍵 (I)', () => s.keySelected()),
          btn('刪除此骨關鍵', () => s.commit(() => deleteKeysAt(s.action, s.frame, [name]), 'anim'))),
      ),
      this.fingerCurl(f, name),
      chain ? section('IK', h('p', { class: 'muted' }, `屬於 ${chain.name}（${chain.upper} → ${chain.lower} → ${chain.end}）。拖曳黃色方塊用 IK 擺位。`),
        chain.pin ? f.check(`拖動其他骨頭時，末端固定在「${chain.pin}」`, () => chain.pinOn, (v) => s.commit(() => { chain.pinOn = v; }, 'rig')) : null) : null,
    ];
  }

  fingerCurl(f, name) {
    const s = this.store;
    const side = name.replace(/^hand/, '');
    if (!/^hand/.test(name) || !getBone(s.rig, `index.01${side}`)) return null;
    const groups = [['拇指', ['thumb'], [0.3, 0.8, 0.8]], ['食指', ['index'], [0.8, 1, 0.7]], ['中/無名/小指', ['middle', 'ring', 'pinky'], [0.8, 1, 0.7]]];
    return section('手指彎曲 (°)', ...groups.map(([label, fingers, mul]) => {
      const bones = fingers.flatMap((fg) => [1, 2, 3].map((i) => `${fg}.0${i}${side}`)).filter((n) => getBone(s.rig, n));
      return f.num(label, () => s.ch(`${fingers[0]}.02${side}`).rot[0] * RAD, {
        begin: () => s.beginEdit(),
        set: (v) => {
          bones.forEach((n) => { s.ch(n).rot = [v * DEG * mul[Number(n.match(/\.0(\d)/)[1]) - 1], 0, 0]; });
          s.poseEdited(bones);
        },
        end: () => s.endEdit(),
      }, { step: 1, digits: 1, slider: [-20, 110] });
    }));
  }

  ikTarget(f) {
    const s = this.store, c = s.rig.ik.find((x) => x.name === s.selIK);
    return section(`IK：${c.name}`,
      h('p', { class: 'muted' }, `${c.upper} → ${c.lower} → ${c.end}`),
      h('p', {}, '拖曳 gizmo 移動末端，上下兩節自動彎曲，末端骨頭維持原本朝向。結果直接寫成一般 FK 關鍵影格（Blender 不需要 IK 約束）。'),
      h('h4', {}, '膝/肘朝向 (pole 方向)'),
      ...[0, 1, 2].map((i) => f.num('XYZ'[i], () => c.pole[i], { begin: () => s.beginEdit(), set: (v) => { c.pole[i] = v; }, end: () => s.endEdit('rig') }, { step: 0.1, digits: 2 })),
      c.pin ? f.check(`拖動其他骨頭時，末端固定在「${c.pin}」`, () => c.pinOn, (v) => s.commit(() => { c.pinOn = v; }, 'rig')) : null);
  }

  rigBone(f) {
    const s = this.store, rig = s.rig, name = s.sel;
    if (!name) {
      return section('骨架', h('p', { class: 'muted' }, '選一根骨頭來編輯，或新增一根根骨頭。'),
        btn('＋ 新增骨頭（原點）', () => s.commit(() => {
          const n = uniqueName(rig, 'bone');
          rig.bones.push({ name: n, parent: null, head: [0, 0, 0], tail: [0, 0, 0.2], roll: 0, connect: false, deform: true, display: null });
          s.sel = n;
        }, 'rig', 'sel')));
    }
    const b = getBone(rig, name);
    const rigEdit = (fn) => ({ begin: () => s.beginEdit(), set: (v) => { fn(v); s.emit('rig'); }, end: () => s.endEdit('rig') });
    const invalidParents = new Set([name, ...descendants(rig, name)]);
    const shapes = Array.isArray(b.display) ? null : b.display;
    const zAlign = [['', '對齊 Z 軸…'], ['0,-1,0', 'Z 朝前 (-Y)'], ['0,1,0', 'Z 朝後 (+Y)'], ['0,0,1', 'Z 朝上 (+Z)'], ['0,0,-1', 'Z 朝下 (-Z)'], ['1,0,0', 'Z 朝左 (+X)'], ['-1,0,0', 'Z 朝右 (-X)']];
    return section(`骨頭：${name}`,
      f.text('名稱', () => b.name, (v) => {
        v = v.trim();
        if (v === name) return;
        if (!v || getBone(rig, v)) return toast('名稱無效或重複');
        s.commit(() => { renameBone(s.project, name, v); s.sel = v; }, 'rig', 'anim', 'sel');
      }),
      f.select('父骨', [['', '（無）'], ...rig.bones.filter((x) => !invalidParents.has(x.name)).map((x) => [x.name, x.name])],
        () => b.parent ?? '', (v) => s.commit(() => { b.parent = v || null; if (!b.parent) b.connect = false; sortBones(rig); }, 'rig')),
      h('div', { class: 'row' },
        f.check('相連 (connect)', () => b.connect, (v) => s.commit(() => setConnect(rig, name, v), 'rig'), { disabled: !b.parent }),
        f.check('變形 (deform)', () => b.deform, (v) => s.commit(() => { b.deform = v; }, 'rig'))),
      h('h4', {}, '頭 Head (m)'),
      ...[0, 1, 2].map((i) => f.num('XYZ'[i], () => b.head[i], rigEdit((v) => { const p = [...b.head]; p[i] = v; setHead(rig, name, p); }), { step: 0.005, digits: 4 })),
      h('h4', {}, '尾 Tail (m)'),
      ...[0, 1, 2].map((i) => f.num('XYZ'[i], () => b.tail[i], rigEdit((v) => { const p = [...b.tail]; p[i] = v; setTail(rig, name, p); }), { step: 0.005, digits: 4 })),
      f.num('Roll °', () => b.roll * RAD, rigEdit((v) => { b.roll = v * DEG; }), { step: 1, digits: 2, slider: [-180, 180] }),
      f.select('', zAlign, () => '', (v) => { if (v) s.commit(() => { b.roll = rollFromZHint(b.head, b.tail, v.split(',').map(Number)); }, 'rig'); }),
      f.out('長度', () => `${boneLength(b).toFixed(4)} m`),
      h('h4', {}, '外形（只用於預覽）'),
      shapes === null ? h('p', { class: 'muted' }, '多個形狀（保留原設定）') : [
        f.select('形狀', [['none', '無'], ['capsule', '膠囊'], ['box', '方塊']], () => shapes?.shape ?? 'none', (v) => s.commit(() => {
          b.display = v === 'none' ? null : v === 'capsule' ? { shape: 'capsule', r: 0.04 } : { shape: 'box', w: 0.06, h: 0.06, len: null, offset: [0, 0, 0] };
        }, 'rig')),
        shapes?.shape === 'capsule' ? f.num('半徑', () => shapes.r, rigEdit((v) => { shapes.r = Math.max(0.002, v); }), { step: 0.005, digits: 3 }) : null,
        shapes?.shape === 'box' ? [
          f.num('寬 (X)', () => shapes.w, rigEdit((v) => { shapes.w = Math.max(0.002, v); }), { step: 0.005, digits: 3 }),
          f.num('厚 (Z)', () => shapes.h, rigEdit((v) => { shapes.h = Math.max(0.002, v); }), { step: 0.005, digits: 3 }),
        ] : null,
      ],
      h('div', { class: 'row' },
        btn('＋ 子骨', () => s.commit(() => {
          const n = uniqueName(rig, `${name.replace(/\.[LR]$/, '')}_child${/\.[LR]$/.test(name) ? name.slice(-2) : ''}`);
          const d = new Vector3(...b.tail).sub(new Vector3(...b.head)).multiplyScalar(0.6);
          rig.bones.push({ name: n, parent: name, head: [...b.tail], tail: [b.tail[0] + d.x, b.tail[1] + d.y, b.tail[2] + d.z], roll: b.roll, connect: true, deform: true, display: null });
          sortBones(rig);
          s.sel = n;
        }, 'rig', 'sel')),
        btn('鏡像到另一側', () => {
          if (mirrorName(name) === name) return toast('名稱要以 .L / .R 結尾才能鏡像');
          s.commit(() => mirrorBones(rig, name), 'rig');
          toast(`已鏡像到 ${mirrorName(name)}（含子骨）`);
        }),
        btn('設為相機骨', () => s.commit(() => { rig.camera = { bone: name, fov: rig.camera?.fov ?? 60 }; }, 'rig')),
        btn('刪除', () => { if (confirm(`刪除 ${name}？子骨會接到它的父骨。`)) s.commit(() => { deleteBone(s.project, name); s.sel = null; }, 'rig', 'anim', 'sel'); }, { class: 'danger' })),
    );
  }

  ikEditor(f) {
    const s = this.store, rig = s.rig;
    const sel = s.sel && getBone(rig, s.sel);
    const lower = sel?.parent && getBone(rig, sel.parent);
    const canAdd = !!(lower && lower.parent);
    return section('IK 鏈',
      ...rig.ik.map((c) => h('div', { class: 'card' },
        h('div', { class: 'row spread' }, h('b', {}, c.name), btn('刪除', () => s.commit(() => { rig.ik = rig.ik.filter((x) => x !== c); }, 'rig'), { class: 'danger small' })),
        h('p', { class: 'muted' }, `${c.upper} → ${c.lower} → ${c.end}`, validateChain(rig, c) ? '' : '（鏈結無效）'),
        h('div', { class: 'vec' }, h('span', {}, 'Pole'), ...[0, 1, 2].map((i) => f.num('XYZ'[i], () => c.pole[i], { begin: () => s.beginEdit(), set: (v) => { c.pole[i] = v; }, end: () => s.endEdit('rig') }, { step: 0.1, digits: 2 }))),
        f.select('末端跟隨', [['', '（不固定）'], ...rig.bones.map((b) => [b.name, b.name])], () => c.pin ?? '', (v) => s.commit(() => { c.pin = v || null; c.pinOn = !!v; }, 'rig')))),
      btn('＋ 以選取骨為末端建立 IK 鏈', () => s.commit(() => {
        rig.ik.push({ name: uniqueIK(rig, `${sel.name}_ik`), upper: lower.parent, lower: lower.name, end: sel.name, pole: [0, -1, 0], pin: null, pinOn: false });
      }, 'rig'), { disabled: !canAdd, title: canAdd ? '' : '先選一根有父骨與祖父骨的骨頭（例如 hand）' }));
  }

  cameraEditor(f) {
    const s = this.store, rig = s.rig;
    if (!rig.camera) return null;
    return section('相機（第一人稱預覽）',
      f.out('相機骨', () => rig.camera.bone ?? '（固定位置）'),
      f.num('垂直 FOV °', () => rig.camera.fov, { begin: () => s.beginEdit(), set: (v) => { rig.camera.fov = Math.min(150, Math.max(5, v)); s.emit('view'); }, end: () => s.endEdit('rig') }, { step: 1, digits: 1 }),
      btn('移除相機', () => s.commit(() => { rig.camera = null; }, 'rig'), { class: 'danger small' }));
  }
}

const uniqueIK = (rig, base) => {
  let n = base, i = 1;
  while (rig.ik.some((c) => c.name === n)) n = `${base}.${i++}`;
  return n;
};

// ---------------- actions + generators ----------------
export class ActionPanel extends Panel {
  constructor(el, store) {
    super(el, store);
    this.genKey = null;
    this.params = {};
  }
  structure() {
    const s = this.store;
    return [s.actionIdx, s.project.actions.map((a) => a.name).join('|'), JSON.stringify(s.action.markers), s.action.loop, this.genKey, boneNames(s.rig)].join('#');
  }
  render(f) {
    const s = this.store, a = s.action;
    const actEdit = (fn) => ({ begin: () => s.beginEdit(), set: (v) => { fn(v); s.refreshPose(); s.emit('action', 'pose'); }, end: () => s.endEdit('action') });
    const avail = Object.entries(GENERATORS).filter(([k]) => canGenerate(s.rig, k));
    if (!avail.some(([k]) => k === this.genKey)) this.genKey = avail[0]?.[0] ?? null;
    const g = this.genKey && GENERATORS[this.genKey];
    if (g) this.params[this.genKey] ??= { ...g.defaults };
    const params = g && this.params[this.genKey];
    return [
      section('動作 Action',
        h('div', { class: 'row' },
          f.select('', s.project.actions.map((x, i) => [String(i), `${x.name}${x.loop ? ' ⟳' : ''}`]), () => String(s.actionIdx), (v) => s.setAction(Number(v))),
          btn('＋', () => s.commit(() => {
            s.project.actions.push(newAction(uniqueAction(s.project, 'action'), { fps: a.fps }));
            s.actionIdx = s.project.actions.length - 1;
            s.frame = 0;
          }, 'action', 'anim', 'frame'), { title: '新增空白動作' }),
          btn('複製', () => s.commit(() => {
            const c = structuredClone(a);
            c.name = uniqueAction(s.project, `${a.name}_copy`);
            s.project.actions.splice(s.actionIdx + 1, 0, c);
            s.actionIdx += 1;
          }, 'action', 'anim')),
          btn('刪除', () => {
            if (s.project.actions.length < 2) return toast('至少要保留一個動作');
            if (confirm(`刪除動作 ${a.name}？`)) s.commit(() => { s.project.actions.splice(s.actionIdx, 1); s.actionIdx = Math.max(0, s.actionIdx - 1); }, 'action', 'anim');
          }, { class: 'danger' })),
        f.text('名稱', () => a.name, (v) => {
          v = v.trim();
          if (!v || s.project.actions.some((x) => x !== a && x.name === v)) return toast('名稱無效或重複');
          s.commit(() => { a.name = v; }, 'action');
        }),
        h('div', { class: 'grid3' },
          f.num('FPS', () => a.fps, actEdit((v) => { if (v > 0) a.fps = Math.round(v); }), { step: 1, digits: 0 }),
          f.num('開始', () => a.start, actEdit((v) => { if (v < a.end) a.start = Math.round(v); }), { step: 1, digits: 0 }),
          f.num('結束', () => a.end, actEdit((v) => { if (v > a.start) a.end = Math.round(v); }), { step: 1, digits: 0 })),
        f.check('循環動作（結束影格＝開始影格）', () => a.loop, (v) => s.commit(() => { a.loop = v; }, 'action', 'anim')),
        f.text('備註（給 AI 看的說明）', () => a.notes, (v) => s.commit(() => { a.notes = v; }, 'action'), { multiline: true, placeholder: '例如：左腳第 0 格著地、第 12 格換彈匣…' }),
        h('h4', {}, '標記 Markers'),
        ...a.markers.map((m, i) => h('div', { class: 'row spread marker' },
          h('button', { class: 'link', onclick: () => s.setFrame(m.frame) }, `#${m.frame}`), h('span', {}, m.name),
          btn('✕', () => s.commit(() => a.markers.splice(i, 1), 'action'), { class: 'small' }))),
        btn('＋ 在目前影格加標記', () => {
          const name = prompt('標記名稱（例如 contact_L、fire、mag_out）');
          if (name) s.commit(() => { a.markers.push({ frame: s.frame, name }); a.markers.sort((x, y) => x.frame - y.frame); }, 'action');
        }),
      ),
      section('動作產生器',
        !g ? h('p', { class: 'muted' }, '這個骨架沒有對應的產生器（需要範本的骨頭名稱）。') : [
          f.select('', avail.map(([k, v]) => [k, v.label]), () => this.genKey, (v) => { this.genKey = v; this.update(); }),
          h('p', { class: 'muted' }, '產生一個新的動作，之後可以照常微調關鍵影格。'),
          ...g.params.map((p) => f.num(p.label, () => params[p.key], { set: (v) => { params[p.key] = Math.min(p.max, Math.max(p.min, v)); } }, { step: p.step, digits: 3 })),
          h('div', { class: 'row' },
            btn('產生新動作', () => {
              let act;
              try { act = generate(s.rig, this.genKey, params); } catch (e) { return toast(`產生失敗：${e.message}`); }
              act.name = uniqueAction(s.project, act.name);
              s.commit(() => { s.project.actions.push(act); s.actionIdx = s.project.actions.length - 1; s.frame = act.start; }, 'action', 'anim', 'frame');
              toast(`已產生 ${act.name}`);
            }, { class: 'primary' }),
            btn('重設參數', () => { this.params[this.genKey] = { ...g.defaults }; this.key = null; this.update(); })),
        ]),
    ];
  }
}

const uniqueAction = (project, base) => {
  let n = base, i = 1;
  while (project.actions.some((a) => a.name === n)) n = `${base}.${String(i++).padStart(3, '0')}`;
  return n;
};

// ---------------- top bar ----------------
export function agentPrompt(fileName) {
  return [
    `請在 Blender 中還原 RigBridge 匯出檔「${fileName}」的骨架與所有動作。`,
    '1. 先讀檔案開頭的 README 與 conventions 欄位了解座標與單位（角度是「度」，Blender 用弧度）。',
    '2. 最快的做法：在 Blender 執行（例如透過 Blender MCP 的 execute_blender_code）：',
    '   import runpy',
    '   rb = runpy.run_path(r"<rigbridge_import.py 的完整路徑>")',
    `   rb["build"](r"<${fileName} 的完整路徑>")`,
    '3. 完成後回報：骨頭數量、建立的動作名稱與影格範圍，並把第一個動作設為作用中。',
    '4. 如果不能用匯入腳本，就照 README 的 MANUAL REBUILD 步驟自己寫腳本，鍵值插值與 Cycles 設定要一致。',
  ].join('\n');
}

/** Project from a .blend file (asks which armature when there are several); null if cancelled. */
async function projectFromBlend(file) {
  const bf = await readBlend(await file.arrayBuffer());
  const names = listArmatures(bf);
  if (!names.length) throw new Error('這個 .blend 裡沒有骨架物件');
  let name = names[0];
  if (names.length > 1) {
    const list = names.map((n, i) => `${i + 1}. ${n}`).join('\n');
    const ans = prompt(`這個 .blend 有 ${names.length} 個骨架，輸入要開啟的編號：\n${list}`, '1');
    if (ans === null) return null;
    name = names[Number(ans) - 1];
    if (!name) throw new Error(`沒有編號 ${ans}`);
  }
  const { data, model, warnings, addedKeys } = blendToFile(bf, name);
  return { project: fromFile(data), model, warnings, addedKeys };
}

export class TopBar {
  constructor(el, store, viewport) {
    const s = store;
    const fileOpen = h('input', { type: 'file', accept: '.json,.blend,application/json', hidden: true });
    fileOpen.addEventListener('change', async () => {
      const file = fileOpen.files[0];
      fileOpen.value = '';
      if (!file) return;
      try {
        if (/\.blend\d*$/i.test(file.name)) {
          const r = await projectFromBlend(file);
          if (!r) return;
          s.setProject(r.project);
          viewport.setModel(r.model);
          const { rig, actions } = r.project;
          const extras = [r.model.meshes.length && `${r.model.meshes.length} 個模型`, rig.camera && '相機', rig.ik.length && `${rig.ik.length} 條 IK`].filter(Boolean);
          toast(`已從 ${file.name} 匯入 ${rig.name}：${rig.bones.length} 根骨頭、${actions.length} 個動作${extras.length ? '、' + extras.join('、') : ''}${r.addedKeys ? `（補了 ${r.addedKeys} 個關鍵影格以貼合 Blender 曲線）` : ''}`);
          if (r.warnings.length) alert(`${file.name} 有部分內容無法匯入：\n\n• ${r.warnings.join('\n• ')}`);
          return;
        }
        s.setProject(fromFile(JSON.parse(await file.text())));
        viewport.setModel(null);
        toast(`已開啟 ${file.name}`);
      } catch (e) {
        alert(`無法開啟：${e.message}`);
      }
    });
    const refOpen = h('input', { type: 'file', accept: '.glb,.gltf', hidden: true });
    refOpen.addEventListener('change', () => { if (refOpen.files[0]) viewport.loadReference(refOpen.files[0]); refOpen.value = ''; });
    const tpl = h('select', {}, Object.entries(TEMPLATES).map(([k, t]) => h('option', { value: k }, t.label)));
    const modeBtns = { pose: h('button', { onclick: () => s.setMode('pose') }, '動畫'), rig: h('button', { onclick: () => s.setMode('rig') }, '骨架編輯') };
    const safe = (n) => n.replace(/[^\w.-]+/g, '_');
    const fileName = () => `${safe(s.project.name || 'rig')}.rigbridge.json`;
    const actionFileName = () => `${safe(s.project.name || 'rig')}_${safe(s.action.name)}.rigbridge.json`;
    const save = async (name, text, done, type) => {
      try {
        if (await download(name, text, type) && done) toast(done);
      } catch (e) {
        alert(`無法儲存：${e.message ?? e}`);
      }
    };
    const views = [['bones', '骨頭'], ['body', '身體'], ['ref', '參考模型'], ['camPreview', '相機預覽']].map(([k, label]) => {
      const b = h('button', { class: 'toggle', onclick: () => { s.view[k] = !s.view[k]; s.emit('view'); } }, label);
      b.dataset.k = k;
      return b;
    });
    const nameInput = h('input', { type: 'text', class: 'proj-name', title: '專案 / 骨架名稱（匯出的檔名與 Blender 物件名）' });
    nameInput.addEventListener('change', () => s.commit(() => { s.project.name = s.rig.name = nameInput.value.trim() || 'Armature'; }, 'rig'));
    el.replaceChildren(
      h('div', { class: 'brand' }, 'RigBridge'),
      nameInput,
      h('div', { class: 'seg' }, modeBtns.pose, modeBtns.rig),
      h('div', { class: 'group' }, tpl, btn('新專案', () => { if (confirm('建立新專案？目前專案會被取代（可用復原找回）。')) { s.setProject(newProject(tpl.value)); viewport.setModel(null); } })),
      h('div', { class: 'group' },
        btn('開啟…', () => fileOpen.click(), { title: '開啟 RigBridge JSON，或直接開 Blender .blend（骨架、動作、相機與模型）' }),
        btn('匯出 JSON', () => save(fileName(), JSON.stringify(toFile(s.project), null, 1), '已匯出，交給 AI 時一併附上匯入腳本'), { class: 'primary' }),
        btn('匯出目前 Action', () => save(actionFileName(), JSON.stringify(toFile({ ...s.project, actions: [s.action] }), null, 1), `已匯出 ${s.action.name}（含骨架）`),
          { title: '只匯出目前選取的動作，骨架資料仍保留以便匯入' }),
        btn('Blender 匯入腳本', () => save('rigbridge_import.py', importerSource, null, 'text/x-python')),
        btn('複製 AI 指示', async () => {
          try { await navigator.clipboard.writeText(agentPrompt(fileName())); toast('已複製給 AI agent 的指示'); } catch { prompt('複製以下文字：', agentPrompt(fileName())); }
        })),
      h('div', { class: 'group' }, btn('載入參考模型 (GLB)', () => refOpen.click())),
      h('div', { class: 'group' }, ...views),
      h('div', { class: 'group' }, btn('↶', () => s.undo(), { title: '復原 Ctrl+Z' }), btn('↷', () => s.redo(), { title: '重做 Ctrl+Shift+Z' })),
      ...updateButton(s),
      fileOpen, refOpen,
    );
    const sync = () => {
      for (const [m, b] of Object.entries(modeBtns)) b.classList.toggle('active', s.mode === m);
      for (const b of views) b.classList.toggle('on', !!s.view[b.dataset.k]);
      if (document.activeElement !== nameInput) nameInput.value = s.project.name || s.rig.name;
    };
    s.on(sync);
    sync();
  }
}

// ---------------- transport ----------------
export class Transport extends Panel {
  structure() { const s = this.store; return [s.playing, s.autoKey, s.gizmoMode, s.gizmoSpace, s.mode, !!s.clipboard].join('#'); }
  render(f) {
    const s = this.store;
    const tog = (label, on, fn, title) => h('button', { class: 'toggle' + (on ? ' on' : ''), onclick: fn, title }, label);
    const interpNow = () => {
      const t = s.targetBones();
      for (const ch of Object.entries(s.action.channels).filter(([b]) => !t || t.includes(b)).map(([, c]) => c)) {
        for (const keys of [...ch.rot, ...ch.loc]) {
          const k = keys.find((x) => x.f === normFrame(s.action, s.frame));
          if (k) return k.i;
        }
      }
      return '';
    };
    return [
      btn('⏮', () => jumpKey(s, -1), { title: '上一個關鍵 (↑)' }),
      btn(s.playing ? '⏸' : '▶', () => { s.playing = !s.playing; s.emit('play', 'sel'); }, { class: 'primary', title: '播放 (Space)' }),
      btn('⏭', () => jumpKey(s, 1), { title: '下一個關鍵 (↓)' }),
      f.num('影格', () => s.frame, { set: (v) => s.setFrame(v) }, { step: 1, digits: 0 }),
      h('span', { class: 'sep' }),
      btn('插入關鍵', () => s.keySelected(), { title: '選取骨頭（沒選則全身）I' }),
      btn('全身關鍵', () => s.keySelected(true), { title: 'Shift+I' }),
      btn('刪除關鍵', () => deleteKeys(s), { title: 'Delete' }),
      f.select('', [['', '插值…'], ...INTERPS.map((i) => [i, i])], interpNow, (v) => { if (v) s.commit(() => setInterpAt(s.action, s.frame, v, s.targetBones()), 'anim'); }),
      tog('自動關鍵', s.autoKey, () => { s.autoKey = !s.autoKey; s.emit('sel'); }, '改動姿勢時自動插入關鍵影格'),
      h('span', { class: 'sep' }),
      btn('複製姿勢', () => copyPose(s), { title: 'Ctrl+C：選取的骨頭或 IK 鏈（沒選＝全身）' }),
      btn('複製含子骨', () => copyPose(s, true), { title: 'Alt+C：連同所有子骨，例如手＋手指；選 IK 鏈＝整隻手臂' }),
      btn('貼上', () => s.pastePose(false), { disabled: !s.clipboard, title: 'Ctrl+V' }),
      btn('鏡像貼上', () => s.pastePose(true), { disabled: !s.clipboard, title: 'Ctrl+Shift+V：左右對調，做走路後半段很方便' }),
      h('span', { class: 'sep' }),
      tog('旋轉 R', s.gizmoMode === 'rotate', () => s.setGizmoMode('rotate')),
      tog('移動 G', s.gizmoMode === 'translate', () => s.setGizmoMode('translate')),
      tog(s.gizmoSpace === 'local' ? 'Local' : 'World', true, () => { s.gizmoSpace = s.gizmoSpace === 'local' ? 'world' : 'local'; s.emit('sel'); }, '切換 gizmo 座標 (Q)'),
    ];
  }
}

export function jumpKey(s, dir) {
  const frames = keyFrames(s.action, s.targetBones());
  const f = dir > 0 ? frames.find((x) => x > s.frame) : [...frames].reverse().find((x) => x < s.frame);
  if (f !== undefined) s.setFrame(f);
}

export function copyPose(s, withChildren = false) {
  const names = s.copyPose(withChildren);
  const what = !s.targetBones() ? '全身姿勢'
    : names.length === 1 ? names[0] : `${s.selIK ? `IK ${s.selIK}，` : ''}${names.length} 根骨頭`;
  toast(`已複製 ${what}`);
  s.emit('sel');
}

export function deleteKeys(s) {
  s.commit(() => deleteKeysAt(s.action, s.frame, s.targetBones()), 'anim');
}
