/*
 * Tower-damage matrix, breach costs, and tough-overflow survival.
 * Does not need the Screeps VM.
 * Run: node test/squad-attack-harness.js
 */

'use strict';

const fs = require('fs');
const path = require('path');
const vm = require('vm');

const ROOT = path.resolve(__dirname, '..');

let failed = 0;
function assert(cond, msg) {
    if (!cond) {
        failed++;
        console.error('FAIL ' + msg);
    }
}

function loadSiege() {
    global.TOUGH = 'tough';
    global.HEAL = 'heal';
    global.RANGED_ATTACK = 'ranged_attack';
    global.MOVE = 'move';
    global.ATTACK = 'attack';
    global.WORK = 'work';
    global.BOOSTS = {
        tough: {XGHO2: {damage: 0.3}},
        heal: {XLHO2: {heal: 4}},
        attack: {XUH2O: {attack: 4}}
    };
    const file = path.join(ROOT, 'default/modules/bodies/bodySiegeBoosts.js');
    let src = fs.readFileSync(file, 'utf8');
    src = src.replace("require('termKeep')", '({warehouseAmount() { return 0; }})');
    const mod = {exports: {}};
    vm.runInThisContext(
        '(function (exports, require, module) {\n' + src + '\n})',
        {filename: file}
    )(mod.exports, function () {
        throw new Error('unexpected require');
    }, mod);
    return mod.exports;
}

const siege = loadSiege();

const oneTough = [{type: 'tough', hits: 100, boost: 'XGHO2'}, {type: 'move', hits: 100}];
assert(siege.damageAfterArmor(oneTough, 600) === 367, 'one XGHO2 tough soaks only its own hits');
assert(siege.damageAfterArmor(oneTough, 2000) === 1767, 'armor does not scale the whole hit by 0.3');
assert(siege.damageAfterArmor([{type: 'move', hits: 100}], 600) === 600, 'unboosted body takes full damage');

const tough = [];
for (let i = 0; i < 6; i++) tough.push({type: 'tough', hits: 100, boost: 'XGHO2'});
assert(siege.damageAfterArmor(tough, 3600) === 2200, '600 T3 tough vs 3600 leaves 2200');
// heal/0.3 would call 2400 heal enough for 3600 raw (effectiveHeal 8000).
const infiniteToughWouldSurvive = 2400 / 0.3 >= 3600;
assert(infiniteToughWouldSurvive === true, 'the old multiplier thinks this heal covers the dump');
assert(siege.survivesIncoming(tough, 3600, 2400) === false, '10% margin rejects a heal that only ties after overflow');
assert(siege.survivesIncoming(tough, 3600, 2500) === true, 'heal that clears overflow plus the margin stays');
assert(siege.squadSurvivesIncoming([
    {body: tough, raw: 3600, heal: 2400},
    {body: tough, raw: 150, heal: 2400}
]) === false, 'one unsurvivable body retreats the squad');

