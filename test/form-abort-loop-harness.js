/*
 * Form-abort loop: a wave that can never fill (partner never spawned, the op's
 * queue cleared) must dissolve once. A fully boosted lone body used to hit the
 * stale-claim guard in dropWaveWait, skip both park and recycle, and re-log
 * "Recycling forming wave ... form aborted" every tick until its TTL ran out.
 * Also: the log named the destination as undefined after the park loop had
 * already cleared it. No Screeps VM. Run: node test/form-abort-loop-harness.js
 */
'use strict';

const fs = require('fs');
const path = require('path');
const Module = require('module');

const ROOT = path.resolve(__dirname, '..');
const DIRS = ['default', 'default/modules', 'default/modules/pathFinder', 'default/modules/terminal',
    'default/modules/highCommand', 'default/modules/spawning', 'default/modules/bodies',
    'default/modules/roomPlanner', 'default/misc', 'default/roles', 'default/prototypes'];
const resolveFilename = Module._resolveFilename;
Module._resolveFilename = function (request, parent, isMain, options) {
    if (!request.startsWith('.') && !path.isAbsolute(request)) {
        for (let i = 0; i < DIRS.length; i++) {
            const file = path.join(ROOT, DIRS[i], request + '.js');
            if (fs.existsSync(file)) return file;
        }
    }
    return resolveFilename.call(this, request, parent, isMain, options);
};

let failed = 0;
let passed = 0;
function assert(cond, msg) {
    if (cond) passed++;
    else {
        failed++;
        console.error('FAIL ' + msg);
    }
}

global.CREEP_LIFE_TIME = 1500;
const names = ['TOP', 'TOP_RIGHT', 'RIGHT', 'BOTTOM_RIGHT', 'BOTTOM', 'BOTTOM_LEFT', 'LEFT', 'TOP_LEFT'];
for (let d = 0; d < names.length; d++) global[names[d]] = d + 1;
Object.assign(global, {
    RESOURCE_ENERGY: 'energy', RESOURCE_POWER: 'power', RESOURCE_OPS: 'ops', RESOURCE_BATTERY: 'battery',
    RESOURCE_GHODIUM: 'G', RESOURCE_CATALYST: 'X', RESOURCE_HYDROXIDE: 'OH', RESOURCE_OXYGEN: 'O',
    RESOURCE_HYDROGEN: 'H', RESOURCE_LEMERGIUM: 'L', RESOURCE_KEANIUM: 'K', RESOURCE_ZYNTHIUM: 'Z',
    RESOURCE_UTRIUM: 'U', LAB_BOOST_MINERAL: 30, LAB_BOOST_ENERGY: 20, LAB_MINERAL_CAPACITY: 3000,
    LAB_REACTION_MINERAL: 5, REACTION_AMOUNT: 10000,
    RANGED_ATTACK: 'ranged_attack', HEAL: 'heal', MOVE: 'move', ATTACK: 'attack', WORK: 'work', TOUGH: 'tough',
    CARRY: 'carry', CLAIM: 'claim',
});
global.Memory = {};
global.Game = {time: 8802000, creeps: {}, rooms: {}, map: {getRoomLinearDistance: () => 1}};
global.roomLink = (n) => String(n);
global.Creep = function Creep() {};
let logged = [];
global.log = {a: (m) => logged.push(m)};

const noop = function () {};
function makeStub() {
    return new Proxy({}, {get: (t, p) => (typeof p === 'string' ? noop : undefined)});
}
let parkResult = true;
let parked = [];
const fakeIdle = {park: (c) => { if (!parkResult) return false; parked.push(c.name); c.memory.idleMil = Game.time; c.memory.destination = undefined; c.memory.operation = undefined; c.memory.misc = undefined; return true; }};

function loadRole() {
    const abs = path.join(ROOT, 'default', 'roles', 'role.longbowSquad.js');
    const orig = Module._load;
    Module._load = function (request, parent) {
        if (parent && parent.filename === abs) {
            if (request === 'spawnIdleMilitary') return fakeIdle;
            return makeStub();
        }
        return orig.apply(this, arguments);
    };
    delete require.cache[abs];
    try { return require(abs); } finally { Module._load = orig; delete require.cache[abs]; }
}
const Role = loadRole();

const BOOSTED = ['XZHO2', 'XKHO2', 'XLHO2'];
function body(boosted) {
    const out = [];
    for (let i = 0; i < 4; i++) out.push({type: 'ranged_attack', boost: boosted ? 'XKHO2' : undefined});
    for (let i = 0; i < 2; i++) out.push({type: 'move', boost: boosted ? 'XZHO2' : undefined});
    for (let i = 0; i < 2; i++) out.push({type: 'heal', boost: boosted ? 'XLHO2' : undefined});
    return out;
}

