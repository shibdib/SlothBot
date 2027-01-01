'use strict';
/**
 * Dojo 34b1b3b6 bunker stamp: rebuild-harassed escort walk-out and
 * defense-civilian-fire waller repair. Hub (25,25) is a 0-MOVE pocket —
 * every neighbor is a structure — so a walker that hatches there never
 * reaches W0N2. The waller at (25,28) is already range 3 of the storage
 * rampart at (26,25) and outside the kiter at (28,22).
 *
 * Run: node -r ./test/screeps-resolve.js -r ./test/screeps-globals.js test/bunker-layout-harness.js
 */

const fs = require('fs');
const path = require('path');
const vm = require('vm');
const assert = require('assert');

const ROOT = path.join(__dirname, '..');
const spawnHub = require(path.join(ROOT, 'default/modules/spawning/spawnHub.js'));

const HUB = {x: 25, y: 25};
const STORAGE = {x: 26, y: 25};
const WALLER = {x: 25, y: 28};
const KITER = {x: 28, y: 22};
const NORTH_DOOR = {x0: 24, x1: 26, y: 0};
const EXIT_LINK = {x: 26, y: 2};

const SPAWN_OFF = [[-1, -1], [0, -1], [1, -1]];
const CORE = [
    [5, 5], [0, 2], [-1, 0], [1, 0], [-1, 1], [1, 1], [0, 1],
];
const EXTENSION_OFF = [
    [5, 0], [-5, 0], [2, 0], [-2, 0],
    [3, 1], [4, 1], [-3, 1], [-4, 1],
    [2, 2], [3, 2], [5, 2], [-2, 2], [-3, 2], [-5, 2],
    [1, 3], [-1, 3], [4, 3], [-4, 3],
    [1, 4], [2, 4], [3, 4], [5, 4], [-1, 4], [-2, 4], [-3, 4], [-5, 4],
    [1, 5], [2, 5], [4, 5], [-1, 5], [-2, 5], [-4, 5],
    [3, -1], [4, -1], [-3, -1], [-4, -1],
    [2, -2], [3, -2], [5, -2], [-2, -2], [-3, -2], [-5, -2],
    [1, -3], [-1, -3], [4, -3], [-4, -3],
    [1, -4], [2, -4], [3, -4], [5, -4], [-1, -4], [-2, -4], [-3, -4], [-5, -4],
    [1, -5], [2, -5], [4, -5], [-1, -5], [-2, -5], [-4, -5],
];
const TOWER_OFF = [
    [3, 0], [-3, 0], [5, 1], [-5, 1], [4, 2], [-4, 2],
];
const DIR_DELTA = [
    [0, -1], [1, -1], [1, 0], [1, 1], [0, 1], [-1, 1], [-1, 0], [-1, -1],
];

function bunkerBlocked() {
    const keys = new Set();
    const add = (dx, dy) => keys.add((HUB.x + dx) + ',' + (HUB.y + dy));
    for (let i = 0; i < SPAWN_OFF.length; i++) add(SPAWN_OFF[i][0], SPAWN_OFF[i][1]);
    for (let i = 0; i < CORE.length; i++) add(CORE[i][0], CORE[i][1]);
    for (let i = 0; i < EXTENSION_OFF.length; i++) add(EXTENSION_OFF[i][0], EXTENSION_OFF[i][1]);
    for (let i = 0; i < TOWER_OFF.length; i++) add(TOWER_OFF[i][0], TOWER_OFF[i][1]);
    keys.add(EXIT_LINK.x + ',' + EXIT_LINK.y);
    return keys;
}

function chebyshev(a, b) {
    return Math.max(Math.abs(a.x - b.x), Math.abs(a.y - b.y));
}

function walkableNeighbors(x, y, blocked) {
    const out = [];
    for (let i = 0; i < DIR_DELTA.length; i++) {
        const nx = x + DIR_DELTA[i][0];
        const ny = y + DIR_DELTA[i][1];
        if (nx < 0 || nx > 49 || ny < 0 || ny > 49) continue;
        if (blocked.has(nx + ',' + ny)) continue;
        out.push({x: nx, y: ny});
    }
    return out;
}

function stepsToNorthDoor(sx, sy, blocked) {
    const start = sx + ',' + sy;
    if (blocked.has(start)) return null;
    const seen = new Set([start]);
    const q = [{x: sx, y: sy, d: 0}];
    while (q.length) {
        const cur = q.shift();
        if (cur.y === NORTH_DOOR.y && cur.x >= NORTH_DOOR.x0 && cur.x <= NORTH_DOOR.x1) return cur.d;
        const next = walkableNeighbors(cur.x, cur.y, blocked);
        for (let i = 0; i < next.length; i++) {
            const key = next[i].x + ',' + next[i].y;
            if (seen.has(key)) continue;
            seen.add(key);
            q.push({x: next[i].x, y: next[i].y, d: cur.d + 1});
        }
    }
    return null;
}

