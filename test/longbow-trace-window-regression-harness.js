'use strict';

const assert = require('assert');
const Module = require('module');
const path = require('path');

const TRACE_PATH = path.resolve(__dirname, '../default/roles/role.longbowSquad.trace.js');
const ROLE_PATH = path.resolve(__dirname, '../default/roles/role.longbowSquad.js');

global.CREEP_LIFE_TIME = 1500;
global.OK = 0;
global.ERR_INVALID_ARGS = -10;
global.FIND_MY_CREEPS = 102;
global.HEAL = 'heal';
global.RANGED_ATTACK = 'ranged_attack';
global.ATTACK = 'attack';
global.WORK = 'work';
global.TOUGH = 'tough';
global.MOVE = 'move';
global.TERRAIN_MASK_WALL = 1;
global.RESOURCE_ENERGY = 'energy';
global.TOWER_ENERGY_COST = 10;
global.FRIENDLIES = [];
global.MY_USERNAME = 'me';

const siegeShapeStub = {
    posChanged: (a, b) => !a || !b || a.x !== b.x || a.y !== b.y || a.room !== b.room,
    oscillateFault: () => false,
    boostsPending: () => false,
    trackJam: () => 0,
    jamDue: () => false,
    movePriority: () => 1,
    squadMoveDecision: () => ({apply: true, later: false, rank: 1}),
    pushQuadTrace: (arr, entry) => (arr || []).concat(entry),
    winningMove: () => true,
    tileNoteHasCreep: () => false,
    tileNoteBlocked: () => false,
    engineIntent: () => false,
    dojoFault: () => null,
    survivorRecycle: () => false,
    rawDirOpen: () => true,
    waveCandidates: () => [],
    sharedWaveCache: {},
    isWaveRole: () => false,
    pickWaveLeader: (rows) => rows[0] && rows[0].name,
    shapeReady: () => false,
    squadCommitted: (mem) => !!(mem && (mem.initialFormUp || (mem.misc && mem.misc.sealed))),
    boostParkRange: () => 2,
    waveBoostOpen: () => false,
    indexQuadRoute: () => ({}),
    quadExitTile: () => null,
    retreatLatch: () => false,
    fullT3Breach: () => false,
    bodyTiers: () => ({}),
    mayBreachTile: () => true,
    firstLaunchOk: () => true,
    weaponsBesideHealer: () => true,
};

let siegeSquadRequires = 0;
let getObjectByIdCalls = 0;
const objectsById = Object.create(null);

const realLoad = Module._load;
Module._load = function (request, parent, isMain) {
    if (request === 'siegeSquad') {
        siegeSquadRequires++;
        return siegeShapeStub;
    }
    if (request === 'role.longbowSquad.trace') {
        return realLoad.call(this, TRACE_PATH, parent, isMain);
    }
    if (request === 'tools.profiler') {
        return {registerFN: (fn) => fn, registerClass() {}};
    }
    if (request === 'module.pathFinder') {
        return {
            QUAD_FOLLOWER_OFFSETS: {},
            followerOffsets: () => [],
            formationRange: () => 1,
            exitDirectionTo: () => 0,
            posAfterMove: (pos, dir) => ({x: pos.x, y: pos.y + (dir === 1 ? -1 : 0), roomName: pos.roomName}),
            offsetPos: () => null,
            wouldEnterDest: () => false,
            tileBlocked: () => false,
            inlandOffExit: () => 0,
            onExitTile: () => false,
            minAttackTowerDamage: () => 0,
            quadSquare: () => false,
            planPackedRotation: () => null,
            massAttackAim: () => null,
            planRevertSteps: () => null,
            planPadSteps: () => null,
        };
    }
    if (request === 'pathTraffic') {
        return {isBumperCandidate: () => false, yieldOccupant: () => false, vacatePos: () => false};
    }
    if (request === 'bodySiegeBoosts') {
        return {
            squadCanTankTowerDumps: () => true,
            squadSurvivesIncoming: () => true,
            getSiegeTowerDamage: () => 0,
            creepDamageAt: () => 0,
            afterRampart: (d) => d,
            unfoldedLostHits: () => 0,
            hostileThreats: () => [],
            closeBlocked: () => false,
        };
    }
    if (request === 'spawnIdleMilitary') {
        return {run() {}, park: () => false};
    }
    if (request === 'spawnState') {
        return {contestDestLive: () => false, noteContestRecycle() {}};
    }
    if (request === 'militaryBudget') {
        return {orphanAction: () => 'keep'};
    }
    if (request === 'pathUtils') {
        return {getShibSquadMove: () => null, clearShibSquadMove() {}, getShibMove: () => null};
    }
    if (request === 'pathAttackIntel') {
        return {observeAttackRoom() {}, predictTowerTarget: () => null, towerDamageShare: () => 1};
    }
    if (request === 'siegeLog') {
        return {rememberCreep() {}, noteLaunch() {}, noteWork() {}, noteDamage() {}, noteIdle() {}, noteFormed() {}, noteArrival() {}, sumDamage: () => 0, boostCode: () => ''};
    }
    if (request === 'module.boostClaim') {
        return {
            boostStillOpen: () => false,
            requiredComplete: () => true,
            boostGaps: () => [],
            boostComplete() {},
            stallAction: () => 'wait',
            skipBoostRecycle: () => false,
            formCommit: () => 'wait',
        };
    }
    if (request === 'squadEngine') {
        return {run() {}, edgeExitStep: () => false, intentDisagrees: () => false};
    }
    if (request === 'squadHeal') {
        return {squadHealAction: () => null};
    }
    if (request === 'role.longbowSquad.dojo') {
        return {};
    }
    if (request === 'dojoDebug') {
        return {dbg() {}, assertDojo() {}};
    }
    return realLoad.call(this, request, parent, isMain);
};