assert(siege.creepDamageAt(10, 10, 'W1N1', [
    {x: 12, y: 10, roomName: 'W1N1', fatigue: 0, melee: 30, ranged: 0}
], true) === 30, 'a fresh melee at range 2 can step in');
assert(siege.creepDamageAt(10, 10, 'W1N1', [
    {x: 12, y: 10, roomName: 'W1N1', fatigue: 4, melee: 30, ranged: 0}
], true) === 0, 'a fatigued melee at range 2 cannot close');
assert(siege.creepDamageAt(10, 10, 'W1N1', [
    {x: 11, y: 10, roomName: 'W1N1', fatigue: 4, melee: 120, ranged: 40}
], false) === 160, 'a tired melee already in range still hits, plus ranged');
assert(siege.creepDamageAt(10, 10, 'W1N1', [
    {x: 12, y: 10, roomName: 'W1N1', fatigue: 0, melee: 30, ranged: 0, onRampart: false}
], true) === 45, 'a defender who stepped out of the bunker adds half a melee');
assert(siege.creepDamageAt(10, 10, 'W1N1', [
    {x: 12, y: 10, roomName: 'W1N1', fatigue: 0, melee: 30, ranged: 0, onRampart: true}
], true) === 30, 'a melee still on its rampart does not get the push bonus');
assert(siege.creepDamageAt(10, 10, 'W1N1', [
    {x: 12, y: 10, roomName: 'W1N1', fatigue: 4, melee: 80, ranged: 0, onRampart: false}
], true) === 0, 'a fatigued melee at range 2 cannot close even after leaving the bunker');
const faceBlocked = function (x, y) { return x === 11 && y >= 9 && y <= 11; };
assert(siege.creepDamageAt(10, 10, 'W1N1', [
    {x: 12, y: 10, roomName: 'W1N1', fatigue: 0, melee: 80, ranged: 10, onRampart: false}
], true, faceBlocked) === 10, 'a wall or friendly rampart blocks the step; ranged in range still lands');
assert(siege.creepDamageAt(10, 10, 'W1N1', [
    {x: 11, y: 10, roomName: 'W1N1', fatigue: 8, melee: 80, ranged: 0, onRampart: false}
], true, faceBlocked) === 120, 'a melee already in range still hits, with the push bonus');
assert(siege.creepDamageAt(10, 10, 'W1N1', [
    {x: 40, y: 40, roomName: 'W1N1', fatigue: 0, melee: 480, ranged: 200, onRampart: false}
], true) === 0, 'a boosted attacker across the room does not count');
assert(siege.afterRampart(600, 1000, true) === 0, 'a friendly rampart soaks the whole shot');
assert(siege.afterRampart(800, 200, true) === 600, 'rampart overflow hits the body');
assert(siege.afterRampart(600, 5000, false) === 600, 'an enemy rampart does not protect the quad');
assert(Math.round(siege.unfoldedLostHits([{type: 'tough', hits: 70, boost: 'XGHO2'}])) === 100,
    '30 missing tough hits unfold to 100 raw');

const adjacent = function () { return 1; };
const naked = [{type: 'move', hits: 100}];
assert(siege.stepExceedsHeal([{body: naked, raw: 1000, heal: 400, rangedHeal: 0}], adjacent, 0.8) === true,
    '1000 on the next tile is over heal times 0.8');
assert(siege.stepExceedsHeal([{body: naked, raw: 300, heal: 400, rangedHeal: 0}], adjacent, 0.8) === false,
    '300 on the next tile stays inside the margin');
assert(siege.stepExceedsHeal([{body: tough, raw: 600, heal: 400, rangedHeal: 0}], adjacent, 0.8) === false,
    'tough reduction keeps a 600 shot inside the margin');
assert(siege.worstLanded([{body: naked, raw: 100}, {body: naked, raw: 900}]) === 900,
    'the gate watches the hottest body');

const TOP = 1;
const TOP_RIGHT = 2;
const RIGHT = 3;
const BOTTOM_RIGHT = 4;
const BOTTOM = 5;
const BOTTOM_LEFT = 6;
const LEFT = 7;
const TOP_LEFT = 8;
global.TOP = TOP;
global.TOP_RIGHT = TOP_RIGHT;
global.RIGHT = RIGHT;
global.BOTTOM_RIGHT = BOTTOM_RIGHT;
global.BOTTOM = BOTTOM;
global.BOTTOM_LEFT = BOTTOM_LEFT;
global.LEFT = LEFT;
global.TOP_LEFT = TOP_LEFT;
global.TERRAIN_MASK_WALL = 1;
global.TERRAIN_MASK_SWAMP = 2;
global.STRUCTURE_WALL = 'constructedWall';
global.STRUCTURE_RAMPART = 'rampart';
global.STRUCTURE_ROAD = 'road';
global.OBSTACLE_OBJECT_TYPES = ['constructedWall', 'spawn', 'extension', 'link', 'storage', 'tower', 'observer', 'powerSpawn', 'lab', 'terminal', 'nuker', 'factory'];
global.FRIENDLIES = ['me'];
global.RESOURCE_ENERGY = 'energy';
global.TOWER_ENERGY_COST = 10;
global.TOWER_POWER_ATTACK = 600;
global.TOWER_OPTIMAL_RANGE = 5;
global.TOWER_FALLOFF_RANGE = 20;
global.TOWER_FALLOFF = 0.75;
global.ATTACK_POWER = 30;
global.RANGED_ATTACK_POWER = 10;
global.DISMANTLE_POWER = 1000;
global.LOOK_STRUCTURES = 'structure';