function dirFromDelta(dx, dy) {
    if (dx === 0 && dy === -1) return TOP;
    if (dx === 1 && dy === -1) return TOP_RIGHT;
    if (dx === 1 && dy === 0) return RIGHT;
    if (dx === 1 && dy === 1) return BOTTOM_RIGHT;
    if (dx === 0 && dy === 1) return BOTTOM;
    if (dx === -1 && dy === 1) return BOTTOM_LEFT;
    if (dx === -1 && dy === 0) return LEFT;
    return TOP_LEFT;
}

function testHubIsATrap() {
    const blocked = bunkerBlocked();
    assert.ok(!blocked.has(HUB.x + ',' + HUB.y), 'hub tile itself is empty');
    assert.strictEqual(walkableNeighbors(HUB.x, HUB.y, blocked).length, 0,
        'hub (25,25) has no walkable neighbor — a walker that hatches there cannot leave');
    assert.strictEqual(stepsToNorthDoor(HUB.x, HUB.y, blocked), null,
        'there is no path from the hub to the north door');
}

function testSpawnOffHubReachesNorthDoor() {
    const blocked = bunkerBlocked();
    const spawns = SPAWN_OFF.map(([dx, dy]) => ({x: HUB.x + dx, y: HUB.y + dy}));
    for (let s = 0; s < spawns.length; s++) {
        const spawn = spawns[s];
        const room = {hub: {x: HUB.x, y: HUB.y}, memory: {}};
        const dirs = spawnHub.spawnDirectionsForRole({pos: spawn}, room, 'longbow');
        const hubDir = spawnHub.hubSlotSpawnDirection({pos: spawn}, room);
        assert.ok(Array.isArray(dirs) && dirs.length, spawn.x + ',' + spawn.y + ' walker dirs are set without hubLink');
        assert.ok(dirs.indexOf(hubDir) < 0,
            spawn.x + ',' + spawn.y + ' walker dirs exclude the hub (' + hubDir + ') even with no hubLink');
        const hubMgr = spawnHub.spawnDirectionsForRole({pos: spawn}, room, 'hubManager');
        assert.deepStrictEqual(hubMgr, [hubDir], spawn.x + ',' + spawn.y + ' hub manager still hatches on the hub');

        let reachable = 0;
        for (let i = 0; i < DIR_DELTA.length; i++) {
            const dx = DIR_DELTA[i][0];
            const dy = DIR_DELTA[i][1];
            const dir = dirFromDelta(dx, dy);
            const nx = spawn.x + dx;
            const ny = spawn.y + dy;
            if (dirs.indexOf(dir) < 0) {
                assert.ok(!(nx === HUB.x && ny === HUB.y) || dir === hubDir,
                    'excluded dir ' + dir + ' is the hub');
                continue;
            }
            if (blocked.has(nx + ',' + ny)) continue;
            const dist = stepsToNorthDoor(nx, ny, blocked);
            assert.ok(dist != null && dist > 0,
                'walkable spawn dir ' + dir + ' from ' + spawn.x + ',' + spawn.y
                + ' onto ' + nx + ',' + ny + ' reaches the north door');
            reachable++;
        }
        assert.ok(reachable > 0, spawn.x + ',' + spawn.y + ' still has a walkable exit off the spawn');
    }
}

function pos(x, y) {
    return {
        x, y,
        getRangeTo(t) {
            const p = t && t.pos ? t.pos : t;
            return Math.max(Math.abs(this.x - p.x), Math.abs(this.y - p.y));
        },
        isEqualTo(t) {
            const p = t && t.pos ? t.pos : t;
            return !!(p && this.x === p.x && this.y === p.y);
        },
    };
}

function loadWaller(game) {
    const WALLER_SRC = path.join(ROOT, 'default/roles/role.waller.js');
    const sandbox = {
        console,
        module: {exports: {}},
        require: (name) => {
            if (name === 'tools.profiler') return {registerFN: (fn) => fn, registerClass() {}};
            if (name === 'spawnFlow') return {
                spawnEnergyState: () => 2,
                RCL8_BARRIER_FLOOR: 10000000,
                barrierHitsTarget: () => 10000000,
                barrierHitsFor: () => 10000000,
                nukeHitsAt: () => 0,
                nukeDefenseStatus: () => ({short: 0, eta: 0}),
                widestNukeGap: () => null,
                hasRampartPressure: () => false,
                lowestAdjusted: () => null,
                pickLowestRampart: () => null,
                HUNGRY_POOR_WALL_CHUNK: 20000,
            };
            if (name === 'module.threatDecay') return {readThreat: () => 2};
            throw new Error('require not stubbed: ' + name);
        },
        Game: game,
        INTEL: {},
        STRUCTURE_RAMPART: 'rampart',
        STRUCTURE_EXTENSION: 'extension',
        STRUCTURE_WALL: 'constructedWall',
        RAMPART_HITS_MAX: {8: 300000000},
        SAFE_RAMPART_HITS: 10000,
        ICONS: {castle: ''},
        ATTACK: 'attack',
        RANGED_ATTACK: 'ranged_attack',
        WORK: 'work',
        TERRAIN_MASK_WALL: 1,
        RESOURCE_ENERGY: 'energy',
        OK: 0,
        ERR_NOT_IN_RANGE: -9,
        RoomPosition: function (x, y, roomName) {
            this.x = x;
            this.y = y;
            this.roomName = roomName;
            this.checkForObstacleStructure = () => !!(game._obstacles && game._obstacles[x + ',' + y]);
            this.checkForCreep = () => null;
            this.checkForRampart = () => null;
            this.getDirectionTo = (t) => {
                const p = t && t.pos ? t.pos : t;
                const dx = Math.sign((p && p.x) - this.x);
                const dy = Math.sign((p && p.y) - this.y);
                if (dy < 0 && dx === 0) return 1;
                if (dy < 0 && dx > 0) return 2;
                if (dy === 0 && dx > 0) return 3;
                if (dy > 0 && dx > 0) return 4;
                if (dy > 0 && dx === 0) return 5;
                if (dy > 0 && dx < 0) return 6;
                if (dy === 0 && dx < 0) return 7;
                return 8;
            };
            this.isEqualTo = (t) => {
                const p = t && t.pos ? t.pos : t;
                return !!(p && this.x === p.x && this.y === p.y);
            };
            this.getRangeTo = (t) => {
                const p = t && t.pos ? t.pos : t;
                return Math.max(Math.abs(this.x - p.x), Math.abs(this.y - p.y));
            };
        },
    };
    vm.runInNewContext(fs.readFileSync(WALLER_SRC, 'utf8'), sandbox, {filename: WALLER_SRC});
    return sandbox.module.exports;
}

