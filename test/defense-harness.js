/*
 * Local checks for tower target math. Does not need the Screeps VM.
 * Run: node test/defense-harness.js
 */

'use strict';

const fs = require('fs');
const path = require('path');
const vm = require('vm');

const ROOT = path.resolve(__dirname, '..');
const FILE = path.join(ROOT, 'default/modules/module.towerController.js');

global.Game = {time: 1000, getObjectById() { return null; }};
global.ATTACK = 'attack';
global.RANGED_ATTACK = 'ranged_attack';
global.WORK = 'work';
global.HEAL = 'heal';
global.CLAIM = 'claim';
global.TOUGH = 'tough';
global.MOVE = 'move';
global.HEAL_POWER = 12;
global.RANGED_HEAL_POWER = 4;
global.ATTACK_POWER = 30;
global.RANGED_ATTACK_POWER = 10;
global.TOWER_ENERGY_COST = 10;
global.RESOURCE_ENERGY = 'energy';
global.TOWER_POWER_ATTACK = 600;
global.TOWER_POWER_HEAL = 100;
global.TOWER_TEST_POWER = 100;
global.TOWER_POWER_FROM_RANGE = function () {
    return global.TOWER_TEST_POWER;
};
global.CREEP_LIFE_TIME = 1500;
global.RAMPART_TOWER_SAVE_HITS = 1000;
global.STRUCTURE_SPAWN = 'spawn';
global.STRUCTURE_TOWER = 'tower';
global.STRUCTURE_STORAGE = 'storage';
global.STRUCTURE_TERMINAL = 'terminal';
global.STRUCTURE_LAB = 'lab';
global.STRUCTURE_NUKER = 'nuker';
global.STRUCTURE_FACTORY = 'factory';
global.STRUCTURE_POWER_SPAWN = 'powerSpawn';
global.BOOSTS = {
    tough: {XGHO2: {damage: 0.3}},
    heal: {XLHO2: {heal: 4}}
};

function localRequire(name) {
    if (name === 'spawnFlow') {
        return {ENERGY_ACCRUAL_FLOOR: 1, markTowersEngaged() {}};
    }
    if (name === 'module.threatDecay') {
        return require(path.join(ROOT, 'default/modules/module.threatDecay.js'));
    }
    throw new Error('unexpected require ' + name);
}

const loaded = {exports: {}};
const src = fs.readFileSync(FILE, 'utf8');
vm.runInThisContext(
    '(function (exports, require, module, __filename, __dirname) {\n' + src + '\n})',
    {filename: FILE}
)(loaded.exports, localRequire, loaded, FILE, path.dirname(FILE));

const tower = loaded.exports;
let failed = 0;

function assert(cond, msg) {
    if (!cond) {
        failed++;
        console.error('FAIL ' + msg);
    }
}

const toughBody = [
    {type: 'tough', hits: 100, boost: 'XGHO2'},
    {type: 'move', hits: 100}
];
assert(tower.damageAfterArmor(toughBody, 600) === 367, 'one XGHO2 tough soaks only its own hits');
assert(tower.damageAfterArmor(toughBody, 2000) === 1767, 'armor does not scale the whole hit by 0.3');
assert(tower.damageAfterArmor([{type: 'move', hits: 100}], 600) === 600, 'unboosted body takes full damage');

assert(tower.shotMode({
    kill: false, blacklisted: false, contact: false, structureThreat: false,
    cover: false, invader: true, net: -400
}) === null, 'out-healed invader off the seal is not shot');
assert(tower.shotMode({
    kill: false, blacklisted: false, contact: true, structureThreat: true,
    cover: false, invader: true, net: -400
}) === 'defend', 'contact still draws fire when out-healed');
assert(tower.shotMode({
    kill: true, blacklisted: false, contact: false, structureThreat: false,
    cover: false, invader: false, net: 50
}) === 'kill', 'lethal volley is a kill');
assert(tower.shotMode({
    kill: false, blacklisted: true, contact: false, structureThreat: true,
    cover: true, invader: true, net: 10
}) === null, 'blacklist stops a non-contact shot');
assert(tower.shotMode({
    kill: false, blacklisted: true, contact: true, structureThreat: true,
    cover: false, invader: false, net: -10
}) === 'defend', 'blacklist does not ignore a creep on the rampart');
assert(tower.shotMode({
    kill: false, blacklisted: false, contact: false, structureThreat: false,
    cover: true, invader: false, net: -10
}) === 'defend', 'a friendly already in the fight still gets tower support');
assert(tower.shotMode({
    kill: false, blacklisted: false, contact: false, structureThreat: false,
    cover: false, invader: false, net: 500
}) === 'defend', 'a player the volley is damaging is shot');
assert(tower.shotMode({
    kill: false, blacklisted: false, contact: false, structureThreat: false,
    cover: false, invader: false, net: -10
}) === null, 'an out-healed player off the seal is not a drain target');

