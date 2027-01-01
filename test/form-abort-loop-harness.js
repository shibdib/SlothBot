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
let parkKeepsMisc = false;
const fakeIdle = {park: (c) => { if (!parkResult) return false; parked.push(c.name); c.memory.idleMil = Game.time; c.memory.destination = undefined; c.memory.operation = undefined; if (!parkKeepsMisc) c.memory.misc = undefined; return true; }};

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
        id: name, name, my: true, spawning: false, ticksToLive: o.ttl || 700, body: body(!!o.boosted),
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
    r.waveAssembled = (c) => {
        const target = c || creep;
        const wf = target && target.memory && target.memory.misc && target.memory.misc.waitFor;
        return live.length >= (wf || 2);
    };
    r.bindWaveHere = noop;
    r.goToMusterPad = noop;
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

// Scenario 4: 3 of 4 present, one mate in another room (waveStillIncoming true),
// fresh TTL. The forming budget is absolute from formStart, so the wave
// dissolves on the first tick after expiry, with no renewal.
(function budgetExpiresWithIncoming() {
    parkResult = true;
    logged = [];
    parked = [];
    let renewCalls = 0;
    const a = mkCreep('lsq9001', {});
    const b = mkCreep('lsq9002', {});
    const c = mkCreep('lsq9003', {});
    const wave = [a, b, c];
    for (let i = 0; i < wave.length; i++) wave[i].memory.misc.waitFor = 4;
    a.memory.misc.formStart = Game.time - 700;
    a.ticksToLive = 1400;
    a.waveStillIncoming = () => true;
    a.handleRenewing = () => { renewCalls++; return true; };
    const r = mkRole(a, wave);
    r.incomingExceedsSurvival = () => true;
    r.holdForWave(a);
    assert(renewCalls === 0, 'expired forming budget does not renew idle members (renewals ' + renewCalls + ')');
    assert(logged.length === 1, 'expired forming budget logs the abort once (got ' + logged.length + ')');
    assert(a.memory.idleMil && parked.indexOf('lsq9001') >= 0, 'expired forming budget dissolves the lead (parked)');
    assert(b.memory.recycleAsk === Game.time && c.memory.recycleAsk === Game.time, 'expired forming budget asks the mates to dissolve');
})();

// Scenario 5: budget expired, 3 of 4 present and threat-sufficient. They commit.
(function budgetExpiresSufficient() {
    parkResult = true;
    logged = [];
    parked = [];
    let renewCalls = 0;
    const wave = [mkCreep('lsq9201', {}), mkCreep('lsq9202', {}), mkCreep('lsq9203', {})];
    for (let i = 0; i < wave.length; i++) {
        wave[i].memory.misc.waitFor = 4;
        wave[i].ticksToLive = 1400;
        wave[i].handleRenewing = () => { renewCalls++; return true; };
    }
    const a = wave[0];
    a.memory.leader = true;
    a.memory.misc.formStart = Game.time - 700;
    a.waveStillIncoming = () => true;
    const r = mkRole(a, wave);
    r.waveAssembled = () => false;
    r.waveBoostReport = () => ({complete: true, gaps: []});
    r.firstWaveTierBlocked = () => false;
    r.incomingExceedsSurvival = () => false;
    assert(r.holdForWave(a) === false, 'sufficient short wave stops holding after the budget');
    assert(wave.every((c) => c.memory.misc.sealed && c.memory.misc.committedSize === 3), 'the three present members commit');
    assert(wave.every((c) => c.memory.misc.waitFor === 4), 'waitFor is not shrunk');
    assert(parked.length === 0 && wave.every((c) => c.recycleCalls === 0 && !c.memory.recycleAsk), 'sufficient wave is not parked or recycled');
    assert(renewCalls === 0, 'sufficient expired wave does not renew');
})();

