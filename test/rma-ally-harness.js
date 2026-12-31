'use strict';
/*
 * RMA ally-fire guard harness.
 *
 * Loads the real default/prototypes/prototype.creepCombat.js and
 * default/roles/role.longbowSquad.js (stub requires, fake Screeps globals) and
 * asserts that rangedMassAttack is skipped when a FRIENDLIES creep or structure
 * is within 3 of the firing creep, and still used when none is, from:
 *   - Creep.fightRanged
 *   - Creep.fightFromRampart
 *   - RoleLongbowSquad.fireRangedAction (longbow)
 */
const fs = require('fs');
const path = require('path');
const assert = require('assert');

const ROOT = path.join(__dirname, '..');
const COMBAT_FILE = path.join(ROOT, 'default', 'prototypes', 'prototype.creepCombat.js');
const LONGBOW_FILE = path.join(ROOT, 'default', 'roles', 'role.longbowSquad.js');

const ROOM_NAME = 'W1N1';
const ME = 'Me';
const ALLY = 'Ally';
const ENEMY = 'Enemy';

// ---- Screeps constants (only what the loaded modules touch) ----
const CONSTS = {
    OK: 0,
    CREEP_LIFE_TIME: 1500,
    ERR_NOT_IN_RANGE: -9,
    TOP: 1, TOP_RIGHT: 2, RIGHT: 3, BOTTOM_RIGHT: 4, BOTTOM: 5, BOTTOM_LEFT: 6, LEFT: 7, TOP_LEFT: 8,
    ATTACK: 'attack',
    RANGED_ATTACK: 'ranged_attack',
    HEAL: 'heal',
    MOVE: 'move',
    WORK: 'work',
    TOUGH: 'tough',
    CARRY: 'carry',
    FIND_HOSTILE_CREEPS: 'FIND_HOSTILE_CREEPS',
    FIND_EXIT: 'FIND_EXIT',
    RESOURCE_ENERGY: 'energy',
    TOWER_ENERGY_COST: 10,
    TOWER_POWER_ATTACK: 600,
    TERRAIN_MASK_WALL: 1,
    TERRAIN_MASK_SWAMP: 2,
    LOOK_STRUCTURES: 'structure',
    LOOK_CREEPS: 'creep',
    PWR_OPERATE_TOWER: 'PWR_OPERATE_TOWER',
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
};
const OK = CONSTS.OK;
const RANGED_ATTACK = CONSTS.RANGED_ATTACK;
const ATTACK = CONSTS.ATTACK;
const HEAL = CONSTS.HEAL;
const MOVE = CONSTS.MOVE;
const STRUCTURE_RAMPART = CONSTS.STRUCTURE_RAMPART;
const STRUCTURE_TOWER = CONSTS.STRUCTURE_TOWER;
Object.assign(globalThis, CONSTS);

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
    isNearTo(target) { return this.getRangeTo(target) <= 1; }
    inRangeTo(target, range) { return this.getRangeTo(target) <= range; }
    isExit() { return false; }
    isInBunker() { return false; }
    checkForRampart() { return null; }
    checkForObstacleStructure() { return null; }
    checkForCreep() { return null; }
    checkForConstructionSites() { return null; }
    checkForImpassible() { return false; }
    checkForRoad() { return null; }
    positionAtDirection() { return null; }
    lookFor() { return []; }
}

// ---- Game registry and globals ----
const registry = Object.create(null);

Object.assign(globalThis, {
    Creep,
    Structure,
    RoomPosition,
    FRIENDLIES: [ALLY],
    MY_USERNAME: ME,
    MY_ROOMS: [],
    INTEL: {},
    Memory: {},
    Game: {
        time: 1000,
        rooms: {},
        flags: {},
        creeps: {},
        map: {getRoomTerrain: () => ({get: () => 0})},
        getObjectById: (id) => registry[id] || null,
    },
});

// ---- Module loading with stub requires ----
const noop = () => undefined;

function stubModule(overrides) {
    return new Proxy(overrides, {
        get(target, key) {
            if (key in target) return target[key];
            if (typeof key === 'symbol' || key === 'then') return undefined;
            return noop;
        },
    });
}

