// Minimal reader for Blender .blend files. Block headers follow Blender's own
// scripts/modules/_blendfile_header.py (legacy 4/8-byte pointer headers and the 5.x large header);
// struct layouts come from the file's own DNA1 block, so fields are always looked up by name.
//
// Pointers are scoped like Blender's reader resolves them: an ID pointer names an ID block anywhere in the
// file, a data pointer names one of the DATA blocks written after the same ID (Blender 5.x reuses data
// addresses across IDs), falling back to any DATA block for data shared between IDs.
import { decompress as zstdDecompress } from 'fzstd';

export class BlendError extends Error {}
const fail = (msg) => { throw new BlendError(msg); };

const ascii = (b, from, to) => String.fromCharCode(...b.subarray(from, to));
const utf8 = new TextDecoder();

async function gunzip(bytes) {
  const stream = new Blob([bytes]).stream().pipeThrough(new DecompressionStream('gzip'));
  return new Uint8Array(await new Response(stream).arrayBuffer());
}

/** Parse a .blend (plain, gzip or zstd compressed) from an ArrayBuffer / Uint8Array. */
export async function readBlend(buffer) {
  let bytes = buffer instanceof Uint8Array ? buffer : new Uint8Array(buffer);
  if (bytes[0] === 0x1f && bytes[1] === 0x8b) bytes = await gunzip(bytes);
  else if (bytes[0] === 0x28 && bytes[1] === 0xb5 && bytes[2] === 0x2f && bytes[3] === 0xfd) bytes = zstdDecompress(bytes);
  return new BlendFile(bytes);
}

/** A pointer read from a struct: address, the ID scope it was read in, and whether it (or its elements) name IDs. */
class Ptr {
  constructor(addr, scope, id, elemId) {
    this.addr = addr;
    this.scope = scope;
    this.id = id;
    this.elemId = elemId;
  }
}

