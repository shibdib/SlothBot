/*
 * Copyright for Bob "Shibdib" Sardinia - See license file for more information,(c) 2023.
 *
 * Pack ids and positions the way Overmind's packrat does, but only into
 * characters that survive JSON.stringify. The driver stringifies Memory.
 * Lone surrogates (U+D800–U+DFFF) become U+FFFD on that round trip, and
 * controls, quotes, and backslashes get longer when escaped. Room
 * coordinates use 7 bits so W64/N64 and the season map (up to 99) round trip.
 *
 * The save tick packs known fields in place so the driver's stringify walks
 * the short strings. The next tick (and a fresh parse) writes the plain
 * values back onto the same objects. That plain value is the heap cache:
 * reads after it are ordinary property loads. A repeated packed id is decoded
 * once. Per-field getters cost more to install than the stringify saved.
 * Old unpacked values are left alone. Unknown keys are never deleted.
 * Segments are not touched.
 */

'use strict';

const HEX24 = /^[0-9a-f]{24}$/;
const ROOM_NAME = /^([WE])(\d+)([NS])(\d+)$/;

// Safe BMP ranges: no controls, no " or \, no U+2028/U+2029, no surrogates.
const A1_LO = 0x100;
const A1_HI = 0x2027;
const A2_LO = 0x202A;
const A2_HI = 0xD7FF;
const B_LO = 0xE000;
const A1_N = A1_HI - A1_LO + 1;
const A2_N = A2_HI - A2_LO + 1;
const A12_N = A1_N + A2_N;
const SENTINEL = 0x7F;

const CREEP_IDS = {
    assignedSource: 1,
    containerID: 1,
    containerSite: 1,
    squadBreach: 1,
    target: 1,
    source: 1,
};
const CREEP_POS = {sitePos: 1};
const OTHER_IDS = {source: 1, harvester: 1, hubPower: 1, hubNuker: 1};
const OTHER_LISTS = {hubSpawns: 1, hubExts: 1, hubTowers: 1};
const ROOM_IDS = {
    hubLink: 1,
    controllerLink: 1,
    extractorContainer: 1,
    controllerContainer: 1,
};
const ROOM_POS = {bunkerHub: 1, labHub: 1, thoriumPos: 1};
const ROOM_TILES = {
    dynamicExtensionsPacked: 1,
    dynamicCorridorPacked: 1,
    dynamicSpecialPacked: 1,
};
const STRUCT_IDS = {container: 1, link: 1};
const STRUCT_POS = {accessReserved: 1, upgraderStand: 1};

const idCache = new Map();
const packCache = new Map();
const roomPack = new Map();
const roomUnpack = new Map();
const NIB = new Int16Array(128);
const TILE_CHAR = new Array(2500);
for (let i = 0; i < 128; i++) NIB[i] = -1;
for (let i = 0; i < 10; i++) NIB[48 + i] = i;
for (let i = 0; i < 6; i++) NIB[97 + i] = 10 + i;

let idHits = 0;
let idMisses = 0;

function encodeNum(n) {
    if (n < A1_N) return n + A1_LO;
    n -= A1_N;
    if (n < A2_N) return n + A2_LO;
    return (n - A2_N) + B_LO;
}

function decodeNum(c) {
    if (c >= A1_LO && c <= A1_HI) return c - A1_LO;
    if (c >= A2_LO && c <= A2_HI) return A1_N + (c - A2_LO);
    if (c >= B_LO && c <= 0xFFFF) return A12_N + (c - B_LO);
    return -1;
}

function isTile(x, y) {
    return (x | 0) === x && (y | 0) === y && x >= 0 && x <= 49 && y >= 0 && y <= 49;
}

