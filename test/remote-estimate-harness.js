'use strict';

/*
 * remest1 harness: pre-harvest remote estimator.
 *   - formula: gross regen × uptime minus amortized spawn, roads,
 *     containers, invader/keeper loss; CPU is planned creeps × role CPU
 *     plus pathing; hauler count maximizes energy per CPU;
 *   - hysteresis: drop below 1.5, re-admit at 2.0;
 *   - a measured 0.88 remote is dropped, a strong 2-source is kept;
 *   - a storage-less colony keeps at most one remote;
 *   - exit neighbors and keeper rooms use the same math;
 *   - the heavy estimator is not called on consecutive ticks.
 * No Screeps VM. Run: node test/remote-estimate-harness.js
 */

const path = require('path');
const Module = require('module');

const MOD = path.join(__dirname, '..', 'default', 'modules');
const est = require(path.join(MOD, 'remoteEstimate.js'));
const rb = require(path.join(MOD, 'remoteBudget.js'));
const rc = require(path.join(MOD, 'remoteCpu.js'));

let failed = 0;
function assert(cond, msg) {
    if (!cond) {
        failed++;
        console.error('FAIL ' + msg);
    }
}

const NOW = 10000;
const MIN = rb.MIN_SAMPLE;
const FLOOR = rb.ENERGY_PER_CPU_FLOOR;
const RESTORE = rb.ENERGY_PER_CPU_RESTORE;

assert(FLOOR === 1.5, 'floor is 1.5');
assert(RESTORE === 2.0, 'restore is 2.0');
assert(rc.ENERGY_PER_CPU_FLOOR === FLOOR, 'remoteCpu owns the same floor');

// (a) estimator math: reserved 1-source neighbor is profitable; far 1-source is not.
const near1 = est.estimate({
    sources: 1, keeper: false, reserved: true, hops: 1, walk: 50,
    roads: true, level: 7, energy: 5600, threat: 0,
});
assert(near1.net > 2 && near1.net < 8, '(a) 1-source reserved neighbor net is a few e/t, got ' + near1.net);
assert(near1.epc >= FLOOR, '(a) 1-source reserved neighbor clears the floor, epc ' + near1.epc);
assert(near1.haulers >= 1 && near1.harvesters === 1, '(a) 1-source plans one harvester');

const far1 = est.estimate({
    sources: 1, keeper: false, reserved: true, hops: 3, walk: 160,
    roads: false, level: 7, energy: 5600, threat: 0,
});
assert(far1.epc < FLOOR, '(a) a far 1-source reserved remote is below the floor, epc ' + far1.epc);

const twoSrc = est.estimate({
    sources: 2, keeper: false, reserved: true, hops: 1, walk: 50,
    roads: true, level: 8, energy: 12900, threat: 0,
});
assert(twoSrc.net > 8 && twoSrc.net < 18, '(a) 2-source reserved neighbor nets around 13 e/t, got ' + twoSrc.net);
assert(twoSrc.epc >= RESTORE, '(a) 2-source reserved neighbor is well above restore, epc ' + twoSrc.epc);
assert(twoSrc.harvesters === 2, '(a) 2-source plans two harvesters');

const unreserved = est.estimate({
    sources: 1, keeper: false, reserved: false, hops: 1, walk: 50,
    roads: false, level: 3, energy: 800, threat: 0,
});
assert(unreserved.reserved === 0, '(a) RCL3 does not plan a reserver');
assert(unreserved.reserverBodies === 0, '(a) RCL3 plans no reserver body');
assert(unreserved.epc >= FLOOR || unreserved.net > 0,
    '(a) an unreserved neighbor still has a positive plan, epc ' + unreserved.epc);

const unreservedRcl7 = est.estimate({
    sources: 1, keeper: false, reserved: false, hops: 1, walk: 50,
    roads: false, level: 7, energy: 5600, threat: 0,
});
assert(unreservedRcl7.reserved === 0, '(a) RCL7 unreserved is 1500-cap, not 3000');
assert(unreservedRcl7.reserverBodies === 0, '(a) RCL7 unreserved does not plan a reserver');
assert(unreservedRcl7.gross < near1.gross, '(a) unreserved gross is half the reserved neighbor');

