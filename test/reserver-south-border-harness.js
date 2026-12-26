'use strict';
/*
 * Regression: E41S28 reserver bounced on the south border (E41S27 y=49)
 * instead of crossing into E41S28 and walking to the controller.
 *
 * Root cause: routeCrossingDestExit (pathMove) and creepRouteEntersDest
 * (prototype.creep) used stepXY/getAdjacentPosition, which never wrap
 * rooms, so an exit step could never be recognised as entering the
 * destination. Exit recovery then stepped inland (TOP) every tick.
 *
 * Run: node test/reserver-south-border-harness.js
 * Fails on the old helpers, passes with the exit-wrap deferral.
 */
const fs = require('fs');
const path = require('path');
const vm = require('vm');

let failures = 0;
let checks = 0;
function check(cond, msg) {
    checks++;
    if (cond) console.log('PASS ' + msg);
    else { failures++; console.error('FAIL ' + msg); }
}
function run(name, fn) {
    try { fn(); } catch (e) { check(false, name + ' threw: ' + (e && e.stack || e)); }
}

// --- Screeps stubs -------------------------------------------------------
const EXITS = {
    'E41S27': {1: 'E41S26', 3: 'E42S27', 5: 'E41S28', 7: 'E40S27'},
    'E41S28': {1: 'E41S27', 3: 'E42S28', 5: 'E41S29', 7: 'E40S28'},
    'E42S27': {1: 'E42S26', 3: 'E43S27', 5: 'E42S28', 7: 'E41S27'},
    'E42S28': {1: 'E42S27', 3: 'E43S28', 5: 'E42S29', 7: 'E41S28'},
    'E40S27': {1: 'E40S26', 3: 'E41S27', 5: 'E40S28', 7: 'E39S27'},
    'E40S28': {1: 'E40S27', 3: 'E41S28', 5: 'E40S29', 7: 'E39S28'},
};
const Game = {
    time: 100,
    creeps: {},
    rooms: {},
    map: {
        describeExits: (room) => EXITS[room] || {},
        getRoomLinearDistance: () => 1,
    },
    getObjectById: () => null,
};
const Memory = {creeps: {}, rooms: {}, targetRooms: {}, auxiliaryTargets: {}};
const DX = [0, 0, 1, 1, 1, 0, -1, -1, -1];
const DY = [0, -1, -1, 0, 1, 1, 1, 0, -1];