function hex4toInt(s, i) {
    const a = NIB[s.charCodeAt(i)];
    const b = NIB[s.charCodeAt(i + 1)];
    const c = NIB[s.charCodeAt(i + 2)];
    const d = NIB[s.charCodeAt(i + 3)];
    if (!(a >= 0 && b >= 0 && c >= 0 && d >= 0)) return -1;
    return (a << 12) | (b << 8) | (c << 4) | d;
}

function unsafeIndex(c) {
    if (c < 0x20) return c;
    if (c === 0x22) return 32;
    if (c === 0x5C) return 33;
    if (c === SENTINEL) return 34;
    if (c === 0x2028) return 35;
    if (c === 0x2029) return 36;
    if (c >= 0xD800 && c <= 0xDFFF) return 37 + (c - 0xD800);
    return -1;
}

function indexToUnsafe(i) {
    if (i < 0 || i > 2084) return -1;
    if (i < 32) return i;
    if (i === 32) return 0x22;
    if (i === 33) return 0x5C;
    if (i === 34) return SENTINEL;
    if (i === 35) return 0x2028;
    if (i === 36) return 0x2029;
    return 0xD800 + (i - 37);
}

function packUint16(n) {
    if (n < 0x20 || n === 0x22 || n === 0x5C || n === SENTINEL
        || n === 0x2028 || n === 0x2029 || (n >= 0xD800 && n <= 0xDFFF)) {
        return String.fromCharCode(SENTINEL, 0xA0 + unsafeIndex(n));
    }
    return String.fromCharCode(n);
}

/**
 * 24-char hex id -> 6 JSON-safe characters (12 if a chunk must be escaped).
 * A value that is not a 24-char hex id is returned unchanged.
 */
function packId(id) {
    if (typeof id !== 'string' || id.length !== 24) return id;
    const cached = packCache.get(id);
    if (cached !== undefined) return cached;
    const n0 = hex4toInt(id, 0);
    const n1 = hex4toInt(id, 4);
    const n2 = hex4toInt(id, 8);
    const n3 = hex4toInt(id, 12);
    const n4 = hex4toInt(id, 16);
    const n5 = hex4toInt(id, 20);
    if ((n0 | n1 | n2 | n3 | n4 | n5) < 0) return id;
    const out = packUint16(n0) + packUint16(n1) + packUint16(n2)
        + packUint16(n3) + packUint16(n4) + packUint16(n5);
    packCache.set(id, out);
    return out;
}

function unpackSymbols(s, symbols) {
    let i = 0;
    const codes = [];
    for (let n = 0; n < symbols; n++) {
        if (i >= s.length) return null;
        let code = s.charCodeAt(i++);
        if (code === SENTINEL) {
            if (i >= s.length) return null;
            code = indexToUnsafe(s.charCodeAt(i++) - 0xA0);
            if (code < 0) return null;
        }
        codes.push(code);
    }
    return {codes: codes, next: i};
}

const HEX2 = new Array(256);
for (let i = 0; i < 256; i++) HEX2[i] = i.toString(16).padStart(2, '0');

function idFromCodes(codes) {
    return HEX2[codes[0] >>> 8] + HEX2[codes[0] & 255]
        + HEX2[codes[1] >>> 8] + HEX2[codes[1] & 255]
        + HEX2[codes[2] >>> 8] + HEX2[codes[2] & 255]
        + HEX2[codes[3] >>> 8] + HEX2[codes[3] & 255]
        + HEX2[codes[4] >>> 8] + HEX2[codes[4] & 255]
        + HEX2[codes[5] >>> 8] + HEX2[codes[5] & 255];
}

function unpackId(packed) {
    if (typeof packed !== 'string' || packed.length < 6 || packed.length > 12) return null;
    const got = unpackSymbols(packed, 6);
    if (!got || got.next !== packed.length) return null;
    return idFromCodes(got.codes);
}

function packIdList(ids) {
    if (!ids || !ids.length) return '';
    let out = '';
    for (let i = 0; i < ids.length; i++) {
        const p = packId(ids[i]);
        if (p === ids[i] && !HEX24.test(ids[i])) return null;
        out += p;
    }
    return out;
}