const profileCreep = {
    body: [
        {type: 'heal', hits: 100, boost: 'XLHO2'},
        {type: 'heal', hits: 0, boost: 'XLHO2'},
        {type: 'attack', hits: 100}
    ]
};
const profile = tower.combatProfile(profileCreep);
assert(profile.heal === 1 && profile.attack === 1 && profile.healMelee === 48, 'profile counts living parts once');
assert(tower.combatProfile(profileCreep) === profile, 'profile is cached on the creep for the tick');

function makeTower() {
    return {
        isActive() { return true; },
        store: {energy: 800},
        effects: null,
        attacks: 0,
        heals: 0,
        pos: {getRangeTo() { return 10; }},
        attack() { this.attacks++; },
        heal() { this.heals++; },
        repair() {}
    };
}

function makeRoom(name, extra) {
    return Object.assign({
        name,
        towers: [],
        hostileCreeps: [],
        friendlyCreeps: [],
        myCreeps: [],
        ramparts: [],
        spawns: [],
        labs: [],
        containers: [],
        roads: [],
        energyInfo: {trend: 0, spareIncome: 0},
        energyState: 0,
        controller: {my: true, safeMode: 0},
        memory: {},
        barriers: []
    }, extra);
}

global.Game.time = 2000;
global.TOWER_TEST_POWER = 50;
const idleTower = makeTower();
let rampartReads = 0;
const idleRoom = makeRoom('E1N1', {
    towers: [idleTower],
    get ramparts() {
        rampartReads++;
        return [];
    }
});
tower.towerController(idleRoom);
assert(rampartReads === 1, 'first peace tick scans ramparts');
global.Game.time = 2005;
tower.towerController(idleRoom);
assert(rampartReads === 1, 'idle peace tick does not scan ramparts');

global.Game.time = 2150;
global.INTEL = {E7N7: {_tp: 4, _tt: 2100}};
const hotTower = makeTower();
hotTower.repair = function () { this.repairs = (this.repairs || 0) + 1; };
const hotRoom = makeRoom('E7N7', {towers: [hotTower]});
let hotReads = 0;
Object.defineProperty(hotRoom, 'ramparts', {
    get() {
        hotReads++;
        return [{id: 'r', hits: 10, hitsMax: 10000}];
    }
});
tower.towerController(hotRoom);
assert(hotReads === 0, 'a decaying threat does not start the peace rampart scan');
assert(!hotTower.repairs, 'towers do not repair while the threat line is still up');
global.Game.time = 2300;
tower.towerController(hotRoom);
assert(hotReads === 1, 'the peace scan returns once the 200-tick line reaches 0');
delete global.INTEL;

global.Game.time = 3000;
global.TOWER_TEST_POWER = 50;
const drainTower = makeTower();
const drainer = {
    id: 'drain',
    hits: 4000,
    hitsMax: 4000,
    owner: {username: 'Invader'},
    pos: {x: 2, y: 2, getRangeTo() { return 20; }},
    body: [
        {type: 'heal', hits: 100},
        {type: 'heal', hits: 100},
        {type: 'heal', hits: 100},
        {type: 'heal', hits: 100},
        {type: 'heal', hits: 100},
        {type: 'heal', hits: 100},
        {type: 'heal', hits: 100},
        {type: 'heal', hits: 100},
        {type: 'heal', hits: 100},
        {type: 'heal', hits: 100}
    ]
};
tower.towerController(makeRoom('E2N2', {towers: [drainTower], hostileCreeps: [drainer]}));
assert(drainTower.attacks === 0, 'ten unboosted heals out-heal a 50-damage tower');

