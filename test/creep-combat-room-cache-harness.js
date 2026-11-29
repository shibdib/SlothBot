/*
 * creep-combat-room-cache: findClosestEnemy reads hostile lists from a
 * per-room, per-tick cache. Results must match a reference copy of the old
 * per-creep logic, each rampart check and lookFor must run once per object per
 * tick, and a new Game.time must invalidate the cache.
 * Does not need the Screeps VM.
 * Run: node test/creep-combat-room-cache-harness.js
 */

'use strict';

const fs = require('fs');
const path = require('path');
const vm = require('vm');

const ROOT = path.resolve(__dirname, '..');
const FILE = path.join(ROOT, 'default/prototypes/prototype.creepCombat.js');
const ROOM_NAME = 'W1N1';
const MY_USERNAME = 'Shibdib';
const NON_TARGET = ['keeperLair', 'controller', 'powerBank'];
const IMPORTANT = new Set(['spawn', 'storage', 'terminal', 'lab', 'nuker', 'powerSpawn', 'factory', 'invaderCore']);

let failed = 0;
let passed = 0;
function assert(cond, msg) {
    if (cond) {
        passed++;
        return;
    }
    failed++;
    console.error('FAIL ' + msg);
}

class Creep {}
class Structure {}
Structure.prototype.isActive = function () { return true; };
Creep.prototype.hasActiveBodyparts = function (type) {
    return this.body.some((p) => p.type === type && p.hits > 0);
};

let calls = {rampart: Object.create(null), look: Object.create(null)};
function resetCalls() {
    calls = {rampart: Object.create(null), look: Object.create(null)};
}

function countOf(list, body) {
    return body.filter((p) => p.type === list && p.hits > 0).length;
}

Object.assign(global, {
    Creep,
    Structure,
    MY_USERNAME,
    FRIENDLIES: [],
    MY_ROOMS: [],
    ATTACK: 'attack',
    RANGED_ATTACK: 'ranged_attack',
    HEAL: 'heal',
    WORK: 'work',
    MOVE: 'move',
    LOOK_STRUCTURES: 'structure',
    STRUCTURE_RAMPART: 'rampart',
    STRUCTURE_TOWER: 'tower',
    STRUCTURE_SPAWN: 'spawn',
    STRUCTURE_STORAGE: 'storage',
    STRUCTURE_EXTENSION: 'extension',
    STRUCTURE_INVADER_CORE: 'invaderCore',
    STRUCTURE_TERMINAL: 'terminal',
    STRUCTURE_LAB: 'lab',
    STRUCTURE_NUKER: 'nuker',
    STRUCTURE_POWER_SPAWN: 'powerSpawn',
    STRUCTURE_FACTORY: 'factory',
    STRUCTURE_KEEPER_LAIR: 'keeperLair',
    STRUCTURE_CONTROLLER: 'controller',
    STRUCTURE_POWER_BANK: 'powerBank',
    Memory: {},
    INTEL: {},
    Game: {time: 1000, rooms: {}, flags: {}, getObjectById: () => null},
    log: {w() {}, e() {}, d() {}},
    structMy: (s) => !!s.my,
    structOwner: (s) => (s.owner && s.owner.username) || undefined,
    isFriendlyCombatRoom: () => false,
    isStrongholdRoom: () => false,
    abilityPower: (body) => ({
        attack: 30 * countOf('attack', body),
        effectiveHeal: 12 * countOf('heal', body),
        defense: 0,
    }),
});

// The prototype file is loaded as-is. Its external module requires are stubbed.
function loadPrototype() {
    const src = fs.readFileSync(FILE, 'utf8');
    const noop = () => undefined;
    const stub = new Proxy({}, {get: () => noop});
    const mod = {exports: {}};
    vm.runInThisContext(
        '(function (require, module, exports) {\n' + src + '\n})',
        {filename: FILE}
    )(() => stub, mod, mod.exports);
}
loadPrototype();

function makePos(room, x, y, tag) {
    return {
        x: x,
        y: y,
        roomName: room.name,
        getRangeTo(t) {
            const p = t.pos || t;
            return Math.max(Math.abs(this.x - p.x), Math.abs(this.y - p.y));
        },
        isEqualTo(t) {
            const p = t.pos || t;
            return p.x === this.x && p.y === this.y;
        },
        checkForRampart() {
            calls.rampart[tag] = (calls.rampart[tag] || 0) + 1;
            return room.impassibleStructures.find((s) =>
                s.structureType === STRUCTURE_RAMPART && s.pos.x === x && s.pos.y === y) || null;
        },
        lookFor() {
            calls.look[tag] = (calls.look[tag] || 0) + 1;
            return room.impassibleStructures.filter((s) => s.pos.x === x && s.pos.y === y);
        },
    };
}

function makeCreep(room, id, x, y, parts, owner, mine) {
    const c = new Creep();
    Object.assign(c, {
        id: id,
        name: id,
        room: room,
        body: parts.map((t) => ({type: t, hits: 100})),
        my: !!mine,
        owner: owner ? {username: owner} : undefined,
        memory: {},
        pos: makePos(room, x, y, id),
    });
    return c;
}