function unpackIdList(packed) {
    if (typeof packed !== 'string' || !packed.length) return null;
    const ids = [];
    let i = 0;
    while (i < packed.length) {
        const rest = packed.slice(i);
        const got = unpackSymbols(rest, 6);
        if (!got) return null;
        const id = idFromCodes(got.codes);
        if (!HEX24.test(id)) return null;
        ids.push(id);
        i += got.next;
    }
    return ids;
}

function packCoord(coord) {
    if (!coord || !isTile(coord.x, coord.y)) return null;
    return String.fromCharCode(encodeNum(coord.x + coord.y * 50));
}

function unpackCoord(ch) {
    if (typeof ch !== 'string' || ch.length !== 1) return null;
    const n = decodeNum(ch.charCodeAt(0));
    if (n < 0 || n > 2499) return null;
    return {x: n % 50, y: (n / 50) | 0};
}

function packCoordList(coords) {
    if (!coords || !coords.length) return '';
    const chars = new Array(coords.length);
    for (let i = 0; i < coords.length; i++) {
        const c = packCoord(coords[i]);
        if (!c) return null;
        chars[i] = c;
    }
    return chars.join('');
}

function unpackCoordList(packed) {
    if (typeof packed !== 'string') return null;
    const out = new Array(packed.length);
    for (let i = 0; i < packed.length; i++) {
        const c = unpackCoord(packed[i]);
        if (!c) return null;
        out[i] = c;
    }
    return out;
}

function packRoomName(name) {
    if (typeof name !== 'string') return null;
    const cached = roomPack.get(name);
    if (cached !== undefined) return cached;
    const m = ROOM_NAME.exec(name);
    if (!m) {
        roomPack.set(name, null);
        return null;
    }
    const x = +m[2];
    const y = +m[4];
    if ((x | 0) !== x || (y | 0) !== y || x < 0 || x > 127 || y < 0 || y > 127) {
        roomPack.set(name, null);
        return null;
    }
    let q;
    if (m[1] === 'W') q = m[3] === 'N' ? 0 : 1;
    else q = m[3] === 'N' ? 2 : 3;
    const num = (q << 14) | (x << 7) | y;
    const ch = String.fromCharCode(encodeNum(num));
    roomPack.set(name, ch);
    roomUnpack.set(ch, name);
    return ch;
}

function unpackRoomName(ch) {
    if (typeof ch !== 'string' || ch.length !== 1) return null;
    const cached = roomUnpack.get(ch);
    if (cached !== undefined) return cached;
    const num = decodeNum(ch.charCodeAt(0));
    if (num < 0 || num > 61923) {
        roomUnpack.set(ch, null);
        return null;
    }
    const q = (num >>> 14) & 3;
    const x = (num >>> 7) & 127;
    const y = num & 127;
    let name;
    if (q === 0) name = 'W' + x + 'N' + y;
    else if (q === 1) name = 'W' + x + 'S' + y;
    else if (q === 2) name = 'E' + x + 'N' + y;
    else name = 'E' + x + 'S' + y;
    roomPack.set(name, ch);
    roomUnpack.set(ch, name);
    return name;
}

function packPos(pos) {
    if (!pos || typeof pos.roomName !== 'string') return null;
    const c = packCoord(pos);
    const r = packRoomName(pos.roomName);
    if (!c || !r) return null;
    return c + r;
}

function unpackPos(packed) {
    if (typeof packed !== 'string' || packed.length !== 2) return null;
    const coord = unpackCoord(packed[0]);
    const room = unpackRoomName(packed[1]);
    if (!coord || !room) return null;
    return {x: coord.x, y: coord.y, roomName: room};
}

function packPosList(list) {
    if (!list || !list.length) return '';
    let out = '';
    for (let i = 0; i < list.length; i++) {
        const p = packPos(list[i]);
        if (!p) return null;
        out += p;
    }
    return out;
}