function CostMatrix() {
    this._v = new Uint16Array(2500);
}
CostMatrix.prototype.set = function (x, y, cost) {
    if (cost < 0) cost = 0;
    if (cost > 255) cost = 255;
    this._v[x + y * 50] = cost;
};
CostMatrix.prototype.get = function (x, y) {
    return this._v[x + y * 50];
};
CostMatrix.prototype.clone = function () {
    const copy = new CostMatrix();
    copy._v = new Uint16Array(this._v);
    return copy;
};

function RoomPosition(x, y, roomName) {
    this.x = x;
    this.y = y;
    this.roomName = roomName;
}
global.RoomPosition = RoomPosition;
global.PathFinder = {CostMatrix: CostMatrix};
global.StructureRoad = function StructureRoad() {};
global.StructureRampart = function StructureRampart() {};

const terrainWalls = Object.create(null);
function terrainFor() {
    return {
        get(x, y) {
            return terrainWalls[x + ',' + y] ? 1 : 0;
        }
    };
}

global.INTEL = {};
global.Game = {
    time: 50,
    cpu: {
        tickLimit: 292,
        getUsed() { return 0; }
    },
    getObjectById() { return null; },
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
        getRoomTerrain() { return terrainFor(); }
    },
    rooms: {}
};

const DIRS = [
    path.join(ROOT, 'default/modules/pathFinder'),
    path.join(ROOT, 'default/misc'),
    path.join(ROOT, 'default/modules')
];
const cache = Object.create(null);

function localRequire(name) {
    if (name === 'tools.profiler') {
        return {registerFN(fn) { return fn; }, wrap(fn) { return fn; }};
    }
    if (cache[name]) return cache[name].exports;
    let file = null;
    for (let i = 0; i < DIRS.length; i++) {
        const candidate = path.join(DIRS[i], name + '.js');
        if (fs.existsSync(candidate)) {
            file = candidate;
            break;
        }
    }
    if (!file) throw new Error('missing module ' + name);
    const mod = {exports: {}};
    cache[name] = mod;
    const src = fs.readFileSync(file, 'utf8');
    vm.runInThisContext(
        '(function (exports, require, module, __filename, __dirname) {\n' + src + '\n})',
        {filename: file}
    )(mod.exports, localRequire, mod, file, path.dirname(file));
    return mod.exports;
}

const formation = localRequire('pathFormation');

assert(formation.towerEnergyBand(0) === 0, 'an empty tower cannot shoot');
assert(formation.towerEnergyBand(9) === 0, 'below the shot cost cannot shoot');
assert(formation.towerEnergyBand(10) === 1, 'the shot cost is enough to fire');
assert(formation.towerEnergyBand(1000) === formation.towerEnergyBand(990), 'a 10-energy shot stays in the same band');

function towerAt(x, y, energy) {
    return {
        id: 't-' + x + '-' + y,
        my: false,
        pos: {x: x, y: y, roomName: 'W9N9'},
        owner: {username: 'enemy'},
        store: {energy: energy}
    };
}

const near = formation.combinedTowerDamage(10, 10, [towerAt(10, 10, 1000)]);
const far = formation.combinedTowerDamage(40, 40, [towerAt(10, 10, 1000)]);
assert(near === 600, 'range 0 is full tower power');
assert(far < near && far >= 150, 'falloff is below full power and at least the floor, got ' + far);
assert(formation.combinedTowerDamage(10, 10, [towerAt(10, 10, 0)]) === 0, 'an empty tower adds no damage');

function blankMatrix() {
    const matrix = new CostMatrix();
    for (let y = 0; y < 50; y++) {
        for (let x = 0; x < 50; x++) matrix.set(x, y, terrainWalls[x + ',' + y] ? 255 : 1);
    }
    return matrix;
}

function attackRoom(name, towers, structures) {
    const room = {
        name: name,
        towers: towers,
        structures: structures || [],
        constructionSites: [],
        creeps: [],
        impassibleStructures: [],
        controller: {my: false, owner: {username: 'enemy'}}
    };
    global.Game.rooms[name] = room;
    return room;
}

const dpsCreep = {
    body: [{type: 'work', hits: 100}],
    memory: {}
};
assert(formation.squadAttackDps(dpsCreep) === 1000, 'one dismantle part at the test power is 1000 dps');