function makeStructure(room, id, type, x, y, opts) {
    return Object.assign(Object.create(Structure.prototype), {
        id: id,
        structureType: type,
        room: room,
        my: !!opts.my,
        owner: opts.owner ? {username: opts.owner} : undefined,
        pos: makePos(room, x, y, id),
    });
}

function buildWorld() {
    const room = {name: ROOM_NAME, hostileCreeps: [], impassibleStructures: [], myCreeps: []};
    global.Game.rooms[ROOM_NAME] = room;
    const S = (id, type, x, y, opts) => makeStructure(room, id, type, x, y, opts);
    room.impassibleStructures = [
        S('ram2', STRUCTURE_RAMPART, 12, 10, {owner: 'enemy'}),
        S('st1', STRUCTURE_STORAGE, 12, 10, {owner: 'enemy'}),
        S('t1', STRUCTURE_TOWER, 11, 11, {owner: 'enemy'}),
        S('sp1', STRUCTURE_SPAWN, 25, 25, {owner: 'enemy'}),
        S('e1', STRUCTURE_EXTENSION, 33, 30, {owner: 'enemy'}),
        S('ram4', STRUCTURE_RAMPART, 20, 20, {owner: 'enemy'}),
        S('ram5', STRUCTURE_RAMPART, 40, 40, {owner: 'enemy'}),
        S('st2', STRUCTURE_STORAGE, 3, 3, {owner: MY_USERNAME, my: true}),
    ];
    room.hostileCreeps = [
        makeCreep(room, 'h1', 10, 10, ['attack', 'move'], 'enemy'),
        makeCreep(room, 'h2', 12, 10, ['heal', 'heal', 'move'], 'enemy'),
        makeCreep(room, 'h3', 30, 30, ['ranged_attack', 'move'], 'enemy'),
        makeCreep(room, 'h4', 20, 20, ['attack', 'move'], 'enemy'),
        makeCreep(room, 'h5', 49, 20, ['attack', 'move'], 'enemy'),
    ];
    const mine = [
        makeCreep(room, 'm1', 5, 5, ['attack', 'move'], MY_USERNAME, true),
        makeCreep(room, 'm2', 12, 12, ['ranged_attack', 'move'], MY_USERNAME, true),
        makeCreep(room, 'm3', 30, 28, ['attack', 'move'], MY_USERNAME, true),
        makeCreep(room, 'm4', 18, 18, ['attack', 'move'], MY_USERNAME, true),
        makeCreep(room, 'm5', 40, 38, ['attack', 'move'], MY_USERNAME, true),
    ];
    room.myCreeps = mine;
    return {room: room, mine: mine};
}

const CONFIGS = [
    {id: 'm1', barrier: false, ignoreBorder: false, guard: undefined, range: 50},
    {id: 'm2', barrier: true, ignoreBorder: true, guard: {x: 12, y: 10, roomName: ROOM_NAME}, range: 3},
    {id: 'm3', barrier: false, ignoreBorder: true, guard: {x: 25, y: 25, roomName: ROOM_NAME}, range: 8},
    {id: 'm4', barrier: false, ignoreBorder: false, guard: {x: 20, y: 20, roomName: ROOM_NAME}, range: 5},
    {id: 'm5', barrier: true, ignoreBorder: false, guard: undefined, range: 50},
];

function runNew(mine) {
    return CONFIGS.map((cfg) => {
        const creep = mine.find((c) => c.id === cfg.id);
        creep.memory = {};
        return creep.findClosestEnemy(cfg.barrier, cfg.ignoreBorder, cfg.guard, cfg.range);
    });
}

// Reference copy of the pre-cache per-creep logic.
function refStructureHostile(s) {
    return !s.my && !!s.owner && s.owner.username !== MY_USERNAME;
}

function refScore(creep, target) {
    let score = 0;
    if (target instanceof Creep) {
        const ap = global.abilityPower(target.body);
        if (ap.effectiveHeal > 0) score += 1000;
        if (target.hasActiveBodyparts(RANGED_ATTACK)) score += 800;
        if (target.hasActiveBodyparts(ATTACK)) score += 600;
        if (target.hasActiveBodyparts(WORK)) score += 200;
    } else if (target.structureType === STRUCTURE_INVADER_CORE) score += 950;
    else if (target.structureType === STRUCTURE_TOWER) score += 900;
    else if (target.structureType === STRUCTURE_SPAWN) score += 850;
    else if (target.structureType === STRUCTURE_RAMPART) score += 50;
    else if (IMPORTANT.has(target.structureType)) score += 500;
    else score += 200;
    return score - creep.pos.getRangeTo(target) * 10;
}

function refProxy(creep, rampart) {
    const beneath = rampart.pos.lookFor(LOOK_STRUCTURES)
        .find((o) => o.id !== rampart.id && IMPORTANT.has(o.structureType));
    return beneath ? refScore(creep, beneath) : null;
}