global.Memory = {dojoDebug: false, targetRooms: {}, auxiliaryTargets: {}};
global.Game = {
    time: 250,
    rooms: {},
    creeps: {},
    getObjectById(id) {
        getObjectByIdCalls++;
        return objectsById[id] || null;
    },
    map: {
        getRoomLinearDistance: () => 0,
        getRoomTerrain: () => ({get: () => 0}),
    },
};

function makeCreep(id, memory, opts) {
    const o = opts || {};
    const creep = {
        id,
        name: id,
        my: true,
        spawning: !!o.spawning,
        fatigue: 0,
        hits: 200,
        hitsMax: 200,
        body: [{type: 'move', hits: 100}, {type: 'heal', hits: 100}],
        pos: {
            x: 10,
            y: 10,
            roomName: 'W1N1',
            getRangeTo: () => 5,
            findInRange: () => [],
        },
        room: {
            name: 'W1N1',
            spawns: [],
            labs: [],
            myCreeps: [],
            hostileCreeps: [],
            hostileStructures: [],
            creeps: [],
            towers: [],
        },
        memory,
        hasActiveBodyparts: (t) => t === 'heal' || t === 'move',
        heal: () => 0,
        rangedHeal: () => 0,
        healInRange() {},
        fightFromRampart: () => false,
        formSquad() {},
        tryToBoost: () => !!o.boosting,
        move: () => 0,
        moveTo: () => 0,
        moveByPath: () => 0,
        shibMove: () => false,
        shibSquadMovement: () => false,
        cancelOrder: () => 0,
        pull: () => 0,
    };
    return creep;
}

const trace = require(TRACE_PATH);
const RoleLongbowSquad = require(ROLE_PATH);

// 1. Direct trackDbg outside trace window does not allocate dbgTrack entry.
{
    global.Memory.dojoDebug = false;
    global.Game.time = 250;
    const cold = makeCreep('COLD1', {
        role: 'longbowSquad',
        grouped: true,
        leader: true,
        initialFormUp: true,
        misc: {waitFor: 4, sealed: true, commitTick: 100},
    });
    const rec = trace.trackDbg(cold, null, siegeShapeStub);
    assert.strictEqual(trace.dbgTrack.COLD1, undefined, 'outside window: dbgTrack entry must not be created');
    assert.strictEqual(rec.tick, undefined, 'outside window: record tick must not advance');
    assert.strictEqual(siegeSquadRequires, 0, 'outside window: siegeSquad must not be required');
}

// 2. Direct trackDbg on a follower without its own commitTick respects leader's expired window.
{
    global.Memory.dojoDebug = false;
    global.Game.time = 250;
    objectsById.L_EXP = makeCreep('L_EXP', {
        role: 'longbowSquad',
        leader: true,
        grouped: true,
        initialFormUp: true,
        destination: 'W2N2',
        squadMembers: ['F_EXP'],
        misc: {waitFor: 4, sealed: true, commitTick: 100},
    });
    const follower = makeCreep('F_EXP', {
        role: 'longbowSquad',
        grouped: true,
        groupLeader: 'L_EXP',
        initialFormUp: true,
        destination: 'W2N2',
        squadListed: 'L_EXP',
        misc: {waitFor: 4, sealed: true},
    });
    const rec = trace.trackDbg(follower, null, siegeShapeStub);
    assert.strictEqual(trace.dbgTrack.F_EXP, undefined, 'expired leader window: follower dbgTrack entry must not be created');
    assert.strictEqual(rec.tick, undefined, 'expired leader window: follower record tick must not advance');
    assert.strictEqual(siegeSquadRequires, 0, 'expired leader window: siegeSquad must not be required');
}

