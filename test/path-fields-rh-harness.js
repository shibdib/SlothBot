/*
 * Node checks for C2 remote-hauler distance maps (pathField.js).
 * No Screeps VM.
 * Run: node test/path-fields-rh-harness.js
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

Object.assign(global, {
    TOP, TOP_RIGHT, RIGHT, BOTTOM_RIGHT, BOTTOM, BOTTOM_LEFT, LEFT, TOP_LEFT,
    OK: 0, ERR_BUSY: -4, ERR_TIRED: -11,
    TERRAIN_MASK_WALL: 1, TERRAIN_MASK_SWAMP: 2,
    STRUCTURE_ROAD: 'road',
    STRUCTURE_RAMPART: 'rampart',
    STRUCTURE_WALL: 'constructedWall',
    STRUCTURE_CONTAINER: 'container',
    OBSTACLE_OBJECT_TYPES: ['constructedWall', 'spawn', 'extension', 'link', 'storage', 'tower',
        'observer', 'powerSpawn', 'lab', 'terminal', 'nuker', 'factory'],
    MOVE: 'move', CARRY: 'carry', WORK: 'work',
    ATTACK: 'attack', RANGED_ATTACK: 'ranged_attack', HEAL: 'heal',
    COMBAT_ROLES: ['attacker', 'defender', 'longbow'],
    CREEP_LIFE_TIME: 1500,
    FRIENDLIES: [],
    MY_USERNAME: 'Sloth',
    MY_ROOMS: [],
    INTEL: {},
    Memory: {},
    CACHE: {PATH_CACHE: {}, ROUTE_CACHE: {}},
});
global.log = {d() {}, a() {}, e() {}};
global.roomLink = (name) => name;

function RoomPosition(x, y, roomName) {
    this.x = x;
    this.y = y;
    this.roomName = roomName;
}
RoomPosition.prototype.getRangeTo = function (target) {
    const p = target.pos || target;
    return Math.max(Math.abs(this.x - p.x), Math.abs(this.y - p.y));
};
RoomPosition.prototype.isNearTo = function (target) {
    return this.getRangeTo(target) <= 1;
};
RoomPosition.prototype.getDirectionTo = function (target) {
    const p = target.pos || target;
    const dx = Math.sign(p.x - this.x);
    const dy = Math.sign(p.y - this.y);
    for (const d of Object.keys(DIR_DELTA)) {
        if (DIR_DELTA[d][0] === dx && DIR_DELTA[d][1] === dy) return +d;
    }
    return 0;
};
RoomPosition.prototype.isExit = function () {
    return this.x <= 0 || this.x >= 49 || this.y <= 0 || this.y >= 49;
};
global.RoomPosition = RoomPosition;

function CostMatrix() {
    this._bits = new Uint8Array(2500);
}
CostMatrix.prototype.get = function (x, y) { return this._bits[y * 50 + x]; };
CostMatrix.prototype.set = function (x, y, cost) { this._bits[y * 50 + x] = cost; return this; };
CostMatrix.prototype.clone = function () {
    const copy = new CostMatrix();
    copy._bits = new Uint8Array(this._bits);
    return copy;
};
CostMatrix.prototype.serialize = function () { return 'ok'; };

let pathFinderSearchCalls = 0;
global.PathFinder = {
    CostMatrix: CostMatrix,
    search: function () {
        pathFinderSearchCalls++;
        return {path: [], incomplete: true};
    },
};
global.RawMemory = {};
global.Creep = function Creep() {};
global.PowerCreep = function PowerCreep() {};
global.Room = function Room() {};
global.Room.Terrain = function Terrain() {};
[
    'ConstructionSite', 'Deposit', 'Flag', 'Mineral', 'Nuke', 'OwnedStructure',
    'Resource', 'RoomObject', 'RoomVisual', 'Ruin', 'Source', 'Store',
    'Structure', 'StructureContainer', 'StructureController', 'StructureExtension',
    'StructureExtractor', 'StructureFactory', 'StructureInvaderCore', 'StructureKeeperLair',
    'StructureLab', 'StructureLink', 'StructureNuker', 'StructureObserver', 'StructurePowerBank',
    'StructurePowerSpawn', 'StructurePortal', 'StructureRampart', 'StructureRoad',
    'StructureSpawn', 'StructureStorage', 'StructureTerminal', 'StructureTower',
    'StructureWall', 'Tombstone',
].forEach((name) => {
    if (global[name] == null) global[name] = function () {};
});

const terrainMap = Object.create(null);

function terrainGet(roomName, x, y) {
    const t = terrainMap[roomName];
    if (!t) return 0;
    return t[y * 50 + x] || 0;
}

function setTerrain(roomName, x, y, mask) {
    if (!terrainMap[roomName]) terrainMap[roomName] = new Uint8Array(2500);
    terrainMap[roomName][y * 50 + x] = mask;
}

function wallBox(roomName) {
    if (!terrainMap[roomName]) terrainMap[roomName] = new Uint8Array(2500);
    const t = terrainMap[roomName];
    for (let i = 0; i < 50; i++) {
        t[i] = 1;
        t[49 * 50 + i] = 1;
        t[i * 50] = 1;
        t[i * 50 + 49] = 1;
    }
}

function openExits(roomName, dir) {
    const t = terrainMap[roomName] || (terrainMap[roomName] = new Uint8Array(2500));
    if (dir === RIGHT) for (let y = 1; y < 49; y++) t[y * 50 + 49] = 0;
    if (dir === LEFT) for (let y = 1; y < 49; y++) t[y * 50] = 0;
    if (dir === TOP) for (let x = 1; x < 49; x++) t[x] = 0;
    if (dir === BOTTOM) for (let x = 1; x < 49; x++) t[49 * 50 + x] = 0;
}

global.Game = {
    time: 5000,
    cpu: {getUsed() { return 0; }, tickLimit: 500, limit: 20, bucket: 10000},
    map: {
        describeExits(roomName) {
            const m = /^([WE])(\d+)([NS])(\d+)$/.exec(roomName);
            if (!m) return null;
            let x = parseInt(m[2], 10);
            let y = parseInt(m[4], 10);
            if (m[1] === 'W') x = -x - 1;
            if (m[3] === 'S') y = -y - 1;
            const name = (nx, ny) => (nx < 0 ? 'W' + (-nx - 1) : 'E' + nx) + (ny < 0 ? 'S' + (-ny - 1) : 'N' + ny);
            return {1: name(x, y + 1), 3: name(x + 1, y), 5: name(x, y - 1), 7: name(x - 1, y)};
        },
        getRoomTerrain(roomName) {
            return {get: (x, y) => terrainGet(roomName, x, y)};
        },
        getRoomLinearDistance() { return 1; },
        findRoute() { return []; },
        findExit() { throw new Error('findExit should not run'); },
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

let failed = 0;
function check(cond, msg) {
    if (cond) console.log('PASS ' + msg);
    else {
        failed++;
        console.error('FAIL ' + msg);
    }
}

const pathState = localRequire('pathState');
const pathField = localRequire('pathField');
const {pathFlagOn, notePath, PATH_TICKS} = pathState;
const {costGrid, buildField, fieldStep, fieldTravel, resetPathFields, UNREACHABLE, idx} = pathField;

function makeRoom(name) {
    const room = {
        name: name,
        structures: [],
        constructionSites: [],
        impassibleStructures: [],
        creeps: [],
        powerCreeps: [],
        myCreeps: [],
        hostileCreeps: [],
        sources: [],
        memory: {},
    };
    room.getEventLog = function () { return []; };
    Game.rooms[name] = room;
    return room;
}

function makeCreep(name, x, y, room, extra) {
    const moves = [];
    const creep = Object.assign({
        name: name,
        id: name,
        pos: new RoomPosition(x, y, room.name),
        room: room,
        my: true,
        fatigue: 0,
        spawning: false,
        memory: {role: 'remoteHauler', colony: 'E1N1', other: {remoteRoom: 'E2N1', source: 'src1'}},
        body: [{type: 'move', hits: 100}, {type: 'carry', hits: 100}],
        hasActiveBodyparts(part) { return this.body.some((p) => p.type === part && p.hits); },
        move(dir) { moves.push(dir); return OK; },
    }, extra || {});
    creep._moves = moves;
    room.creeps.push(creep);
    Game.creeps[name] = creep;
    return creep;
}

function bruteField(grid, goal) {
    const values = new Uint16Array(2500);
    for (let i = 0; i < 2500; i++) values[i] = UNREACHABLE;
    const marks = new Uint8Array(2500);
    const isExit = (x, y) => x === 0 || x === 49 || y === 0 || y === 49;
    const seed = [];
    if (goal.kind === 'pos') {
        const r = goal.range | 0;
        for (let dy = -r; dy <= r; dy++) {
            for (let dx = -r; dx <= r; dx++) {
                if (Math.max(Math.abs(dx), Math.abs(dy)) > r) continue;
                const x = goal.x + dx;
                const y = goal.y + dy;
                if (x < 0 || x > 49 || y < 0 || y > 49) continue;
                if (isExit(x, y)) continue;
                const i = y * 50 + x;
                if (grid[i] >= 255) continue;
                values[i] = 0;
                seed.push(i);
            }
        }
    } else {
        for (let i = 0; i < goal.tiles.length; i++) {
            const t = goal.tiles[i];
            const ixy = t.y * 50 + t.x;
            marks[ixy] = 1;
            if (grid[ixy] >= 255) continue;
            values[ixy] = 0;
            seed.push(ixy);
        }
    }
    const q = seed.slice();
    while (q.length) {
        const i = q.shift();
        const d = values[i];
        const x = i % 50;
        const y = (i / 50) | 0;
        for (let dir = 1; dir <= 8; dir++) {
            const nx = x + DIR_DELTA[dir][0];
            const ny = y + DIR_DELTA[dir][1];
            if (nx < 0 || nx > 49 || ny < 0 || ny > 49) continue;
            const ni = ny * 50 + nx;
            if (grid[ni] >= 255) continue;
            if (isExit(nx, ny) && !marks[ni]) continue;
            const nd = d + grid[ni];
            if (nd >= UNREACHABLE) continue;
            if (nd < values[ni]) {
                values[ni] = nd;
                q.push(ni);
            }
        }
    }
    for (let x = 0; x < 50; x++) for (const y of [0, 49]) fillExit(values, grid, marks, x, y);
    for (let y = 1; y < 49; y++) for (const x of [0, 49]) fillExit(values, grid, marks, x, y);
    return values;
}

function fillExit(values, grid, marks, x, y) {
    const i = y * 50 + x;
    if (marks[i] || grid[i] >= 255 || values[i] !== UNREACHABLE) return;
    let best = UNREACHABLE;
    for (let dir = 1; dir <= 8; dir++) {
        const nx = x + DIR_DELTA[dir][0];
        const ny = y + DIR_DELTA[dir][1];
        if (nx < 0 || nx > 49 || ny < 0 || ny > 49) continue;
        if (nx === 0 || nx === 49 || ny === 0 || ny === 49) continue;
        const nv = values[ny * 50 + nx];
        if (nv === UNREACHABLE) continue;
        const cost = nv + grid[i];
        if (cost < best) best = cost;
    }
    if (best < UNREACHABLE) values[i] = best;
}

function valuesMatch(a, b) {
    let n = 0;
    for (let i = 0; i < 2500; i++) if (a[i] !== b[i]) n++;
    return n;
}

// --- pathFlagOn ---
Game.time = 5000;
Memory.pathFlags = undefined;
global.PATH_FLAGS = undefined;
check(pathFlagOn('PATH_FIELDS_RH') === false, 'pathFlagOn is false by default');
Memory.pathFlags = {PATH_FIELDS_RH: 1};
check(pathFlagOn('PATH_FIELDS_RH') === false, 'pathFlagOn ignores a truthy non-true value (memo from earlier this tick)');
Game.time = 5001;
check(pathFlagOn('PATH_FIELDS_RH') === false, 'pathFlagOn is false for Memory.pathFlags.X = 1');
Memory.pathFlags = {PATH_FIELDS_RH: true};
Game.time = 5002;
check(pathFlagOn('PATH_FIELDS_RH') === true, 'pathFlagOn is true for Memory.pathFlags.X === true');
Memory.pathFlags = undefined;
check(pathFlagOn('PATH_FIELDS_RH') === true, 'pathFlagOn is memoized for the rest of the tick');
Game.time = 5003;
check(pathFlagOn('PATH_FIELDS_RH') === false, 'pathFlagOn re-reads Memory on a new tick');
Game.time = 5004;
global.PATH_FLAGS = {PATH_FIELDS_RH: true};
check(pathFlagOn('PATH_FIELDS_RH') === true, 'pathFlagOn is true for global.PATH_FLAGS.X === true');
global.PATH_FLAGS = undefined;
Memory.pathFlags = {PATH_FIELDS_RH: false};
Game.time = 5005;
check(pathFlagOn('PATH_FIELDS_RH') === false, 'pathFlagOn is false when Memory is explicitly false');

// --- costGrid + brute Dijkstra ---
resetPathFields();
Game.time = 5100;
const ROOM = 'E1N1';
wallBox(ROOM);
openExits(ROOM, RIGHT);
openExits(ROOM, LEFT);
const room = makeRoom(ROOM);
const grid = costGrid(ROOM);
check(grid[idx(25, 25)] === 2, 'plain tile costs 2');
setTerrain(ROOM, 10, 10, 2);
resetPathFields();
const grid2 = costGrid(ROOM);
check(grid2[idx(10, 10)] === 10, 'swamp tile costs 10');
room.structures.push({structureType: STRUCTURE_ROAD, pos: {x: 12, y: 12}});
room.structures.push({structureType: STRUCTURE_CONTAINER, pos: {x: 13, y: 13}});
room.structures.push({structureType: STRUCTURE_WALL, pos: {x: 14, y: 14}});
room.structures.push({structureType: STRUCTURE_RAMPART, pos: {x: 15, y: 15}, my: true, isPublic: false});
room.structures.push({structureType: STRUCTURE_RAMPART, pos: {x: 16, y: 16}, my: false, isPublic: false, owner: {username: 'Enemy'}});
room.sources.push({pos: {x: 20, y: 20}});
resetPathFields();
const grid3 = costGrid(ROOM);
check(grid3[idx(12, 12)] === 1, 'road costs 1');
check(grid3[idx(13, 13)] === 3, 'container costs 3');
check(grid3[idx(14, 14)] === 255, 'obstacle structure is 255');
check(grid3[idx(15, 15)] === 2, 'own rampart stays walkable');
check(grid3[idx(16, 16)] === 255, 'hostile rampart is 255');
check(grid3[idx(20, 20)] === 255, 'source is 255');

const goalPos = {kind: 'pos', x: 25, y: 25, range: 1};
const built = buildField(ROOM, goalPos, 'rh');
check(!!built, 'buildField returns a field for an open room');
const brute = bruteField(grid3, goalPos);
check(valuesMatch(built.values, brute) === 0, 'buildField matches brute-force Dijkstra, mismatches=' + valuesMatch(built.values, brute));
check(built.values[idx(25, 25)] === 0, 'goal tile is 0');
check(built.values[idx(25, 26)] === 0, 'range-1 walkable tile is seeded at 0');
check(pathFinderSearchCalls === 0, 'buildField never calls PathFinder.search');

// Non-goal exits stay unreachable in the search (then filled from inland, never chosen).
const eastTiles = [];
for (let y = 1; y < 49; y++) eastTiles.push({x: 49, y: y});
resetPathFields();
Game.time = 5101;
const eastGoal = {kind: 'exit', dir: RIGHT, tiles: eastTiles};
const eastField = buildField(ROOM, eastGoal, 'rh');
check(!!eastField, 'exit-goal field builds');
check(eastField.values[idx(49, 25)] === 0, 'goal exit tile is 0');
check(eastField.values[idx(0, 25)] !== 0, 'non-goal (west) exit is not a goal');
const westVal = eastField.values[idx(0, 25)];
check(westVal === UNREACHABLE || westVal > eastField.values[idx(1, 25)],
    'non-goal exit is unreachable or strictly worse than inland');

const walker = makeCreep('walk1', 25, 25, room);
let steps = 0;
let touchedNorth = false;
while (walker.pos.x < 49 && steps < 80) {
    walker._movedTick = undefined;
    const ok = fieldStep(walker, eastField);
    check(ok, 'fieldStep advances toward the east exit at step ' + steps);
    const dir = walker._moves[walker._moves.length - 1];
    const nx = walker.pos.x + DIR_DELTA[dir][0];
    const ny = walker.pos.y + DIR_DELTA[dir][1];
    if (ny === 0 || ny === 49) touchedNorth = true;
    if (nx === 49 && dir === RIGHT && walker.pos.x === 49) break;
    walker.pos = new RoomPosition(nx, ny, ROOM);
    steps++;
}
check(!touchedNorth, 'gradient walk toward east never steps onto a non-goal north/south exit');
check(walker.pos.x === 49 || walker._moves[walker._moves.length - 1] === RIGHT,
    'walk ends on the east exit or by issuing the exit dir');

// Tie-break: equal field values prefer road, then straight, then dir order.
function syntheticField(roomName, creepVal, neighbors) {
    const values = new Uint16Array(2500);
    const grid = new Uint8Array(2500);
    for (let i = 0; i < 2500; i++) {
        values[i] = UNREACHABLE;
        grid[i] = 2;
    }
    values[idx(5, 5)] = creepVal;
    for (let i = 0; i < neighbors.length; i++) {
        const n = neighbors[i];
        values[idx(n.x, n.y)] = n.val;
        if (n.road) grid[idx(n.x, n.y)] = 1;
    }
    return {values: values, grid: grid, goal: {kind: 'pos', x: 0, y: 0, range: 0}, roomName: roomName};
}

Game.time = 5200;
const tieRoom = makeRoom('E3N3');
const tieField = syntheticField('E3N3', 10, [
    {x: 5, y: 4, val: 8},
    {x: 6, y: 4, val: 8, road: true},
]);
const tieCreep = makeCreep('tie1', 5, 5, tieRoom);
fieldStep(tieCreep, tieField);
check(tieCreep._moves[0] === TOP_RIGHT,
    'equal field values prefer the road diagonal over the plains straight, got ' + tieCreep._moves[0]);

Game.time = 5201;
const tie2Room = makeRoom('E4N4');
const tie2Field = syntheticField('E4N4', 10, [
    {x: 5, y: 4, val: 8},
    {x: 6, y: 4, val: 8},
]);
const tie2Creep = makeCreep('tie2', 5, 5, tie2Room);
fieldStep(tie2Creep, tie2Field);
check(tie2Creep._moves[0] === TOP,
    'without a road, equal-cost prefers straight over diagonal, got ' + tie2Creep._moves[0]);

Game.time = 5202;
const tie3Room = makeRoom('E4N5');
const tie3Field = syntheticField('E4N5', 10, [
    {x: 6, y: 4, val: 8},
    {x: 4, y: 4, val: 8},
]);
const tie3Creep = makeCreep('tie3', 5, 5, tie3Room);
fieldStep(tie3Creep, tie3Field);
check(tie3Creep._moves[0] === TOP_RIGHT,
    'remaining ties use fixed direction order (TOP_RIGHT before TOP_LEFT), got ' + tie3Creep._moves[0]);

// Double-call issues one move.
resetPathFields();
Game.time = 5300;
const dRoom = makeRoom('E5N5');
terrainMap.E5N5 = new Uint8Array(2500);
const dField = buildField('E5N5', {kind: 'pos', x: 20, y: 20, range: 0}, 'rh');
const dCreep = makeCreep('dbl', 20, 22, dRoom);
check(fieldStep(dCreep, dField) === true, 'first fieldStep issues a move');
check(dCreep._moves.length === 1, 'first call issued one move');
check(fieldStep(dCreep, dField) === true, 'second fieldStep this tick returns true');
check(dCreep._moves.length === 1, 'double-call issues only one move intent');
check(pathFinderSearchCalls === 0, 'fieldStep never calls PathFinder.search');

// Tired tick keeps nothing to lose.
dCreep.fatigue = 1;
dCreep._movedTick = undefined;
dCreep._shibMove = {path: '333'};
Game.time = 5301;
const tiredMoves = dCreep._moves.length;
check(fieldStep(dCreep, dField) === true, 'tired fieldStep returns true');
check(dCreep._moves.length === tiredMoves, 'tired tick does not issue a move');
check(dCreep._movedTick === undefined, 'tired tick does not stamp _movedTick');
check(dCreep._shibMove && dCreep._shibMove.path === '333', 'tired tick does not clear move state');
dCreep.fatigue = 0;

// Landing-blocked does not step back across the edge.
resetPathFields();
Game.time = 5400;
const LROOM = 'E6N6';
wallBox(LROOM);
openExits(LROOM, LEFT);
openExits(LROOM, RIGHT);
terrainMap[LROOM][0 * 50 + 0] = 1;
const lRoom = makeRoom(LROOM);
const lField = buildField(LROOM, {kind: 'pos', x: 25, y: 25, range: 1}, 'rh');
const lander = makeCreep('land1', 0, 25, lRoom);
global._pathFields.stuck.land1 = {x: 49, y: 25, room: 'E5N6', t: Game.time - 1, stuck: 0, prevRoom: '', prevT: -1};
const parked = [
    makeCreep('p1', 1, 24, lRoom, {memory: {onContainer: true}}),
    makeCreep('p2', 1, 25, lRoom, {memory: {onContainer: true}}),
    makeCreep('p3', 1, 26, lRoom, {memory: {onContainer: true}}),
];
parked.forEach((c) => { c.my = true; });
const before = lander._moves.length;
const held = fieldStep(lander, lField);
if (lander._moves.length > before) {
    const lastDir = lander._moves[lander._moves.length - 1];
    check(lastDir !== LEFT, 'landing-blocked does not step back across the west edge, got ' + lastDir);
    const nx = 0 + DIR_DELTA[lastDir][0];
    check(nx > 0, 'landing side-step is inland, nx=' + nx);
} else {
    check(held === false, 'landing-blocked holds when no inland side-step exists');
    check(PATH_TICKS.fieldLandingBlocked >= 1, 'fieldLandingBlocked is counted');
}

// Flag-off: role never calls fieldTravel.
const roleSrc = fs.readFileSync(path.join(ROOT, 'default/roles/role.remoteHauler.js'), 'utf8');
check(roleSrc.includes("pathFlagOn('PATH_FIELDS_RH')"), 'role.remoteHauler.js gates on PATH_FIELDS_RH');
const flagIdx = roleSrc.indexOf("pathFlagOn('PATH_FIELDS_RH')");
const travelIdx = roleSrc.indexOf('fieldTravel(');
check(flagIdx >= 0 && travelIdx > flagIdx, 'fieldTravel appears after the flag check');
function callInsideFlag(toward) {
    const call = "fieldTravel(this.creep, '" + toward + "')";
    const i = roleSrc.indexOf(call);
    const before = roleSrc.lastIndexOf("pathFlagOn('PATH_FIELDS_RH')", i);
    return i >= 0 && before >= 0 && i - before < 280;
}
check(callInsideFlag('home'), 'home travel calls fieldTravel only inside the flag block');
check(callInsideFlag('out'), 'out travel calls fieldTravel only inside the flag block');
check((roleSrc.match(/fieldTravel\(/g) || []).length === 2, 'fieldTravel has exactly two call sites, both flagged');
check(/if \(tryFixedHaul\(this\.creep, 'home'\)\) \{\s*if \(fs\) fs\.mark\('rh\.dl\.move'\);\s*return;/.test(roleSrc),
    'tryFixedHaul home remains the same-tick fallback (keeps rh.dl.move mark)');
check(roleSrc.includes("if (tryFixedHaul(this.creep, 'out')) return true;"),
    'tryFixedHaul out remains the same-tick fallback');

// fieldTravel with flag unused still works when called; budget fallback.
resetPathFields();
Game.time = 5500;
Memory.pathFlags = undefined;
const ftRoom = makeRoom('E1N1');
ftRoom.storage = {pos: new RoomPosition(25, 25, 'E1N1')};
const ftCreep = makeCreep('ft1', 10, 10, ftRoom);
ftCreep.memory.colony = 'E1N1';
ftCreep.memory.other = {remoteRoom: 'E2N1', pickupX: 20, pickupY: 20};
Game.rooms.E2N1 = makeRoom('E2N1');
wallBox('E1N1');
openExits('E1N1', RIGHT);
const moved = fieldTravel(ftCreep, 'out');
check(moved === true || PATH_TICKS.fieldFallback_noGoal >= 0, 'fieldTravel runs when invoked directly');

// Budget: fourth unique build in a tick returns null.
resetPathFields();
Game.time = 5600;
wallBox('E7N7');
makeRoom('E7N7');
const b1 = buildField('E7N7', {kind: 'pos', x: 10, y: 10, range: 0}, 'rh');
const b2 = buildField('E7N7', {kind: 'pos', x: 20, y: 20, range: 0}, 'rh');
const b3 = buildField('E7N7', {kind: 'pos', x: 30, y: 30, range: 0}, 'rh');
const b4 = buildField('E7N7', {kind: 'pos', x: 40, y: 40, range: 0}, 'rh');
check(!!b1 && !!b2 && !!b3, 'first three field builds in a tick succeed');
check(b4 == null, 'fourth field build in a tick returns null so the caller can fall back');
const b1again = buildField('E7N7', {kind: 'pos', x: 10, y: 10, range: 0}, 'rh');
check(!!b1again, 'a cache hit does not consume the build budget');

check(pathFinderSearchCalls === 0, 'the whole harness never called PathFinder.search');

const fieldSrc = fs.readFileSync(path.join(ROOT, 'default/modules/pathFinder/pathField.js'), 'utf8');
check(!/PathFinder\.search/.test(fieldSrc), 'pathField.js does not call PathFinder.search');
check(fieldSrc.includes("profiler.registerFN(buildField"), 'buildField is profiler-wrapped');
check(fieldSrc.includes("profiler.registerFN(fieldStep"), 'fieldStep is profiler-wrapped');
check(fieldSrc.includes("notePath('fieldSteps')"), 'fieldSteps counter exists');
check(fieldSrc.includes("notePath('fieldBuilds')"), 'fieldBuilds counter exists');
check(fieldSrc.includes("notePath('fieldBuildCpuX1000'"), 'fieldBuildCpuX1000 counter exists');
check(fieldSrc.includes("notePath('fieldSideSteps')"), 'fieldSideSteps counter exists');
check(fieldSrc.includes("notePath('fieldLandingBlocked')"), 'fieldLandingBlocked counter exists');
check(fieldSrc.includes("notePath('fieldFallback_'"), 'fieldFallback_<reason> counters exist');

const stateSrc = fs.readFileSync(path.join(ROOT, 'default/modules/pathFinder/pathState.js'), 'utf8');
check(stateSrc.includes('function pathFlagOn(name)'), 'pathFlagOn lives in pathState.js');
check(stateSrc.includes('Memory.pathFlags') && stateSrc.includes('=== true'),
    'pathFlagOn requires an explicit true');

if (failed) {
    console.error(failed + ' failed');
    process.exit(1);
}
console.log('path-fields-rh-harness ok');