function mkCreep(name, opts) {
    const o = opts || {};
    const c = {
        name, my: true, spawning: false, ticksToLive: o.ttl || 700, body: body(!!o.boosted),
        room: {name: 'E37S16'}, pos: {x: 25, y: 31},
        memory: {
            role: 'longbowSquad', colony: 'E37S16', destination: 'E38S17', operation: 'borderPatrol', military: true,
            misc: {waitFor: 2, formColony: 'E37S16', formLive: 1, formLiveTick: Game.time - 600, boosts: ['ranged_attack', 'heal', 'move']},
            hasBoosted: o.boosted ? BOOSTED.slice() : undefined,
            boostedFromLab: o.boosted ? {a: 'XZHO2', b: 'XKHO2', c: 'XLHO2'} : undefined,
            boostAttempt: o.boosted ? true : undefined,
        },
        recycleCalls: 0,
        recycleCreep() { this.recycleCalls++; this.memory.recycling = Game.time; },
        clearBoostLabs() {},
        ungroupFromSquad() {},
    };
    return c;
}

function mkRole(creep, wave) {
    const r = Object.create(Role.prototype);
    r.creep = creep;
    const live = wave || [creep];
    r.sameWaveLive = () => live;
    r.sameWaveLiveInRoom = () => live;
    r.squadForWave = () => live;
    r.isSquadCommitted = () => false;
    r.cancelledDestAtHome = () => false;
    r.waveAssembled = () => live.length >= 2;
    r.bindWaveHere = noop;
    r.creepBoostOpen = () => false;
    r.noteContestRecycle = noop;
    r.partCounts = (m) => { const o = {}; m.body.forEach((p) => { o[p.type] = (o[p.type] || 0) + 1; }); return o; };
    r.boostedParts = (m) => { const o = {}; m.body.forEach((p) => { if (p.boost) o[p.type] = 1; }); return o; };
    return r;
}

function run(label, creep, ticks) {
    const r = mkRole(creep);
    creep.waveStillIncoming = () => false;
    logged = [];
    parked = [];
    for (let t = 0; t < ticks; t++) {
        Game.time++;
        if (creep.memory.idleMil) break; // idle pool owns it from here
        r.creep = creep;
        if (creep.memory.recycling) break; // recycling creeps leave the role path
        r.holdForWave(creep);
    }
    return label;
}

// Scenario 1: the live E38S17 body. Fully boosted, alone, waitFor 2, stalled > 500 ticks.
(function lonelyBoosted() {
    parkResult = true;
    const c = mkCreep('lsq8224', {boosted: true});
    run('boosted lone, park ok', c, 6);
    assert(logged.length === 1, 'boosted lone wave logs the abort once, not every tick (got ' + logged.length + ')');
    assert(parked.indexOf('lsq8224') >= 0 && c.memory.idleMil, 'boosted lone wave is parked for reuse (boosts kept)');
    assert(c.recycleCalls === 0, 'a parkable boosted body is not recycled');

    parkResult = false;
    const d = mkCreep('lsq8225', {boosted: true});
    run('boosted lone, park refused', d, 6);
    assert(logged.length === 1, 'unparkable boosted lone wave logs once (got ' + logged.length + ')');
    assert(d.recycleCalls === 1 && d.memory.recycling, 'unparkable boosted lone wave is recycled once instead of idling to TTL');
})();

// Scenario 2: same wave, unboosted body (always worked): still dissolves once.
(function lonelyUnboosted() {
    parkResult = true;
    const c = mkCreep('lsq8300', {boosted: false});
    run('unboosted lone', c, 6);
    assert(logged.length === 1 && parked.length === 1, 'unboosted lone wave dissolves once (logs ' + logged.length + ')');
})();

// Scenario 3: the log names the op's room even though the park loop clears it.
(function logNamesRoom() {
    parkResult = true;
    logged = [];
    const a = mkCreep('lsq8966', {});
    const b = mkCreep('lsq8258', {});
    a.memory.leader = true;
    a.memory.destination = b.memory.destination = 'E36S12';
    a.memory.misc.waitFor = b.memory.misc.waitFor = 2;
    const r = mkRole(a, [a, b]);
    const claim = require('module.boostClaim');
    r.waveBoostReport = () => ({complete: false, gaps: [{name: 'lsq8966', compounds: ['XLHO2']}, {name: 'lsq8258', compounds: ['XLHO2']}]});
    r.boostProgressAge = () => 400;
    r.waveHasOpenBoost = () => false;
    r.memberHasRequiredSiegeBoosts = () => false;
    r.needsAdjacentHealer = () => false;
    r.formationReady = () => false;
    r.waveAssembled = () => true;
    r.finishFormingWave(a);
    assert(logged.length === 1, 'two-member boost-stall abort logs once');
    assert(/E36S12/.test(logged[0] || '') && !/undefined/.test(logged[0] || ''), 'abort log names the destination, not undefined: ' + logged[0]);
    assert(claim && true, 'real boostClaim loaded');
    assert(b.memory.recycleAsk === Game.time, 'the mate is asked to dissolve on its own tick');
})();

console.log('form-abort-loop-harness: ' + passed + ' passed, ' + failed + ' failed');
if (failed) process.exit(1);