class RoomPosition {
    constructor(x, y, roomName) { this.x = x; this.y = y; this.roomName = roomName; }
    // Deliberately same-room even out of bounds: mirrors the helper the
    // old creepRouteEntersDest relied on, which never wraps rooms.
    getAdjacentPosition(dir) {
        return new RoomPosition(this.x + (DX[dir] || 0), this.y + (DY[dir] || 0), this.roomName);
    }
    isNearTo(other) { const t = other.pos || other; return Math.max(Math.abs(this.x - t.x), Math.abs(this.y - t.y)) <= 1; }
    getRangeTo(other) { const t = other.pos || other; return Math.max(Math.abs(this.x - t.x), Math.abs(this.y - t.y)); }
    inRangeTo(other, range) { return this.getRangeTo(other) <= range; }
    isExit() { return this.x === 0 || this.x === 49 || this.y === 0 || this.y === 49; }
    checkForRoad() { return false; }
    checkForContainer() { return false; }
    checkForRampart() { return null; }
    checkForWall() { return false; }
    checkForObstacleStructure() { return false; }
    getDirectionTo() { return 5; }
    lookFor() { return []; }
    findInRange() { return []; }
}
class Creep {
    constructor(name, pos, memory, roomName) {
        this.name = name;
        this.pos = pos;
        this.memory = memory || {};
        this.room = {
            name: roomName || pos.roomName,
            controller: {my: false, level: 1},
            hostileCreeps: [], creeps: [], myCreeps: [], sources: [],
            structures: [], constructionSites: [], spawns: [], extensions: [],
            towers: [], labs: [], links: [], containers: [], roads: [],
            barriers: [], droppedEnergy: [], tombstones: [], ruins: [],
        };
        this.moves = [];
        this.id = name + '_id';
        this.hits = 1000; this.hitsMax = 1000;
        this.fatigue = 0; this.ticksToLive = 1000;
        this.body = []; this.spawning = false;
        this.store = {
            getUsedCapacity: () => 0, getFreeCapacity: () => 0,
            getCapacity: () => 100, energy: 0,
        };
    }
    move(dir) { this.moves.push(dir); return 0; }
    say() {}
    attackInRange() {}
    healInRange() {}
    hasActiveBodyparts() { return false; }
    getActiveBodyparts() { return 0; }
}
function posAfterMoveStub(pos, dir) {
    const dx = DX[dir] || 0;
    const dy = DY[dir] || 0;
    const nx = pos.x + dx;
    const ny = pos.y + dy;
    if (nx >= 0 && nx <= 49 && ny >= 0 && ny <= 49) return {x: nx, y: ny, roomName: pos.roomName};
    const exits = EXITS[pos.roomName] || {};
    let room = null;
    if (dx > 0 && dy === 0) room = exits[3];
    else if (dx < 0 && dy === 0) room = exits[7];
    else if (dy < 0 && dx === 0) room = exits[1];
    else if (dy > 0 && dx === 0) room = exits[5];
    else {
        const h = dx > 0 ? exits[3] : exits[7];
        const v = dy > 0 ? exits[5] : exits[1];
        if (h && v) {
            const hm = h.match(/^([EW])(\d+)([NS])(\d+)$/);
            const vm2 = v.match(/^([EW])(\d+)([NS])(\d+)$/);
            if (hm && vm2) room = hm[1] + hm[2] + vm2[3] + vm2[4];
        }
    }
    if (!room) return null;
    return {x: nx < 0 ? 49 : (nx > 49 ? 0 : nx), y: ny < 0 ? 49 : (ny > 49 ? 0 : ny), roomName: room};
}
function stepInlandOffExitStub(creep) {
    const p = creep.pos;
    let dir = 0;
    if (p.x === 49 && p.y === 49) dir = 8;
    else if (p.x === 0 && p.y === 0) dir = 4;
    else if (p.x === 49 && p.y === 0) dir = 6;
    else if (p.x === 0 && p.y === 49) dir = 2;
    else if (p.y === 49) dir = 1;
    else if (p.y === 0) dir = 5;
    else if (p.x === 49) dir = 7;
    else if (p.x === 0) dir = 3;
    else return false;
    creep.move(dir);
    return true;
}
function makeCreep(name, x, y, roomName, memory, travelRoom, shibState) {
    const c = new Creep(name, new RoomPosition(x, y, roomName), memory || {}, roomName);
    c._travelRoom = travelRoom;
    c._shibState = shibState || null;
    return c;
}