function unpackPosList(packed) {
    if (typeof packed !== 'string' || (packed.length % 2) !== 0) return null;
    const out = [];
    for (let i = 0; i < packed.length; i += 2) {
        const pos = unpackPos(packed.substr(i, 2));
        if (!pos) return null;
        out.push(pos);
    }
    return out;
}

/** x + y*50 integers, one safe character each. Null if any value is out of range. */
for (let i = 0; i < 2500; i++) TILE_CHAR[i] = String.fromCharCode(encodeNum(i));

function packTileNums(nums) {
    if (!nums || !nums.length) return '';
    const chars = new Array(nums.length);
    for (let i = 0; i < nums.length; i++) {
        const ch = TILE_CHAR[nums[i]];
        if (!ch) return null;
        chars[i] = ch;
    }
    return chars.join('');
}

function unpackTileNums(packed) {
    if (typeof packed !== 'string') return null;
    const out = new Array(packed.length);
    for (let i = 0; i < packed.length; i++) {
        const n = decodeNum(packed.charCodeAt(i));
        if (n < 0 || n > 2499) return null;
        out[i] = n;
    }
    return out;
}

function unpackIdChecked(s) {
    if (typeof s !== 'string') return s;
    if (idCache.has(s)) {
        idHits++;
        const hit = idCache.get(s);
        return hit === false ? s : hit;
    }
    idMisses++;
    const id = unpackId(s);
    if (!id || !HEX24.test(id) || packId(id) !== s) {
        idCache.set(s, false);
        return s;
    }
    idCache.set(s, id);
    return id;
}

function checked(packed, unpack, repack) {
    const value = unpack(packed);
    if (value == null) return packed;
    const again = repack(value);
    if (again !== packed) return packed;
    return value;
}

function unpackCoordChecked(s) {
    return checked(s, unpackCoord, packCoord);
}

function unpackPosChecked(s) {
    return checked(s, unpackPos, packPos);
}

function unpackAnyPos(s) {
    if (typeof s !== 'string') return s;
    if (s.length === 1) return unpackCoordChecked(s);
    if (s.length === 2) return unpackPosChecked(s);
    return s;
}

function unpackCoordListChecked(s) {
    return checked(s, unpackCoordList, packCoordList);
}

function unpackIdListChecked(s) {
    const ids = unpackIdList(s);
    if (!ids) return s;
    for (let i = 0; i < ids.length; i++) {
        if (!HEX24.test(ids[i])) return s;
    }
    if (packIdList(ids) !== s) return s;
    return ids;
}

function unpackTilesChecked(s) {
    return checked(s, unpackTileNums, packTileNums);
}

function packIdValue(v) {
    if (typeof v !== 'string' || v.length !== 24) return v;
    return packId(v);
}

function packIdListValue(v) {
    if (!Array.isArray(v) || !v.length) return v;
    for (let i = 0; i < v.length; i++) {
        if (typeof v[i] !== 'string' || v[i].length !== 24) return v;
    }
    const packed = packIdList(v);
    return packed == null ? v : packed;
}

function keyCount(v) {
    let n = 0;
    for (const k in v) n++;
    return n;
}

function packCoordValue(v) {
    if (typeof v === 'string' || !v || typeof v !== 'object') return v;
    if (!isTile(v.x, v.y) || keyCount(v) !== 2) return v;
    return packCoord(v) || v;
}

function packPosValue(v) {
    if (typeof v === 'string' || !v || typeof v !== 'object') return v;
    if (!isTile(v.x, v.y) || typeof v.roomName !== 'string' || keyCount(v) !== 3) return v;
    return packPos(v) || v;
}

function packAnyPosValue(v) {
    if (typeof v === 'string' || !v || typeof v !== 'object') return v;
    if (v.roomName) return packPosValue(v);
    return packCoordValue(v);
}