function paint(room, creep, orientation, squadSize, attack) {
    const matrix = blankMatrix();
    // Match buildSquadMatrix: a hostile wall is blocked, and a 2×2 anchor
    // that would stand on it is blocked too, until the breach overlay prices it.
    const vectors = formation.getFormationVectors(orientation, squadSize);
    const structs = room.structures || [];
    for (let i = 0; i < structs.length; i++) {
        const structure = structs[i];
        if (!structure || structure.structureType !== 'constructedWall') continue;
        matrix.set(structure.pos.x, structure.pos.y, 255);
        for (let v = 0; v < vectors.length; v++) {
            const x = structure.pos.x - vectors[v].x;
            const y = structure.pos.y - vectors[v].y;
            if (x < 0 || x > 49 || y < 0 || y > 49) continue;
            if (matrix.get(x, y) < 255) matrix.set(x, y, 255);
        }
    }
    formation.applyAttackOverlays(matrix, room.name, orientation, squadSize, creep, attack);
    return matrix;
}

formation.clearAttackOverlayCache();
const towerRoom = attackRoom('W9N9', [towerAt(10, 10, 1000)], []);
const solo = paint(towerRoom, dpsCreep, 0, 1, {towers: true});
assert(solo.get(10, 10) > solo.get(40, 40), 'a solo prefers the cold tile');
assert(formation.attackOverlayStats().towerBuilds === 1, 'the tower grid is built once');
paint(towerRoom, dpsCreep, 0, 1, {towers: true});
assert(formation.attackOverlayStats().towerBuilds === 1, 'the same towers reuse the grid');
towerRoom.towers[0].store.energy = 990;
paint(towerRoom, dpsCreep, 0, 1, {towers: true});
assert(formation.attackOverlayStats().towerBuilds === 1, 'spending 10 energy does not rebuild');
towerRoom.towers[0].store.energy = 0;
const drained = paint(towerRoom, dpsCreep, 0, 1, {towers: true});
assert(formation.attackOverlayStats().towerBuilds === 2, 'dropping below the shot cost rebuilds');
assert(drained.get(10, 10) === 1 && drained.get(40, 40) === 1, 'an empty tower adds no path cost');

towerRoom.towers[0].store.energy = 1000;
formation.clearAttackOverlayCache();
const quad = paint(towerRoom, dpsCreep, 0, 4, {towers: true});
// Orientation 0 leader is the SE corner. (11,11) covers the tower at (10,10).
assert(quad.get(11, 11) > quad.get(45, 45), 'the 2x2 anchor that covers the tower costs more');

formation.clearAttackOverlayCache();
terrainWalls['5,5'] = true;
const weak = {structureType: 'constructedWall', hits: 5000, pos: {x: 20, y: 20}};
const strong = {structureType: 'constructedWall', hits: 50000, pos: {x: 20, y: 21}};
const breachRoom = attackRoom('W8N8', [], [weak, strong]);
const breach = paint(breachRoom, dpsCreep, 0, 1, {breach: true});
assert(breach.get(20, 20) === 5, '5000 hits at 1000 dps is 5, got ' + breach.get(20, 20));
assert(breach.get(20, 21) === 50, '50000 hits at 1000 dps is 50, got ' + breach.get(20, 21));
assert(breach.get(20, 20) < breach.get(20, 21), 'the cheaper wall is the breach');
assert(breach.get(5, 5) === 255, 'a terrain wall stays blocked');
assert(formation.attackOverlayStats().breachBuilds === 1, 'breach grid built once');
weak.hits = 7000;
paint(breachRoom, dpsCreep, 0, 1, {breach: true});
assert(formation.attackOverlayStats().breachBuilds === 1, 'a few hundred hits stay in the same band');
weak.hits = 20000;
const opened = paint(breachRoom, dpsCreep, 0, 1, {breach: true});
assert(formation.attackOverlayStats().breachBuilds === 2, 'a real change in ticks-to-break rebuilds');
assert(opened.get(20, 20) === 20, '20000 hits at 1000 dps is 20, got ' + opened.get(20, 20));

weak.hits = 5000;
formation.clearAttackOverlayCache();
const wide = paint(breachRoom, dpsCreep, 0, 4, {breach: true});
assert(wide.get(21, 21) === 55, 'a 2x2 that covers both walls pays both, got ' + wide.get(21, 21));
assert(wide.get(30, 30) === 1, 'an open anchor is not a breach');

