'use strict';
/*
 * findClosestEnemy room-level hostile cache.
 *
 * Loads default/prototypes/prototype.creepCombat.js (stub requires, fake Screeps
 * globals) and checks:
 *   - chosen targets match the existing scoreTarget priority (unchanged)
 *   - N longbows in one room pay the hostile/structure scan once per tick
 *
 * Run: node test/find-closest-enemy-cache-harness.js
 */
const fs = require('fs');
const path = require('path');
const assert = require('assert');

const ROOT = path.join(__dirname, '..');
const COMBAT_FILE = path.join(ROOT, 'default', 'prototypes', 'prototype.creepCombat.js');

const ROOM_NAME = 'W1N1';
const ME = 'Me';
const ENEMY = 'Enemy';

const CONSTS = {
    OK: 0,
    ATTACK: 'attack',
    RANGED_ATTACK: 'ranged_attack',
    HEAL: 'heal',
    MOVE: 'move',
    WORK: 'work',
    TOUGH: 'tough',
    CARRY: 'carry',
    LOOK_STRUCTURES: 'structure',
    STRUCTURE_RAMPART: 'rampart',
    STRUCTURE_WALL: 'constructedWall',
    STRUCTURE_TOWER: 'tower',
    STRUCTURE_SPAWN: 'spawn',
    STRUCTURE_STORAGE: 'storage',
    STRUCTURE_TERMINAL: 'terminal',
    STRUCTURE_LAB: 'lab',
    STRUCTURE_NUKER: 'nuker',
    STRUCTURE_POWER_SPAWN: 'powerSpawn',
    STRUCTURE_FACTORY: 'factory',
    STRUCTURE_INVADER_CORE: 'invaderCore',
    STRUCTURE_KEEPER_LAIR: 'keeperLair',
    STRUCTURE_CONTROLLER: 'controller',
    STRUCTURE_POWER_BANK: 'powerBank',
    STRUCTURE_EXTENSION: 'extension',
};
Object.assign(globalThis, CONSTS);
const {
    ATTACK, RANGED_ATTACK, HEAL, MOVE, WORK, CARRY,
    STRUCTURE_RAMPART, STRUCTURE_TOWER, STRUCTURE_SPAWN, STRUCTURE_EXTENSION,
} = CONSTS;

class Creep {}
class Structure {}

class RoomPosition {
    constructor(x, y, roomName) {
        this.x = x;
        this.y = y;
        this.roomName = roomName;
    }
    getRangeTo(target) {
        const p = target.pos || target;
        return Math.max(Math.abs(this.x - p.x), Math.abs(this.y - p.y));
    }
    isEqualTo(target) {
        const p = target.pos || target;
        return p.x === this.x && p.y === this.y && p.roomName === this.roomName;
    }
    checkForRampart() { return this._rampart || null; }
    lookFor() { return this._look || []; }
}

const registry = Object.create(null);
let apCalls = 0;

Object.assign(globalThis, {
    Creep,
    Structure,
    RoomPosition,
    FRIENDLIES: [],
    MY_USERNAME: ME,
    MY_ROOMS: [],
    INTEL: {},
    Memory: {},
    log: {w() {}, d() {}, e() {}},
    abilityPower(body) {
        apCalls++;
        let heal = 0;
        if (body) {
            for (let i = 0; i < body.length; i++) {
                const p = body[i];
                if (!p || p.hits <= 0) continue;
                if (p.type === HEAL) heal += 12;
            }
        }
        return {effectiveHeal: heal, attack: 0, defense: 0};
    },
    Game: {
        time: 1000,
        rooms: {},
        flags: {},
        creeps: {},
        getObjectById: (id) => registry[id] || null,
    },
});

function stubModule(overrides) {
    return new Proxy(overrides || {}, {
        get(target, key) {
            if (key in target) return target[key];
            if (typeof key === 'symbol' || key === 'then') return undefined;
            return () => undefined;
        },
    });
}

function loadModule(file) {
    const src = fs.readFileSync(file, 'utf8');
    const mod = {exports: {}};
    const fn = new Function('require', 'module', 'exports', src);
    fn((name) => stubModule(name === 'pathFormation' ? {stepInlandOffExit: () => false} :
        name === 'pathMatrix' ? {skInShot: () => false, skStepOut() {}} :
            name === 'pathUtils' ? {getShibMove: () => null} :
                name === 'remoteMining' ? {remoteIsHeld: () => false, remoteOriginStillHot: () => false} :
                    undefined), mod, mod.exports);
    return mod.exports;
}