// Scenario 6: the older lead is replaced. The budget keeps the original start.
(function budgetSurvivesLeadReplacement() {
    parkResult = true;
    logged = [];
    parked = [];
    const a = mkCreep('lsq9301', {});
    const b = mkCreep('lsq9302', {});
    const c = mkCreep('lsq9303', {});
    const d = mkCreep('lsq9304', {});
    const all = [a, b, c, d];
    for (let i = 0; i < all.length; i++) {
        all[i].memory.misc.waitFor = 4;
        all[i].ticksToLive = 1400;
        all[i].waveStillIncoming = () => true;
    }
    const start = Game.time - 500;
    a.memory.misc.formStart = start;
    const first = mkRole(b, [a, b, c]);
    first.holdForWave(b);
    assert(logged.length === 0 && b.memory.misc.formStart === start, 'mates inherit the oldest forming start');

    Game.time += 100;
    const second = mkRole(b, [b, c, d]);
    second.incomingExceedsSurvival = () => true;
    second.holdForWave(b);
    assert(d.memory.misc.formStart === start, 'replacement inherits the original start');
    assert(logged.length === 1 && parked.indexOf('lsq9302') >= 0, 'budget expires on the original schedule after the lead is gone');
})();

function expiredWave(names) {
    parkResult = true;
    logged = [];
    parked = [];
    return names.map((name) => {
        const c = mkCreep(name, {ttl: 1400});
        c.memory.misc.waitFor = 4;
        c.memory.misc.formStart = Game.time - 700;
        c.waveStillIncoming = () => true;
        return c;
    });
}

function sufficientRole(creep, present, live) {
    const r = mkRole(creep, live);
    r.sameWaveLiveInRoom = () => present;
    r.waveAssembled = () => false;
    r.waveBoostReport = () => ({complete: true, gaps: []});
    r.firstWaveTierBlocked = () => false;
    r.incomingExceedsSurvival = () => false;
    return r;
}

// Scenario 7: budget expired, sufficient, and nobody is flagged leader.
(function budgetExpiresNoLeader() {
    const wave = expiredWave(['lsq9401', 'lsq9402', 'lsq9403']);
    const r = sufficientRole(wave[1], wave, wave);
    assert(r.holdForWave(wave[1]) === false, 'leaderless sufficient wave does not keep holding');
    assert(wave.every((c) => c.memory.misc.sealed && c.memory.misc.committedSize === 3), 'leaderless sufficient wave commits');
    assert(wave.filter((c) => c.memory.leader).length === 1, 'one present member is promoted to leader');
})();

// Scenario 8: budget expired, sufficient, and the leader is in another room.
(function budgetExpiresLeaderAway() {
    const wave = expiredWave(['lsq9501', 'lsq9502', 'lsq9503', 'lsq9504']);
    const away = wave[0];
    const present = wave.slice(1);
    away.room = {name: 'E37S17'};
    away.memory.leader = true;
    away.memory.squadMembers = present.map((c) => c.id);
    for (let i = 0; i < present.length; i++) present[i].memory.groupLeader = away.id;
    const r = sufficientRole(present[0], present, wave);
    assert(r.holdForWave(present[0]) === false, 'wave with an absent leader does not keep holding');
    assert(present.every((c) => c.memory.misc.sealed), 'present members commit without the absent leader');
    assert(present.filter((c) => c.memory.leader).length === 1, 'a present member takes the lead');
    assert(away.memory.recycleAsk === Game.time && !away.memory.misc.sealed, 'the absent leader is released');
    r.creep = away;
    r.dropWaveWait(away);
    assert(parked.indexOf(away.name) >= 0, 'the absent leader parks on its own tick');
})();

// Scenario 9: a body parked by an expired wave starts a fresh budget in its next one.
(function parkedBodyGetsFreshBudget() {
    const wave = expiredWave(['lsq9601', 'lsq9602']);
    const a = wave[0];
    parkKeepsMisc = true;
    const old = mkRole(a, wave);
    old.incomingExceedsSurvival = () => true;
    old.holdForWave(a);
    parkKeepsMisc = false;
    assert(a.memory.idleMil && !a.memory.misc.formStart, 'parking an expired wave clears formStart');

    Game.time += 50;
    logged = [];
    a.memory.idleMil = undefined;
    a.memory.destination = 'E36S12';
    a.memory.operation = 'borderPatrol';
    const mate = mkCreep('lsq9603', {ttl: 1400});
    mate.memory.destination = 'E36S12';
    mate.memory.misc.waitFor = 4;
    a.waveStillIncoming = mate.waveStillIncoming = () => true;
    const next = mkRole(a, [a, mate]);
    next.waveAssembled = () => false;
    next.renewWave = () => false;
    next.goToMusterPad = noop;
    next.holdForWave(a);
    assert(a.memory.misc.formStart === Game.time && mate.memory.misc.formStart === Game.time, 'the new wave gets a fresh budget');
    assert(logged.length === 0, 'the new wave is not dissolved on its first tick');
})();