const STUBS = {
    pathFormation: stubModule({stepInlandOffExit: () => false}),
    pathMatrix: stubModule({skInShot: () => false, skStepOut: noop}),
    pathUtils: stubModule({getShibMove: () => null, getShibSquadMove: () => null, clearShibSquadMove: noop}),
    remoteMining: stubModule({remoteIsHeld: () => false, remoteOriginStillHot: () => false}),
};

function requireStub(name) {
    return STUBS[name] || stubModule({});
}

function loadModule(file) {
    const src = fs.readFileSync(file, 'utf8');
    const mod = {exports: {}};
    const fn = new Function('require', 'module', 'exports', src);
    fn(requireStub, mod, mod.exports);
    return mod.exports;
}

loadModule(COMBAT_FILE);
const LongbowRole = loadModule(LONGBOW_FILE);

// ---- Fixture builders ----
const ACTIONS = ['rangedMassAttack', 'rangedAttack', 'attack', 'move', 'say', 'shibMove',
    'heal', 'rangedHeal', 'dismantle', 'cancelOrder', 'fleeHome'];

function body(...types) {
    return types.map((type) => ({type: type, hits: 100}));
}

function makeRoom() {
    return {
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
        spawns: [],
        getTerrain: () => ({get: () => 0}),
        find: () => [],
        findExitTo: () => -1,
        getEventLog: () => [],
        visual: {line: noop, text: noop},
    };
}

function makeCreep(room, opts) {
    const creep = Object.create(Creep.prototype);
    creep.id = opts.id;
    creep.name = opts.id;
    creep.my = opts.my !== false;
    creep.owner = opts.owner ? {username: opts.owner} : undefined;
    creep.room = room;
    creep.pos = new RoomPosition(opts.x, opts.y, room.name);
    creep.pos.findInRange = (list, range) => {
        const src = Array.isArray(list) ? list : room.hostileCreeps;
        return src.filter((o) => creep.pos.getRangeTo(o) <= range);
    };
    creep.body = opts.body || [];
    creep.memory = opts.memory || {};
    creep.hits = 1000;
    creep.hitsMax = 1000;
    creep.fatigue = 0;
    creep.spawning = false;
    creep.calls = [];
    for (const name of ACTIONS) {
        creep[name] = () => {
            creep.calls.push(name);
            return OK;
        };
    }
    creep.hasActiveBodyparts = (type) => creep.body.some((p) => p.type === type && p.hits > 0);
    creep.getActiveBodyparts = (type) => creep.body.filter((p) => p.type === type && p.hits > 0).length;
    registry[creep.id] = creep;
    return creep;
}

function makeStructure(room, opts) {
    const s = Object.create(Structure.prototype);
    s.id = opts.id;
    s.structureType = opts.structureType;
    s.owner = opts.owner ? {username: opts.owner} : undefined;
    s.my = !!opts.my;
    s.hits = opts.hits || 1000;
    s.room = room;
    s.pos = new RoomPosition(opts.x, opts.y, room.name);
    s.isActive = () => true;
    registry[s.id] = s;
    return s;
}

function hostile(room, id, x, y, types) {
    const c = makeCreep(room, {id: id, x: x, y: y, my: false, owner: ENEMY, body: body(...types)});
    room.hostileCreeps.push(c);
    room.creeps.push(c);
    return c;
}