(function unreservedIntel() {
    delete global._remoteEst;
    const prevGame = global.Game;
    const prevIntel = global.INTEL;
    const prevUser = global.MY_USERNAME;
    global.MY_USERNAME = 'Sloth';
    global.INTEL = {E9N9: {name: 'E9N9', sources: 1}};
    global.Game = {
        time: 800,
        cpu: {bucket: 10000, limit: 20, getUsed() { return 0; }},
        rooms: {},
        map: {getRoomLinearDistance() { return 1; }},
    };
    const room = {name: 'E1S1', level: 7, energyCapacityAvailable: 5600, controller: {level: 7}};
    const row = est.forRemote(room, 'E9N9', {force: true, hops: 1, walk: 50, roads: false});
    assert(row && row.reserved === 0, '(a) forRemote does not treat RCL4+ as reserved');
    assert(row.reserverBodies === 0, '(a) forRemote does not plan a reserver on an unreserved room');
    if (prevGame === undefined) delete global.Game; else global.Game = prevGame;
    if (prevIntel === undefined) delete global.INTEL; else global.INTEL = prevIntel;
    if (prevUser === undefined) delete global.MY_USERNAME; else global.MY_USERNAME = prevUser;
})();

const keeper = est.estimate({
    sources: 3, keeper: true, reserved: false, hops: 1, walk: 50,
    roads: false, level: 8, energy: 12900, threat: 0,
});
assert(keeper.defense > 2, '(a) a keeper room pays for the SKAttacker, defense ' + keeper.defense);
assert(keeper.epc >= FLOOR, '(a) a 1-hop 3-source keeper room clears the floor, epc ' + keeper.epc);

// coverHaulers sizes the fleet for every source, not one source's rate.
(function coverAllSources() {
    function hauledShare(p) {
        const u = est.uptime(p.walk, p.keeper);
        const cap = p.keeper ? 4000 : 3000;
        const tomb = p.keeper ? 8 : 0;
        const afterUptime = p.sources * (cap / 300) * u + tomb;
        const row = est.estimate(p);
        return {row: row, share: afterUptime > 0 ? row.produced / afterUptime : 0, afterUptime: afterUptime};
    }
    const sk3 = hauledShare({
        sources: 3, keeper: true, reserved: false, hops: 1, walk: 75,
        roads: true, level: 8, energy: 12900, threat: 0,
    });
    assert(sk3.share >= 0.95, '(cover) 3-source SK hauls >= 95% of gross minus uptime, got '
        + sk3.share + ' haulers ' + sk3.row.haulers + ' produced ' + sk3.row.produced);
    const n2 = hauledShare({
        sources: 2, keeper: false, reserved: true, hops: 1, walk: 60,
        roads: true, level: 8, energy: 12900, threat: 0,
    });
    assert(n2.share >= 0.95, '(cover) 2-source normal hauls >= 95% of gross minus uptime, got '
        + n2.share + ' haulers ' + n2.row.haulers + ' produced ' + n2.row.produced);
    const oneRate = est.coverHaulers(10, 50, true, false, 16, 1);
    const threeRate = est.coverHaulers(30, 50, true, false, 16, 3);
    assert(threeRate > oneRate, '(cover) hauler cap scales with sources, ' + threeRate + ' > ' + oneRate);
})();

// (b) blend: no window stays on the estimate; a full window is the measurement.
const mixed = est.blend(near1, {net: 0.88, cpu: 2.16, energyTicks: 1500, ticks: 1500});
assert(Math.abs(mixed.epc - 0.88 / 2.16) < 0.05, '(b) a full window is the measured epc, got ' + mixed.epc);
assert(mixed.measured === true && mixed.w === 1, '(b) a 1500-tick window is fully measured');
const half = est.blend(near1, {net: 0.88, cpu: 2.16, energyTicks: 750, ticks: 750});
assert(half.w === 0.5, '(b) a half window is weight 0.5');
assert(half.epc > mixed.epc && half.epc < near1.epc, '(b) a half window sits between estimate and live');
const none = est.blend(near1, null);
assert(none.w === 0 && Math.abs(none.epc - near1.epc) < 1e-9, '(b) no window keeps the estimate');

// (c) hysteresis: drop below 1.5, stay out until 2.0, neighbors and keepers included.
const drop088 = rb.applyNetDecision(null, {net: 1.9, measured: true, epc: 0.88, keeper: false}, NOW);
assert(drop088.veto === true && drop088.hold && drop088.hold.floor === 1,
    '(c) a remote at epc 0.88 is floor-parked');
