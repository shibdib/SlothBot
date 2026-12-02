/*
 * Remote hauler pad-wait loot scan throttle.
 * No Screeps VM. Run: node test/remote-hauler-pad-loot-cache-harness.js
 */
'use strict';

const fs = require('fs');
const path = require('path');
const vm = require('vm');

const ROOT = path.resolve(__dirname, '..');
const FILE = path.join(ROOT, 'default', 'roles', 'role.remoteHauler.js');

let failed = 0;
let checks = 0;
function assert(cond, msg) {
    checks++;
    if (!cond) {
        failed++;
        console.error('FAIL ' + msg);
    }
}

const COLONY = 'W1N1';
const REMOTE = 'W3N1';
const PAD = 'pad';

global.RESOURCE_ENERGY = 'energy';
global.CARRY = 'carry';
global.WORK = 'work';
global.CARRY_CAPACITY = 50;
global.CONTAINER_CAPACITY = 2000;
global.FIND_DROPPED_RESOURCES = 106;
global.LOOK_STRUCTURES = 'structures';
global.TERRAIN_MASK_WALL = 1;
global.OBSTACLE_OBJECT_TYPES = ['spawn', 'wall'];
global.ICONS = {haul2: ''};
global.INTEL = {};
global.ROOM_REMOTE_TARGETS = {};
global.OK = 0;
global.ERR_NOT_IN_RANGE = -9;

class RoomPosition {
    constructor(x, y, roomName) {
        this.x = x;
        this.y = y;
        this.roomName = roomName;
    }
}
global.RoomPosition = RoomPosition;

const objects = Object.create(null);
global.Game = {
    time: 1000,
    cpu: {getUsed() { return 0; }},
    rooms: {},
    creeps: {},
    map: {getRoomLinearDistance() { return 1; }},
    getObjectById(id) { return id && objects[id] ? objects[id] : null; },
};

const stubs = {
    'tools.profiler': {registerClass() {}},
    spawnCounts: {
        getRemoteHarvesterForSource() { return null; },
        getColonyRemoteCreepScan() { return null; },
    },
    remoteMining: {
        getMiningRouteRooms() { return []; },
        skGuardBlocksWork() { return false; },
        remoteCombatBlocksMining() { return false; },
        remoteEconomySuspended() { return false; },
        remoteClosedToCivilians() { return false; },
        harvesterCoversSource() { return false; },
        civilianShouldFlee() { return false; },
        obstaclesBlockMining() { return false; },
        sourceHaulUrgent() { return false; },
        bestEnergyPile() { return null; },
        isKeeperYieldRoom() { return false; },
        notePoolFill() {},
        notePoolLap() {},
        peekPooledCarryNeed() { return 0; },
        poolTrimReady() { return true; },
        notePoolTrim() {},
    },
    bodyHelpers: {
        getHaulersBySource() { return {}; },
        remoteSourcePadBuilt() { return false; },
        haulerExpiringSoon() { return false; },
    },
    pathRoute: {travelRouteHops() { return false; }},
    pathPathCache: {tryFixedHaul() { return false; }},
    pathState: {pathFlagOn() { return false; }},
    spawnFlow: {
        towerFillFloor() { return 0; },
        closestTowerUnder() { return null; },
        colonyControllerPadDump() { return null; },
        resolveColonyWarehouse() { return null; },
        shouldPreferControllerPad() { return false; },
    },
    pathTraffic: {findYieldDirection() { return null; }, markMoveBlocked() {}},
    pathFormation: {stepInlandOffExit() { return false; }},
    lootValue: {ASSIGNED_RANGE: 3},
    remoteCpu: {measureHaulerDelivery() {}},
    skThreat: {noteSkRoleCpu() {}, trySkIdle() { return false; }, skRoomThreat() { return {isSk: false}; }},
};

// Loads the real role file. Nothing in it is edited for the test.
const source = fs.readFileSync(FILE, 'utf8');
const wrapper = vm.runInThisContext(
    '(function (exports, require, module, __filename, __dirname) {\n' + source + '\n})',
    {filename: FILE}
);
const loaded = {exports: {}};
wrapper(loaded.exports, function (name) {
    if (!(name in stubs)) throw new Error('unstubbed module ' + name);
    return stubs[name];
}, loaded, FILE, path.dirname(FILE));
const RoleRemoteHauler = loaded.exports;