global.Game.time = 4000;
global.TOWER_TEST_POWER = 600;
const killTower = makeTower();
const healParts = [];
for (let i = 0; i < 21; i++) healParts.push({type: 'heal', hits: 100});
const armored = {
    id: 'armored',
    hits: 200,
    hitsMax: 200,
    owner: {username: 'Invader'},
    pos: {x: 2, y: 2, getRangeTo() { return 20; }},
    body: toughBody.map((part) => Object.assign({}, part)).concat(healParts)
};
const applied = tower.damageAfterArmor(armored.body, 600);
const flat = Math.round(600 * 0.3);
const incomingHeal = 21 * 12;
assert(applied > incomingHeal && applied < armored.hits + incomingHeal, 'waterfall beats the heal but does not quite finish');
assert(flat < incomingHeal, 'a flat 0.3 multiplier still loses to the heal');
tower.towerController(makeRoom('E3N3', {
    towers: [killTower],
    hostileCreeps: [armored],
    energyState: 2
}));
assert(killTower.attacks === 1, 'tower fires when real armor still loses hit points');

global.Game.time = 5000;
global.TOWER_TEST_POWER = 100;
const healA = makeTower();
const healB = makeTower();
const hurt = {
    id: 'hurt',
    hits: 50,
    hitsMax: 100,
    pos: {getRangeTo() { return 2; }}
};
tower.towerController(makeRoom('E4N4', {
    towers: [healA, healB],
    friendlyCreeps: [hurt]
}));
assert(healA.heals + healB.heals === 1, 'one tower covers a 50 hit deficit');

function gridPos(x, y) {
    return {
        x, y,
        getRangeTo(other) {
            const p = other && other.pos ? other.pos : other;
            return Math.max(Math.abs(x - p.x), Math.abs(y - p.y));
        }
    };
}

global.ROOM_HEAP = {};
global.roomHeap = function (roomName) {
    return global.ROOM_HEAP[roomName] || (global.ROOM_HEAP[roomName] = {});
};

function edgeCreep(id, x, hits, heals) {
    const body = [{type: 'attack', hits: 100}];
    for (let i = 0; i < heals; i++) body.push({type: 'heal', hits: 100});
    return {
        id,
        hits,
        hitsMax: hits,
        owner: {username: 'Invader'},
        pos: gridPos(x, 25),
        body
    };
}

const edgeTower = makeTower();
const edgeCreep1 = edgeCreep('dancer', 1, 4000, 1);
const edgeRoom = makeRoom('E5N5', {towers: [edgeTower], hostileCreeps: [edgeCreep1]});
function edgeVisit(time) {
    global.Game.time = time;
    edgeTower.attacks = 0;
    // Hits have to fall or four flat visits blacklist the creep.
    edgeCreep1.hits -= 1;
    tower.towerController(edgeRoom);
    return edgeTower.attacks;
}

global.TOWER_TEST_POWER = 200;
assert(edgeVisit(8001) === 1, 'first edge entry is still shot');
assert(edgeVisit(8002) === 1, 'a creep that stays on the border is not a dancer');
assert(edgeVisit(8003) === 1, 'second consecutive edge tick is still not a dancer');
assert(!tower.isEdgeDancing(edgeRoom, 'dancer'), 'no gap means no edge dancer');

assert(edgeVisit(8011) === 1, 'second entry after a gap is not yet a dancer');
assert(edgeVisit(8013) === 0, 'third edge entry is not shot');
assert(tower.isEdgeDancing(edgeRoom, 'dancer'), 'three edge entries mark a dancer');
assert(edgeRoom.memory._ed === 'dancer', 'dancer history stores the id only');

edgeCreep1.pos = gridPos(0, 25);
edgeCreep1.hits = 50;
global.TOWER_TEST_POWER = 600;
assert(edgeVisit(8015) === 0, 'an exit-tile dancer is not shot when they can leave first');

edgeRoom.barriers = [{id: 'ramp', pos: gridPos(0, 25)}];
assert(edgeVisit(8017) === 1, 'a dancer on a rampart is still shot');

edgeRoom.barriers = [];
edgeCreep1.pos = gridPos(10, 25);
edgeCreep1.hits = 4000;
global.TOWER_TEST_POWER = 200;
assert(edgeVisit(8019) === 1, 'a dancer who comes inside is shot');

