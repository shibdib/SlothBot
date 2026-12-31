/*
 * Incomplete-path recovery and exit-edge idle checks.
 * Run: node test/path-incomplete-recovery-harness.js
 */

'use strict';

const fs = require('fs');
const path = require('path');
const vm = require('vm');

const ROOT = path.resolve(__dirname, '..');
const DIRS = [
    path.join(ROOT, 'default/modules/pathFinder'),
    path.join(ROOT, 'default/misc'),
    path.join(ROOT, 'default/modules'),
    path.join(ROOT, 'default/prototypes'),
];

const TOP = 1;
const TOP_RIGHT = 2;
const RIGHT = 3;
const BOTTOM_RIGHT = 4;
const BOTTOM = 5;
const BOTTOM_LEFT = 6;
const LEFT = 7;
const TOP_LEFT = 8;
const DIR_DELTA = {
    1: [0, -1], 2: [1, -1], 3: [1, 0], 4: [1, 1],
    5: [0, 1], 6: [-1, 1], 7: [-1, 0], 8: [-1, -1],
};
const DIR_BY_STEP = {
    '0,-1': 1, '1,-1': 2, '1,0': 3, '1,1': 4, '0,1': 5, '-1,1': 6, '-1,0': 7, '-1,-1': 8,
};
const HOME = 'E37S18';

Object.assign(global, {
    TOP, TOP_RIGHT, RIGHT, BOTTOM_RIGHT, BOTTOM, BOTTOM_LEFT, LEFT, TOP_LEFT,
    OK: 0, ERR_BUSY: -4, ERR_TIRED: -11, ERR_NO_PATH: -2,
    TERRAIN_MASK_WALL: 1,
    MOVE: 'move', CLAIM: 'claim', ATTACK: 'attack', RANGED_ATTACK: 'ranged_attack',
    HEAL: 'heal', WORK: 'work', CARRY: 'carry',
    CREEP_LIFE_TIME: 1500,
    COMBAT_ROLES: ['attacker', 'defender', 'longbow'],
    FRIENDLIES: [],
    MY_USERNAME: 'Sloth',
    MY_ROOMS: [],
    INTEL: {},
    Memory: {},
});
global.log = {d() {}, a() {}, e() {}};
global.roomLink = (name) => name;
global.Creep = function Creep() {};
global.PathFinder = {CostMatrix: function CostMatrix() {}};
global.RawMemory = {};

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
    isNearTo(target) {
        return this.getRangeTo(target) <= 1;
    }
    getDirectionTo(target) {
        const p = target.pos || target;
        const key = Math.sign(p.x - this.x) + ',' + Math.sign(p.y - this.y);
        return DIR_BY_STEP[key] || 0;
    }
    isExit() {
        return this.x <= 0 || this.x >= 49 || this.y <= 0 || this.y >= 49;
    }
}
global.RoomPosition = RoomPosition;

function roomCoords(roomName) {
    const m = /^([WE])(\d+)([NS])(\d+)$/.exec(roomName);
    if (!m) return null;
    let x = parseInt(m[2], 10);
    let y = parseInt(m[4], 10);
    if (m[1] === 'W') x = -x - 1;
    if (m[3] === 'S') y = -y - 1;
    return {x, y};
}

function coordsName(x, y) {
    return (x < 0 ? 'W' + (-x - 1) : 'E' + x) + (y < 0 ? 'S' + (-y - 1) : 'N' + y);
}

const room = {name: HOME, hostileCreeps: [], myCreeps: []};

global.Game = {
    time: 1000,
    cpu: {getUsed() { return 0; }, limit: 500, tickLimit: 500},
    map: {
        describeExits(roomName) {
            const c = roomCoords(roomName);
            if (!c) return null;
            return {
                1: coordsName(c.x, c.y + 1),
                3: coordsName(c.x + 1, c.y),
                5: coordsName(c.x, c.y - 1),
                7: coordsName(c.x - 1, c.y),
            };
        },
        getRoomLinearDistance(a, b) {
            const ca = roomCoords(a);
            const cb = roomCoords(b);
            if (!ca || !cb) return Infinity;
            return Math.max(Math.abs(ca.x - cb.x), Math.abs(ca.y - cb.y));
        },
        getRoomTerrain() { return {get() { return 0; }}; },
    },
    rooms: {},
    creeps: {},
    getObjectById() { return null; },
};