// Firing creep at (25,25). Two hostiles within 2 so the mass decision is live:
// a melee at range 1 and an armed target at range 2 (fightRanged uses range 3
// for armed targets, so range 2 keeps stepAwayFromTarget a no-op).
// opts.allyCreep / opts.allyStruct = distance from the firing creep along x / y.
// opts.rampart puts one of our ramparts under the firing creep.
function buildScene(opts) {
    const o = Object.assign({allyCreep: null, allyStruct: null, rampart: false}, opts);
    const room = makeRoom();
    const firing = makeCreep(room, {
        id: 'firing',
        x: 25,
        y: 25,
        body: body(RANGED_ATTACK, MOVE),
        memory: {target: 'hostileTarget'},
    });
    room.myCreeps.push(firing);
    room.creeps.push(firing);

    hostile(room, 'hostileNear', 26, 25, [ATTACK]);
    const target = hostile(room, 'hostileTarget', 27, 25, [RANGED_ATTACK, MOVE]);

    if (o.allyCreep) {
        const ally = makeCreep(room, {
            id: 'allyCreep',
            x: 25 + o.allyCreep,
            y: 25,
            my: false,
            owner: ALLY,
            body: body(HEAL, MOVE),
        });
        room.creeps.push(ally);
    }
    if (o.allyStruct) {
        const tower = makeStructure(room, {
            id: 'allyTower',
            x: 25,
            y: 25 + o.allyStruct,
            structureType: STRUCTURE_TOWER,
            owner: ALLY,
        });
        room.structures.push(tower);
    }
    if (o.rampart) {
        const rampart = makeStructure(room, {
            id: 'rampart1',
            x: 25,
            y: 25,
            structureType: STRUCTURE_RAMPART,
            my: true,
        });
        room.ramparts.push(rampart);
        room.structures.push(rampart);
    }
    return {room: room, firing: firing, target: target};
}

// ---- Assert helpers ----
let passed = 0;

function assertFiring(label, scene, expectMass, fire) {
    fire(scene);
    const calls = scene.firing.calls;
    const usedMass = calls.includes('rangedMassAttack');
    assert.strictEqual(usedMass, expectMass,
        `${label}: rangedMassAttack expected=${expectMass} calls=[${calls.join(',')}]`);
    if (!expectMass) {
        assert.ok(calls.includes('rangedAttack'),
            `${label}: expected rangedAttack fallback calls=[${calls.join(',')}]`);
    }
    passed++;
    console.log(`PASS ${label}`);
}

// ---- Firing entry points ----
function fireRanged(scene) {
    assert.strictEqual(scene.firing.fightRanged(scene.target), true, 'fightRanged should act');
}

function fireRampart(scene) {
    assert.strictEqual(scene.firing.fightFromRampart(scene.target), true, 'fightFromRampart should act');
}

function fireLongbow(scene) {
    const role = Object.create(LongbowRole.prototype);
    role.room = scene.room;
    role.fireRangedAction(scene.firing);
}

// ---- Cases ----
const CASES = [
    {name: 'FRIENDLIES creep at range 3', opts: {allyCreep: 3}, mass: false},
    {name: 'FRIENDLIES structure at range 3', opts: {allyStruct: 3}, mass: false},
    {name: 'FRIENDLIES creep at range 4', opts: {allyCreep: 4}, mass: true},
    {name: 'FRIENDLIES structure at range 4', opts: {allyStruct: 4}, mass: true},
    {name: 'no FRIENDLIES creep or structure', opts: {}, mass: true},
];

const SURFACES = [
    {name: 'fightRanged', rampart: false, fire: fireRanged},
    {name: 'fightFromRampart', rampart: true, fire: fireRampart},
    {name: 'longbow fireRangedAction', rampart: false, fire: fireLongbow},
];

for (const surface of SURFACES) {
    for (const c of CASES) {
        const label = `${surface.name}: ${c.name} -> rangedMassAttack ${c.mass ? 'used' : 'skipped'}`;
        const scene = buildScene(Object.assign({}, c.opts, {rampart: surface.rampart}));
        assertFiring(label, scene, c.mass, surface.fire);
    }
}

// Tick-scoped ally cache: a repeat query in the same tick must agree with the first.
{
    const scene = buildScene({allyStruct: 3});
    assert.strictEqual(scene.firing.alliedInMassRange(), true, 'first alliedInMassRange query should see ally tower');
    assert.strictEqual(scene.firing.alliedInMassRange(), true, 'repeat alliedInMassRange query should agree');
    passed++;
    console.log('PASS alliedInMassRange: repeat query in same tick agrees');
}

console.log(`rma-ally-harness: ${passed} asserts passed`);