// --- generic stub require -------------------------------------------------
function genericTarget() { return genericStub; }
const genericStub = new Proxy(genericTarget, {
    get(t, p) {
        if (p === Symbol.toPrimitive) return () => 0;
        if (p === 'then') return undefined;
        return genericStub;
    },
    apply() { return genericStub; },
});
function makeRequire(map) {
    return (name) => {
        if (map && Object.prototype.hasOwnProperty.call(map, name)) return map[name];
        return genericStub;
    };
}
const baseGlobals = {
    Game, Memory, Creep, RoomPosition,
    TOP: 1, TOP_RIGHT: 2, RIGHT: 3, BOTTOM_RIGHT: 4, BOTTOM: 5, BOTTOM_LEFT: 6, LEFT: 7, TOP_LEFT: 8,
    OK: 0, ERR_NOT_IN_RANGE: -9, ERR_TIRED: -11, ERR_BUSY: -4, ERR_FULL: -8,
    ERR_INVALID_TARGET: -7, ERR_NOT_ENOUGH_ENERGY: -6, ERR_RCL_NOT_ENOUGH: -14,
    STRUCTURE_WALL: 'wall', STRUCTURE_RAMPART: 'rampart', STRUCTURE_ROAD: 'road',
    STRUCTURE_CONTAINER: 'container', STRUCTURE_CONTROLLER: 'controller',
    STRUCTURE_SPAWN: 'spawn', STRUCTURE_EXTENSION: 'extension', STRUCTURE_TOWER: 'tower',
    STRUCTURE_STORAGE: 'storage', STRUCTURE_TERMINAL: 'terminal', STRUCTURE_LINK: 'link',
    STRUCTURE_LAB: 'lab', STRUCTURE_FACTORY: 'factory', STRUCTURE_NUKER: 'nuker',
    STRUCTURE_POWER_BANK: 'powerBank', STRUCTURE_INVADER_CORE: 'invaderCore',
    RESOURCE_ENERGY: 'energy',
    INTEL: {}, FRIENDLIES: [], FRIENDLIES_SET: new Set(),
    MY_USERNAME: 'me', MY_ROOMS: ['E41S27'],
    ICONS: new Proxy({}, {get: () => 'i'}),
    _: {
        sample: (a) => a[0],
        min: (list) => list && list[0],
        includes: (l, v) => !!(l && l.includes(v)),
        size: (o) => Object.keys(o || {}).length,
        union: (...a) => [...new Set(a.flat())],
    },
    log: {d: () => {}, e: () => {}, a: () => {}},
    OBSTACLE_OBJECT_TYPES: ['spawn', 'extension', 'tower'],
    COMBAT_ROLES: ['attacker', 'defender', 'longbowSquad'],
    TERRAIN_MASK_WALL: 1, TERRAIN_MASK_SWAMP: 2,
    FIND_MY_CREEPS: 'creep', LOOK_CREEPS: 'creep', LOOK_STRUCTURES: 'structure',
    LOOK_CONSTRUCTION_SITES: 'constructionSite',
    HEAL: 'heal', MOVE: 'move', CLAIM: 'claim', WORK: 'work',
    ATTACK: 'attack', RANGED_ATTACK: 'ranged_attack', TOUGH: 'tough', CARRY: 'carry',
    LAB_BOOST_MINERAL: 30, LAB_BOOST_ENERGY: 20, CREEP_LIFE_TIME: 1500,
    BOOST_USE: {}, CONTROLLER_STRUCTURES: {extension: [0, 0, 5, 10, 20, 30, 40, 50, 60]},
    ROAD_LEVEL: 4, SAFE_RAMPART_HITS: 10000, TERMINAL_ENERGY_BUFFER: 1000,
};
function loadSandbox(filePath, requireMap) {
    const code = fs.readFileSync(filePath, 'utf8');
    const sandbox = Object.assign({console, setTimeout, clearTimeout}, baseGlobals);
    sandbox.global = sandbox;
    sandbox.globalThis = sandbox;
    sandbox.require = makeRequire(requireMap);
    sandbox.module = {exports: {}};
    sandbox.exports = sandbox.module.exports;
    vm.createContext(sandbox);
    vm.runInContext(code, sandbox, {filename: filePath});
    return sandbox;
}
function getFn(sandbox, name) {
    try { return vm.runInContext(name, sandbox); } catch (e) { return sandbox[name]; }
}