// Search stub: every search is incomplete. Counted so tests can see retries.
// partialPath = true makes each incomplete result carry a partial route.
let searches = 0;
let partialPath = false;
let completeAboveOps = 0;
let lastMaxOps = 0;
global.pfSearch = function (origin, goals, opts) {
    searches++;
    lastMaxOps = opts.maxOps;
    if (completeAboveOps && opts.maxOps > completeAboveOps) {
        return {incomplete: false, path: [{x: 26, y: 25, roomName: HOME}], ops: 5, cost: 5};
    }
    return {incomplete: true, path: partialPath ? [{x: 11, y: 10, roomName: HOME}] : [], ops: 0, cost: 0};
};

let deletedRoutes = [];
// Partial (incomplete) route cache stub: mirrors economy-only reuse.
const partialCache = Object.create(null);
function partialKey(from, to) {
    return `${from.x},${from.y},${from.roomName}_${to.x},${to.y},${to.roomName}`;
}

const formation = {
    isSquadCreep(c) {
        return !!(c && c.memory && (c.memory.grouped || (c.memory.squadMembers && c.memory.squadMembers.length)));
    },
    isQuadCreep(c) {
        return !!(c && c.memory && c.memory.quad);
    },
    wouldEnterDest() { return false; },
    posAfterMove(pos, dir) {
        const d = DIR_DELTA[dir];
        if (!d) return null;
        return new RoomPosition(pos.x + d[0], pos.y + d[1], pos.roomName);
    },
    onExitTile(pos) {
        return !!(pos && (pos.x === 0 || pos.x === 49 || pos.y === 0 || pos.y === 49));
    },
    stepInlandOffExit(creep) {
        if (creep.fatigue) return false;
        const p = creep.pos;
        let dir = 0;
        if (p.x === 0) dir = RIGHT;
        else if (p.x === 49) dir = LEFT;
        else if (p.y === 0) dir = BOTTOM;
        else if (p.y === 49) dir = TOP;
        if (!dir) return false;
        return creep.move(dir) === OK;
    },
};

const route = {
    findRoute(from, to) { return from === to ? [] : [to]; },
    findSectorCenterRoute(from, to) { return [to]; },
    greedyExitRooms(a, b) { return [a, b]; },
    deleteRoute(a, b) { deletedRoutes.push(a + '>' + b); },
    estimateClaimRouteTicks() { return 0; },
    exitHopTarget(fromRoom) {
        const pos = new RoomPosition(49, 25, fromRoom);
        return {pos: pos, goals: [{pos: pos, range: 0}], exitDir: RIGHT};
    },
    onExitToward() { return false; },
    attachStagingAvoid() {},
    attachRemoteDenialAvoid() {},
    filterAvoidedRooms(rooms) { return rooms; },
    applySameRoomDetour(origin, target, result) { return result; },
    allowSameRoomDetour() { return false; },
    sameRoomDetourRooms() { return []; },
    sameRoomSearchNeedsDetour() { return false; },
    SAME_ROOM_DETOUR_OPS: 4000,
    considerPortalShortcut() { return null; },
};

const stubs = {
    'tools.profiler': {registerFN: (fn) => fn, registerClass() {}},
    pathTow: {requestTow: () => false, needsTow: () => false, runTowTruck: () => false},
    pathPathCache: {
        getPath(creep, from, to) {
            if (creep.memory && creep.memory.military) return undefined;
            return partialCache[partialKey(from, to)];
        },
        cachePath(creep, from, to, info) {
            if (info.incomplete) partialCache[partialKey(from, to)] = info.path;
        },
        serializePath: () => (partialPath ? '333' : (completeAboveOps ? '3' : [])),
    },
    pathMatrix: {
        getMatrix: () => null, skAdviseStep: () => null, skStepOut() {},
        roomIsSkName: () => false, skInShot: () => false,
    },
    pathTraffic: {
        creepWinsTraffic: () => false,
        findOccupyingCreep: () => null,
        findYieldDirection: () => null,
        yieldOccupant() {},
        isBumperCandidate: () => false,
        isHomeRoomYieldingSquad: () => false,
        isIdleWaiting: () => false,
        markMoveBlocked(c) { if (c && c.memory) c.memory.moveBlocked = Game.time; },
        tryTrafficSwap: () => false,
        tryIdleSwap: () => false,
        tryStepAround: () => false,
        occupantIsLeaving: () => false,
        occupantWantsPos: () => false,
        vacatePos: () => false,
        isVacateProtected: () => false,
        workAnchor: () => null,
    },
    pathFormation: formation,
    pathRoute: route,
};