edgeCreep1.pos = gridPos(1, 25);
edgeCreep1.hits = 100;
global.TOWER_TEST_POWER = 600;
assert(edgeVisit(8021) === 1, 'edge dancer is shot when the volley kills before they leave');

edgeCreep1.hits = 4000;
global.TOWER_TEST_POWER = 200;
assert(edgeVisit(8060) === 1, 'expired history shoots the border creep again');
assert(!tower.isEdgeDancing(edgeRoom, 'dancer'), 'entries older than the window are dropped');
assert(!edgeRoom.memory._ed, 'expired dancer memory is removed');

assert(edgeVisit(8090) === 1, 'relearn visit one');
assert(edgeVisit(8092) === 1, 'relearn visit two');
assert(edgeVisit(8094) === 0, 'relearn visit three skips the shot');
delete global.ROOM_HEAP[edgeRoom.name];
assert(edgeVisit(8096) === 0, 'compact memory keeps the dancer across a heap reset');

const insideCreep = edgeCreep('walker', 10, 4000, 1);
const insideTower = makeTower();
const insideRoom = makeRoom('E5N6', {towers: [insideTower], hostileCreeps: [insideCreep]});
global.TOWER_TEST_POWER = 200;
for (const time of [8101, 8103, 8105]) {
    global.Game.time = time;
    insideTower.attacks = 0;
    tower.towerController(insideRoom);
    assert(insideTower.attacks === 1, 'inside re-entry is still shot at ' + time);
}
assert(!tower.isEdgeDancing(insideRoom, 'walker'), 're-entry off the edge is not an edge dancer');

global.Game.time = 8200;
global.TOWER_TEST_POWER = 50;
const bareA = makeTower();
const bareB = makeTower();
const tank = {
    id: 'tank',
    hits: 70,
    hitsMax: 70,
    owner: {username: 'Someone'},
    pos: gridPos(20, 20),
    body: [{type: 'move', hits: 100}]
};
tower.towerController(makeRoom('E6N6', {towers: [bareA, bareB], hostileCreeps: [tank]}));
assert(bareA.attacks + bareB.attacks === 2, 'both towers fire when the volley just barely kills');

global.Game.time = 8201;
const helpA = makeTower();
const helpB = makeTower();
const pal = {
    id: 'pal',
    hits: 100,
    hitsMax: 100,
    pos: gridPos(20, 21),
    body: [{type: 'attack', hits: 100}]
};
tower.towerController(makeRoom('E6N7', {
    towers: [helpA, helpB],
    hostileCreeps: [tank],
    friendlyCreeps: [pal]
}));
assert(helpA.attacks + helpB.attacks === 1, 'friendly melee is counted so the second tower holds its shot');

const falloff = global.TOWER_POWER_FROM_RANGE;
global.TOWER_POWER_FROM_RANGE = function (dist, power) {
    if (dist <= 5) return power;
    if (dist >= 20) return power * 0.25;
    return Math.round(power * (1 - (dist - 5) * (0.75 / 15)));
};
const volleyTower = makeTower();
volleyTower.pos = gridPos(10, 10);
const dryTower = makeTower();
dryTower.pos = gridPos(10, 10);
dryTower.store = {energy: 0};
const closeThreat = {pos: gridPos(10, 15)};
const farThreat = {pos: gridPos(10, 40)};
assert(tower.towerVolleyPower([volleyTower], [closeThreat]) === 600, 'optimal range counts as 600');
assert(tower.towerVolleyPower([volleyTower], [farThreat]) === 150, 'falloff range counts as 150');
assert(tower.towerVolleyPower([volleyTower, dryTower], [closeThreat]) === 600, 'a dry tower adds nothing');
assert(tower.towerVolleyPower([volleyTower], [farThreat, closeThreat]) === 600, 'each tower counts its best threat');
global.TOWER_POWER_FROM_RANGE = falloff;

global.Memory = {};
const randomSaved = Math.random;
Math.random = function () { return 0.5; };

function focusHostile(id, x, y, hits, parts, user) {
    const body = [];
    for (let i = 0; i < parts.length; i++) body.push({type: parts[i], hits: 100});
    return {
        id,
        hits,
        hitsMax: hits < 1000 ? 1000 : hits,
        owner: {username: user || 'Raider'},
        pos: gridPos(x, y),
        body
    };
}

