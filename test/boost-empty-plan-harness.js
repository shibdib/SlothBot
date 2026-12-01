'use strict';
/**
 * tryToBoost with an empty boost plan (live #271 regression, 2026-12-01).
 * 6d9a48d9 held every creep that reached the empty-plan branch for
 * SOLO_BOOST_WAIT_TICKS (300), including fresh eco creeps with no boost
 * request. bc88ff4a released those on the first call. This harness pins:
 *   - fresh eco creep (no pins, no misc.boosts, no parts): finishes on tick 0
 *   - opportunistic solo creep (misc.boosts or requested parts, no stock):
 *     finishes on tick 0, as bc88ff4a (holding it cost a plan rebuild per tick)
 *   - neededBoosts solo creep: solo wait, then finish
 *   - quad member (misc.waitFor > 1): never held, never finished, waits for wave
 *   - body already done with no claim: still closes on tick 0
 *   - part counts are scanned once per creep per tick
 *
 * Run: node test/boost-empty-plan-harness.js
 */

require('./screeps-resolve');

const path = require('path');
const Module = require('module');

const ROOT = path.resolve(__dirname, '..');
const origRequire = Module.prototype.require;

const STUB_IDS = ['pathTow', 'module.lowPower', 'pathUtils', 'pathTraffic', 'pathFormation',
    'pathMatrix', 'remoteMining', 'spawnFlow', 'bodySiegeBoosts', 'spawnHub', 'idleReuse',
    'termKeep', 'dojoDebug'];

function noopModule() {
    return new Proxy({}, {get: (t, k) => (k in t ? t[k] : () => undefined)});
}

const stubs = {};
STUB_IDS.forEach(id => { stubs[id] = noopModule(); });

Module.prototype.require = function (id) {
    if (Object.prototype.hasOwnProperty.call(stubs, id)) return stubs[id];
    return origRequire.apply(this, arguments);
};

global.OK = 0;
global.MOVE = 'move';
global.CARRY = 'carry';
global.WORK = 'work';
global.ATTACK = 'attack';
global.RANGED_ATTACK = 'ranged_attack';
global.HEAL = 'heal';
global.TOUGH = 'tough';
global.CLAIM = 'claim';
global.CREEP_LIFE_TIME = 1500;
global.LAB_BOOST_MINERAL = 30;
global.LAB_BOOST_ENERGY = 20;
global.RESOURCE_ENERGY = 'energy';
global.STRUCTURE_LAB = 'lab';
global.BOOST_USE = global.BOOST_USE || {
    upgrade: ['XGH2O', 'GH2O', 'GH'], build: ['XLH2O', 'LH2O', 'LH'],
    heal: ['XLHO2', 'LHO2', 'LO'], tough: ['XGHO2', 'GHO2', 'GO'], move: ['XZHO2', 'ZHO2', 'ZO'],
    ranged_attack: ['XKHO2', 'KHO2', 'KO'], dismantle: ['XZH2O', 'ZH2O', 'ZH'],
};
global.Game = {time: 1000, rooms: {}, creeps: {}, getObjectById: () => null, cpu: {getUsed: () => 0}};
global.Memory = {creeps: {}, rooms: {}};
global.MY_ROOMS = ['W1N1'];
global.log = {d() {}, e() {}, w() {}};
global._ = {
    size: o => (o ? (Array.isArray(o) ? o.length : Object.keys(o).length) : 0),
    union: (a, b) => Array.from(new Set([].concat(a || [], b || []))),
    filter: (a, f) => (a || []).filter(f),
    find: (a, f) => (a || []).find(f),
    sum: a => (a || []).reduce((x, y) => x + y, 0),
    uniq: a => Array.from(new Set(a || [])),
    includes: (a, v) => (a || []).includes(v),
    map: (a, f) => (a || []).map(f),
    forEach: (a, f) => (a || []).forEach(f),
};
global.Creep = function Creep() {};
global.RoomPosition = function RoomPosition(x, y, roomName) {
    this.x = x;
    this.y = y;
    this.roomName = roomName;
};

require(path.join(ROOT, 'default/prototypes/prototype.creep.js'));
const P = global.Creep.prototype;

let failed = 0;
function assert(cond, msg) {
    if (!cond) {
        failed++;
        console.error('FAIL ' + msg);
    }
}

function part(type, boost) {
    const p = {type: type, hits: 100};
    if (boost) p.boost = boost;
    return p;
}

function makeRoom() {
    const lab = {id: 'lab1', structureType: 'lab', isActive: () => true, mineralType: null,
        store: {}, memory: {}, pos: {x: 20, y: 20, roomName: 'W1N1'}};
    const room = {name: 'W1N1', labs: [lab], memory: {}, controller: {my: true, level: 8},
        storage: {store: {}}, terminal: {store: {}}, find: () => [], lookForAt: () => []};
    lab.room = room;
    return room;
}

let seq = 0;
function makeCreep(memory, body) {
    const c = Object.create(P);
    c.name = 'c' + (++seq);
    c.ticksToLive = 1499;
    c.memory = memory;
    c.body = body;
    c.room = makeRoom();
    c.pos = new RoomPosition(25, 25, 'W1N1');
    c.recycleCreep = function () { this._recycled = true; };
    return c;
}