formation.clearAttackOverlayCache();
const routed = attackRoom('W7N7', [towerAt(25, 25, 1000)], []);
routed.towers[0].pos.roomName = 'W7N7';
const creep = {body: dpsCreep.body, memory: {destination: 'W7N7'}, pos: {x: 5, y: 5, roomName: 'W7N7'}};
const plain = formation.getSquadMatrix('W7N7', 0, 1, creep);
assert(formation.attackOverlayStats().towerBuilds === 0, 'transit pathing does not build a tower grid');
const aimed = formation.getSquadMatrix('W7N7', 0, 1, creep, {towers: true, breach: true});
assert(formation.attackOverlayStats().towerBuilds === 1, 'an attack search builds the tower grid');
assert(aimed.get(25, 25) > plain.get(25, 25), 'the attack matrix costs more on the tower');
assert(aimed.get(2, 2) <= aimed.get(25, 25), 'a corner is not hotter than the tower tile');

// --- Phase 2: in-place facing, unpack steps, HPS-scaled towers ---
global.HEAL = 'heal';
global.HEAL_POWER = 12;

function dirOf(moves, id) {
    for (let i = 0; i < moves.length; i++) if (moves[i].id === id) return moves[i].dir;
    return -1;
}

const roomName = 'W9N9';
const weaponsWest = [
    {id: 'nw', x: 10, y: 10, roomName: roomName, weapon: 1, leader: 1},
    {id: 'ne', x: 11, y: 10, roomName: roomName, weapon: 0},
    {id: 'sw', x: 10, y: 11, roomName: roomName, weapon: 1},
    {id: 'se', x: 11, y: 11, roomName: roomName, weapon: 0}
];
const faceEast = formation.planPackedRotation(weaponsWest, {x: 20, y: 10});
assert(faceEast && faceEast.kind === 'flip', 'weapons on the west flip to face east, got ' + (faceEast && faceEast.kind));
assert(faceEast.orientation === 1, 'the leader lands on the SE corner, got ' + (faceEast && faceEast.orientation));
assert(dirOf(faceEast.moves, 'nw') === BOTTOM_RIGHT, 'NW weapon steps southeast');
assert(dirOf(faceEast.moves, 'sw') === TOP_RIGHT, 'SW weapon steps northeast');

const weaponsEast = [
    {id: 'nw', x: 10, y: 10, roomName: roomName, weapon: 0, leader: 1},
    {id: 'ne', x: 11, y: 10, roomName: roomName, weapon: 1},
    {id: 'sw', x: 10, y: 11, roomName: roomName, weapon: 0},
    {id: 'se', x: 11, y: 11, roomName: roomName, weapon: 1}
];
assert(formation.planPackedRotation(weaponsEast, {x: 20, y: 10}) === null, 'weapons already on the near side stay put');

const tired = weaponsWest.map(function (s) { return s; });
tired[0] = {id: 'nw', x: 10, y: 10, roomName: roomName, weapon: 1, leader: 1, fatigue: 1};
assert(formation.planPackedRotation(tired, {x: 20, y: 10}) === null, 'a fatigued member does not rotate');

const onEdge = weaponsWest.map(function (s) { return s; });
onEdge[0] = {id: 'nw', x: 0, y: 10, roomName: roomName, weapon: 1, leader: 1};
onEdge[1] = {id: 'ne', x: 1, y: 10, roomName: roomName, weapon: 0};
onEdge[2] = {id: 'sw', x: 0, y: 11, roomName: roomName, weapon: 1};
onEdge[3] = {id: 'se', x: 1, y: 11, roomName: roomName, weapon: 0};
assert(formation.quadSquare(onEdge) === null, 'a 2x2 on the room edge is not an in-place square');
assert(formation.planPackedRotation(onEdge, {x: 20, y: 10}) === null, 'a square split onto the edge does not rotate');

const split = weaponsWest.map(function (s, i) {
    return i === 3 ? {id: 'se', x: 11, y: 11, roomName: 'W8N9', weapon: 0} : s;
});
assert(formation.quadSquare(split) === null, 'a 2x2 in two rooms is not a square');