loadModule(COMBAT_FILE);

function body(...types) {
    return types.map((type) => ({type: type, hits: 100}));
}

function makeRoom() {
    const room = {
        name: ROOM_NAME,
        controller: undefined,
        creeps: [],
        myCreeps: [],
        hostileCreeps: [],
        structures: [],
        hostileStructures: [],
        impassibleStructures: [],
        ramparts: [],
        towers: [],
    };
    Game.rooms[ROOM_NAME] = room;
    return room;
}

function makeCreep(room, opts) {
    const creep = Object.create(Creep.prototype);
    creep.id = opts.id;
    creep.name = opts.id;
    creep.my = opts.my !== false;
    creep.owner = opts.owner ? {username: opts.owner} : {username: ME};
    creep.room = room;
    creep.pos = new RoomPosition(opts.x, opts.y, room.name);
    if (opts.rampart) creep.pos._rampart = opts.rampart;
    creep.body = opts.body || [];
    creep.memory = opts.memory || {};
    creep.hits = 1000;
    creep.hitsMax = 1000;
    creep.hasActiveBodyparts = (type) => creep.body.some((p) => p.type === type && p.hits > 0);
    creep.getActiveBodyparts = (type) => creep.body.filter((p) => p.type === type && p.hits > 0).length;
    registry[creep.id] = creep;
    return creep;
}

function makeStructure(room, opts) {
    const s = Object.create(Structure.prototype);
    s.id = opts.id;
    s.structureType = opts.structureType;
    s.owner = opts.owner ? {username: opts.owner} : {username: ENEMY};
    s.my = !!opts.my;
    s.hits = opts.hits || 1000;
    s.room = room;
    s.pos = new RoomPosition(opts.x, opts.y, room.name);
    s.isActive = () => true;
    registry[s.id] = s;
    return s;
}

function hostileCreep(room, id, x, y, types, extra) {
    const c = makeCreep(room, Object.assign({
        id: id, x: x, y: y, my: false, owner: ENEMY, body: body(...types),
    }, extra || {}));
    room.hostileCreeps.push(c);
    room.creeps.push(c);
    return c;
}

function longbow(room, id, x, y) {
    const c = makeCreep(room, {
        id: id, x: x, y: y, body: body(RANGED_ATTACK, MOVE), memory: {role: 'longbow'},
    });
    room.myCreeps.push(c);
    room.creeps.push(c);
    return c;
}

function instrumentRoom(room) {
    const hostiles = room.hostileCreeps;
    const structs = room.impassibleStructures;
    const counts = {hostileReads: 0, structReads: 0, rampartChecks: 0};
    Object.defineProperty(room, 'hostileCreeps', {
        get() { counts.hostileReads++; return hostiles; },
        configurable: true,
    });
    Object.defineProperty(room, 'impassibleStructures', {
        get() { counts.structReads++; return structs; },
        configurable: true,
    });
    for (let i = 0; i < hostiles.length; i++) {
        const pos = hostiles[i].pos;
        const orig = pos.checkForRampart.bind(pos);
        pos.checkForRampart = function () {
            counts.rampartChecks++;
            return orig();
        };
    }
    return counts;
}

function pick(creep, structuresOnly, ignoreBorder, guardLocation, guardRange) {
    return creep.findClosestEnemy(!!structuresOnly, !!ignoreBorder, guardLocation, guardRange == null ? 8 : guardRange);
}

let passed = 0;
function check(cond, msg) {
    assert.ok(cond, msg);
    passed++;
}

function resetTick(time) {
    Game.time = time;
    apCalls = 0;
    for (const id of Object.keys(registry)) delete registry[id];
}