const focusRoom = makeRoom('E7N7', {
    towers: [makeTower()],
    barriers: [{id: 'seal', pos: gridPos(22, 20)}],
    memory: {}
});
const focusTank = focusHostile('tank', 22, 20, 1000, ['attack'], 'Raider');
focusTank.hitsMax = 2000;
const healer = focusHostile('healer', 20, 20, 5000, ['heal'], 'Raider');
const friend = focusHostile('friend', 17, 20, 1000, ['attack'], 'me');
global.TOWER_TEST_POWER = 200;
global.Game.time = 9000;
let before = tower.findBestTarget(focusRoom, focusRoom.towers, [focusTank, healer], {}, [friend]);
assert(before && before.target.id === 'tank', 'before learning, the creep on the rampart is focused');
assert(before.mode === 'defend', 'that focus is not a kill');

const healerRoom = makeRoom('E7N8', {memory: {}, hostileCreeps: [focusTank, healer]});
function healOther(time) {
    global.Game.time = time;
    healer.hits = healer.hitsMax;
    healerRoom.getEventLog = function () {
        return [{event: 6, objectId: 'healer', data: {targetId: 'tank', amount: 12, healType: 1}}];
    };
    tower.noteHealerFocus(healerRoom, [focusTank, healer]);
}
healOther(9010);
healOther(9011);
healOther(9012);
healOther(9013);
assert(tower.healsOthersFirst('Raider'), 'four other-heals mark the player as healer-first');
global.Game.time = 9020;
const after = tower.findBestTarget(focusRoom, focusRoom.towers, [focusTank, healer], {}, [friend]);
assert(after && after.target.id === 'healer', 'a learned healer-first player is focused');

focusTank.hits = 40;
focusTank.hitsMax = 1000;
global.TOWER_TEST_POWER = 600;
global.Game.time = 9030;
Math.random = function () { return 0; };
const killPick = tower.findBestTarget(focusRoom, focusRoom.towers, [focusTank, healer], {}, [friend]);
assert(killPick && killPick.mode === 'kill' && killPick.target.id === 'tank', 'a kill shot is not given to the healer');
for (let n = 0; n < 20; n++) {
    Math.random = function () { return n / 20; };
    global.Game.time = 9040 + n;
    const again = tower.findBestTarget(focusRoom, focusRoom.towers, [focusTank, healer], {}, [friend]);
    assert(again && again.mode === 'kill' && again.target.id === 'tank', 'noise never hides the kill at sample ' + n);
}
Math.random = function () { return 0.5; };

focusTank.hits = 1000;
focusTank.hitsMax = 2000;
global.TOWER_TEST_POWER = 200;
const stickyA = focusHostile('stickyA', 22, 20, 1500, ['attack'], 'Raider');
stickyA.hitsMax = 2000;
const stickyB = focusHostile('stickyB', 24, 20, 1400, ['attack'], 'Raider');
stickyB.hitsMax = 2000;
const stickyRoom = makeRoom('E7N9', {
    towers: [makeTower()],
    barriers: [{id: 'seal2', pos: gridPos(22, 20)}, {id: 'seal3', pos: gridPos(24, 20)}],
    memory: {}
});
global.Game.time = 9100;
const firstSticky = tower.findBestTarget(stickyRoom, stickyRoom.towers, [stickyA, stickyB], {}, [friend]);
assert(firstSticky && firstSticky.target, 'two rampart creeps still produce a target');
const stuckId = firstSticky.target.id;
const stuck = stuckId === 'stickyA' ? stickyA : stickyB;
stuck.hits -= 40;
global.Game.time = 9101;
const held = tower.findBestTarget(stickyRoom, stickyRoom.towers, [stickyA, stickyB], {}, [friend]);
assert(held && held.target.id === stuckId, 'a target that is losing hits stays selected');
global.INTEL = {E7N9: {_tp: 4, _tt: 9100}};
stuck.hits -= 10;
global.Game.time = 9120;
const stillSticky = tower.findBestTarget(stickyRoom, stickyRoom.towers, [stickyA, stickyB], {}, [friend]);
assert(stillSticky && stillSticky.target.id === stuckId, 'decayed threat keeps a falling target sticky after the short window');
delete global.INTEL;