// 3. Direct trackDbg inside window reuses caller-supplied cached siegeSquad handle.
{
    global.Memory.dojoDebug = false;
    global.Game.time = 150;
    siegeSquadRequires = 0;
    const active = makeCreep('ACT1', {
        role: 'longbowSquad',
        grouped: true,
        leader: true,
        initialFormUp: true,
        misc: {waitFor: 4, sealed: true, commitTick: 100},
    });
    const rec = trace.trackDbg(active, null, siegeShapeStub);
    assert.strictEqual(rec.tick, 150, 'inside window: trackDbg updates rec.tick');
    assert.strictEqual(siegeSquadRequires, 0, 'inside window: cachedShape prevents extra require("siegeSquad")');
}

// 4. RoleLongbowSquad: no wrapper rebind after first tick, no bookkeeping outside window, healSquad at most once/tick, single siegeSquad require.
{
    global.Memory.dojoDebug = false;
    siegeSquadRequires = 0;

    const leader = makeCreep('L_ROLE', {
        role: 'longbowSquad',
        leader: true,
        grouped: true,
        initialFormUp: true,
        destination: 'W2N2',
        squadMembers: ['F_ROLE'],
        misc: {waitFor: 4, sealed: true, commitTick: 100},
    });
    const follower = makeCreep('F_ROLE', {
        role: 'longbowSquad',
        grouped: true,
        groupLeader: 'L_ROLE',
        initialFormUp: true,
        destination: 'W2N2',
        squadListed: 'L_ROLE',
        misc: {waitFor: 4, sealed: true},
    });
    objectsById.L_ROLE = leader;
    objectsById.F_ROLE = follower;

    let moveProp = follower.move;
    let moveSets = 0;
    Object.defineProperty(follower, 'move', {
        configurable: true,
        enumerable: true,
        get() { return moveProp; },
        set(fn) { moveSets++; moveProp = fn; },
    });

    const realHealSquad = RoleLongbowSquad.prototype.healSquad;
    let healCalls = 0;
    RoleLongbowSquad.prototype.healSquad = function (c) {
        healCalls++;
        return realHealSquad.call(this, c);
    };

    try {
        // Tick 150 (inside window): binds wrappers once, calls healSquad once, resolves siegeSquad once across both modules.
        global.Game.time = 150;
        const r1 = new RoleLongbowSquad(follower);
        assert.strictEqual(moveSets, 1, 'tick 150: move wrapper bound once');
        assert.strictEqual(healCalls, 1, 'tick 150: healSquad called once');
        assert.strictEqual(siegeSquadRequires, 1, 'tick 150: siegeSquad required exactly once across role and trace');
        assert.ok(r1);

        // Tick 250 (outside leader window): no rebind, no rememberSiegePos bookkeeping, healSquad once.
        global.Game.time = 250;
        healCalls = 0;
        delete trace.dbgTrack.F_ROLE;
        const r2 = new RoleLongbowSquad(follower);
        assert.strictEqual(moveSets, 1, 'tick 250: move wrapper must not be rebound');
        assert.strictEqual(healCalls, 1, 'tick 250: healSquad called once');
        assert.strictEqual(trace.dbgTrack.F_ROLE, undefined, 'tick 250: rememberSiegePos skips trackDbg for expired leader window');

        // recordQuadMove outside window skips trackDbg.
        delete trace.dbgTrack.F_ROLE;
        follower.move(1);
        assert.strictEqual(trace.dbgTrack.F_ROLE, undefined, 'tick 250: move wrapper / recordQuadMove skips trackDbg outside window');

        // Leader with its own expired commitTick skips Game.getObjectById completely in rememberSiegePos & move.
        getObjectByIdCalls = 0;
        r2.creep = leader;
        r2.rememberSiegePos();
        assert.strictEqual(getObjectByIdCalls, 0, 'expired own commitTick: rememberSiegePos does not walk leader');

        // Early return (boosting) still runs healSquad once via finally.
        const boosting = makeCreep('F_BOOST', {
            role: 'longbowSquad',
            grouped: true,
            groupLeader: 'L_ROLE',
            initialFormUp: true,
            destination: 'W2N2',
            squadListed: 'L_ROLE',
            misc: {waitFor: 4, sealed: true, commitTick: 100},
        }, {boosting: true});
        healCalls = 0;
        new RoleLongbowSquad(boosting);
        assert.strictEqual(healCalls, 1, 'early return: healSquad called once');

        // Spawning creep calls healSquad zero times.
        const spawning = makeCreep('F_SPAWN', {
            role: 'longbowSquad',
            grouped: true,
            groupLeader: 'L_ROLE',
            initialFormUp: true,
            destination: 'W2N2',
            squadListed: 'L_ROLE',
            misc: {waitFor: 4, sealed: true, commitTick: 100},
        }, {spawning: true});
        healCalls = 0;
        new RoleLongbowSquad(spawning);
        assert.strictEqual(healCalls, 0, 'spawning creep: healSquad not called');
    } finally {
        RoleLongbowSquad.prototype.healSquad = realHealSquad;
    }
}

Module._load = realLoad;
console.log('PASS longbow-trace-window-regression-harness');