export class BlendFile {
  constructor(bytes) {
    if (bytes.length < 12 || ascii(bytes, 0, 7) !== 'BLENDER') fail('不是 Blender 檔案');
    this.bytes = new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength); // plain view: slice() must copy (Node Buffers don't)
    this.dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    let pos;
    const b7 = String.fromCharCode(bytes[7]);
    if (b7 === '_' || b7 === '-') {
      this.formatVersion = 0;
      this.ptrSize = b7 === '_' ? 4 : 8;
      this.le = bytes[8] === 0x76; // 'v' little, 'V' big
      this.version = Number(ascii(bytes, 9, 12));
      pos = 12;
    } else {
      if (ascii(bytes, 7, 10) !== '17-') fail('無法辨識的 .blend 檔頭');
      this.formatVersion = Number(ascii(bytes, 10, 12));
      if (this.formatVersion !== 1 || bytes[12] !== 0x76) fail(`不支援的 .blend 檔案格式版本 ${this.formatVersion}`);
      this.ptrSize = 8;
      this.le = true;
      this.version = Number(ascii(bytes, 13, 17));
      pos = 17;
    }
    this.blocks = [];
    this.idByAddr = new Map(); // non-DATA blocks (IDs, GLOB, ...)
    this.dataByAddr = new Map(); // first DATA block per address (shared data fallback)
    this.scopes = []; // per ID: Map addr -> its DATA blocks
    let scope = -1;
    while (pos + 8 <= bytes.length) {
      const code = ascii(bytes, pos, pos + 4).replace(/\0+$/, '');
      if (code === 'ENDB') break;
      const h = this.#blockHeader(pos);
      const block = { code, ...h, offset: pos + h.headerSize };
      if (block.offset + block.size > bytes.length) fail('.blend 檔案不完整（區塊超出檔尾）');
      if (code === 'DATA') {
        if (scope < 0) this.scopes[(scope = 0)] = new Map();
        block.scope = scope;
        if (block.addr && !this.scopes[scope].has(block.addr)) this.scopes[scope].set(block.addr, block);
        if (block.addr && !this.dataByAddr.has(block.addr)) this.dataByAddr.set(block.addr, block);
      } else {
        this.scopes[(scope = this.scopes.length)] = new Map();
        block.scope = scope;
        if (block.addr && !this.idByAddr.has(block.addr)) this.idByAddr.set(block.addr, block);
      }
      this.blocks.push(block);
      pos = block.offset + block.size;
    }
    const dna = this.blocks.find((b) => b.code === 'DNA1') || fail('.blend 缺少 DNA1 區塊');
    this.#readDNA(dna);
  }

  #blockHeader(p) {
    const { dv, le } = this;
    if (this.formatVersion === 1) {
      return { sdna: dv.getInt32(p + 4, le), addr: dv.getBigUint64(p + 8, le), size: Number(dv.getBigInt64(p + 16, le)), count: Number(dv.getBigInt64(p + 24, le)), headerSize: 32 };
    }
    if (this.ptrSize === 4) {
      return { size: dv.getInt32(p + 4, le), addr: BigInt(dv.getUint32(p + 8, le)), sdna: dv.getInt32(p + 12, le), count: dv.getInt32(p + 16, le), headerSize: 20 };
    }
    return { size: dv.getInt32(p + 4, le), addr: dv.getBigUint64(p + 8, le), sdna: dv.getInt32(p + 16, le), count: dv.getInt32(p + 20, le), headerSize: 24 };
  }

  #readDNA(block) {
    const { bytes, dv, le } = this;
    const start = block.offset;
    let p = start;
    const tag = (t) => { if (ascii(bytes, p, p + 4) !== t) fail(`DNA 損毀（缺少 ${t}）`); p += 4; };
    const align = () => { p = start + ((p - start + 3) & ~3); };
    const strings = () => {
      const n = dv.getInt32(p, le); p += 4;
      const out = new Array(n);
      for (let i = 0; i < n; i++) {
        const end = bytes.indexOf(0, p);
        out[i] = ascii(bytes, p, end);
        p = end + 1;
      }
      align();
      return out;
    };
    tag('SDNA'); tag('NAME');
    const names = strings();
    tag('TYPE');
    const types = strings();
    tag('TLEN');
    const tlen = types.map((_, i) => dv.getInt16(p + i * 2, le));
    p += types.length * 2;
    align();
    tag('STRC');
    const n = dv.getInt32(p, le); p += 4;
    this.structs = [];
    this.structByName = new Map();
    const raw = [];
    for (let i = 0; i < n; i++) {
      const type = dv.getInt16(p, le), nf = dv.getInt16(p + 2, le);
      p += 4;
      const fields = [];
      for (let j = 0; j < nf; j++, p += 4) fields.push([dv.getInt16(p, le), dv.getInt16(p + 2, le)]);
      raw.push([type, fields]);
    }
    const structTypes = new Set(raw.map(([t]) => types[t]));
    // ID types: structs that start with `ID id` (plus ID itself, e.g. DriverTarget.id)
    const idTypes = new Set(['ID', ...raw.filter(([, f]) => f.length && types[f[0][0]] === 'ID' && !names[f[0][1]].startsWith('*')).map(([t]) => types[t])]);
    for (const [type, fields] of raw) {
      let offset = 0;
      const fieldMap = new Map();
      for (const [ft, fn] of fields) {
        const full = names[fn];
        const isPtr = full[0] === '*' || full.startsWith('(*');
        const depth = full.match(/^\**/)[0].length;
        const dims = full.startsWith('(*') ? [] : [...full.matchAll(/\[(\d+)\]/g)].map((m) => Number(m[1]));
        const count = dims.reduce((a, d) => a * d, 1);
        const typeName = types[ft];
        const size = (isPtr ? this.ptrSize : tlen[ft]) * count;
        const name = full.match(/\w+/)[0];
        fieldMap.set(name, {
          name, type: typeName, offset, size, isPtr, dims, count,
          elem: isPtr ? this.ptrSize : tlen[ft],
          isStruct: !isPtr && structTypes.has(typeName),
          isIdPtr: depth === 1 && idTypes.has(typeName),
          elemIsId: depth === 2 && idTypes.has(typeName),
        });
        offset += size;
      }
      const s = { name: types[type], size: tlen[type], fields: fieldMap };
      this.structs.push(s);
      this.structByName.set(s.name, s);
    }
  }

  ptrAt(off) {
    return this.ptrSize === 8 ? this.dv.getBigUint64(off, this.le) : BigInt(this.dv.getUint32(off, this.le));
  }

  #ptr(off, scope, id, elemId = false) {
    const addr = this.ptrAt(off);
    return addr ? new Ptr(addr, scope, id, elemId) : null;
  }

  #scalar(type, size, off) {
    const { dv, le } = this;
    if (type === 'float') return dv.getFloat32(off, le);
    if (type === 'double') return dv.getFloat64(off, le);
    const unsigned = type[0] === 'u' || type === 'bool';
    switch (size) {
      case 1: return unsigned ? dv.getUint8(off) : dv.getInt8(off);
      case 2: return unsigned ? dv.getUint16(off, le) : dv.getInt16(off, le);
      case 4: return unsigned ? dv.getUint32(off, le) : dv.getInt32(off, le);
      case 8: return Number(unsigned ? dv.getBigUint64(off, le) : dv.getBigInt64(off, le));
      default: return undefined;
    }
  }

  /** Read one struct field at absolute offset `base`: number, string (char[]), Ptr (null if 0), StructView, or arrays of those. */
  readField(f, base, scope) {
    const at = (i) => base + i * f.elem;
    if (f.isPtr) {
      const one = (off) => this.#ptr(off, scope, f.isIdPtr, f.elemIsId);
      return f.count === 1 ? one(base) : Array.from({ length: f.count }, (_, i) => one(at(i)));
    }
    if (f.isStruct) {
      const s = this.structByName.get(f.type);
      return f.count === 1 ? new StructView(this, s, base, scope) : Array.from({ length: f.count }, (_, i) => new StructView(this, s, at(i), scope));
    }
    if (f.type === 'char' && f.dims.length === 1) return this.cstring(base, f.count);
    if (f.count === 1) return this.#scalar(f.type, f.elem, base);
    return Array.from({ length: f.count }, (_, i) => this.#scalar(f.type, f.elem, at(i)));
  }

  cstring(off, max) {
    const sub = this.bytes.subarray(off, off + max);
    const end = sub.indexOf(0);
    return utf8.decode(end < 0 ? sub : sub.subarray(0, end));
  }

  block(ptr) {
    if (!ptr) return null;
    if (ptr.id) return this.idByAddr.get(ptr.addr) || null;
    return this.scopes[ptr.scope]?.get(ptr.addr) || this.dataByAddr.get(ptr.addr) || this.idByAddr.get(ptr.addr) || null;
  }

  /** View of a whole block (its own struct type). */
  view(block) {
    const s = this.structs[block.sdna];
    return s ? new StructView(this, s, block.offset, block.scope) : null;
  }

  /** Struct stored at `ptr` (typed by its block, or by `typeName` for untyped data). */
  deref(ptr, typeName) {
    const b = this.block(ptr);
    if (!b) return null;
    const s = typeName ? this.structByName.get(typeName) : this.structs[b.sdna];
    return s ? new StructView(this, s, b.offset, b.scope) : null;
  }

  /** All structs of the array block at `ptr` (e.g. BezTriple *bezt). */
  derefArray(ptr, count) {
    const b = this.block(ptr);
    if (!b) return [];
    const s = this.structs[b.sdna];
    const n = Math.min(count ?? b.count, Math.floor(b.size / s.size));
    return Array.from({ length: n }, (_, i) => new StructView(this, s, b.offset + i * s.size, b.scope));
  }

  /** Pointers stored in a `T **array` block with `count` entries (nulls kept, so indices match slots). */
  ptrs(ptr, count) {
    const b = this.block(ptr);
    const n = b ? Math.min(count, Math.floor(b.size / this.ptrSize)) : 0;
    return Array.from({ length: count }, (_, i) => (i < n ? this.#ptr(b.offset + i * this.ptrSize, b.scope, ptr.elemId) : null));
  }

  /** Elements of a `T **array` with `count` entries (missing ones skipped). */
  derefPtrArray(ptr, count) {
    return this.ptrs(ptr, count).map((p) => this.deref(p)).filter(Boolean);
  }

  /** Copy of a raw numeric array block (Float32Array, Int32Array, Uint8Array, ...); null if missing. */
  typed(ptr, Type, count) {
    const b = this.block(ptr);
    if (!b) return null;
    const size = Type.BYTES_PER_ELEMENT;
    const n = Math.min(count ?? Infinity, Math.floor(b.size / size));
    if (this.le || size === 1) return new Type(this.bytes.slice(b.offset, b.offset + n * size).buffer);
    const out = new Type(n);
    const get = Type === Float32Array ? 'getFloat32' : Type === Int32Array ? 'getInt32' : Type === Uint32Array ? 'getUint32' : Type === Int16Array ? 'getInt16' : 'getUint16';
    for (let i = 0; i < n; i++) out[i] = this.dv[get](b.offset + i * size, false);
    return out;
  }

  string(ptr) {
    const b = this.block(ptr);
    return b ? this.cstring(b.offset, b.size) : '';
  }

  /** Numeric value of custom property `name` in an IDProperty group (ID.properties, PoseChannel.prop); undefined if absent. */
  idProp(groupPtr, name) {
    const group = this.deref(groupPtr);
    if (!group) return undefined;
    const p = this.list(group.get('data').get('group')).find((x) => x.get('name') === name);
    if (!p) return undefined;
    const data = p.get('data');
    const raw = new DataView(new ArrayBuffer(8));
    raw.setInt32(0, data.get('val'), true);
    raw.setInt32(4, data.get('val2'), true);
    switch (p.get('type')) {
      case 1: case 13: return data.get('val'); // int, bool
      case 2: return raw.getFloat32(0, true); // float
      case 8: return raw.getFloat64(0, true); // double
      default: return undefined;
    }
  }

  /** Items of a ListBase (follows `next`). */
  list(listBase) {
    const out = [];
    const seen = new Set();
    let v = this.deref(listBase?.get('first'));
    while (v && !seen.has(v.offset)) {
      seen.add(v.offset);
      out.push(v);
      v = this.deref(v.get('next'));
    }
    return out;
  }

  /** ID blocks with a two-letter code, e.g. 'OB', 'AR', 'AC'. */
  ids(code) {
    return this.blocks.filter((b) => b.code === code).map((b) => this.view(b));
  }
}

export class StructView {
  constructor(bf, struct, offset, scope) {
    this.bf = bf;
    this.struct = struct;
    this.offset = offset;
    this.scope = scope;
  }

  has(name) {
    return this.struct.fields.has(name);
  }

  /** Field value; falls back to a leading nested struct (DNA's "base struct" pattern, e.g. ModifierData). */
  get(name) {
    const f = this.struct.fields.get(name);
    if (f) return this.bf.readField(f, this.offset + f.offset, this.scope);
    const base = this.struct.fields.values().next().value;
    return base?.isStruct && base.count === 1 ? this.bf.readField(base, this.offset, this.scope).get(name) : undefined;
  }

  deref(name, typeName) {
    return this.bf.deref(this.get(name), typeName);
  }

  /** ID name without its two-letter type prefix. */
  get idName() {
    return this.get('id').get('name').slice(2);
  }
}