// --- Armed creeps: healer wins regardless of which longbow is asking ---
{
    resetTick(1000);
    const room = makeRoom();
    // HEAL-only is unarmed (priority 4). A healer that can also shoot is armed
    // and takes the +1000 heal bonus in priority 1 — the live scoreTarget order.
    const healer = hostileCreep(room, 'healer', 25, 25, [HEAL, RANGED_ATTACK, MOVE]);
    hostileCreep(room, 'ranged', 30, 25, [RANGED_ATTACK, MOVE]);
    hostileCreep(room, 'melee', 20, 30, [ATTACK, MOVE]);
    hostileCreep(room, 'worker', 40, 40, [WORK, CARRY, MOVE]);
    const bows = [
        longbow(room, 'lb1', 10, 10),
        longbow(room, 'lb2', 15, 15),
        longbow(room, 'lb3', 20, 20),
        longbow(room, 'lb4', 22, 22),
        longbow(room, 'lb5', 28, 28),
    ];
    const counts = instrumentRoom(room);
    const targets = bows.map((c) => pick(c, false, false));
    for (let i = 0; i < targets.length; i++) {
        check(targets[i] === healer, `longbow ${bows[i].id} should keep the healer, got ${targets[i] && targets[i].id}`);
    }
    check(counts.hostileReads === 1, `hostile scan ran ${counts.hostileReads} times, expected 1 for ${bows.length} creeps`);
    check(counts.structReads === 1, `structure scan ran ${counts.structReads} times, expected 1`);
    check(counts.rampartChecks === 4,
        `checkForRampart ran ${counts.rampartChecks} times, expected 4`);
    check(apCalls === 3, `abilityPower ran ${apCalls} times, expected 3 armed bodies (worker is not scored in priority 1)`);
}

// --- Two equal melees: each longbow still prefers the closer one ---
{
    resetTick(1001);
    const room = makeRoom();
    const left = hostileCreep(room, 'meleeL', 10, 25, [ATTACK, MOVE]);
    const right = hostileCreep(room, 'meleeR', 40, 25, [ATTACK, MOVE]);
    const nearLeft = longbow(room, 'lbL', 12, 25);
    const nearRight = longbow(room, 'lbR', 38, 25);
    const counts = instrumentRoom(room);
    check(pick(nearLeft, false, false) === left, 'near-left longbow keeps the left melee');
    check(pick(nearRight, false, false) === right, 'near-right longbow keeps the right melee');
    check(counts.hostileReads === 1, `two longbows at different tiles still scan hostiles once, got ${counts.hostileReads}`);
    check(counts.structReads === 1, `two longbows still scan structures once, got ${counts.structReads}`);
}

// --- Guard range stays per-creep: far healer is ignored, near melee is taken ---
{
    resetTick(1002);
    const room = makeRoom();
    hostileCreep(room, 'farHealer', 40, 40, [HEAL, RANGED_ATTACK, MOVE]);
    const melee = hostileCreep(room, 'nearMelee', 27, 25, [ATTACK, MOVE]);
    const bow = longbow(room, 'guardLb', 25, 25);
    const guard = new RoomPosition(25, 25, ROOM_NAME);
    check(pick(bow, false, false, guard, 8) === melee, 'guardRange 8 drops the far healer and keeps the near melee');
}

// --- Structures: tower beats spawn beats extension; WORK callers skip creeps ---
{
    resetTick(1003);
    const room = makeRoom();
    const tower = makeStructure(room, {id: 'tower1', x: 25, y: 20, structureType: STRUCTURE_TOWER, owner: ENEMY});
    makeStructure(room, {id: 'spawn1', x: 25, y: 30, structureType: STRUCTURE_SPAWN, owner: ENEMY});
    makeStructure(room, {id: 'ext1', x: 25, y: 25, structureType: STRUCTURE_EXTENSION, owner: ENEMY});
    room.impassibleStructures.push(tower, Game.getObjectById('spawn1'), Game.getObjectById('ext1'));
    const bow = longbow(room, 'structLb', 25, 24);
    const worker = makeCreep(room, {id: 'workerLb', x: 25, y: 24, body: body(WORK, MOVE)});
    room.myCreeps.push(worker);
    check(pick(bow, false, false) === tower, 'ranged creep keeps the tower over spawn/extension');
    check(pick(worker, false, false) === tower, 'WORK creep is structuresOnly and still keeps the tower');
}

// --- Ramparted healer does not beat a directly reachable melee (priority 1) ---
{
    resetTick(1004);
    const room = makeRoom();
    const cover = makeStructure(room, {id: 'coverRp', x: 30, y: 30, structureType: STRUCTURE_RAMPART, owner: ENEMY});
    hostileCreep(room, 'rpHealer', 30, 30, [HEAL, MOVE], {rampart: cover});
    const melee = hostileCreep(room, 'openMelee', 20, 20, [ATTACK, MOVE]);
    const bow = longbow(room, 'prioLb', 22, 22);
    check(pick(bow, false, false) === melee, 'priority 1 still takes the open melee over a ramparted healer');
}