// Run tryToBoost once per tick until it releases (false) or maxTicks.
function run(c, maxTicks, args) {
    let held = 0;
    let firstFree = null;
    for (let t = 0; t < maxTicks; t++) {
        Game.time++;
        const r = c.tryToBoost.apply(c, args || []);
        if (r) held++;
        else if (firstFree === null) firstFree = t;
        if (!r && c.memory.boostAttempt) break;
    }
    return {held: held, firstFree: firstFree, done: !!c.memory.boostAttempt};
}

const WAIT = 300;

// 1. Fresh eco creep: bc88 behaviour, released on the first call.
{
    const c = makeCreep({role: 'drone', colony: 'W1N1'}, [part(WORK), part(CARRY), part(MOVE)]);
    const r = run(c, WAIT + 50);
    assert(r.held === 0, 'fresh drone is never held (held=' + r.held + ')');
    assert(r.firstFree === 0, 'fresh drone is released on tick 0 (first free=' + r.firstFree + ')');
    assert(r.done, 'fresh drone finishes boosting (boostAttempt set)');
    assert(!c.memory.boostWaitTick, 'fresh drone never starts the solo wait');
    assert(c.tryToBoost() === false, 'finished drone stays released');
}

// 2. Upgrader-style solo creep with opportunistic misc.boosts, no stock: released at once.
{
    const c = makeCreep({role: 'upgrader', colony: 'W1N1', misc: {boosts: [WORK]}},
        [part(WORK), part(WORK), part(CARRY), part(MOVE)]);
    const r = run(c, WAIT + 50);
    assert(r.held === 0, 'misc.boosts solo creep is not held on an empty plan (held=' + r.held + ')');
    assert(r.firstFree === 0 && r.done, 'misc.boosts solo creep finishes on tick 0');
}

// 3. Requested parts from the caller, no pin, no stock: released at once.
{
    const c = makeCreep({role: 'longbow', colony: 'W1N1'}, [part(RANGED_ATTACK), part(HEAL), part(MOVE)]);
    const r = run(c, WAIT + 50, [[RANGED_ATTACK]]);
    assert(r.held === 0, 'requested-parts solo creep is not held (held=' + r.held + ')');
    assert(r.firstFree === 0 && r.done, 'requested-parts solo creep finishes on tick 0');
}

// 4. neededBoosts pin with no stock: solo wait then finish (not a siege op, no recycle).
{
    const c = makeCreep({role: 'longbow', colony: 'W1N1', neededBoosts: {boost: 'XKHO2', boostPart: RANGED_ATTACK}},
        [part(RANGED_ATTACK), part(MOVE)]);
    const r = run(c, WAIT + 50);
    assert(r.held >= WAIT - 1 && r.held <= WAIT, 'neededBoosts solo creep waits (held=' + r.held + ')');
    assert(r.done, 'neededBoosts solo creep finishes after the wait');
    assert(!c._recycled, 'non-siege neededBoosts creep is not recycled');
}

// 5. Quad member (waitFor 4): never held and never finished while the wave forms.
{
    const c = makeCreep({role: 'siegeHealer', colony: 'W1N1', operation: 'guard',
        misc: {waitFor: 4, boosts: [HEAL, TOUGH, MOVE]}},
    [part(TOUGH), part(HEAL), part(HEAL), part(MOVE), part(MOVE)]);
    let held = 0;
    for (let t = 0; t < WAIT + 50; t++) {
        Game.time++;
        if (c.tryToBoost()) held++;
    }
    assert(held === 0, 'quad member is not held by the solo wait (held=' + held + ')');
    assert(!c.memory.boostAttempt, 'quad member keeps waiting for the wave (no finish)');
    assert(!c.memory.boostWaitTick, 'quad member never starts the solo timer');
}

// 6. Body already boosted, no claim, no pins: closes on the first call.
{
    const c = makeCreep({role: 'drone', colony: 'W1N1'},
        [part(WORK, 'XLH2O'), part(CARRY, 'KH'), part(MOVE, 'ZO')]);
    Game.time++;
    assert(c.tryToBoost() === false, 'done body is released');
    assert(c.memory.boostAttempt === true, 'done body finishes boosting');
}

// 7. Part counts: one scan per creep per tick, fresh on a new tick or body change.
{
    const body = [part(WORK), part(CARRY), part(MOVE)];
    const c = makeCreep({role: 'cleaner', colony: 'W1N1', neededBoosts: {boost: 'XZH2O', boostPart: WORK}}, body);
    Game.time++;
    c.tryToBoost();
    const first = c._boostCounts;
    assert(first && c._boostCountsTick === Game.time, 'part counts are cached on the creep for this tick');
    assert(first && first.work === 1 && first.carry === 1 && first.move === 1, 'cached counts match the body');
    c.tryToBoost();
    assert(c._boostCounts === first, 'same-tick calls reuse the counts');
    Game.time++;
    c.tryToBoost();
    assert(c._boostCounts !== first, 'next tick rescans');
    body.push(part(WORK));
    c.tryToBoost();
    assert(c._boostCounts && c._boostCounts.work === 2, 'a longer body on the same tick rescans');
}

if (failed) {
    console.error('boost-empty-plan-harness: ' + failed + ' failed');
    process.exit(1);
}
console.log('boost-empty-plan-harness: all assertions passed');