const nbr088 = rb.applyNetDecision(null, {net: 2, measured: true, epc: 0.88, sticky: true, keeper: false}, NOW);
assert(nbr088.veto === true && nbr088.hold && nbr088.hold.floor === 1,
    '(c) an exit neighbor at epc 0.88 is floor-parked');
const sk088 = rb.applyNetDecision(null, {net: 2, measured: true, epc: 0.88, keeper: true}, NOW);
assert(sk088.veto === true && sk088.hold && sk088.hold.floor === 1,
    '(c) a keeper remote at epc 0.88 is floor-parked');
const boot088 = rb.applyNetDecision(null,
    {net: 2, measured: true, epc: 0.88, sticky: true, keeper: false, bootstrap: true}, NOW);
assert(boot088.veto === true, '(c) a storage-less neighbor at epc 0.88 is not exempt');

const keepTwo = rb.applyNetDecision(null, {net: twoSrc.net, measured: false, epc: twoSrc.epc}, NOW);
assert(keepTwo.veto === false, '(c) a strong 2-source estimate is admitted, epc ' + twoSrc.epc);

const parked = {probe: 1000, reset: 1, floor: 1};
const stay = rb.applyNetDecision(parked, {net: 5, measured: true, epc: 1.6, keeper: false}, 1200);
assert(stay.veto === true && stay.hold && stay.hold.floor === 1,
    '(c) a parked remote at epc 1.6 stays parked (below restore 2.0)');
const back = rb.applyNetDecision(parked, {net: 5, measured: true, epc: 2.0, keeper: false}, 1200);
assert(back.veto === false && back.hold === null, '(c) a parked remote at epc 2.0 unparks');

const freshEst = rb.applyNetDecision(null, {net: far1.net, measured: false, epc: far1.epc}, NOW);
assert(freshEst.veto === true, '(c) a fresh far estimate under the floor is not harvested');

const probe = rb.applyNetDecision({probe: 1000, reset: 0, floor: 1},
    {net: 0, measured: false, epc: 0.5, keeper: false}, 1200);
assert(probe.resetWindow === true && probe.hold && probe.hold.reset === 1,
    '(c) a due probe resets the window instead of re-judging the estimate');

// (d) pickRemoteToDrop floor includes neighbors; a strong room is not dropped.
const pf = rc.pickRemoteToDrop([
    {room: 'E1N1', cpu: 2.16, energyPerCpu: 0.88, ticks: 2000, energyTicks: 2000, exitNeighbor: true},
    {room: 'E2N1', cpu: 2, energyPerCpu: 4.5, ticks: 2000, energyTicks: 2000, exitNeighbor: false},
], {pressure: false, now: 5000, lastDrop: 0});
assert(pf.room === 'E1N1', '(d) the floor drops the 0.88 neighbor without CPU pressure');
const pKeep = rc.pickRemoteToDrop([
    {room: 'E3N1', cpu: 2, energyPerCpu: twoSrc.epc, ticks: 2000, energyTicks: 2000, exitNeighbor: false},
], {pressure: false, now: 5000, lastDrop: 0});
assert(pKeep.room === null, '(d) a strong 2-source is not dropped');

// (e) selectRows: no sticky bypass. A 0.88 row is not auto-kept; a 2-source is.
const picked = rb.selectRows([
    {room: 'E1N1', cpu: 2.16, energyPerCpu: 0.88, measured: true, held: true, veto: true},
    {room: 'E2N1', cpu: twoSrc.cpu, energyPerCpu: twoSrc.epc, measured: false, held: false, veto: false},
], 100, {hysteresis: 0.15, holdSlack: 1.15, defaultCpu: 1.2});
assert(picked.rooms.indexOf('E1N1') === -1, '(e) a vetoed 0.88 remote is left out of the set');
assert(picked.rooms.indexOf('E2N1') !== -1, '(e) the strong 2-source takes a budget slot');

const noSticky = rb.selectRows([
    {room: 'W9N9', cpu: 3, energyPerCpu: 1, measured: true, sticky: true, veto: false},
], 1, {hysteresis: 0.15, holdSlack: 1.15, defaultCpu: 1.2});
assert(noSticky.rooms.indexOf('W9N9') === -1,
    '(e) an exit neighbor that does not fit the budget is not force-kept');