function proto() {
    return Object.create(RoleRemoteHauler.prototype);
}

function mkPos(x, y, roomName) {
    return {
        x,
        y,
        roomName,
        getRangeTo(t) {
            const p = t.pos || t;
            return Math.max(Math.abs(this.x - p.x), Math.abs(this.y - p.y));
        },
        isExit() { return false; },
        isEqualTo(t) {
            const p = t.pos || t;
            return p.x === this.x && p.y === this.y;
        },
    };
}

function makeRoom(name, piles) {
    const room = {
        name,
        droppedEnergy: [],
        piles: piles || [],
        find(kind) {
            return kind === FIND_DROPPED_RESOURCES ? room.piles.slice() : [];
        },
    };
    return room;
}

function makePad(energy) {
    const pad = {id: PAD, pos: mkPos(20, 21, REMOTE), store: {}};
    pad.store[RESOURCE_ENERGY] = energy;
    objects[PAD] = pad;
    return pad;
}

let creepSeq = 0;
function makeCreep(room, x, y, carried) {
    creepSeq++;
    const creep = {
        name: 'rh' + creepSeq,
        spawning: false,
        room,
        pos: mkPos(x, y, room.name),
        carried: carried || 0,
        withdrawals: 0,
        moves: 0,
        memory: {
            colony: COLONY,
            containerID: PAD,
            other: {remoteRoom: REMOTE, pickupX: 20, pickupY: 20, source: 's1'},
        },
    };
    creep.store = {
        getUsedCapacity() { return creep.carried; },
        getFreeCapacity() { return CARRY_CAPACITY - creep.carried; },
    };
    creep.withdrawResource = function () {
        creep.withdrawals++;
        return true;
    };
    creep.shibMove = function () {
        creep.moves++;
        return true;
    };
    return creep;
}

// Runs the real findResource. Only the two expensive scans are counted stubs.
function runFindResource(creep, scans) {
    const role = proto();
    Object.assign(role, {
        creep,
        room: creep.room,
        memory: creep.memory,
        store: creep.store,
    });
    role.lootAbandonedStores = function () {
        scans.abandoned++;
        return false;
    };
    role.fieldLoot = function () {
        scans.field++;
        return !!scans.fieldHit;
    };
    return role.findResource();
}

function freshScans() {
    return {abandoned: 0, field: 0, fieldHit: false};
}

function step(creep, scans, t) {
    Game.time = t;
    return runFindResource(creep, scans);
}

// (a) Empty hauler waiting at its pad, nothing to loot: scans skip inside the
// interval and run again once it has passed.
{
    makePad(0);
    const room = makeRoom(REMOTE, []);
    const creep = makeCreep(room, 20, 23, 0);
    const s = freshScans();
    step(creep, s, 100);
    assert(s.abandoned === 1 && s.field === 1, '(a) first pad-wait tick runs both loot scans');
    for (let t = 101; t <= 104; t++) {
        const before = {abandoned: s.abandoned, field: s.field};
        step(creep, s, t);
        assert(s.abandoned === before.abandoned && s.field === before.field,
            '(a) loot scans are skipped inside the interval (tick ' + t + ')');
    }
    step(creep, s, 105);
    assert(s.abandoned === 2 && s.field === 2, '(a) loot scans run again once the interval has passed');
}

// (b) Assigned container becomes near full mid-interval: scan runs at once,
// and the pad pickup happens on that same tick.
{
    makePad(0);
    const room = makeRoom(REMOTE, []);
    const creep = makeCreep(room, 20, 23, 0);
    const s = freshScans();
    step(creep, s, 200);
    const before = s.field;
    objects[PAD].store[RESOURCE_ENERGY] = 1800;
    step(creep, s, 201);
    assert(s.field === before + 1, '(b) near-full container forces the scan on tick 201, not at the end of the interval');
    assert(creep.withdrawals === 1, '(c) assigned container energy is withdrawn on the same tick');
}