function testWallerRepairsStorageInPlace() {
    const blocked = bunkerBlocked();
    const obstacles = {};
    for (const key of blocked) obstacles[key] = 1;
    assert.ok(!obstacles[WALLER.x + ',' + WALLER.y], 'waller stands on a road, not an extension');
    assert.strictEqual(chebyshev(WALLER, STORAGE), 3, 'waller starts at repair range 3 of storage');
    assert.strictEqual(chebyshev(KITER, STORAGE), 3, 'kiter chips the storage rampart');
    assert.ok(chebyshev(WALLER, KITER) > 3, 'waller is outside the kiter\'s range 3');

    const game = {time: 200, _obstacles: obstacles};
    const objects = {};
    game.getObjectById = (id) => objects[id] || null;
    const Waller = loadWaller(game);
    const storage = {id: 'r-store', hits: 20000, hitsMax: 300000000, structureType: 'rampart', pos: pos(STORAGE.x, STORAGE.y)};
    objects[storage.id] = storage;
    const kiter = {
        pos: pos(KITER.x, KITER.y),
        getActiveBodyparts: (p) => p === 'ranged_attack' ? 10 : 0,
    };
    const room = {
        name: 'W0N1',
        memory: {},
        controller: {my: true, safeMode: 0, level: 8},
        ramparts: [
            storage,
            {id: 'r-s0', hits: 500000, pos: pos(24, 24)},
            {id: 'r-s1', hits: 500000, pos: pos(25, 24)},
            {id: 'r-s2', hits: 500000, pos: pos(26, 24)},
            {id: 'r-t', hits: 500000, pos: pos(24, 25)},
        ],
        hostileCreeps: [kiter],
        constructionSites: [],
        getTerrain: () => ({get: () => 0}),
    };
    const list = Waller.attackedRamparts(room);
    assert.ok(list.some((r) => r.id === 'r-store'),
        'the 20k storage rampart is under fire on the bunker stamp');

    const creepPos = pos(WALLER.x, WALLER.y);
    creepPos.checkForObstacleStructure = () => !!obstacles[WALLER.x + ',' + WALLER.y];
    creepPos.checkForCreep = () => null;
    creepPos.roomName = 'W0N1';
    const creep = {
        id: 'civWaller',
        name: 'civWaller',
        pos: creepPos,
        room,
        memory: {role: 'waller', colony: 'W0N1'},
        store: {
            getUsedCapacity: () => 500,
            getCapacity: () => 500,
        },
        isFull: true,
        hits: 1,
        hitsMax: 1,
        tryToBoost: () => false,
        skSafety: () => false,
        hasRangedYieldFor: () => true,
        holdRangedWork: () => false,
        clearShibMove: () => {},
        repair: (t) => {
            creep._repaired = t && t.id;
            return 0;
        },
        hasActiveBodyparts: () => true,
    };
    const stand = Waller.pickRepairStand(creep, storage);
    assert.ok(stand, 'pickRepairStand returns a tile');
    assert.ok(stand.x === WALLER.x && stand.y === WALLER.y,
        'already in range 3: stand is the waller\'s tile, not a far-side bunker cover');
    assert.strictEqual(Waller.pickRepairStep(creep, storage), null,
        'already in range 3: pickRepairStep does not walk into the factory');

    const role = new Waller(creep);
    assert.ok(role, 'RoleWaller constructs');
    assert.strictEqual(creep._repaired, 'r-store',
        'attackOverride repairs the storage rampart from (25,28) without pathing');
}

testHubIsATrap();
testSpawnOffHubReachesNorthDoor();
testWallerRepairsStorageInPlace();
console.log('bunker-layout-harness: ok');