const members = [
    {id: 'a', x: 11, y: 10, roomName: roomName},
    {id: 'b', x: 11, y: 11, roomName: roomName},
    {id: 'c', x: 10, y: 11, roomName: roomName},
    {id: 'd', x: 49, y: 20, roomName: roomName}
];
const anchor = [
    {id: 'a', x: 10, y: 10, roomName: roomName},
    {id: 'b', x: 10, y: 11, roomName: roomName},
    {id: 'c', x: 9, y: 11, roomName: roomName},
    {id: 'd', x: 0, y: 20, roomName: Game.map.describeExits(roomName)[RIGHT]}
];
const reverted = formation.planRevertSteps(members, anchor, roomName);
assert(reverted, 'a one-tile drift still has a revert');
assert(dirOf(reverted, 'a') === LEFT && dirOf(reverted, 'b') === LEFT && dirOf(reverted, 'c') === LEFT,
    'inland bodies step back onto the anchor');
assert(dirOf(reverted, 'd') === 0, 'the exit step that would leave dest is refused');

const eastRoom = Game.map.describeExits(roomName)[RIGHT];
const outside = [{id: 'out', x: 0, y: 20, roomName: eastRoom}];
const backIn = formation.planRevertSteps(outside, [{id: 'out', x: 49, y: 20, roomName: roomName}], roomName);
assert(backIn && dirOf(backIn, 'out') === LEFT, 'a body just outside steps back into dest');
const nextIn = formation.posAfterMove({x: 0, y: 20, roomName: eastRoom}, dirOf(backIn, 'out'));
assert(nextIn && nextIn.roomName === roomName && nextIn.x === 49, 'that step lands on the dest exit, got ' + JSON.stringify(nextIn));

const padMembers = [
    {id: 'edge', x: 49, y: 25, roomName: roomName},
    {id: 'in', x: 20, y: 20, roomName: roomName}
];
const padSteps = formation.planPadSteps(padMembers, {x: 20, y: 20}, roomName);
assert(padSteps, 'an inland pad produces steps');
const edgeDir = dirOf(padSteps, 'edge');
const edgeNext = formation.posAfterMove({x: 49, y: 25, roomName: roomName}, edgeDir);
assert(edgeDir && edgeNext && edgeNext.roomName === roomName && edgeNext.x < 49,
    'the edge body steps inland, not into the next room, got dir ' + edgeDir + ' ' + JSON.stringify(edgeNext));

const aim = formation.massAttackAim(10.5, 10.5, weaponsWest, [{x: 14, y: 10}, {x: 6, y: 10}]);
assert(aim && aim.x > 10, 'range-1 mass to the east beats a far body to the west, got ' + JSON.stringify(aim));
assert(formation.massAttackAim(10, 10, weaponsWest, [{x: 40, y: 40}]) === null, 'a hostile outside mass range is not a heading');

const oneHeal = {body: [{type: 'heal', hits: 100, boost: 'XLHO2'}], memory: {}};
assert(formation.squadHealPower(oneHeal) === 48, 'one T3 heal is 48, got ' + formation.squadHealPower(oneHeal));
const deadHeal = {body: [{type: 'heal', hits: 0, boost: 'XLHO2'}], memory: {}};
assert(formation.squadHealPower(deadHeal) === 0, 'a dead heal part adds no HPS');
assert(formation.hpsBand(0) === 0 && formation.hpsBand(12) === 1 && formation.hpsBand(2400) === 7
    && formation.hpsBand(2500) === 7, 'HPS bands are 400 wide and share a T3 step');

function healBody(parts, boost) {
    const body = [];
    for (let i = 0; i < parts; i++) body.push({type: 'heal', hits: 100, boost: boost});
    return {body: body, memory: {}};
}

formation.clearAttackOverlayCache();
towerRoom.towers[0].store.energy = 1000;
towerRoom.towers[0].pos.roomName = 'W9N9';
const unscaled = paint(towerRoom, {body: [{type: 'work', hits: 100}], memory: {}}, 0, 1, {towers: true});
const stocked = paint(towerRoom, healBody(50, 'XLHO2'), 0, 1, {towers: true});
const sameBand = paint(towerRoom, healBody(52, 'XLHO2'), 0, 1, {towers: true});
assert(formation.attackOverlayStats().towerBuilds === 1, 'HPS bands reuse the damage grid');
assert(stocked.get(10, 10) < unscaled.get(10, 10), 'a T3 quad taxes the tower less than an unscaled path, '
    + stocked.get(10, 10) + ' vs ' + unscaled.get(10, 10));