// (f) storage-less colony: pruneRemoteRoomCount keeps one room, the better epc.
(function storageLess() {
    const fs = require('fs');
    const vm = require('vm');
    const ROOT = path.resolve(__dirname, '..');
    const DIRS = [
        path.join(ROOT, 'default/modules/pathFinder'),
        path.join(ROOT, 'default/modules/spawning'),
        path.join(ROOT, 'default/misc'),
        path.join(ROOT, 'default/modules'),
        path.join(ROOT, 'default/prototypes'),
    ];
    global.TOP = 1; global.TOP_RIGHT = 2; global.RIGHT = 3; global.BOTTOM_RIGHT = 4;
    global.BOTTOM = 5; global.BOTTOM_LEFT = 6; global.LEFT = 7; global.TOP_LEFT = 8;
    global.TERRAIN_MASK_WALL = 1;
    global.CARRY = 'carry'; global.MOVE = 'move'; global.WORK = 'work'; global.CLAIM = 'claim';
    global.CARRY_CAPACITY = 50; global.CREEP_LIFE_TIME = 1500; global.CREEP_CLAIM_LIFE_TIME = 600;
    global.ENERGY_REGEN_TIME = 300;
    global.SOURCE_ENERGY_CAPACITY = 3000;
    global.SOURCE_ENERGY_NEUTRAL_CAPACITY = 1500;
    global.SOURCE_ENERGY_KEEPER_CAPACITY = 4000;
    global.BODYPART_COST = {move: 50, work: 100, carry: 50, claim: 600};
    global.MY_USERNAME = 'Sloth';
    global.FRIENDLIES = ['Sloth'];
    global.INTEL = {};
    global.BUCKET_MAX = 10000;
    global.ROOM_REMOTE_TARGETS = {};
    global.Memory = {};
    global.CACHE = {ROUTE_CACHE: {}, PATH_CACHE: {}};
    global.Room = function Room() {};
    global.Room.Terrain = function Terrain() {};
    global.PathFinder = {CostMatrix: function CostMatrix() {}};
    global.RawMemory = {};
    [
        'ConstructionSite', 'Creep', 'Deposit', 'Flag', 'Mineral', 'Nuke', 'OwnedStructure',
        'PowerCreep', 'Resource', 'RoomObject', 'RoomPosition', 'RoomVisual', 'Ruin', 'Source', 'Store',
        'Structure', 'StructureContainer', 'StructureController', 'StructureExtension',
        'StructureExtractor', 'StructureFactory', 'StructureInvaderCore', 'StructureKeeperLair',
        'StructureLab', 'StructureLink', 'StructureNuker', 'StructureObserver', 'StructurePowerBank',
        'StructurePowerSpawn', 'StructurePortal', 'StructureRampart', 'StructureRoad',
        'StructureSpawn', 'StructureStorage', 'StructureTerminal', 'StructureTower',
        'StructureWall', 'Tombstone',
    ].forEach((name) => {
        if (global[name] == null) global[name] = function () {};
    });
    function roomCoords(roomName) {
        const m = /^([WE])(\d+)([NS])(\d+)$/.exec(roomName);
        if (!m) return null;
        let x = parseInt(m[2], 10);
        let y = parseInt(m[4], 10);
        if (m[1] === 'W') x = -x - 1;
        if (m[3] === 'S') y = -y - 1;
        return {x: x, y: y};
    }
    function roomNameFrom(x, y) {
        return (x < 0 ? 'W' + (-x - 1) : 'E' + x) + (y < 0 ? 'S' + (-y - 1) : 'N' + y);
    }
    global.Game = {
        time: 20000,
        market: {},
        cpu: {bucket: 10000, getUsed() { return 0; }, tickLimit: 500, limit: 20},
        map: {
            describeExits(roomName) {
                const c = roomCoords(roomName);
                if (!c) return null;
                return {
                    1: roomNameFrom(c.x, c.y + 1),
                    3: roomNameFrom(c.x + 1, c.y),
                    5: roomNameFrom(c.x, c.y - 1),
                    7: roomNameFrom(c.x - 1, c.y),
                };
            },
            getRoomLinearDistance(a, b) {
                const ca = roomCoords(a);
                const cb = roomCoords(b);
                if (!ca || !cb) return 1;
                return Math.max(Math.abs(ca.x - cb.x), Math.abs(ca.y - cb.y));
            },
            getRoomTerrain() { return {get() { return 0; }}; },
            findRoute() { return []; },
        },
        rooms: {},
        creeps: {},
        getObjectById() { return null; },
    };
    global.roomExits = global.Game.map.describeExits;
    const cache = Object.create(null);
    function resolve(name) {
        for (let i = 0; i < DIRS.length; i++) {
            const file = path.join(DIRS[i], name + '.js');
            if (fs.existsSync(file)) return file;
        }
        throw new Error('missing module ' + name);
    }
    function localRequire(name) {
        if (cache[name]) return cache[name].exports;
        const file = resolve(name);
        const module = {exports: {}};
        cache[name] = module;
        const src = fs.readFileSync(file, 'utf8');
        const wrapper = vm.runInThisContext(
            '(function (exports, require, module, __filename, __dirname) {\n' + src + '\n})',
            {filename: file}
        );
        wrapper(module.exports, localRequire, module, file, path.dirname(file));
        return module.exports;
    }
    const mining = localRequire('remoteMining');
    const estimate = localRequire('remoteEstimate');
    const COLONY = 'E1S1';
    const NEAR_A = 'E1S2';
    const NEAR_B = 'E2S1';
    const room = {
        name: COLONY,
        level: 4,
        energyCapacityAvailable: 1300,
        memory: {},
        controller: {level: 4, my: true},
    };
    global.Game.rooms[COLONY] = room;
    global.MY_ROOMS = [COLONY];
    global.CREEP_QUEUES = {};
    global.INTEL = {
        E1S2: {name: 'E1S2', sources: 2, reservation: 'Sloth'},
        E2S1: {name: 'E2S1', sources: 1, reservation: 'Sloth'},
    };
    global.ROOM_REMOTE_TARGETS = {
        E1S1: [
            {room: NEAR_A, source: 'a', score: 40},
            {room: NEAR_B, source: 'b', score: 30},
        ],
    };
    estimate.forRemote(room, NEAR_A, {force: true});
    estimate.forRemote(room, NEAR_B, {force: true});
    const a = estimate.cached(NEAR_A);
    const b = estimate.cached(NEAR_B);
    assert(a && b && a.epc > b.epc, '(f) the 2-source neighbor estimates higher than the 1-source');
    assert(typeof mining.pruneRemoteRoomCount === 'function', '(f) pruneRemoteRoomCount is exported');
    mining.pruneRemoteRoomCount(COLONY, room);
    const left = {};
    const list = global.ROOM_REMOTE_TARGETS[COLONY] || [];
    for (let i = 0; i < list.length; i++) left[list[i].room] = 1;
    assert(left[NEAR_A] && !left[NEAR_B],
        '(f) a storage-less colony keeps the better remote only, got ' + Object.keys(left).join(','));
    assert(mining.canIngestRemoteSource(room, {room: NEAR_B, source: 'b2', score: 30}) === false,
        '(f) ingest refuses a second room while storage-less');
    room.storage = {my: true};
    global.ROOM_REMOTE_TARGETS[COLONY] = [
        {room: NEAR_A, source: 'a', score: 40},
    ];
    const later = mining.canIngestRemoteSource(room, {room: NEAR_B, source: 'b2', score: 30});
    assert(later === true, '(f) the cap lifts once the colony has its own storage');

    // (a)/(b) keep-up: one reserver body unless it cannot hold the reservation.
    const KEEP = 'E8S8';
    const T = global.Game.time;
    const wantedBodies = (over, claim) => {
        global.INTEL[KEEP] = Object.assign({name: KEEP, sources: 1, reserverCap: 2}, over || {});
        return mining.reserverBodiesWanted(KEEP, claim || 2);
    };
    assert(wantedBodies({reservation: 'Sloth', reservationExpires: T + 500}) === 1,
        '(a) a 2-CLAIM body with positive net does not add a second reserver under 1000 ticks');
    assert(wantedBodies({}) === 1, '(a) an unreserved remote with one 2-CLAIM body is one reserver');
    assert(wantedBodies({reservation: 'Sloth', reservationExpires: T + 900}) === 1,
        '(a) a 900-tick reservation with positive net is one reserver');
    assert(wantedBodies({reservation: 'Sloth', reservationExpires: T + 100, attackReservationParts: 2}) === 2,
        '(b) enemy attack drain past one body queues a second reserver');
    assert(wantedBodies({attackReservationParts: 2, reserverCap: 1}) === 1,
        '(b) one stand tile never gets a second reserver');
    assert(wantedBodies({reserveDrainPerTick: 0.5}, 2) === 2,
        '(b) drain that cannot reach the hold floor within one CLAIM life needs a second body');
    assert(wantedBodies({reserveDrainPerTick: 0.2}, 3) === 1,
        '(b) a 3-CLAIM body that still reaches the hold floor in one life is one reserver');
})();

