'use strict';
/*
 * Unsealed home vs a ranged kiter at (25,8). Idle longbows at (22,22)/(28,22)
 * sit on packed extensions (no walkable neighbor), so they cannot path. They
 * were counted as live coverage, the melee kite-hold counted too, and the
 * solo longbow never queued. fightRanged also stationed on a hub rampart
 * that could not shoot the kiter.
 *
 * Run: node test/unsealed-kiter-engage-harness.js
 */
const fs = require('fs');
const path = require('path');
const assert = require('assert');

const ROOT = path.join(__dirname, '..');
const COMBAT_FILE = path.join(ROOT, 'default', 'prototypes', 'prototype.creepCombat.js');
const ROOM_NAME = 'W0N1';
const ME = 'Me';
const ENEMY = 'Enemy';

const CONSTS = {
    OK: 0,
    ATTACK: 'attack',
    RANGED_ATTACK: 'ranged_attack',
    HEAL: 'heal',
    MOVE: 'move',
    WORK: 'work',
    LOOK_STRUCTURES: 'structure',
    STRUCTURE_RAMPART: 'rampart',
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
    FIND_HOSTILE_CREEPS: 'FIND_HOSTILE_CREEPS',
    FIND_EXIT: 'FIND_EXIT',
};
Object.assign(globalThis, CONSTS);
const {RANGED_ATTACK, MOVE, HEAL, WORK, STRUCTURE_RAMPART} = CONSTS;

class Creep {}
class Structure {}
class RoomPosition {
    constructor(x, y, roomName) {
        this.x = x;
        this.y = y;
        this.roomName = roomName;
    }
    getRangeTo(target) {
        const p = target && target.pos ? target.pos : target;
        return Math.max(Math.abs(this.x - p.x), Math.abs(this.y - p.y));
    }
    isEqualTo(target) {
        const p = target && target.pos ? target.pos : target;
        return p.x === this.x && p.y === this.y && p.roomName === this.roomName;
    }
    isNearTo(target) { return this.getRangeTo(target) <= 1; }
    inRangeTo(target, range) { return this.getRangeTo(target) <= range; }
    isExit() { return false; }
    isInBunker() { return false; }
    checkForRampart() { return this._rampart || null; }
    checkForObstacleStructure() { return false; }
    checkForCreep() { return null; }
    checkForConstructionSites() { return null; }
    checkForRoad() { return null; }
    lookFor() { return []; }
    getDirectionTo() { return 1; }
}