assert(stocked.get(10, 10) === sameBand.get(10, 10), 'two squads in one HPS band share a cost');
assert(stocked.get(10, 10) > 1, 'the hot tile is still not free for a T3 quad');
const remnant = paint(towerRoom, healBody(1, null), 0, 1, {towers: true});
assert(formation.attackOverlayStats().towerBuilds === 1, 'a weaker band still does not rebuild the damage grid');
assert(remnant.get(10, 10) > unscaled.get(10, 10), 'a weak remnant taxes the dump more, '
    + remnant.get(10, 10) + ' vs ' + unscaled.get(10, 10));
assert(remnant.get(40, 40) < remnant.get(10, 10), 'the remnant still prefers the cold side of the room');

routed.creeps = [{my: false, pos: {x: 30, y: 30, roomName: 'W7N7'}}];
const approach = formation.getSquadMatrix('W7N7', 0, 1, creep, {towers: true});
const withdraw = formation.getSquadMatrix('W7N7', 0, 1, creep, {towers: true, withdraw: true});
assert(approach.get(30, 30) === 200, 'an approach hostile costs 200, got ' + approach.get(30, 30));
assert(withdraw.get(30, 30) === 254, 'a withdraw path raises that hostile to 254, got ' + withdraw.get(30, 30));

const roleSrc = fs.readFileSync(path.join(ROOT, 'default/roles/role.longbowSquad.js'), 'utf8');
const squadSrc = fs.readFileSync(path.join(ROOT, 'default/modules/pathFinder/pathSquad.js'), 'utf8');
assert(roleSrc.indexOf('rotatePackedQuad') !== -1 && roleSrc.indexOf('recoverUnpackedQuad') !== -1,
    'the squad role turns in place and recovers an unpack');
assert(roleSrc.indexOf('planRevertSteps') !== -1 && roleSrc.indexOf('planPadSteps') !== -1,
    'unpack recovery tries the last step, then an inland pad');
assert(squadSrc.indexOf('withdraw: !!flee') !== -1, 'a flee search in dest is a withdraw matrix');
assert(squadSrc.indexOf('closeBlocked') !== -1, 'the next step refuses a close through a wall or friendly rampart');
assert(roleSrc.indexOf('holdSiegeStick') !== -1 && roleSrc.indexOf('forecastCreepDamage') !== -1,
    'the squad sticks its target and forecasts local creep damage');

function rampartAt(x, y) {
    return {structureType: 'rampart', my: true, isPublic: false, pos: {x: x, y: y, roomName: 'W1N1'}};
}
function wallAt(x, y) {
    return {structureType: 'constructedWall', pos: {x: x, y: y, roomName: 'W1N1'}};
}
const blockRoom = {
    name: 'W1N1',
    structures: [rampartAt(11, 10), wallAt(11, 9), wallAt(11, 11)],
    getTerrain() { return {get() { return 0; }}; },
    hostileCreeps: [{
        pos: {
            x: 12, y: 10, roomName: 'W1N1',
            checkForRampart() { return null; }
        },
        body: [{}],
        fatigue: 0
    }]
};
global.abilityPower = function () {
    return {meleeAttack: 30, rangedAttack: 0, heal: 12, attack: 30};
};
const blockedFace = siege.closeBlocked(blockRoom);
assert(blockedFace(11, 10) && blockedFace(11, 9) && blockedFace(11, 11),
    'a friendly rampart and constructed walls block the step');
assert(!blockedFace(11, 8), 'an open tile stays open');
assert(siege.creepDamageAt(10, 10, 'W1N1', [
    {x: 12, y: 10, roomName: 'W1N1', fatigue: 0, melee: 30, ranged: 0, onRampart: false}
], true, blockedFace) === 0, 'that face stops a range-2 melee');
const openThreat = siege.hostileThreats(blockRoom);
assert(openThreat.length === 1 && openThreat[0].onRampart === false, 'no rampart means the defender left the bunker');
assert(siege.creepDamageAt(10, 10, 'W1N1', openThreat, true) === 45, 'the threat list feeds the push bonus');
blockRoom._threatTick = -1;
blockRoom.hostileCreeps[0].pos.checkForRampart = function () {
    return {my: false, isPublic: false, owner: {username: 'enemy'}};
};
const bunkered = siege.hostileThreats(blockRoom);
assert(bunkered[0] && bunkered[0].onRampart === true, 'a defender on an enemy rampart is still in the bunker');

if (failed) {
    console.error(failed + ' failed');
    process.exit(1);
}
console.log('squad attack harness ok');