// (g) dead keeper window and long-blocked keeper are floor-parked (sk autoprune).
assert(rb.deadWindow({delivered: 0.2, net: -4}, true, false, true) === true,
    '(g) an unstaffed keeper with a full empty negative window is dead');
assert(rb.deadWindow({delivered: 0, net: -4}, true, false, false) === true,
    '(g) an unstaffed non-keeper with a full empty negative window is dead');
assert(rb.deadWindow({delivered: 3, net: -1}, true, false, true) === false,
    '(g) delivered energy means the keeper window is not dead');
const dead = rb.applyNetDecision(null, {
    net: -4.8, measured: true, dead: true, epc: -8, keeper: true, unstaffed: true,
}, NOW);
assert(dead.veto === true && dead.hold && dead.hold.floor === 1,
    '(g) a dead keeper window is floor-parked');
const blocked = {blocked: true, keeper: true, unstaffed: true, net: 0, measured: false};
const p1 = rb.applyNetDecision(null, Object.assign({heldPasses: 0}, blocked), 1200);
assert(p1.veto === false && p1.passes === 1, '(g) first blocked keeper pass is counted, not parked');
const p3 = rb.applyNetDecision(null, Object.assign({heldPasses: 2}, blocked), 1200);
assert(p3.veto === true && p3.hold && p3.hold.floor === 1 && p3.passes === 0,
    '(g) a keeper blocked for IDLE_BLOCKED_PASSES is floor-parked');