// Control: same wave, forming started recently. Still inside the budget, so
// the incoming mate keeps the wave forming and nothing is dissolved.
(function withinBudgetKeepsForming() {
    parkResult = true;
    logged = [];
    parked = [];
    let renewCalls = 0;
    const a = mkCreep('lsq9101', {});
    const b = mkCreep('lsq9102', {});
    const c = mkCreep('lsq9103', {});
    const wave = [a, b, c];
    for (let i = 0; i < wave.length; i++) wave[i].memory.misc.waitFor = 4;
    a.memory.misc.formStart = Game.time - 10;
    a.ticksToLive = 1400;
    a.waveStillIncoming = () => true;
    a.handleRenewing = () => { renewCalls++; return true; };
    const r = mkRole(a, wave);
    r.holdForWave(a);
    assert(logged.length === 0 && !a.memory.idleMil, 'wave inside the forming budget is not dissolved');
    assert(b.memory.recycleAsk === undefined && c.memory.recycleAsk === undefined, 'wave inside the forming budget does not ask mates to dissolve');
})();

// Regression: a wave whose forming budget was stamped, then assembled/boosted,
// then re-enters forming must not be dissolved by the stale original budget.
// Without clearing formStart on assembly, the re-entered wave dissolves on its
// first tick.
(function reenterAfterAssemblyGetsFreshBudget() {
    parkResult = true;
    logged = [];
    parked = [];
    const wave = expiredWave(['lsq9701', 'lsq9702', 'lsq9703']);
    const a = wave[0];
    a.memory.leader = true;
    a.memory.misc.formStart = Game.time - 700;
    // Step 1: assembled and boosted. holdForWave should clear the stale stamp.
    const assembled = mkRole(a, wave);
    assembled.waveAssembled = () => true;
    assembled.finishFormingWave = () => false;
    assembled.holdForWave(a);
    assert(!a.memory.misc.formStart, 'assembled wave clears the stale forming budget stamp');
    // Step 2: the wave re-enters forming later (e.g. after travel). It must
    // start a fresh budget instead of recycling on the old one.
    Game.time += 200;
    for (let i = 0; i < wave.length; i++) wave[i].waveStillIncoming = () => true;
    const reentered = mkRole(a, wave);
    reentered.waveAssembled = () => false;
    reentered.incomingExceedsSurvival = () => true;
    reentered.holdForWave(a);
    assert(logged.length === 0, 'reentered forming wave is not dissolved by the old budget (logs ' + logged.length + ')');
    assert(a.memory.misc.formStart === Game.time, 'reentered forming wave starts a fresh budget');
    assert(!a.memory.idleMil, 'reentered forming wave is not parked on its first tick');
})();

