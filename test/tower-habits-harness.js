/*
 * Tower habits (closest / last target / healers / hold fire) and the
 * rampart-defender heatmap on the breach matrix.
 * Does not need the Screeps VM.
 * Run: node test/tower-habits-harness.js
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

const ATTACK = 1;
const RANGED = 2;
global.EVENT_ATTACK = ATTACK;
global.EVENT_ATTACK_TYPE_RANGED = RANGED;
global.HEAL = 'heal';
global.ATTACK = 'attack';
global.RANGED_ATTACK = 'ranged_attack';
global.WORK = 'work';
global.MOVE = 'move';
global.TOUGH = 'tough';
global.RESOURCE_ENERGY = 'energy';
global.TOWER_ENERGY_COST = 10;
global.TOWER_POWER_ATTACK = 600;
global.TOWER_OPTIMAL_RANGE = 5;
global.TOWER_FALLOFF_RANGE = 20;
global.TOWER_FALLOFF = 0.75;
global.ATTACK_POWER = 30;
global.RANGED_ATTACK_POWER = 10;
global.DISMANTLE_POWER = 1000;
global.STRUCTURE_WALL = 'constructedWall';
global.STRUCTURE_RAMPART = 'rampart';
global.STRUCTURE_ROAD = 'road';
global.TERRAIN_MASK_WALL = 1;
global.FRIENDLIES = ['me'];
global.OBSTACLE_OBJECT_TYPES = ['constructedWall', 'spawn', 'extension', 'link', 'storage', 'tower', 'observer', 'powerSpawn', 'lab', 'terminal', 'nuker', 'factory'];
global.BOOSTS = {
    attack: {XUH2O: {attack: 4}},
    ranged_attack: {XKHO2: {rangedAttack: 4}},
    heal: {XLHO2: {heal: 4}}
};
global.TOP = 1;
global.TOP_RIGHT = 2;
global.RIGHT = 3;
global.BOTTOM_RIGHT = 4;
global.BOTTOM = 5;
global.BOTTOM_LEFT = 6;
global.LEFT = 7;
global.TOP_LEFT = 8;

const objects = Object.create(null);
function RoomPosition(x, y, roomName) {
    this.x = x;
    this.y = y;
    this.roomName = roomName;
}
RoomPosition.prototype.getRangeTo = function (other) {
    const dx = Math.abs(this.x - other.x);
    const dy = Math.abs(this.y - other.y);
    return dx > dy ? dx : dy;
};
global.RoomPosition = RoomPosition;
global.Memory = {};
global.Game = {
    time: 0,
    cpu: {
        tickLimit: 292,
        limit: 292,
        getUsed() { return 0; }
    },
    getObjectById(id) { return objects[id] || null; },
    map: {
        describeExits() { return null; },
        getRoomTerrain() {
            return {get() { return 0; }};
        }
    },
    rooms: {}
};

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
global.PathFinder = {CostMatrix: CostMatrix};

const DIRS = [
    path.join(ROOT, 'default/modules/pathFinder'),
    path.join(ROOT, 'default/misc'),
    path.join(ROOT, 'default/modules')
];
const cache = Object.create(null);
function localRequire(name) {
    if (name === 'tools.profiler') return {registerFN(fn) { return fn; }, wrap(fn) { return fn; }};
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
    vm.runInThisContext(
        '(function (exports, require, module, __filename, __dirname) {\n' + fs.readFileSync(file, 'utf8') + '\n})',
        {filename: file}
    )(mod.exports, localRequire, mod, file, path.dirname(file));
    return mod.exports;
}

const intel = localRequire('pathAttackIntel');
const formation = localRequire('pathFormation');

function creep(id, x, y, roomName, parts) {
    const body = [];
    for (let i = 0; i < (parts.heal || 0); i++) body.push({type: 'heal', hits: 100});
    for (let i = 0; i < (parts.attack || 0); i++) body.push({type: 'attack', hits: 100, boost: parts.boost || undefined});
    for (let i = 0; i < (parts.ranged || 0); i++) body.push({type: 'ranged_attack', hits: 100, boost: parts.boost || undefined});
    const obj = {
        id: id,
        pos: {x: x, y: y, roomName: roomName},
        body: body,
        hits: 500,
        hitsMax: 500,
        my: !!parts.my,
        owner: {username: parts.my ? 'me' : 'Enemy'}
    };
    objects[id] = obj;
    return obj;
}

function tower(id, x, y, roomName) {
    const obj = {
        id: id,
        my: false,
        pos: {x: x, y: y, roomName: roomName},
        owner: {username: 'Enemy'},
        store: {energy: 1000}
    };
    objects[id] = obj;
    return obj;
}

function attackRoom(name) {
    const room = {
        name: name,
        controller: {my: false, owner: {username: 'Enemy'}},
        towers: [tower('tower-' + name, 10, 10, name)],
        structures: [],
        hostileCreeps: [],
        _events: [],
        _friends: [],
        getEventLog() { return this._events; }
    };
    global.Game.rooms[name] = room;
    return room;
}

function shoot(room, targetId) {
    room._events = [{
        event: ATTACK,
        objectId: room.towers[0].id,
        data: {targetId: targetId, attackType: RANGED, damage: 600}
    }];
}

function closestFriend(room) {
    const towerPos = room.towers[0].pos;
    let best = null;
    let bestRange = 99;
    for (let i = 0; i < room._friends.length; i++) {
        const friend = room._friends[i];
        const range = Math.max(Math.abs(friend.pos.x - towerPos.x), Math.abs(friend.pos.y - towerPos.y));
        if (range < bestRange) {
            bestRange = range;
            best = friend;
        }
    }
    return best;
}

function step(room, aim, mutate) {
    if (aim === 'closest') shoot(room, closestFriend(room).id);
    else if (aim && aim.id) shoot(room, aim.id);
    else room._events = [];
    if (mutate) mutate();
    global.Game.time++;
    intel.observeAttackRoom(room, room._friends);
}

function train(room, ticks, aim, mutate) {
    for (let i = 0; i < ticks; i++) step(room, aim, mutate);
}

function blankMatrix() {
    const matrix = new CostMatrix();
    for (let y = 0; y < 50; y++) {
        for (let x = 0; x < 50; x++) matrix.set(x, y, 1);
    }
    return matrix;
}

function blockStructures(matrix, room) {
    const structs = room.structures || [];
    for (let i = 0; i < structs.length; i++) {
        const structure = structs[i];
        if (structure && structure.pos) matrix.set(structure.pos.x, structure.pos.y, 255);
    }
}

function paintBreach(room) {
    const matrix = blankMatrix();
    blockStructures(matrix, room);
    const creep = {body: [{type: 'work', hits: 100}], memory: {}, pos: {x: 5, y: 5, roomName: room.name}};
    formation.applyAttackOverlays(matrix, room.name, 0, 1, creep, {breach: true});
    return matrix;
}

// --- retreat stays on the raw forecast ---
const roleSrc = fs.readFileSync(path.join(ROOT, 'default/roles/role.longbowSquad.js'), 'utf8');
const retreatStart = roleSrc.indexOf('incomingExceedsSurvival(creep, members, margin)');
const retreatEnd = roleSrc.indexOf('engagementForecast(creep, fullSquad)');
const retreatBody = roleSrc.slice(retreatStart, retreatEnd);
assert(retreatStart > 0 && retreatBody.includes('forecastTowerRaw'), 'retreat still reads the raw tower dump');
assert(!retreatBody.includes('towerShare') && !retreatBody.includes('towerDamageShare'),
    'retreat forecast is not discounted by tower habits');
const tankStart = roleSrc.indexOf('canTankLiveTowers(creep) {');
const tankEnd = roleSrc.indexOf('advancePackedQuad(creep, hostile) {');
assert(roleSrc.slice(tankStart, tankEnd).includes('towerShare'), 'advancing discounts the predicted share');
assert(roleSrc.includes('preHealFocus'), 'squads and quads pre-heal through the shared heal path');

// --- closest, including when the closest creep changes ---
intel.clearAttackIntel();
const closestRoom = attackRoom('W1N1');
const near = creep('near', 12, 10, closestRoom.name, {my: true});
const far = creep('far', 22, 10, closestRoom.name, {my: true});
closestRoom._friends = [near, far];
let swap = false;
function upcomingSample(room) {
    const next = global.Game.time + 1;
    return ((next + intel.attackSampleSlot(room.name)) % 4) === 0;
}
train(closestRoom, 1, 'closest');
train(closestRoom, 40, 'closest', function () {
    // Sampled ticks are 4 apart. Swapping every tick lands on the same creep.
    if (!upcomingSample(closestRoom)) return;
    swap = !swap;
    near.pos.x = swap ? 22 : 12;
    far.pos.x = swap ? 12 : 22;
});
const closestHabit = intel.habitSnapshot(closestRoom.name);
assert(closestHabit && closestHabit.closest >= 0.75, 'closest habit crosses the confident line, got ' + (closestHabit && closestHabit.closest));
assert(closestHabit.last < 0.75, 'switching targets does not look like last-target');
// Put near back in front for a stable read.
near.pos.x = 12;
far.pos.x = 22;
const closestFocus = intel.predictTowerFocus(closestRoom, closestRoom._friends);
assert(closestFocus && closestFocus.mode === 'closest', 'prediction is closest, got ' + (closestFocus && closestFocus.mode));
assert(closestFocus.target.id === near.id, 'pre-heal target is the creep nearest the tower');
const nearShare = intel.towerDamageShare(closestRoom, near, closestRoom._friends);
const farShare = intel.towerDamageShare(closestRoom, far, closestRoom._friends);
assert(nearShare === 1, 'the predicted target keeps the full dump, got ' + nearShare);
assert(farShare < 1 && farShare >= 0.15, 'the other creep is discounted, got ' + farShare);

// Player prior: a room we have not sampled yet uses the same owner.
const priorRoom = attackRoom('W9N9');
const priorNear = creep('prior-near', 11, 10, priorRoom.name, {my: true});
const priorFar = creep('prior-far', 30, 10, priorRoom.name, {my: true});
priorRoom._friends = [priorNear, priorFar];
const prior = intel.predictTowerFocus(priorRoom, priorRoom._friends);
assert(prior && prior.mode === 'closest' && prior.target.id === priorNear.id,
    'a new room of the same player starts from the player habit');

// Memory survives a heap clear.
global.Game.time = 200;
intel.observeAttackRoom(closestRoom, closestRoom._friends);
assert(global.Memory._twr && global.Memory._twr.p && global.Memory._twr.p.Enemy, 'habits flush to Memory._twr');
assert(global.Memory._twr.r && global.Memory._twr.r[closestRoom.name], 'the attack room is stored');
intel.clearAttackIntel({keepMemory: true});
const restored = intel.predictTowerFocus(closestRoom, closestRoom._friends);
assert(restored && restored.target && restored.target.id === near.id, 'a reset keeps the learned target');

// Standing still also looks like last-target. Closest still follows a move.
intel.clearAttackIntel();
global.Memory = {};
const bothRoom = attackRoom('W1N8');
const bothNear = creep('both-near', 12, 10, bothRoom.name, {my: true});
const bothFar = creep('both-far', 24, 10, bothRoom.name, {my: true});
bothRoom._friends = [bothNear, bothFar];
train(bothRoom, 28, 'closest');
const bothStill = intel.predictTowerFocus(bothRoom, bothRoom._friends);
assert(bothStill && bothStill.mode === 'closest' && bothStill.target.id === bothNear.id,
    'a still squad is pre-healed as closest, not frozen on the first target');
bothNear.pos.x = 24;
bothFar.pos.x = 12;
const bothMoved = intel.predictTowerFocus(bothRoom, bothRoom._friends);
assert(bothMoved && bothMoved.mode === 'closest' && bothMoved.target.id === bothFar.id,
    'after a move, pre-heal follows the new closest creep');

// --- last target, even when a different creep is closer ---
intel.clearAttackIntel();
global.Memory = {};
const lastRoom = attackRoom('W2N2');
const bait = creep('bait', 12, 10, lastRoom.name, {my: true});
const stuck = creep('stuck', 24, 10, lastRoom.name, {my: true});
lastRoom._friends = [bait, stuck];
train(lastRoom, 28, stuck);
const lastHabit = intel.habitSnapshot(lastRoom.name);
assert(lastHabit && lastHabit.last >= 0.75, 'last-target habit is learned, got ' + (lastHabit && lastHabit.last));
assert(lastHabit.closest < 0.5, 'shooting the far creep is not closest');
const lastFocus = intel.predictTowerFocus(lastRoom, lastRoom._friends);
assert(lastFocus && lastFocus.mode === 'last' && lastFocus.target.id === stuck.id, 'pre-heal sticks to the last target');
assert(intel.towerDamageShare(lastRoom, bait, lastRoom._friends) < 1, 'the closer creep is not the expected target');

// --- healers, once the previous target is gone ---
intel.clearAttackIntel();
const healRoom = attackRoom('W3N3');
const brawler = creep('brawler', 12, 10, healRoom.name, {my: true});
const healer = creep('healer', 24, 10, healRoom.name, {my: true, heal: 6});
healRoom._friends = [brawler, healer];
train(healRoom, 28, healer);
const healerHabit = intel.habitSnapshot(healRoom.name);
assert(healerHabit && healerHabit.healers >= 0.75, 'healer preference is learned, got ' + (healerHabit && healerHabit.healers));
const replacement = creep('healer-2', 26, 10, healRoom.name, {my: true, heal: 4});
const healerFocus = intel.predictTowerFocus(healRoom, [brawler, replacement]);
assert(healerFocus && healerFocus.mode === 'healers' && healerFocus.target.id === replacement.id,
    'with the old target gone, pre-heal picks the healer, got ' + (healerFocus && healerFocus.mode));

// --- hold fire while a damaged defender could be healed ---
intel.clearAttackIntel();
const holdRoom = attackRoom('W4N4');
const holdFriend = creep('hold-friend', 14, 10, holdRoom.name, {my: true});
holdRoom._friends = [holdFriend];
holdRoom.hostileCreeps = [{id: 'hurt', hits: 100, hitsMax: 500, pos: {x: 25, y: 25, roomName: holdRoom.name}, body: []}];
holdRoom._events = [];
train(holdRoom, 24, 'quiet');
const holdHabit = intel.habitSnapshot(holdRoom.name);
assert(holdHabit && holdHabit.hold <= 0.25, 'holding fire while a defender is hurt is learned, got ' + (holdHabit && holdHabit.hold));
const holdFocus = intel.predictTowerFocus(holdRoom, holdRoom._friends);
assert(holdFocus && holdFocus.mode === 'hold' && !holdFocus.target, 'hold fire has no pre-heal target');
const holdShare = intel.towerDamageShare(holdRoom, holdFriend, holdRoom._friends);
assert(holdShare === 0.5, 'expected damage is halved while they hold fire, got ' + holdShare);
holdRoom.hostileCreeps[0].hits = 500;
assert(intel.predictTowerTarget(holdRoom, holdRoom._friends) == null, 'no damaged defender means the hold-fire guess stays quiet');

// They still shoot while a defender is hurt: that is not hold-fire.
intel.clearAttackIntel();
const shootRoom = attackRoom('W5N5');
const shootFriend = creep('shoot-friend', 12, 10, shootRoom.name, {my: true});
const shootOther = creep('shoot-other', 20, 10, shootRoom.name, {my: true});
shootRoom._friends = [shootFriend, shootOther];
shootRoom.hostileCreeps = [{id: 'hurt-2', hits: 50, hitsMax: 400, pos: {x: 30, y: 30, roomName: shootRoom.name}, body: []}];
train(shootRoom, 28, 'closest');
const shootFocus = intel.predictTowerFocus(shootRoom, shootRoom._friends);
assert(shootFocus && shootFocus.mode !== 'hold', 'shooting through a hurt defender is not hold-fire');
assert(intel.towerDamageShare(shootRoom, shootFriend, shootRoom._friends) === 1, 'the creep they shoot keeps full damage');

// Unknown room stays worst-case.
const unknown = attackRoom('W6N6');
const unknownCreep = creep('unknown', 12, 10, unknown.name, {my: true});
assert(intel.towerDamageShare(unknown, unknownCreep, [unknownCreep]) === 1, 'no samples means the full dump');
assert(intel.predictTowerTarget(unknown, [unknownCreep]) == null, 'no samples means no pre-heal target');

// --- event log budget ---
intel.clearAttackIntel();
const budgetA = attackRoom('W7N1');
const budgetBName = (function () {
    const slot = intel.attackSampleSlot(budgetA.name);
    for (let n = 1; n < 40; n++) {
        const name = 'W8N' + n;
        if (intel.attackSampleSlot(name) === slot) return name;
    }
    return null;
})();
assert(budgetBName, 'found a second room in the same sample slot');
const budgetB = attackRoom(budgetBName);
budgetA._friends = [creep('ba', 12, 10, budgetA.name, {my: true})];
budgetB._friends = [creep('bb', 12, 10, budgetB.name, {my: true})];
function nextDue(name, from) {
    const slot = intel.attackSampleSlot(name);
    let tick = from + 1;
    while (((tick + slot) % 4) !== 0) tick++;
    return tick;
}
global.Game.time = nextDue(budgetA.name, global.Game.time) - 1;
intel.observeAttackRoom(budgetA, budgetA._friends);
intel.observeAttackRoom(budgetB, budgetB._friends);
const logsBefore = intel.intelStats().eventLogs;
global.Game.time++;
intel.observeAttackRoom(budgetA, budgetA._friends);
intel.observeAttackRoom(budgetB, budgetB._friends);
assert(intel.intelStats().eventLogs === logsBefore + 1, 'one event log per tick across attack rooms, got ' + (intel.intelStats().eventLogs - logsBefore));
global.Game.time++;
intel.observeAttackRoom(budgetA, budgetA._friends);
intel.observeAttackRoom(budgetB, budgetB._friends);
assert(intel.intelStats().eventLogs === logsBefore + 2, 'the room that missed the slot is sampled next tick');

const starvedBefore = intel.intelStats().eventLogs;
global.Game.cpu.getUsed = function () { return 292; };
global.Game.time = nextDue(budgetA.name, global.Game.time) - 1;
intel.observeAttackRoom(budgetA, budgetA._friends);
global.Game.time++;
intel.observeAttackRoom(budgetA, budgetA._friends);
assert(intel.intelStats().eventLogs === starvedBefore, 'a tick already at the CPU limit does not read the event log');
global.Game.cpu.getUsed = function () { return 0; };
global.Game.time++;
intel.observeAttackRoom(budgetA, budgetA._friends);
assert(intel.intelStats().eventLogs === starvedBefore + 1, 'the skipped sample runs once the tick has CPU');

const owned = attackRoom('W0N0');
owned.controller = {my: true, owner: {username: 'me'}};
owned._friends = [creep('own', 12, 10, owned.name, {my: true})];
const ownedBefore = intel.intelStats().eventLogs;
train(owned, 8, 'closest');
assert(intel.intelStats().eventLogs === ownedBefore, 'an owned room is not profiled');

// --- defender heatmap folded into the breach matrix ---
intel.clearAttackIntel();
formation.clearAttackOverlayCache();
const breachRoom = attackRoom('W6N1');
function barrier(type, x, y, hits) {
    return {structureType: type, hits: hits, pos: {x: x, y: y, roomName: breachRoom.name}, owner: {username: 'Enemy'}};
}
const camp = barrier('rampart', 20, 20, 5000);
const closeWall = barrier('constructedWall', 20, 21, 5000);
const edgeWall = barrier('constructedWall', 20, 23, 5000);
const farWall = barrier('constructedWall', 20, 28, 5000);
breachRoom.structures = [camp, closeWall, edgeWall, farWall];
breachRoom.towers = [];
const defender = creep('guard', 20, 20, breachRoom.name, {ranged: 20, boost: 'XKHO2'});
breachRoom.hostileCreeps = [defender];
train(breachRoom, 6, null);
assert(intel.guardHeatAt(breachRoom.name, 20, 20) >= 15, 'a rampart camp builds heat, got ' + intel.guardHeatAt(breachRoom.name, 20, 20));
assert(intel.guardHeatAt(breachRoom.name, 20, 28) === 0, 'an empty tile stays cold');
formation.clearAttackOverlayCache();
const heated = paintBreach(breachRoom);
const buildsAfterHeat = formation.attackOverlayStats().breachBuilds;
assert(heated.get(20, 20) > heated.get(20, 28), 'the camped rampart costs more than the far wall');
assert(heated.get(20, 21) > heated.get(20, 28), 'a tile at range 1 of the defender costs more');
assert(heated.get(20, 23) > heated.get(20, 28), 'a ranged defender covers a breach three tiles away');
assert(heated.get(20, 28) === 5, '5000 hits at 1000 dps stays 5 outside their range, got ' + heated.get(20, 28));
assert(heated.get(30, 30) === 1, 'open ground does not pick up defender cost');
train(breachRoom, 40, null);
const hotter = paintBreach(breachRoom);
assert(formation.attackOverlayStats().breachBuilds === buildsAfterHeat, 'defender heat does not rebuild the hit grid');
assert(hotter.get(20, 20) > heated.get(20, 20), 'a longer camp raises the breach cost another band');

// Attack-only defender does not tax a breach two tiles away.
intel.clearAttackIntel();
formation.clearAttackOverlayCache();
const meleeRoom = attackRoom('W6N2');
meleeRoom.towers = [];
const meleeRamp = barrier('rampart', 20, 20, 5000);
meleeRamp.pos.roomName = meleeRoom.name;
const meleeNear = barrier('constructedWall', 20, 21, 5000);
meleeNear.pos.roomName = meleeRoom.name;
const meleeFar = barrier('constructedWall', 20, 22, 5000);
meleeFar.pos.roomName = meleeRoom.name;
meleeRoom.structures = [meleeRamp, meleeNear, meleeFar];
meleeRoom.hostileCreeps = [creep('melee', 20, 20, meleeRoom.name, {attack: 15, boost: 'XUH2O'})];
train(meleeRoom, 6, null);
formation.clearAttackOverlayCache();
const meleePaint = paintBreach(meleeRoom);
assert(meleePaint.get(20, 20) > meleePaint.get(20, 22), 'melee cover includes the rampart they stand on');
assert(meleePaint.get(20, 21) > meleePaint.get(20, 22), 'melee cover includes the next tile');
assert(meleePaint.get(20, 22) === 5, 'melee cover stops at one tile, got ' + meleePaint.get(20, 22));

// A defender off the rampart does not move the breach.
intel.clearAttackIntel();
formation.clearAttackOverlayCache();
const roadRoom = attackRoom('W6N3');
roadRoom.towers = [];
const bare = barrier('rampart', 30, 31, 5000);
bare.pos.roomName = roadRoom.name;
const other = barrier('constructedWall', 30, 40, 5000);
other.pos.roomName = roadRoom.name;
roadRoom.structures = [bare, other];
roadRoom.hostileCreeps = [creep('roamer', 30, 30, roadRoom.name, {ranged: 20, boost: 'XKHO2'})];
train(roadRoom, 8, null);
assert(intel.guardHeatAt(roadRoom.name, 30, 30) === 0, 'off-rampart defenders are not recorded');
formation.clearAttackOverlayCache();
const roadPaint = paintBreach(roadRoom);
assert(roadPaint.get(30, 31) === roadPaint.get(30, 40), 'a passerby does not change which wall is cheaper');

// Heat fades, and the quiet wall is no longer taxed.
intel.clearAttackIntel();
formation.clearAttackOverlayCache();
breachRoom.hostileCreeps = [];
let faded = false;
for (let i = 0; i < 1200 && !faded; i++) {
    global.Game.time++;
    intel.observeAttackRoom(breachRoom, []);
    faded = intel.guardHeatAt(breachRoom.name, 20, 20) < 15;
}
assert(faded, 'rampart heat decays after the defender leaves');
formation.clearAttackOverlayCache();
const cooled = paintBreach(breachRoom);
assert(cooled.get(20, 20) === cooled.get(20, 28), 'a cold camp is no more expensive than the far wall');

// Quad anchor that stands on the camp pays it; a far anchor does not.
breachRoom.hostileCreeps = [defender];
train(breachRoom, 8, null);
formation.clearAttackOverlayCache();
const quadMatrix = blankMatrix();
blockStructures(quadMatrix, breachRoom);
formation.applyAttackOverlays(quadMatrix, breachRoom.name, 0, 4, {
    body: [{type: 'work', hits: 100}],
    memory: {},
    pos: {x: 20, y: 20, roomName: breachRoom.name}
}, {breach: true});
assert(quadMatrix.get(20, 20) > quadMatrix.get(40, 40), 'a quad anchor on the camp costs more than an open one');

if (failed) {
    console.error(failed + ' failed');
    process.exit(1);
}
console.log('tower habits harness ok');