// (h) grafana-style compact stats.
delete global._remoteEst;
const row = est.estimate({
    sources: 2, keeper: false, reserved: true, hops: 1, walk: 50,
    roads: true, level: 8, energy: 12900,
});
global._remoteEst = {tick: 1, rooms: {E2N2: Object.assign({bNet: row.net, bCpu: row.cpu, bEpc: row.epc}, row)}, role: {}};
const stats = est.statsFor('E2N2');
assert(stats && typeof stats.estNet === 'number' && typeof stats.estCpu === 'number' && typeof stats.estEpc === 'number',
    '(h) statsFor exposes compact estNet/estCpu/estEpc');
assert(stats.estEpc >= FLOOR, '(h) the compact epc matches the estimate');

// (i) consecutive ticks do not re-run the heavy estimator (inputsOf + estimate).
(function ttlCache() {
    delete global._remoteEst;
    const prevGame = global.Game;
    const prevIntel = global.INTEL;
    global.INTEL = {E1N1: {name: 'E1N1', sources: 1, reservation: 'Sloth'}};
    global.Game = {
        time: 500,
        cpu: {bucket: 10000, limit: 20, getUsed() { return 0; }},
        rooms: {},
        map: {getRoomLinearDistance() { return 1; }},
    };
    const room = {name: 'E1S1', level: 7, energyCapacityAvailable: 5600, controller: {level: 7}};
    const opts = {sources: 1, keeper: false, reserved: true, hops: 1, walk: 50, roads: true};
    const first = est.forRemote(room, 'E1N1', opts);
    assert(first && first.epc > 0, '(i) first tick computes an estimate');
    const n1 = est.heavyCount();
    assert(n1 >= 1, '(i) the heavy path ran once, got ' + n1);
    const lowWin = {ticks: 100, energyTicks: 100, cpu: 0.6, net: -4.8, energyPerCpu: -8};
    const blended = est.forRemote(room, 'E1N1', Object.assign({stat: lowWin}, opts));
    assert(blended === first && blended.w > 0 && blended.bEpc !== first.epc,
        '(i) a same-tick window change re-blends instead of returning the stale estimate');
    assert(est.heavyCount() === n1, '(i) re-blend does not re-run the heavy estimator');
    global.Game.time = 501;
    const second = est.forRemote(room, 'E1N1', opts);
    assert(second === first, '(i) the next tick returns the same cached row');
    assert(est.heavyCount() === n1, '(i) consecutive ticks do not re-run the heavy estimator');
    assert(second.w === 0 && Math.abs(second.bEpc - first.epc) < 1e-9,
        '(i) a cleared window drops the live blend off the cached row');
    const statsN = est.heavyCount();
    est.statsFor('E1N1');
    assert(est.heavyCount() === statsN, '(i) statsFor is a cache read, not a recompute');
    global.Game.time = 500 + est.EST_TTL;
    est.forRemote(room, 'E1N1', opts);
    assert(est.heavyCount() === n1 + 1, '(i) EST_TTL expiry recomputes, got ' + est.heavyCount());
    est.invalidate('E1N1');
    est.forRemote(room, 'E1N1', opts);
    assert(est.heavyCount() === n1 + 2, '(i) invalidate forces a recompute on add/drop/hostile');
    assert(est.EST_TTL >= 100 && est.EST_TTL <= 500, '(i) EST_TTL is in the 100-500 tick band');
    if (prevGame === undefined) delete global.Game; else global.Game = prevGame;
    if (prevIntel === undefined) delete global.INTEL; else global.INTEL = prevIntel;
})();