const baitA = makeTower();
const baitB = makeTower();
const baitDry = makeTower();
baitDry.store = {energy: 650};
baitA.attack = function (target) { this.attacks++; this.last = target; };
baitB.attack = function (target) { this.attacks++; this.last = target; };
baitDry.attack = function (target) { this.attacks++; this.last = target; };
const baitOne = focusHostile('bait1', 20, 20, 4000, ['attack'], 'Invader');
const baitTwo = focusHostile('bait2', 28, 20, 4000, ['attack'], 'Invader');
const baitRoom = makeRoom('E8N1', {
    towers: [baitA, baitB, baitDry],
    hostileCreeps: [baitOne, baitTwo],
    memory: {}
});
global.TOWER_TEST_POWER = 100;
global.Game.time = 9200;
tower.towerController(baitRoom);
assert(baitA.attacks === 1 && baitB.attacks === 1, 'the opening volley is a focus, not a bait');
assert(baitA.last === baitB.last, 'both full towers open on the same creep');
assert(baitDry.attacks === 1, 'a tower at 650 still fires a normal focus shot');
baitA.attacks = baitB.attacks = baitDry.attacks = 0;
baitA.last = baitB.last = baitDry.last = null;
global.Game.time = 9300;
tower.towerController(baitRoom);
assert(baitA.attacks === 1 && baitB.attacks === 1, 'the bait burst fires the full towers');
assert(baitA.last && baitB.last && baitA.last.id !== baitB.last.id, 'bait towers split across the two creeps');
assert(baitDry.attacks === 0, 'a tower at 650 does not fire the bait volley');

const killLow = focusHostile('low', 20, 20, 30, ['attack'], 'Invader');
const killHigh = focusHostile('high', 30, 20, 4000, ['heal'], 'Invader');
const killRoom = makeRoom('E8N2', {
    towers: [makeTower(), makeTower()],
    hostileCreeps: [killLow, killHigh],
    memory: {}
});
killRoom.towers[0].attack = function (target) { this.attacks++; this.last = target; };
killRoom.towers[1].attack = function (target) { this.attacks++; this.last = target; };
killRoom.towers[0].store = {energy: 900};
killRoom.towers[1].store = {energy: 900};
global.TOWER_TEST_POWER = 600;
global.Game.time = 9400;
tower.towerController(killRoom);
const killShots = [killRoom.towers[0].last, killRoom.towers[1].last].filter(Boolean);
assert(killShots.length >= 1, 'the lethal creep is shot');
assert(killShots.every((t) => t.id === 'low'), 'no tower spends the kill tick on the other creep');

Math.random = randomSaved;

const flow = require(path.join(ROOT, 'default/modules/spawning/spawnFlow.js'));

function barrierRoom(overrides) {
    const time = overrides.time;
    global.Game.time = time;
    return {
        name: overrides.name || 'E9N9',
        controller: {my: true, level: overrides.rcl || 8, safeMode: overrides.safeMode || 0},
        level: overrides.rcl || 8,
        barriers: {length: overrides.barriers == null ? 10 : overrides.barriers},
        _spawnEnergyState: overrides.energyState == null ? 2 : overrides.energyState,
        _usableEnergyTick: time,
        _usableEnergyState: overrides.energyState == null ? 2 : overrides.energyState,
        _stockEnergyTick: time,
        _stockEnergy: overrides.stock == null ? 2000000 : overrides.stock,
        _rawEnergyTick: time,
        _rawEnergy: overrides.raw == null ? 380000 : overrides.raw,
        _barrierReserveTick: time,
        _barrierReserve: overrides.reserve == null ? 180000 : overrides.reserve
    };
}

const peaceCap = flow.barrierHitsTarget(barrierRoom({
    time: 9100, safeMode: 0
}), false);
assert(peaceCap === 10000000, 'peace rampart cap is the 10M RCL8 baseline');

const safeCap = flow.barrierHitsTarget(barrierRoom({
    time: 9101, safeMode: 5000
}), false);
assert(safeCap === 11000000, 'safe mode adds the hits half the surplus can buy on the 10M base');

const hungry = flow.barrierHitsTarget(barrierRoom({
    time: 9102, safeMode: 5000, energyState: 1, stock: 100000
}), false);
assert(hungry === flow.RCL8_BARRIER_FLOOR, 'safe mode does not raise ramparts while the room is hungry');