function refFindClosest(creep, barrier, ignoreBorder, guardLocation, guardRange) {
    const room = creep.room;
    const inRange = (t) => !guardLocation || t.pos.getRangeTo(guardLocation) <= guardRange;
    const onBorder = (p) => p.x <= 0 || p.x >= 49 || p.y <= 0 || p.y >= 49;
    const isArmed = (c) => c.hasActiveBodyparts(ATTACK) || c.hasActiveBodyparts(RANGED_ATTACK);
    const skipBorder = (c) => ignoreBorder && onBorder(c.pos);

    const direct = [];
    const ramparted = [];
    for (const c of room.hostileCreeps) {
        if (!inRange(c)) continue;
        if (c.pos.checkForRampart()) ramparted.push(c);
        else direct.push(c);
    }
    const structs = room.impassibleStructures.filter((s) =>
        refStructureHostile(s) && inRange(s) && !NON_TARGET.includes(s.structureType));

    let best = null;
    let bestScore = -Infinity;
    const consider = (t, sc) => {
        if (sc > bestScore) {
            bestScore = sc;
            best = t;
        }
    };

    if (!barrier) {
        for (const c of direct) if (isArmed(c) && !skipBorder(c)) consider(c, refScore(creep, c));
        if (best) return best;
    }

    const bare = [];
    for (const s of structs) {
        if (!s.isActive() && s.structureType !== STRUCTURE_INVADER_CORE) continue;
        if (s.structureType === STRUCTURE_RAMPART) {
            const proxy = refProxy(creep, s);
            if (proxy === null) bare.push(s);
            else consider(s, proxy);
        } else {
            consider(s, refScore(creep, s));
        }
    }
    if (best) return best;

    const seen = new Set();
    for (const c of ramparted) {
        if (skipBorder(c)) continue;
        const r = c.pos.checkForRampart();
        if (!r || seen.has(r.id)) continue;
        seen.add(r.id);
        consider(r, refScore(creep, r) + (isArmed(c) ? 500 : 0));
    }
    if (best) return best;

    if (!barrier) {
        for (const c of direct) if (!isArmed(c) && !skipBorder(c)) consider(c, refScore(creep, c));
        if (best) return best;
    }

    for (const s of bare) consider(s, refScore(creep, s));
    return best;
}

// --- Phase A: one tick, five creeps ---
let world = buildWorld();
resetCalls();
const got = runNew(world.mine);
const rampartSeen = Object.assign({}, calls.rampart);
const lookSeen = Object.assign({}, calls.look);

for (const h of world.room.hostileCreeps) {
    assert((rampartSeen[h.id] || 0) === 1,
        h.id + ' checkForRampart runs once per tick, got ' + (rampartSeen[h.id] || 0));
}
assert(Object.keys(lookSeen).length > 0, 'a covering rampart was scored via lookFor');
for (const id of Object.keys(lookSeen)) {
    assert(lookSeen[id] === 1, id + ' lookFor runs once per tick, got ' + lookSeen[id]);
}
assert(lookSeen.ram2 === 1, 'the rampart over h2 looks up its beneath structure once');
assert(got.some(Boolean), 'at least one creep finds a target');

const want = CONFIGS.map((cfg) =>
    refFindClosest(world.mine.find((c) => c.id === cfg.id), cfg.barrier, cfg.ignoreBorder, cfg.guard, cfg.range));
CONFIGS.forEach((cfg, i) => {
    const g = got[i] ? got[i].id : null;
    const w = want[i] ? want[i].id : null;
    assert(g === w, cfg.id + ' picks ' + w + ' (reference), got ' + g);
});

// --- Phase B: same tick reuses the room cache, a new tick rebuilds it ---
world = buildWorld();
const m1 = world.mine.find((c) => c.id === 'm1');
resetCalls();
m1.memory = {};
m1.findClosestEnemy(false, false, undefined, 50);
m1.memory = {};
m1.findClosestEnemy(true, true, {x: 12, y: 10, roomName: ROOM_NAME}, 3);
assert((calls.rampart.h1 || 0) === 1, 'same tick reuses the room cache, h1 checked ' + (calls.rampart.h1 || 0));

global.Game.time += 1;
resetCalls();
m1.memory = {};
m1.findClosestEnemy(false, false, undefined, 50);
assert((calls.rampart.h1 || 0) === 1, 'a new Game.time rebuilds the room cache');

// --- Phase C: a new tick sees a changed hostile list ---
global.Game.time += 1;
world.room.hostileCreeps = world.room.hostileCreeps.filter((c) => c.id !== 'h1');
m1.memory = {};
const after = m1.findClosestEnemy(false, false, undefined, 50);
const afterRef = refFindClosest(m1, false, false, undefined, 50);
assert(!after || after.id !== 'h1', 'removed hostile h1 is no longer targeted');
assert((after && after.id) === (afterRef && afterRef.id),
    'after removal the target matches reference: ' + (afterRef && afterRef.id) + ' got ' + (after && after.id));

if (failed) {
    console.error(failed + ' failed, ' + passed + ' passed');
    process.exit(1);
}
console.log('creep-combat-room-cache-harness ok (' + passed + ' asserts)');