// (j) a parked remote's residual window is not blended into the estimate.
(function parkedResidual() {
    delete global._remoteEst;
    const prev = {Game: global.Game, INTEL: global.INTEL, Memory: global.Memory};
    global.INTEL = {E3N3: {name: 'E3N3', sources: 1, reservation: 'Sloth'}};
    global.Game = {
        time: 900,
        cpu: {bucket: 10000, limit: 20, getUsed() { return 0; }},
        rooms: {},
        map: {getRoomLinearDistance() { return 1; }},
    };
    global.Memory = {};
    const room = {name: 'E1S1', level: 7, energyCapacityAvailable: 5600, controller: {level: 7}};
    const opts = {sources: 1, keeper: false, reserved: true, hops: 1, walk: 50, roads: true};
    const residual = {ticks: 1500, energyTicks: 1500, cpu: 0.1, net: -4.2, energyPerCpu: -42};
    const live = est.forRemote(room, 'E3N3', Object.assign({stat: residual}, opts));
    assert(live.w === 1 && live.bEpc < 0, '(j) an unparked room blends its live window');
    global.Memory._netPark = {E3N3: {probe: 5000, reset: 0, floor: 1}};
    assert(est.residualParked('E3N3') === true, '(j) a floor hold is a parked residual');
    const parked = est.forRemote(room, 'E3N3', Object.assign({stat: residual}, opts));
    assert(parked.w === 0 && parked.bNet === parked.net && Math.abs(parked.bEpc - parked.epc) < 1e-9,
        '(j) a parked room stays on the pre-harvest estimate, residual ignored');
    global.Memory._netPark.E3N3 = {probe: 800, reset: 1};
    assert(est.residualParked('E3N3') === false, '(j) an armed probe is not a parked residual');
    const armed = est.forRemote(room, 'E3N3', Object.assign({stat: residual}, opts));
    assert(armed.w === 1 && armed.bEpc < 0, '(j) an armed probe blends its fresh live window again');
    if (prev.Game === undefined) delete global.Game; else global.Game = prev.Game;
    if (prev.INTEL === undefined) delete global.INTEL; else global.INTEL = prev.INTEL;
    if (prev.Memory === undefined) delete global.Memory; else global.Memory = prev.Memory;
})();