const registry = Object.create(null);
Object.assign(globalThis, {
    Creep, Structure, RoomPosition,
    FRIENDLIES: [],
    MY_USERNAME: ME,
    MY_ROOMS: [ROOM_NAME],
    INTEL: {},
    Memory: {},
    log: {w() {}, d() {}, e() {}},
    abilityPower() { return {effectiveHeal: 0, attack: 0, defense: 0}; },
    Game: {
        time: 1000,
        rooms: {},
        flags: {},
        creeps: {},
        map: {getRoomTerrain: () => ({get: () => 0})},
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
        user: ME,
        controller: {my: true},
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
    creep.owner = {username: opts.owner || ME};
    creep.room = room;
    creep.pos = new RoomPosition(opts.x, opts.y, room.name);
    creep.pos.findInRange = (list, range) => {
        const src = Array.isArray(list) ? list : room.hostileCreeps;
        return src.filter((o) => creep.pos.getRangeTo(o) <= range);
    };
    creep.body = opts.body || [];
    creep.memory = opts.memory || {role: 'longbow'};
    creep.hits = 1000;
    creep.hitsMax = 1000;
    creep.fatigue = 0;
    creep._moved = null;
    creep.shibMove = (target, options) => {
        creep._moved = {target, options};
        return creep._shibOk !== false;
    };
    creep.move = (dir) => { creep._dir = dir; return OK; };
    creep.dismantle = (s) => { creep._cut = s; return OK; };
    creep.rangedAttack = () => { creep._shot = true; return OK; };
    creep.rangedMassAttack = () => { creep._mass = true; return OK; };
    creep.heal = () => OK;
    creep.healInRange = () => false;
    creep.attackInRange = () => false;
    creep.say = () => {};
    creep.hasActiveBodyparts = (type) => creep.body.some((p) => p.type === type && p.hits > 0);
    creep.getActiveBodyparts = (type) => creep.body.filter((p) => p.type === type && p.hits > 0).length;
    registry[creep.id] = creep;
    return creep;
}

{
    const room = makeRoom();
    const bow = makeCreep(room, {
        id: 'hdBow1', x: 22, y: 22,
        body: body(RANGED_ATTACK, RANGED_ATTACK, HEAL, MOVE, WORK),
        memory: {role: 'longbow', colony: ROOM_NAME},
    });
    room.myCreeps.push(bow);
    const kiter = makeCreep(room, {
        id: 'kiteRaider', x: 25, y: 8, my: false, owner: ENEMY,
        body: body(RANGED_ATTACK, HEAL, MOVE),
    });
    room.hostileCreeps.push(kiter);
    const hubRampart = Object.create(Structure.prototype);
    hubRampart.id = 'hubRamp';
    hubRampart.structureType = STRUCTURE_RAMPART;
    hubRampart.my = true;
    hubRampart.hits = 500000;
    hubRampart.room = room;
    hubRampart.pos = new RoomPosition(25, 25, room.name);
    hubRampart.pos.checkForObstacleStructure = () => false;
    hubRampart.pos.checkForCreep = () => null;
    room.ramparts.push(hubRampart);
    room.structures.push(hubRampart);

    assert.ok(bow.pos.getRangeTo(kiter) > 3, 'kiter is outside ranged attack range');
    assert.ok(hubRampart.pos.getRangeTo(kiter) > 3, 'hub rampart cannot shoot the kiter');

    assert.strictEqual(bow.fightRanged(kiter), true, 'fightRanged acts at range 14');
    assert.ok(bow._moved, 'fightRanged closes on the kiter instead of stationing on the hub rampart');
    const dest = bow._moved.target;
    const destPos = dest && dest.pos ? dest.pos : dest;
    assert.strictEqual(destPos.x, 25, 'move target is the kiter x');
    assert.strictEqual(destPos.y, 8, 'move target is the kiter y');
}

{
    const room = makeRoom();
    const bow = makeCreep(room, {
        id: 'hdBow2', x: 22, y: 22,
        body: body(RANGED_ATTACK, HEAL, MOVE),
        memory: {role: 'longbow'},
    });
    room.myCreeps.push(bow);
    const kiter = makeCreep(room, {
        id: 'kite2', x: 25, y: 8, my: false, owner: ENEMY,
        body: body(RANGED_ATTACK, MOVE),
    });
    room.hostileCreeps.push(kiter);
    Creep.prototype.fightFromRampart = function () {
        this._ateTick = true;
        return true;
    };
    bow.handleMilitaryCreep(false, true, false);
    assert.ok(bow._ateTick, 'rampart=true still calls fightFromRampart');
    assert.ok(!bow._moved, 'fightFromRampart returning true used to eat the tick with no approach');

    bow._ateTick = false;
    bow.handleMilitaryCreep(false, false, false);
    assert.ok(!bow._ateTick, 'rampart=false skips fightFromRampart');
    assert.ok(bow._moved, 'unsealed leftover combat approaches the kiter');
}

{
    const longbowSrc = fs.readFileSync(path.join(ROOT, 'default/roles/role.longbow.js'), 'utf8');
    assert.ok(/handleMilitaryCreep\(false, false, false\)/.test(longbowSrc),
        'leftover and dest combat skip fightFromRampart so an unsealed kiter is approached');
    const guardSrc = fs.readFileSync(path.join(ROOT, 'default/operations/operation.guard.js'), 'utf8');
    assert.ok(/roomHasFightRamparts/.test(guardSrc),
        'guardRoom only stations on ramparts when the room has them');
    const spawnSrc = fs.readFileSync(path.join(ROOT, 'default/modules/spawning/spawnEssential.js'), 'utf8');
    assert.ok(/countLiveHomeDefenders\(room, \{ranged: true\}\)/.test(spawnSrc),
        'solo homeDefense remaining ignores melee kite-hold and pinned leftover bows');
    assert.ok(/stationaryHarvester - 0\.5/.test(spawnSrc),
        'in-room homeDefense outranks stationary harvesters so the solo hatches');
    const buildSrc = fs.readFileSync(path.join(ROOT, 'default', 'modules', 'spawning', 'spawnBuild.js'), 'utf8');
    assert.ok(/homeDefense/.test(buildSrc) && /borderPatrol/.test(buildSrc),
        'in-room homeDefense skips the 5-tick spawn throttle like borderPatrol');
    const queueSrc = fs.readFileSync(path.join(ROOT, 'default/modules/spawning/spawnQueue.js'), 'utf8');
    assert.ok(/const homeBow = inRoomHomeDefense\(creep, room\)/.test(queueSrc),
        'spawn recovery does not drop in-room homeDefense');
    const bodySrc = fs.readFileSync(path.join(ROOT, 'default/modules/bodies/bodyMilitary.js'), 'utf8');
    assert.ok(/operation === 'homeDefense'/.test(bodySrc) && /work: 5/.test(bodySrc),
        'in-room homeDefense is a compact WORK+ranged body that can cut packed extensions');
}

{
    const room = makeRoom();
    const blob = new Set();
    for (let x = 21; x <= 23; x++) for (let y = 21; y <= 23; y++) blob.add(x + ',' + y);
    RoomPosition.prototype.checkForObstacleStructure = function () {
        return blob.has(this.x + ',' + this.y);
    };
    const northExt = {id: 'e-north', structureType: STRUCTURE_EXTENSION, my: true, pos: new RoomPosition(22, 21, ROOM_NAME)};
    room.extensions = [northExt];
    room.structures = [northExt];
    const bow = makeCreep(room, {
        id: 'hdPinned', x: 22, y: 22,
        body: body(WORK, WORK, RANGED_ATTACK, MOVE),
        memory: {role: 'longbow', colony: ROOM_NAME},
    });
    bow._shibOk = false;
    room.myCreeps.push(bow);
    const kiter = makeCreep(room, {
        id: 'kitePin', x: 25, y: 8, my: false, owner: ENEMY,
        body: body(RANGED_ATTACK, MOVE),
    });
    room.hostileCreeps.push(kiter);
    assert.strictEqual(bow.fightRanged(kiter), true, 'fightRanged still acts when PathFinder is incomplete');
    assert.ok(bow._cut && bow._cut.id === 'e-north',
        'WORK cuts the north own extension when every neighbor is packed');
    assert.ok(!bow._dir, 'pinned bow does not issue a blocked move');
}

console.log('unsealed-kiter-engage-harness: ok');