// (c) Mid-interval, the in-progress withdraw keeps working with the scan skipped.
{
    makePad(0);
    const room = makeRoom(REMOTE, []);
    const creep = makeCreep(room, 20, 23, 0);
    const s = freshScans();
    step(creep, s, 300);
    creep.memory.energyDestination = PAD;
    const before = {abandoned: s.abandoned, field: s.field};
    step(creep, s, 302);
    assert(s.abandoned === before.abandoned && s.field === before.field,
        '(c) scans are skipped while an aimed withdraw is still in progress');
    assert(creep.withdrawals === 1, '(c) the aimed withdraw still happens on the skipped tick');
    delete creep.memory.energyDestination;
    objects[PAD].store[RESOURCE_ENERGY] = 60;
    step(creep, s, 303);
    assert(creep.withdrawals === 2, '(c) a normal pad pickup is taken on the same tick it appears');
}

// (d) Out of pad range inside the remote: the interval does not apply.
{
    makePad(0);
    const room = makeRoom(REMOTE, []);
    const creep = makeCreep(room, 20, 30, 0);
    const s = freshScans();
    step(creep, s, 400);
    step(creep, s, 401);
    assert(s.abandoned === 2 && s.field === 2,
        '(d) a hauler walking in beyond range 5 scans every tick');
    assert(proto().padWaitingEmpty(creep, REMOTE) === false,
        '(d) a hauler more than range 5 from its assignment is not pad-waiting');
}

// (d) Empty hauler still in the colony (outbound): not pad-waiting and no loot scan.
{
    makePad(0);
    const colonyRoom = makeRoom(COLONY, []);
    const creep = makeCreep(colonyRoom, 20, 23, 0);
    const s = freshScans();
    step(creep, s, 500);
    assert(s.abandoned === 0 && s.field === 0, '(d) outbound hauler in the colony does not run the remote loot scans');
    assert(proto().padWaitingEmpty(creep, REMOTE) === false,
        '(d) a hauler in the colony is not pad-waiting');
}

// (e) Loaded hauler is never pad-waiting, so the throttle never applies to it.
{
    makePad(0);
    const room = makeRoom(REMOTE, []);
    const creep = makeCreep(room, 20, 23, 20);
    const s = freshScans();
    step(creep, s, 600);
    step(creep, s, 601);
    assert(proto().padWaitingEmpty(creep, REMOTE) === false, '(e) a loaded hauler is not pad-waiting');
    assert(s.abandoned === 2 && s.field === 2, '(e) a loaded hauler is not throttled by the pad-wait interval');
}

// (g) A loot hit is never reused: the next tick searches again.
{
    makePad(0);
    const room = makeRoom(REMOTE, []);
    const creep = makeCreep(room, 20, 23, 0);
    const s = freshScans();
    step(creep, s, 700);
    s.fieldHit = true;
    step(creep, s, 705);
    assert(s.field === 2, '(g) the interval scan on tick 705 ran and found loot');
    s.fieldHit = false;
    const before = s.field;
    step(creep, s, 706);
    assert(s.field === before + 1, '(g) after a loot hit the next tick searches again');
    assert(creep.memory.padLootScan === undefined || creep.memory.padLootScan.t === 706,
        '(g) a hit leaves no stale scan record behind');
}

// padLootScanDue: near-full and energy-waiting triggers, judged directly.
{
    makePad(0);
    const room = makeRoom(REMOTE, []);
    const creep = makeCreep(room, 20, 23, 0);
    creep.memory.padLootScan = {t: 800};
    const h = proto();
    Game.time = 801;
    assert(h.padLootScanDue(creep, false) === false, 'padLootScanDue is false inside the interval with an empty pad');
    assert(h.padLootScanDue(creep, true) === true, 'padLootScanDue is true when energy is waiting at the assignment');
    objects[PAD].store[RESOURCE_ENERGY] = 1700;
    assert(h.padLootScanDue(creep, false) === true, 'padLootScanDue is true when the container is near full');
}

if (failed) {
    console.error(failed + ' failed of ' + checks + ' checks');
    process.exit(1);
}
console.log('remote-hauler-pad-loot-cache-harness ok (' + checks + ' checks)');