const noSurplus = flow.barrierHitsTarget(barrierRoom({
    time: 9103, safeMode: 5000, raw: 180000
}), false);
assert(noSurplus === 10000000, 'safe mode does not spend the operating reserve');

const rich = flow.barrierHitsTarget(barrierRoom({
    time: 9104, safeMode: 20000, energyState: 3, stock: 2000000,
    raw: 2180000, barriers: 40
}), false);
assert(rich === 52500000, 'a stocked safe-mode room thickens past the peace cap');

const maintain = flow.barrierHitsTarget(barrierRoom({
    time: 9105, safeMode: 20000
}), true);
assert(maintain === 300000000, 'maintenance still stops at hits max');

global.Game.time = 9600;
global.TOWER_TEST_POWER = 50;
const coverHeals = [];
for (let i = 0; i < 10; i++) coverHeals.push('heal');
const coverHostile = focusHostile('kite', 40, 40, 4000, coverHeals, 'Invader');
const meleeFriend = focusHostile('meleeF', 39, 40, 1000, ['attack'], 'me');
const haulers = [];
for (let i = 0; i < 30; i++) {
    haulers.push({
        id: 'haul' + i,
        hits: 100,
        hitsMax: 100,
        pos: gridPos(39, 40),
        body: [{type: 'carry', hits: 100}, {type: 'move', hits: 100}]
    });
}
const coverRoom = makeRoom('E9N1', {
    towers: [makeTower()],
    energyState: 2,
    memory: {}
});
const noCover = tower.findBestTarget(coverRoom, coverRoom.towers, [coverHostile], {}, haulers);
assert(!noCover, 'civilian friendlies do not create cover on an out-healed kite');
const withMelee = tower.findBestTarget(coverRoom, coverRoom.towers, [coverHostile], {}, [meleeFriend]);
assert(withMelee && withMelee.target.id === 'kite', 'a melee in range 3 still draws fire');
const withCrowd = tower.findBestTarget(coverRoom, coverRoom.towers, [coverHostile], {}, haulers.concat([meleeFriend]));
assert(withCrowd && withCrowd.target && withCrowd.target.id === withMelee.target.id,
    'extra haulers do not change the cover target');

global.PWR_OPERATE_TOWER = 'operate_tower';
global.POWER_INFO = {operate_tower: {effect: [10, 20, 30, 40, 50]}};
let effectFinds = 0;
const boostedTower = makeTower();
const effects = [{effect: 'operate_tower', level: 2}];
effects.find = function (fn) {
    effectFinds++;
    for (let i = 0; i < this.length; i++) {
        if (fn(this[i], i, this)) return this[i];
    }
    return undefined;
};
boostedTower.effects = effects;
global.Game.time = 9700;
const boostA = tower.getTowerBoost(boostedTower);
const findsAfterFirst = effectFinds;
const boostB = tower.getTowerBoost(boostedTower);
assert(boostA === 1.2 && boostB === 1.2, 'operate tower level 2 is +20%');
assert(effectFinds === findsAfterFirst, 'tower boost is reused for the rest of the tick');
global.Game.time = 9701;
tower.getTowerBoost(boostedTower);
assert(effectFinds === findsAfterFirst + 1, 'the next tick reads effects again');

global.Game.time = 9800;
const farPos = gridPos(40, 40);
let rangeCalls = 0;
const origRange = farPos.getRangeTo.bind(farPos);
farPos.getRangeTo = function (other) {
    rangeCalls++;
    return origRange(other);
};
const farHostile = {id: 'far', pos: farPos};
const geoRoom = makeRoom('E9N2', {
    storage: {pos: gridPos(25, 25)},
    terminal: {pos: gridPos(26, 25)},
    labs: []
});
for (let i = 0; i < 10; i++) geoRoom.labs.push({pos: gridPos(20 + (i % 5), 22)});
assert(tower.nearAnchors(farHostile, geoRoom, 5) === false, 'a border kite is not on the anchors');
const afterFive = rangeCalls;
assert(tower.nearAnchors(farHostile, geoRoom, 1) === false, 'range 1 is also a miss');
assert(rangeCalls === afterFive, 'a miss at range 5 does not walk labs again for range 1');

if (failed) {
    console.error(failed + ' failed');
    process.exit(1);
}
console.log('defense harness ok');