// Regression: full wave assembled/boosted at home, then travel/re-enter
// forming split across rooms. The stale home formStart must not dissolve
// it; re-entry shares a fresh budget stamped at the travel tick.
(function assembledThenTravelGetsFreshBudget() {
    parkResult = true;
    logged = [];
    parked = [];
    const wave = expiredWave(['lsq9801', 'lsq9802', 'lsq9803', 'lsq9804']);
    const a = wave[0];
    a.memory.leader = true;
    const assembledRole = mkRole(a, wave);
    assembledRole.waveAssembled = () => true;
    assembledRole.finishFormingWave = () => false;
    assembledRole.holdForWave(a);
    assert(wave.every((c) => !c.memory.misc.formStart), 'assembly clears formStart for the whole wave, not just the leader');
    assert(logged.length === 0 && parked.length === 0, 'assembled wave is not dissolved by the old budget');

    Game.time += 200;
    const travelTick = Game.time;
    logged = [];
    parked = [];
    for (let i = 0; i < wave.length; i++) {
        wave[i].room = {name: 'E37S17'};
        wave[i].waveStillIncoming = () => true;
    }
    const traveling = mkRole(a, wave);
    traveling.waveAssembled = () => false;
    traveling.sameWaveLiveInRoom = () => [a];
    traveling.incomingExceedsSurvival = () => true;
    traveling.holdForWave(a);
    assert(logged.length === 0, 'traveling assembled wave is not recycled by the stale home budget (logs ' + logged.length + ')');
    assert(parked.length === 0 && wave.every((c) => !c.memory.recycleAsk), 'traveling assembled wave is not parked or asked to dissolve');
    assert(a.memory.misc.formStart === travelTick, 're-entered forming starts a fresh budget at travel tick');
    assert(wave.every((c) => c.memory.misc.formStart === travelTick), 'fresh budget is shared wave-wide, not the stale stamp');
})();

// Regression (dojo qbf): an assembled, boosted dismantle quad spread around the
// home room must walk into a 2x2. With no move it was recycled 300 ticks later.
(function boostedQuadWalksIntoShape() {
    logged = [];
    parked = [];
    global.TERRAIN_MASK_WALL = 1;
    global.RoomPosition = function RoomPosition(x, y, roomName) {
        this.x = x;
        this.y = y;
        this.roomName = roomName;
        this.checkForImpassible = () => false;
    };
    const spots = [[34, 27], [40, 28], [33, 28], [38, 30]];
    const wave = spots.map((spot, i) => {
        const c = mkCreep('lsq990' + i, {boosted: true});
        c.pos = {
            x: spot[0], y: spot[1], roomName: 'E37S16',
            findPathTo: (target) => { c.target = target; return [{direction: RIGHT}]; },
        };
        c.memory.misc.waitFor = 4;
        c.memory.misc.loadout = 'dismantle';
        c.memory.groupLeader = i ? 'lsq9900' : undefined;
        c.memory.leader = i ? undefined : true;
        return c;
    });
    const room = {name: 'E37S16', spawns: [], labs: [], myCreeps: wave, getTerrain: () => ({get: () => 0})};
    wave.forEach((c) => { c.room = room; });
    Game.getObjectById = (id) => wave.find((c) => c.id === id) || null;

    const tick = () => wave.forEach((c) => {
        const r = mkRole(c, wave);
        r.needsAdjacentHealer = () => true;
        r.formationReady = () => false;
        r.memberHasRequiredSiegeBoosts = () => true;
        r.waveBoostReport = () => ({complete: true, gaps: []});
        r.issueSquadDirs = (body, members, moves) => { body.step = moves[0].dir; return true; };
        c.target = undefined;
        c.step = undefined;
        r.finishFormingWave(c);
    });

    tick();
    assert(wave.every((c) => !c.target || c.step === RIGHT), 'each walking body issues the first path step');
    const ends = wave.map((c) => c.target || c.pos);
    const xs = ends.map((p) => p.x);
    const ys = ends.map((p) => p.y);
    assert(new Set(ends.map((p) => p.x + ',' + p.y)).size === 4, 'each body heads for its own tile');
    assert(Math.max(...xs) - Math.min(...xs) === 1 && Math.max(...ys) - Math.min(...ys) === 1,
        'the quad heads for a 2x2');
    wave.forEach((c, i) => { c.pos = {x: ends[i].x, y: ends[i].y, roomName: 'E37S16'}; });
    Game.time++;
    tick();
    assert(wave.every((c) => !c.target), 'bodies on their slots stay put');
    assert(parked.length === 0 && wave.every((c) => c.recycleCalls === 0), 'the boosted quad is not recycled');
})();

console.log('form-abort-loop-harness: ' + passed + ' passed, ' + failed + ' failed');
if (failed) process.exit(1);