// --- load prototype.creep.js ---------------------------------------------
const protoPath = path.join(__dirname, '../default/prototypes/prototype.creep.js');
const protoSandbox = loadSandbox(protoPath, {
    'pathTow': {runTowTruck: () => false},
    'module.lowPower': {isOn: () => false},
    'pathUtils': {
        clearShibMove: (c) => { c._shibState = null; },
        getShibMove: (c) => c._shibState || null,
        setShibMove: (c, s) => { c._shibState = s; return s; },
        ensureShibMove: (c) => c._shibState || (c._shibState = {}),
        pathLeavesForSameRoomTarget: () => false,
        noteExitArrival: () => false,
        exitBounceActive: () => false,
        pathIsSameRoomDetour: () => false,
        clearTrailerTowState: () => {},
        creepTravelRoom: (c) => c._travelRoom || (c.memory && c.memory.destination) || c.pos.roomName,
    },
    'pathTraffic': {findYieldDirection: () => 0, markMoveBlocked: () => {}, isTileWalkable: () => true},
    'pathFormation': {stepInlandOffExit: stepInlandOffExitStub, isSquadCreep: () => false, isQuadCreep: () => false},
    'pathMatrix': {skInShot: () => false, skStepOut: () => {}},
    'bodySiegeBoosts': {isOptionalSiegeBoost: () => false},
    'spawnHub': {hasLiveHubManager: () => false, stepExtensionFill: () => ({queue: [], target: null}), haulerFillTargets: () => []},
    'idleReuse': {noteIdle: () => {}, expireIdle: () => {}, clearIdle: () => {}, noteRecycling: () => {}},
    'milCpu': {tickBag: () => ({}), memoTick: (bag, key, tick, fn) => fn(), parkGoalKey: () => 'k', parkEarlyExit: () => false},
});
const creepRouteEntersDest = getFn(protoSandbox, 'creepRouteEntersDest');
const idleOffExitDecide = getFn(protoSandbox, 'idleOffExitDecide');
check(typeof creepRouteEntersDest === 'function', 'prototype.creep: creepRouteEntersDest is defined');
check(typeof idleOffExitDecide === 'function', 'prototype.creep: idleOffExitDecide is defined');

run('creepRouteEntersDest south', () => {
    const c = makeCreep('res1', 25, 49, 'E41S27', {role: 'reserver', destination: 'E41S28'}, 'E41S28', {path: '5'});
    check(creepRouteEntersDest(c, 'E41S28') === true,
        'creepRouteEntersDest: BOTTOM step from E41S27 south exit enters E41S28');
});
run('creepRouteEntersDest diagonal', () => {
    const c = makeCreep('res2', 49, 49, 'E41S27', {role: 'reserver', destination: 'E42S28'}, 'E42S28', {path: '4'});
    check(creepRouteEntersDest(c, 'E42S28') === true,
        'creepRouteEntersDest: BOTTOM_RIGHT corner step enters E42S28');
});
run('creepRouteEntersDest in-room', () => {
    const c = makeCreep('res3', 25, 25, 'E41S27', {role: 'reserver', destination: 'E41S28'}, 'E41S28', {path: '5'});
    check(creepRouteEntersDest(c, 'E41S28') === false,
        'creepRouteEntersDest: in-room step is not a room crossing');
});
run('idleOffExitDecide hop travel room', () => {
    // Travel room is the hop room itself; destination is south. Old code
    // skipped both the dest-facing and reserver checks and yanked inland.
    const c = makeCreep('res4', 25, 49, 'E41S27', {role: 'reserver', destination: 'E41S28'}, 'E41S27', {path: '5'});
    const acted = idleOffExitDecide(c, c.pos);
    check(acted === false && c.moves.length === 0,
        'idleOffExitDecide: defers to route crossing into E41S28, no inland move (moves=' + c.moves.join(',') + ')');
});
run('idleOffExitDecide still yanks inland route', () => {
    const c = makeCreep('res5', 25, 49, 'E41S27', {role: 'reserver', destination: 'E41S28'}, 'E41S27', {path: '1'});
    const acted = idleOffExitDecide(c, c.pos);
    check(acted === true && c.moves.length === 1,
        'idleOffExitDecide: still steps inland when route does not cross to destination');
});
run('borderCheck diagonal reserver', () => {
    const c = makeCreep('res6', 49, 49, 'E41S27', {role: 'reserver', destination: 'E42S28'}, 'E42S28', {path: '4'});
    let yanked = false;
    for (let t = 100; t < 105; t++) {
        Game.time = t;
        c.moves = [];
        if (c.borderCheck()) yanked = true;
        if (c.moves.length) yanked = true;
    }
    check(!yanked, 'borderCheck: reserver route crossing to E42S28 is not yanked inland over 5 ticks');
});
run('crossing then inland to controller', () => {
    // After deferral the creep crosses south into E41S28 at (25,0); the
    // next idle exit decision must step BOTTOM (inland, toward the
    // controller at 25,25), not bounce back north.
    const c = makeCreep('res7', 25, 49, 'E41S27', {role: 'reserver', destination: 'E41S28'}, 'E41S28', {path: '5'});
    check(idleOffExitDecide(c, c.pos) === false && c.moves.length === 0,
        'integration: south-exit deferral lets the creep cross into E41S28');
    const entered = posAfterMoveStub(c.pos, 5);
    c.pos = new RoomPosition(entered.x, entered.y, entered.roomName);
    c._travelRoom = 'E41S28';
    c._shibState = {path: '5'};
    c.moves = [];
    idleOffExitDecide(c, c.pos);
    check(c.pos.roomName === 'E41S28' && c.moves.join(',') === '5',
        'integration: in E41S28 the creep steps inland (BOTTOM) toward the controller, moves=' + c.moves.join(','));
});