// --- Ally focus-fire bonus still steers equal-range melees ---
{
    resetTick(1005);
    const room = makeRoom();
    const focused = hostileCreep(room, 'focusMelee', 20, 25, [ATTACK, MOVE]);
    hostileCreep(room, 'otherMelee', 30, 25, [ATTACK, MOVE]);
    const ally = longbow(room, 'allyLb', 20, 26);
    ally.memory.target = focused.id;
    const bow = longbow(room, 'shotLb', 25, 25);
    check(pick(bow, false, false) === focused, 'equal-range melee with an ally on it still wins focus fire');
}

// --- Next tick rebuilds the room scan ---
{
    resetTick(1006);
    const room = makeRoom();
    const first = hostileCreep(room, 'm1', 20, 20, [ATTACK, MOVE]);
    const bowA = longbow(room, 'tickLb1', 21, 21);
    const bowB = longbow(room, 'tickLb2', 22, 22);
    let counts = instrumentRoom(room);
    check(pick(bowA, false, false) === first, 'tick 1006 first longbow takes m1');
    check(pick(bowB, false, false) === first, 'tick 1006 second longbow takes m1');
    check(counts.hostileReads === 1, 'tick 1006 scans once');
    Game.time = 1007;
    const second = hostileCreep(room, 'm2', 21, 20, [HEAL, RANGED_ATTACK, MOVE]);
    counts = instrumentRoom(room);
    check(pick(bowA, false, false) === second, 'next tick retargets to the new healer');
    check(pick(bowB, false, false) === second, 'next tick both longbows still agree');
    check(counts.hostileReads === 1, 'next tick scans once more, not per creep');
}

// --- Friendly owned room: no hostile structures scan when nothing is hostile ---
{
    resetTick(1008);
    const room = makeRoom();
    const bows = [
        longbow(room, 'ownLb1', 20, 20),
        longbow(room, 'ownLb2', 25, 25),
        longbow(room, 'ownLb3', 30, 30),
    ];
    const counts = instrumentRoom(room);
    MY_ROOMS.push(ROOM_NAME);
    try {
        for (let i = 0; i < bows.length; i++) {
            check(pick(bows[i], false, false) === undefined,
                `owned room longbow ${bows[i].id} has no target`);
        }
        check(counts.structReads === 0,
            `owned room with no hostiles scanned impassibleStructures ${counts.structReads} times, expected 0`);
    } finally {
        MY_ROOMS.pop();
    }
}

// --- Friendly owned room with an Invader: structures are still scanned ---
{
    resetTick(1009);
    const room = makeRoom();
    hostileCreep(room, 'inv1', 25, 25, [ATTACK, MOVE], {owner: 'Invader'});
    const tower = makeStructure(room, {id: 'ownTower', x: 30, y: 30, structureType: STRUCTURE_TOWER, owner: ENEMY});
    room.impassibleStructures.push(tower);
    const bow = longbow(room, 'invLb', 20, 20);
    const counts = instrumentRoom(room);
    MY_ROOMS.push(ROOM_NAME);
    try {
        pick(bow, false, false);
        check(counts.structReads === 1,
            `owned room with an Invader scanned impassibleStructures ${counts.structReads} times, expected 1`);
    } finally {
        MY_ROOMS.pop();
    }
}

// --- Same tick, differing structuresOnly / ignoreBorder: each call keeps its own
// result while the room-level scan still runs once ---
{
    resetTick(1010);
    const room = makeRoom();
    const edge = hostileCreep(room, 'edgeMelee', 0, 25, [ATTACK, MOVE]);
    const tower = makeStructure(room, {id: 'flagTower', x: 25, y: 20, structureType: STRUCTURE_TOWER, owner: ENEMY});
    room.impassibleStructures.push(tower);
    const bow = longbow(room, 'flagLb', 25, 25);
    const counts = instrumentRoom(room);
    check(pick(bow, false, false) === edge,
        'ignoreBorder off keeps the armed hostile standing on the border');
    check(pick(bow, false, true) === tower,
        'ignoreBorder on skips the border hostile and takes the tower');
    check(pick(bow, true, false) === tower,
        'structuresOnly skips creeps and takes the tower');
    check(pick(bow, false, false) === edge,
        'back to default flags still returns the border hostile');
    check(counts.hostileReads === 1,
        `differing flags scanned hostiles ${counts.hostileReads} times, expected 1`);
    check(counts.structReads === 1,
        `differing flags scanned structures ${counts.structReads} times, expected 1`);
}

console.log(`find-closest-enemy-cache-harness: ${passed} asserts passed`);