const cache = Object.create(null);

function resolve(name) {
    for (let i = 0; i < DIRS.length; i++) {
        const file = path.join(DIRS[i], name + '.js');
        if (fs.existsSync(file)) return file;
    }
    throw new Error('missing module ' + name);
}

function localRequire(name) {
    if (Object.prototype.hasOwnProperty.call(stubs, name)) return stubs[name];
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

let failed = 0;
function assert(cond, msg) {
    if (!cond) {
        failed++;
        console.error('FAIL ' + msg);
    }
}

const pathUtils = localRequire('pathUtils');
const pathMove = localRequire('pathMove');

function makeCreep(name, x, y, memory) {
    return {
        name: name,
        id: name,
        my: true,
        fatigue: 0,
        spawning: false,
        pos: new RoomPosition(x, y, HOME),
        room: room,
        memory: memory || {},
        moves: [],
        idleCalls: [],
        move(dir) {
            this.moves.push(dir);
            return OK;
        },
        idleFor(n) {
            this.idleCalls.push(n);
            return true;
        },
        hasActiveBodyparts() { return false; },
    };
}

// One tick of shibMove. Clears last tick's recorded moves first.
function step(creep, heading, options) {
    Game.time += 1;
    creep.moves = [];
    return pathMove.shibMove(creep, heading, options);
}

// Load Creep.prototype.idleFor and its exit helper from the real source, with
// the module imports it uses supplied by the harness.
function loadIdleFor() {
    const src = fs.readFileSync(path.join(ROOT, 'default/prototypes/prototype.creep.js'), 'utf8');
    const helperStart = src.indexOf('const IDLE_EXIT');
    const firstAt = src.indexOf('function idleOffExitFirst(');
    const helperEnd = src.indexOf('\n}\n', firstAt) + 3;
    const fnStart = src.indexOf('Creep.prototype.idleFor = function');
    const fnEnd = src.indexOf('\n};', fnStart) + 3;
    if (helperStart < 0 || firstAt < 0 || helperEnd < 3 || fnStart < 0 || fnEnd < 3) {
        throw new Error('idleFor source not found');
    }
    const code = src.slice(helperStart, helperEnd) + '\n' + src.slice(fnStart, fnEnd);
    const sandbox = {
        Game: Game,
        Creep: function Creep() {},
        HEAL: 'heal',
        MOVE: 'move',
        RIGHT: RIGHT,
        LEFT: LEFT,
        TOP: TOP,
        BOTTOM: BOTTOM,
        clearShibMove: pathUtils.clearShibMove,
        clearIdle() {},
        creepIdleState(c) {
            if (!c._heap) c._heap = {};
            return c._heap;
        },
        isSquadCreep: formation.isSquadCreep,
        isQuadCreep: formation.isQuadCreep,
        stepInlandOffExit: formation.stepInlandOffExit,
        pathLeavesForSameRoomTarget: pathUtils.pathLeavesForSameRoomTarget,
        exitBounceActive: pathUtils.exitBounceActive,
        pathIsSameRoomDetour: pathUtils.pathIsSameRoomDetour,
        creepTravelRoom: pathUtils.creepTravelRoom,
    };
    vm.createContext(sandbox);
    vm.runInContext(code, sandbox);
    return sandbox.Creep.prototype.idleFor;
}

function idleCreep(x, y, memory) {
    // New tick per creep: the idle exit decision is memoized per creep name per tick.
    Game.time += 1;
    return {
        name: 'idler',
        pos: new RoomPosition(x, y, HOME),
        room: room,
        memory: memory || {},
        hits: 10,
        hitsMax: 10,
        moves: [],
        idle: 0,
        move(dir) {
            this.moves.push(dir);
            return OK;
        },
        hasActiveBodyparts() { return false; },
        heal() { return OK; },
    };
}

const hopTarget = () => new RoomPosition(25, 25, 'E37S16');

// --- Class A: incomplete-path tail for economy movers ---

// Cross-room hop, repeated incomplete results: bump never grows without bound,
// and the economy mover never idle-loops on the same tile.
{
    const h = makeCreep('hau8886', 25, 25, {role: 'hauler', colony: 'E37S16'});
    const before = searches;
    let maxBump = 0;
    for (let i = 0; i < 40; i++) {
        step(h, hopTarget(), {range: 22});
        maxBump = Math.max(maxBump, h.memory._pathRangeBump || 0);
    }
    assert(maxBump <= 10, 'hop hauler range bump stays <= 10, got ' + maxBump);
    assert(maxBump < 28, 'hop hauler range bump never reaches the old 28+ values');
    assert(searches - before >= 2, 'incomplete hop search is retried, not frozen');
    assert(h.idleCalls.length === 0, 'economy hauler does not idle-loop on an incomplete path');
}

// Same-room incomplete search: one bump, capped at min(range + 3, 10).
{
    const s = makeCreep('hau-same', 10, 10, {role: 'hauler', colony: HOME});
    let maxBump = 0;
    for (let i = 0; i < 40; i++) {
        step(s, new RoomPosition(40, 40, HOME), {range: 1});
        maxBump = Math.max(maxBump, s.memory._pathRangeBump || 0);
    }
    assert(maxBump <= 10, 'same-room bump stays <= 10, got ' + maxBump);
    assert(maxBump <= 1 + 3, 'same-room bump stays <= original range + 3, got ' + maxBump);
    assert(s.idleCalls.length === 0, 'same-room economy hauler does not idle-loop');
}

// One tile inland (hau8886 at x=1) with hop goals: cap / recovery still applies.
{
    const w = makeCreep('hau-west', 1, 31, {role: 'hauler', colony: 'E37S16'});
    let maxBump = 0;
    for (let i = 0; i < 40; i++) {
        step(w, hopTarget(), {range: 22});
        maxBump = Math.max(maxBump, w.memory._pathRangeBump || 0);
    }
    assert(maxBump <= 10, 'inland hop hauler bump stays <= 10, got ' + maxBump);
    assert(w.idleCalls.length === 0, 'inland hop hauler does not idle-loop');
}

// remoteHauler gets the same economy tail.
{
    const r = makeCreep('rHu8576', 25, 25, {role: 'remoteHauler', colony: 'E44S22', destination: 'E44S22'});
    for (let i = 0; i < 20; i++) step(r, hopTarget(), {range: 22});
    assert(r.idleCalls.length === 0, 'remoteHauler does not idle-loop on an incomplete path');
    assert(!(r.memory._pathRangeBump >= 28), 'remoteHauler bump does not grow past the cap');
}

// --- Exemptions: military / squad / quad movement keeps today's behavior ---

{
    const m = makeCreep('att1', 25, 25, {role: 'attacker', military: true});
    for (let i = 0; i < 2; i++) step(m, hopTarget(), {range: 22});
    assert(m.moves.length === 0, 'military mover is not yanked by the incomplete tail');
}

{
    const q = makeCreep('lbw1', 25, 25, {role: 'longbow', grouped: true});
    for (let i = 0; i < 2; i++) step(q, hopTarget(), {range: 22});
    assert(q.moves.length === 0, 'grouped squad mover is not yanked by the incomplete tail');
}

// Same-room exit tile: the pre-existing exit step still runs for a hauler.
{
    const e = makeCreep('hau-edge', 0, 20, {role: 'hauler', colony: HOME});
    step(e, new RoomPosition(40, 20, HOME), {range: 1});
    assert(e.moves.length === 1 && e.moves[0] === RIGHT, 'hauler on the west exit steps inland');
}

// Arrival exit + "retry with maze ops next tick": a no-move return on 0/49
// lets the engine carry the creep back out (ptH8724 bounced E42S9 (49,28) <->
// E43S9 (0,28) until it died). The deferral steps inland first.
{
    const a = makeCreep('ptH-arrive', 49, 20, {role: 'preHauler', colony: 'E37S16', destination: 'E38S18'});
    step(a, hopTarget(), {range: 22});
    assert(a.memory._mazeOpsRetry === Game.time, 'arrival tick defers to a maze-ops retry');
    assert(a.moves.length === 1 && a.moves[0] === LEFT,
        'arrival-exit retry steps inland instead of sitting on the east exit, got ' + JSON.stringify(a.moves));
}

{
    const m = makeCreep('att-arrive', 49, 20, {role: 'attacker', military: true});
    step(m, hopTarget(), {range: 22});
    assert(m.moves.length === 0, 'military arrival keeps its own exit rules');
}

// --- idleFor: never end an idle tick on the exit edge (civilians only) ---

const idleFor = loadIdleFor();

{
    const c = idleCreep(0, 20, {role: 'hauler'});
    idleFor.call(c, 5);
    assert(c.moves.length === 1 && c.moves[0] === RIGHT, 'idleFor(5) steps a civilian off the west exit');
    assert(c.idle === Game.time + 5, 'idleFor still sets the idle timer');
}

{
    const c = idleCreep(25, 25, {role: 'hauler'});
    idleFor.call(c, 5);
    assert(c.moves.length === 0, 'idleFor does not move a creep that is not on an exit');
}

{
    const c = idleCreep(0, 20, {role: 'hauler', holdPortal: true});
    idleFor.call(c, 5);
    assert(c.moves.length === 0, 'holdPortal creep is exempt from the idle step-off');
}

{
    const c = idleCreep(0, 20, {role: 'attacker', military: true});
    idleFor.call(c, 5);
    assert(c.moves.length === 0, 'military creep is exempt from the idle step-off');
}

{
    const c = idleCreep(0, 20, {role: 'longbow', grouped: true});
    idleFor.call(c, 5);
    assert(c.moves.length === 0, 'grouped squad creep is exempt from the idle step-off');
}

{
    // Exit faces the destination room: borderCheck declines to yank here, so idle keeps that.
    const c = idleCreep(49, 20, {role: 'hauler', destination: 'E38S18'});
    idleFor.call(c, 5);
    assert(c.moves.length === 0, 'dest-facing exit is exempt, same as borderCheck');
}

{
    // preHauler: destination is the child room for the whole life. An empty one
    // is walking home, so an exit facing the child is not its crossing.
    const c = idleCreep(49, 20, {role: 'preHauler', colony: 'E36S18', destination: 'E38S18'});
    c.store = {getUsedCapacity() { return 0; }};
    idleFor.call(c, 5);
    assert(c.moves.length === 1 && c.moves[0] === LEFT, 'empty preHauler steps off the exit that faces its child room');
}

{
    const c = idleCreep(49, 20, {role: 'preHauler', colony: 'E36S18', destination: 'E38S18'});
    c.store = {getUsedCapacity() { return 1250; }};
    idleFor.call(c, 5);
    assert(c.moves.length === 0, 'loaded preHauler keeps the exit toward its child room');
}

{
    const c = idleCreep(0, 20, {role: 'preHauler', colony: 'E36S18', destination: 'E38S18'});
    c.store = {getUsedCapacity() { return 0; }};
    idleFor.call(c, 5);
    assert(c.moves.length === 0, 'empty preHauler keeps the exit toward its colony');
}

{
    // A 0-MOVE upgrader is towed into place: idle holds it where it is and
    // marks idleSet so economyIdleSkip can skip the getter. It never steps off.
    const c = idleCreep(0, 20, {role: 'upgrader'});
    idleFor.call(c, 5);
    assert(c.moves.length === 0, '0-MOVE upgrader is not stepped off the exit by idleFor');
    assert(c._heap && c._heap.idleSet === true, '0-MOVE upgrader idleFor marks idleSet immediately');
    assert(c.idle === Game.time + 5, '0-MOVE upgrader still gets the idle timer');
}

// --- Economy partial result: cached, reused, creep still steps ---

{
    partialPath = true;
    const dest = new RoomPosition(40, 40, HOME);
    const p1 = makeCreep('hauPart1', 10, 10, {role: 'hauler', colony: HOME});
    let moved = 0;
    for (let i = 0; i < 3; i++) {
        step(p1, dest, {range: 1});
        moved += p1.moves.length;
    }
    assert(moved >= 1, 'an economy partial result moves the creep, got ' + moved);
    assert(p1.idleCalls.length === 0, 'an economy partial result does not idle the creep');

    const before = searches;
    const p2 = makeCreep('hauPart2', 10, 10, {role: 'hauler', colony: HOME});
    step(p2, dest, {range: 1});
    assert(searches === before, 'a second creep on the same key reuses the partial entry with no new search');
    assert(p2.moves.length === 1, 'the reused partial entry moves the creep this tick');

    const m = makeCreep('attPart', 10, 10, {role: 'attacker', military: true});
    let militaryMoved = 0;
    for (let i = 0; i < 3; i++) {
        step(m, dest, {range: 1});
        militaryMoved += m.moves.length;
    }
    assert(militaryMoved === 0, 'military mover never reads or moves on a partial entry, got ' + militaryMoved);

    partialPath = false;
}

// --- Economy maze-ops miss: PathFinder backs off; military does not ---

{
    global.INTEL[HOME] = {obstacles: 1};
    global._pfFail = Object.create(null);
    searches = 0;
    const h = makeCreep('hau-maze-back', 25, 25, {role: 'hauler', colony: HOME});
    for (let i = 0; i < 20; i++) step(h, hopTarget(), {range: 22});
    assert(searches >= 2, 'maze-room economy hop still retries after backoff, got ' + searches);
    assert(searches <= 6, 'maze-room economy hop does not search every tick, got ' + searches);
    assert(h.idleCalls.length === 0, 'search backoff is not idleFor');
    delete global.INTEL[HOME];
    global._pfFail = Object.create(null);
}

{
    global.INTEL[HOME] = {obstacles: 1};
    global._pfFail = Object.create(null);
    searches = 0;
    const m = makeCreep('att-maze-back', 25, 25, {role: 'attacker', military: true});
    for (let i = 0; i < 8; i++) step(m, hopTarget(), {range: 22});
    assert(searches >= 6, 'military maze searches are not backed off, got ' + searches);
    delete global.INTEL[HOME];
    global._pfFail = Object.create(null);
}

{
    global.INTEL[HOME] = {obstacles: 1};
    global._pfFail = Object.create(null);
    global._pfSkipWork = Object.create(null);
    const h = makeCreep('hau-drop', 25, 25, {
        role: 'hauler',
        colony: HOME,
        destination: 'E37S16',
        energyDestination: 'pile1',
        constructionSite: 'site1',
        task: 'build',
    });
    // Cross-room economy hop in an obstacle room: each escalated miss counts,
    // and the third drops the work id.
    for (let i = 0; i < 60; i++) step(h, hopTarget(), {range: 22});
    assert(!h.memory.energyDestination, 'three maze misses drop energyDestination');
    assert(!h.memory.constructionSite, 'three maze misses drop constructionSite');
    assert(h.memory.destination === 'E37S16', 'three maze misses keep the room destination');
    assert(h.idleCalls.length === 0, 'dest drop is not idleFor');
    delete global.INTEL[HOME];
    global._pfFail = Object.create(null);
    global._pfSkipWork = Object.create(null);
}

 // Economy cross-room hop in an obstacle room: the first search runs at the hop
// budget and misses, then one escalated retry at MAZE_MAXOPS completes.
// The retry raises the hop budget in shibPath via _mazeOpsRetry.
{
    global.INTEL[HOME] = {obstacles: 1};
    global._pfFail = Object.create(null);
    global._pfSkipWork = Object.create(null);
    completeAboveOps = 5000;
    searches = 0;
    lastMaxOps = 0;
    const e = makeCreep('hau-escalate', 25, 25, {role: 'hauler', colony: HOME, destination: 'E37S16'});
    step(e, hopTarget(), {range: 22});
    assert(e.moves.length === 0, 'first economy hop miss does not move the creep');
    assert(lastMaxOps > 0 && lastMaxOps <= 3000, 'first economy hop search stays at the hop budget, got ' + lastMaxOps);
    step(e, hopTarget(), {range: 22});
    assert(searches === 2, 'economy hop escalates exactly once, got ' + searches);
    assert(lastMaxOps === 12000, 'escalated economy hop searches at MAZE_MAXOPS, got ' + lastMaxOps);
    assert(e.moves.length === 1 && e.moves[0] === RIGHT, 'escalated economy hop recovers and steps');
    assert(e.idleCalls.length === 0, 'economy hop escalation does not idle the creep');
    assert(!e.memory._mazeOpsRetry, 'escalated economy hop recovery clears the retry flag');
    completeAboveOps = 0;
    delete global.INTEL[HOME];
    global._pfFail = Object.create(null);
    global._pfSkipWork = Object.create(null);
}

// A military creep in an obstacle room keeps the full maze budget on its hop search.
{
    global.INTEL[HOME] = {obstacles: 1};
    global._pfFail = Object.create(null);
    searches = 0;
    lastMaxOps = 0;
    const m = makeCreep('att-full', 25, 25, {role: 'attacker', military: true});
    step(m, hopTarget(), {range: 22});
    assert(lastMaxOps === 12000, 'military hop search keeps MAZE_MAXOPS, got ' + lastMaxOps);
    assert(m.idleCalls.length === 0, 'military hop search does not idle the creep');
    delete global.INTEL[HOME];
    global._pfFail = Object.create(null);
}

// An economy hop that misses even after its one escalation counts as the maze
// miss and backs off: exactly two searches (hop budget, then MAZE_MAXOPS), and
// no further PathFinder.search while the hold lasts.
{
    global.INTEL[HOME] = {obstacles: 1};
    global._pfFail = Object.create(null);
    global._pfSkipWork = Object.create(null);
    completeAboveOps = 0;
    searches = 0;
    lastMaxOps = 0;
    const b = makeCreep('hau-escalate-miss', 25, 25, {role: 'hauler', colony: HOME, destination: 'E37S16'});
    step(b, hopTarget(), {range: 22});
    assert(searches === 1 && lastMaxOps > 0 && lastMaxOps <= 3000,
        'first economy hop miss searches once at the hop budget, got ' + lastMaxOps);
    step(b, hopTarget(), {range: 22});
    assert(searches === 2 && lastMaxOps === 12000,
        'economy hop escalates once to MAZE_MAXOPS, got ' + lastMaxOps);
    for (let i = 0; i < 3; i++) step(b, hopTarget(), {range: 22});
    assert(searches === 2, 'escalated economy hop miss backs off instead of searching again, got ' + searches);
    assert(b.idleCalls.length === 0, 'escalated economy hop miss does not idle the creep');
    delete global.INTEL[HOME];
    global._pfFail = Object.create(null);
    global._pfSkipWork = Object.create(null);
}

// An economy long search in plain rooms that already runs at MAZE_MAXOPS
// (distance scaling) has no escalation left. Its miss is recorded and backed
// off: exactly one search, then no PathFinder.search while the hold lasts.
{
    delete global.INTEL[HOME];
    global._pfFail = Object.create(null);
    global._pfSkipWork = Object.create(null);
    completeAboveOps = 0;
    searches = 0;
    lastMaxOps = 0;
    const farTarget = () => new RoomPosition(25, 25, 'E37S8');
    const l = makeCreep('hau-longmiss', 25, 25, {role: 'hauler', colony: HOME});
    step(l, farTarget(), {range: 22, noHop: true});
    assert(searches === 1, 'long economy search runs once on the first tick, got ' + searches);
    assert(lastMaxOps === 12000, 'long economy search starts at MAZE_MAXOPS, got ' + lastMaxOps);
    assert(global._pfFail[l.name] && global._pfFail[l.name].n === 1,
        'incomplete search that started at MAZE_MAXOPS is recorded as a miss');
    assert(!l.memory._mazeOpsRetry, 'no escalation is armed when the search already ran at MAZE_MAXOPS');
    for (let i = 0; i < 3; i++) step(l, farTarget(), {range: 22, noHop: true});
    assert(searches === 1, 'long economy miss backs off instead of searching every tick, got ' + searches);
    assert(l.idleCalls.length === 0, 'long economy miss backoff does not idle the creep');
    global._pfFail = Object.create(null);
    global._pfSkipWork = Object.create(null);
}

if (failed) {
    console.error(failed + ' failed');
    process.exit(1);
}
console.log('path incomplete recovery harness ok');