// --- load pathMove.js ------------------------------------------------------
const pathMovePath = path.join(__dirname, '../default/modules/pathFinder/pathMove.js');
const moveSandbox = loadSandbox(pathMovePath, {
    'tools.profiler': {registerFN: (fn) => fn},
    'pathState': {DEFAULT_MAXOPS: 2000, MAZE_MAXOPS: 12000, STATE_REPATH: 3, notePath: () => {}, pathFlagOn: () => false},
    'pathUtils': {
        normalizePos: (p) => p.pos || p,
        clearTrailerTowState: () => {},
        tryPullSwapThrough: () => false,
        isPullSwapBlocker: () => false,
        isImmobileBlocker: () => false,
        isParkedWorkTile: () => false,
        getShibMove: (c) => c._shibState || null,
        setShibMove: (c, s) => { c._shibState = s; return s; },
        ensureShibMove: (c) => c._shibState || (c._shibState = {}),
        clearShibMove: (c) => { c._shibState = null; },
        roomNeedsMazeOps: () => false,
        getMoveWeight: () => {},
        inRangeSameRoom: () => false,
    },
    'pathTow': {requestTow: () => false, needsTow: () => false},
    'pathRoute': {
        findRoute: () => null, findSectorCenterRoute: () => null, greedyExitRooms: () => [],
        deleteRoute: () => {}, estimateClaimRouteTicks: () => 50, exitHopTarget: () => null,
        onExitToward: (pos, dir) => dir === 5 ? pos.y === 49 : dir === 1 ? pos.y === 0 : dir === 3 ? pos.x === 49 : dir === 7 ? pos.x === 0 : false,
        attachStagingAvoid: () => {}, attachRemoteDenialAvoid: () => {},
        filterAvoidedRooms: (rooms) => rooms,
        applySameRoomDetour: () => null, allowSameRoomDetour: () => false,
        sameRoomDetourRooms: () => [], sameRoomSearchNeedsDetour: () => false,
        SAME_ROOM_DETOUR_OPS: 4000, considerPortalShortcut: () => null,
    },
    'pathFormation': {
        isSquadCreep: () => false, wouldEnterDest: () => false,
        posAfterMove: posAfterMoveStub, stepInlandOffExit: stepInlandOffExitStub,
        onExitTile: (p) => p.x === 0 || p.x === 49 || p.y === 0 || p.y === 49,
    },
    'pathPathCache': {getPath: () => null, cachePath: () => {}, serializePath: () => '5'},
    'pathMatrix': {getMatrix: () => {}, skAdviseStep: () => null, skStepOut: () => {}, roomIsSkName: () => false},
    'pathTraffic': {
        creepWinsTraffic: () => false, findOccupyingCreep: () => null, findYieldDirection: () => 0,
        yieldOccupant: () => {}, isBumperCandidate: () => false, isHomeRoomYieldingSquad: () => false,
        isIdleWaiting: () => false, markMoveBlocked: () => {}, tryTrafficSwap: () => false,
        tryIdleSwap: () => false, tryStepAround: () => false, occupantIsLeaving: () => false,
        occupantWantsPos: () => false, vacatePos: () => false, isVacateProtected: () => false,
        workAnchor: () => null,
    },
});
const routeCrossingDestExit = getFn(moveSandbox, 'routeCrossingDestExit');
const recoverIncompletePath = getFn(moveSandbox, 'recoverIncompletePath');
const stepOffArrivalExit = getFn(moveSandbox, 'stepOffArrivalExit');
check(typeof routeCrossingDestExit === 'function', 'pathMove: routeCrossingDestExit is defined');
check(typeof recoverIncompletePath === 'function', 'pathMove: recoverIncompletePath is defined');
check(typeof stepOffArrivalExit === 'function', 'pathMove: stepOffArrivalExit is defined');