// (k) decayed actual/estimate correction (remoteBudget owns it; same line for SK and normal).
(function correction() {
    assert(rb.CORRECTION_HALF_LIFE === 20000, '(k) the correction half-life is 20000');
    const base = {net: 6, cpu: 2, epc: 3};
    const none = rb.correctedEstimate(base, null, NOW);
    assert(none.epc === 3 && none.ratioNet === 1 && none.ratioCpu === 1, '(k) no snapshot is the raw estimate');
    const snap = {an: -5, ac: 2.5, en: 6, ec: 2, t: 1000};
    const c0 = rb.correctedEstimate(base, snap, 1000);
    assert(Math.abs(c0.ratioNet - (-5 / 6)) < 1e-9 && Math.abs(c0.ratioCpu - 1.25) < 1e-9,
        '(k) at age 0 the correction is the raw ratio');
    assert(Math.abs(c0.epc - (-2)) < 1e-9, '(k) a -5 / -2 actual overrides a paper epc of 3.0, got ' + c0.epc);
    const half = rb.correctedEstimate(base, snap, 1000 + 20000);
    assert(Math.abs(half.decay - 0.5) < 1e-9, '(k) one half-life halves the correction');
    assert(Math.abs(half.ratioNet - (1 + (-5 / 6 - 1) * 0.5)) < 1e-9, '(k) usedRatio = 1 + (raw - 1) * decay');
    const mid = rb.correctedEstimate(base, snap, 1000 + 40000);
    const late = rb.correctedEstimate(base, snap, 1000 + 60000);
    assert(mid.epc < RESTORE && late.epc >= RESTORE, '(k) the correction fades under restore only after about 2.6 half-lives');
    const far = rb.correctedEstimate(base, snap, 1000 + 400000);
    assert(Math.abs(far.epc - 3) < 0.01, '(k) the correction fades to 1.0');
    const tiny = rb.correctedEstimate({net: 0.001, cpu: 0.001, epc: 1},
        {an: 50, ac: 50, en: 0.001, ec: 0.001, t: 0}, 0);
    assert(Math.abs(tiny.ratioNet) <= 4 && tiny.ratioCpu <= 4, '(k) a near-zero estimate cannot explode the ratio');
    const good = rb.correctedEstimate(base, {an: 6, ac: 2, en: 6, ec: 2, t: 1000}, 1500);
    assert(Math.abs(good.epc - 3) < 1e-9, '(k) an actual that matches the estimate keeps it');
})();

// (e) a remote that needs two concurrent reservers carries twice the CLAIM spawn cost; one body does not.
(function reserverBodies() {
    const base = {
        sources: 1, keeper: false, reserved: true, hops: 1, walk: 50,
        roads: true, level: 7, energy: 5600, threat: 0,
    };
    const one = est.estimate(Object.assign({}, base));
    const oneExplicit = est.estimate(Object.assign({reserverBodies: 1}, base));
    const two = est.estimate(Object.assign({reserverBodies: 2}, base));
    assert(one.reserverBodies === 1 && oneExplicit.reserverBodies === 1, '(e) one reserver body by default');
    assert(Math.abs(one.spawn - oneExplicit.spawn) < 1e-9, '(e) an explicit single body costs the same as the default');
    assert(two.reserverBodies === 2, '(e) a two-body remote is marked as two reservers');
    // RCL7 CLAIM is 3 parts: (3 * 650) / 600 = 3.25 spawn energy per tick per body.
    assert(Math.abs((two.spawn - one.spawn) - 3.25) < 1e-9,
        '(e) the second reserver adds one more CLAIM body of spawn cost, got ' + (two.spawn - one.spawn));
    assert(two.cpu > 0 && one.cpu > 0, '(e) staffing CPU is charged for both cases');
})();

// (l) a parked non-keeper room is scored as reserved, so re-admission sees reserved economics.
(function parkedReservedAssumption() {
    delete global._remoteEst;
    const prev = {Game: global.Game, INTEL: global.INTEL, Memory: global.Memory};
    global.INTEL = {E4N4: {name: 'E4N4', sources: 1}};
    global.Game = {
        time: 9000,
        cpu: {bucket: 10000, limit: 20, getUsed() { return 0; }},
        rooms: {},
        map: {getRoomLinearDistance() { return 1; }},
    };
    global.Memory = {_netPark: {E4N4: {probe: 5000, reset: 0, floor: 1}}};
    const room = {name: 'E1S1', level: 7, energyCapacityAvailable: 5600, controller: {level: 7}};
    const row = est.forRemote(room, 'E4N4', {sources: 1, keeper: false, hops: 1, walk: 50, roads: true});
    assert(row.reserved === 1, '(l) a parked non-keeper room is scored as reserved');
    const faded = rb.correctedEstimate(row, {an: -5, ac: 2.5, en: 6, ec: 2, t: 0}, 1000000);
    assert(faded.epc >= RESTORE, '(l) a parked 1-source room with a faded snapshot reaches restore, epc ' + faded.epc);
    if (prev.Game === undefined) delete global.Game; else global.Game = prev.Game;
    if (prev.INTEL === undefined) delete global.INTEL; else global.INTEL = prev.INTEL;
    if (prev.Memory === undefined) delete global.Memory; else global.Memory = prev.Memory;
})();

if (failed) {
    console.error(failed + ' failed');
    process.exit(1);
}
console.log('remest1 remote estimate harness ok');