function packCoordListValue(v) {
    if (!Array.isArray(v) || !v.length) return v;
    const packed = packCoordList(v);
    return packed == null ? v : packed;
}

function putId(obj, key) {
    const v = obj[key];
    if (typeof v === 'string' && v.length === 24) obj[key] = packId(v);
}

function takeId(obj, key) {
    const v = obj[key];
    if (typeof v !== 'string' || v.length < 6 || v.length > 12) return;
    const id = unpackIdChecked(v);
    if (id !== v) obj[key] = id;
}

function putIdList(obj, key) {
    const v = obj[key];
    if (!Array.isArray(v) || !v.length) return;
    const packed = packIdListValue(v);
    if (typeof packed === 'string') obj[key] = packed;
}

function takeIdList(obj, key) {
    const v = obj[key];
    if (typeof v !== 'string' || v.length < 6) return;
    const ids = unpackIdListChecked(v);
    if (Array.isArray(ids)) obj[key] = ids;
}

function putPos(obj, key) {
    const v = obj[key];
    if (!v || typeof v !== 'object') return;
    const packed = packAnyPosValue(v);
    if (typeof packed === 'string') obj[key] = packed;
}

function takePos(obj, key) {
    const v = obj[key];
    if (typeof v !== 'string' || (v.length !== 1 && v.length !== 2)) return;
    const pos = unpackAnyPos(v);
    if (pos !== v) obj[key] = pos;
}

function putCoord(obj, key) {
    const v = obj[key];
    if (!v || typeof v !== 'object') return;
    const packed = packCoordValue(v);
    if (typeof packed === 'string') obj[key] = packed;
}

function takeCoord(obj, key) {
    const v = obj[key];
    if (typeof v !== 'string' || v.length !== 1) return;
    const coord = unpackCoordChecked(v);
    if (coord !== v) obj[key] = coord;
}

function putCoordList(obj, key) {
    const v = obj[key];
    if (!Array.isArray(v) || !v.length) return;
    const packed = packCoordListValue(v);
    if (typeof packed === 'string') obj[key] = packed;
}

function takeCoordList(obj, key) {
    const v = obj[key];
    if (typeof v !== 'string' || !v.length) return;
    const list = unpackCoordListChecked(v);
    if (Array.isArray(list)) obj[key] = list;
}

function putTiles(obj, key) {
    const v = obj[key];
    if (!Array.isArray(v) || !v.length) return;
    const packed = packTileNums(v);
    if (packed) obj[key] = packed;
}

function takeTiles(obj, key) {
    const v = obj[key];
    if (typeof v !== 'string' || !v.length) return;
    const nums = unpackTilesChecked(v);
    if (Array.isArray(nums)) obj[key] = nums;
}

function compressOther(other) {
    putId(other, 'source');
    putId(other, 'harvester');
    putId(other, 'hubPower');
    putId(other, 'hubNuker');
    putIdList(other, 'hubSpawns');
    putIdList(other, 'hubExts');
    putIdList(other, 'hubTowers');
}

function compressCreep(mem) {
    if (!mem || typeof mem !== 'object') return;
    putId(mem, 'assignedSource');
    putId(mem, 'containerID');
    putId(mem, 'containerSite');
    putId(mem, 'squadBreach');
    putId(mem, 'target');
    putId(mem, 'source');
    putPos(mem, 'sitePos');
    if (mem.other && typeof mem.other === 'object') compressOther(mem.other);
}

function compressLayer(layer) {
    if (layer && typeof layer === 'object') putTiles(layer, 'packed');
}

function compressAnchors(anchors) {
    if (!anchors || typeof anchors !== 'object') return;
    putCoord(anchors, 'hub');
    putCoord(anchors, 'lab');
    putCoordList(anchors, 'towers');
}