run('routeCrossingDestExit south', () => {
    const c = makeCreep('res8', 25, 49, 'E41S27', {role: 'reserver', destination: 'E41S28'}, 'E41S28',
        {path: '5', targetRoom: 'E41S28'});
    check(routeCrossingDestExit(c) === true,
        'routeCrossingDestExit: BOTTOM step from south exit crosses into E41S28');
});
run('routeCrossingDestExit diagonal', () => {
    const c = makeCreep('res9', 49, 49, 'E41S27', {role: 'reserver', destination: 'E42S28'}, 'E42S28', {path: '4'});
    check(routeCrossingDestExit(c) === true,
        'routeCrossingDestExit: diagonal corner step crosses into E42S28');
});
run('routeCrossingDestExit stored route without path', () => {
    // An incomplete hop search cleared the path; the stored route still
    // enters E41S28 through this south exit, so recovery must not yank inland.
    const c = makeCreep('res13', 25, 49, 'E41S27', {role: 'reserver', destination: 'E41S28'}, 'E41S27',
        {route: ['E41S27', 'E41S28']});
    check(routeCrossingDestExit(c) === true,
        'routeCrossingDestExit: stored route crossing south exit is recognised without an active path step');
});
run('recoverIncompletePath defers', () => {
    const c = makeCreep('res10', 25, 49, 'E41S27', {role: 'reserver', destination: 'E41S28'}, 'E41S28', {path: '5'});
    const pathInfo = {targetRoom: 'E41S27', target: {x: 25, y: 49, roomName: 'E41S27'}};
    const acted = recoverIncompletePath(c, pathInfo);
    check(acted === false && c.moves.length === 0,
        'recoverIncompletePath: defers to south-exit crossing into E41S28, no inland move (moves=' + c.moves.join(',') + ')');
});
run('recoverIncompletePath still yanks otherwise', () => {
    const c = makeCreep('res11', 25, 49, 'E41S27', {role: 'reserver', destination: 'E41S26'}, 'E41S26', {path: '1'});
    const pathInfo = {targetRoom: 'E41S26', target: {x: 25, y: 25, roomName: 'E41S26'}};
    const acted = recoverIncompletePath(c, pathInfo);
    check(acted === true && c.moves.length === 1,
        'recoverIncompletePath: still steps inland when route/exit do not face the destination');
});
run('stepOffArrivalExit diagonal', () => {
    const c = makeCreep('res12', 49, 49, 'E41S27', {role: 'reserver', destination: 'E42S28'}, 'E42S28', {path: '4'});
    const acted = stepOffArrivalExit(c, {});
    check(acted === false && c.moves.length === 0,
        'stepOffArrivalExit: defers to diagonal route crossing into destination');
});

if (failures) {
    console.error(failures + ' of ' + checks + ' checks FAILED');
    process.exit(1);
}
console.log('All ' + checks + ' checks passed');