function compressPlan(plan) {
    if (!plan || typeof plan !== 'object') return;
    if (plan.anchors) compressAnchors(plan.anchors);
    const layers = plan.layers;
    if (!layers || typeof layers !== 'object') return;
    for (const name in layers) compressLayer(layers[name]);
}

function compressStructValue(val) {
    if (!val || typeof val !== 'object') return;
    putId(val, 'container');
    putId(val, 'link');
    putCoord(val, 'accessReserved');
    putCoord(val, 'upgraderStand');
}

function compressStruct(mem) {
    if (!mem || typeof mem !== 'object') return;
    const keys = Object.keys(mem);
    for (let i = 0; i < keys.length; i++) {
        const key = keys[i];
        let slot = key;
        if (key.length === 24) {
            const packed = packId(key);
            if (packed !== key && mem[packed] === undefined) {
                mem[packed] = mem[key];
                delete mem[key];
                slot = packed;
            }
        }
        compressStructValue(mem[slot]);
    }
}

function compressRoom(mem) {
    if (!mem || typeof mem !== 'object') return;
    putId(mem, 'hubLink');
    putId(mem, 'controllerLink');
    putId(mem, 'extractorContainer');
    putId(mem, 'controllerContainer');
    putPos(mem, 'bunkerHub');
    putPos(mem, 'labHub');
    putPos(mem, 'thoriumPos');
    putCoordList(mem, 'towerHubs');
    putTiles(mem, 'dynamicExtensionsPacked');
    putTiles(mem, 'dynamicCorridorPacked');
    putTiles(mem, 'dynamicSpecialPacked');
    if (mem._structureMemory) compressStruct(mem._structureMemory);
    if (mem.plan) compressPlan(mem.plan);
}

function restoreOther(other) {
    takeId(other, 'source');
    takeId(other, 'harvester');
    takeId(other, 'hubPower');
    takeId(other, 'hubNuker');
    takeIdList(other, 'hubSpawns');
    takeIdList(other, 'hubExts');
    takeIdList(other, 'hubTowers');
}

function restoreCreep(mem) {
    if (!mem || typeof mem !== 'object') return;
    takeId(mem, 'assignedSource');
    takeId(mem, 'containerID');
    takeId(mem, 'containerSite');
    takeId(mem, 'squadBreach');
    takeId(mem, 'target');
    takeId(mem, 'source');
    takePos(mem, 'sitePos');
    if (mem.other && typeof mem.other === 'object') restoreOther(mem.other);
}

function restoreLayer(layer) {
    if (layer && typeof layer === 'object') takeTiles(layer, 'packed');
}

function restoreAnchors(anchors) {
    if (!anchors || typeof anchors !== 'object') return;
    takeCoord(anchors, 'hub');
    takeCoord(anchors, 'lab');
    takeCoordList(anchors, 'towers');
}

function restorePlan(plan) {
    if (!plan || typeof plan !== 'object') return;
    if (plan.anchors) restoreAnchors(plan.anchors);
    const layers = plan.layers;
    if (!layers || typeof layers !== 'object') return;
    for (const name in layers) restoreLayer(layers[name]);
}

function restoreStruct(mem) {
    if (!mem || typeof mem !== 'object') return;
    const keys = Object.keys(mem);
    for (let i = 0; i < keys.length; i++) {
        const key = keys[i];
        let slot = key;
        if (key.length !== 24) {
            const id = unpackIdChecked(key);
            if (typeof id === 'string' && id.length === 24 && id !== key && mem[id] === undefined) {
                mem[id] = mem[key];
                delete mem[key];
                slot = id;
            }
        }
        const val = mem[slot];
        if (!val || typeof val !== 'object') continue;
        takeId(val, 'container');
        takeId(val, 'link');
        takeCoord(val, 'accessReserved');
        takeCoord(val, 'upgraderStand');
    }
}

function restoreRoom(mem) {
    if (!mem || typeof mem !== 'object') return;
    takeId(mem, 'hubLink');
    takeId(mem, 'controllerLink');
    takeId(mem, 'extractorContainer');
    takeId(mem, 'controllerContainer');
    takePos(mem, 'bunkerHub');
    takePos(mem, 'labHub');
    takePos(mem, 'thoriumPos');
    takeCoordList(mem, 'towerHubs');
    takeTiles(mem, 'dynamicExtensionsPacked');
    takeTiles(mem, 'dynamicCorridorPacked');
    takeTiles(mem, 'dynamicSpecialPacked');
    if (mem._structureMemory) restoreStruct(mem._structureMemory);
    if (mem.plan) restorePlan(mem.plan);
}

function walkCreepsAndRooms(memory, creepFn, roomFn) {
    const creeps = memory.creeps;
    if (creeps && typeof creeps === 'object') {
        for (const name in creeps) creepFn(creeps[name]);
    }
    const rooms = memory.rooms;
    if (rooms && typeof rooms === 'object') {
        for (const name in rooms) roomFn(rooms[name]);
    }
}

/**
 * Restore packed fields to plain values and remember that this Memory has
 * been migrated. The plain value stays on the heap, so later reads do not
 * unpack. Old unpacked values are left in place. Nothing is deleted.
 */
function adoptMemory(memory) {
    if (!memory || typeof memory !== 'object') return memory;
    if (!memory._memPack || memory._memPack.v !== 1) memory._memPack = {v: 1};
    walkCreepsAndRooms(memory, restoreCreep, restoreRoom);
    return memory;
}

/**
 * Pack known fields in place so the driver's stringify walks short strings.
 * Unknown keys stay put. The next tick's adopt restores plain values.
 */
function compressMemory(memory) {
    if (!memory || typeof memory !== 'object') return memory;
    // Set this before the walk. A partial pack still has to be restored.
    if (typeof global !== 'undefined') global._memPacked = memory;
    walkCreepsAndRooms(memory, compressCreep, compressRoom);
    return memory;
}

function readId(mem, key) {
    if (!mem) return undefined;
    const v = mem[key];
    if (typeof v !== 'string') return v;
    if (v.length === 24) return v;
    const id = unpackIdChecked(v);
    if (id !== v) mem[key] = id;
    return mem[key];
}

function readPos(mem, key) {
    if (!mem) return undefined;
    const v = mem[key];
    if (v && typeof v === 'object') return v;
    if (typeof v !== 'string') return v;
    const pos = unpackAnyPos(v);
    if (pos !== v) mem[key] = pos;
    return mem[key];
}

function readTiles(layer) {
    if (!layer) return null;
    const v = layer.packed;
    if (Array.isArray(v) || typeof v !== 'string') return v;
    const nums = unpackTilesChecked(v);
    if (Array.isArray(nums)) layer.packed = nums;
    return layer.packed;
}

function cacheStats() {
    return {idHits: idHits, idMisses: idMisses, idCache: idCache.size};
}

function _resetForTest() {
    idCache.clear();
    packCache.clear();
    roomPack.clear();
    roomUnpack.clear();
    idHits = 0;
    idMisses = 0;
}

module.exports = {
    packId: packId,
    unpackId: unpackId,
    packIdList: packIdList,
    unpackIdList: unpackIdList,
    packCoord: packCoord,
    unpackCoord: unpackCoord,
    packCoordList: packCoordList,
    unpackCoordList: unpackCoordList,
    packPos: packPos,
    unpackPos: unpackPos,
    packPosList: packPosList,
    unpackPosList: unpackPosList,
    packRoomName: packRoomName,
    unpackRoomName: unpackRoomName,
    packTileNums: packTileNums,
    unpackTileNums: unpackTileNums,
    adoptMemory: adoptMemory,
    compressMemory: compressMemory,
    readId: readId,
    readPos: readPos,
    readTiles: readTiles,
    cacheStats: cacheStats,
    _resetForTest: _resetForTest,
};
