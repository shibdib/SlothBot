/*
 * Defender model: what a room's towers and creeps actually do, and the
 * tile / wave / quad decisions that read it.
 * Run: node test/defender-model-harness.js
 */

'use strict';

const path = require('path');
const dm = require(path.join(__dirname, '../default/modules/defenderModel.js'));
const tile = require(path.join(__dirname, '../default/modules/siegeTile.js'));
const pick = require(path.join(__dirname, '../default/modules/siegePick.js'));

let failed = 0;
function assert(cond, msg) {
    if (!cond) {
        failed++;
        console.error('FAIL ' + msg);
    }
}

const ATTACK = 1;
const HEAL = 6;
const REPAIR = 7;
const RANGED = 2;

function creep(id, x, y, hits, hitsMax, heal) {
    const body = [];
    if (heal) body.push({type: 'heal', hits: 100});
    return {id: id, pos: {x: x, y: y, roomName: 'W1N1'}, hits: hits, hitsMax: hitsMax, body: body};
}

function tower(id, x, y, energy) {
    return {id: id, pos: {x: x, y: y, roomName: 'W1N1'}, my: false, store: {energy: energy == null ? 1000 : energy}};
}

function room(events, towers, hostiles) {
    return {
        name: 'W1N1',
        controller: {my: false},
        towers: towers || [],
        hostileCreeps: hostiles || [],
        getEventLog: function () { return events || []; },
    };
}

function boot() {
    dm.clearDefenderModel();
    const objects = Object.create(null);
    global.EVENT_ATTACK = ATTACK;
    global.EVENT_HEAL = HEAL;
    global.EVENT_REPAIR = REPAIR;
    global.EVENT_ATTACK_TYPE_RANGED = RANGED;
    global.EVENT_ATTACK_TYPE_MELEE = 1;
    global.TOWER_ENERGY_COST = 10;
    global.RESOURCE_ENERGY = 'energy';
    global.HEAL = 'heal';
    global.ATTACK = 'attack';
    global.RANGED_ATTACK = 'ranged_attack';
    global.STRUCTURE_RAMPART = 'rampart';
    global.INTEL = {W1N1: {name: 'W1N1', towers: 2}};
    global.Memory = {targetRooms: {W1N1: {type: 'roomDenial'}}};
    global.Game = {
        time: 0,
        cpu: {limit: 300, getUsed: function () { return 10; }},
        getObjectById: function (id) { return objects[id] || null; },
    };
    return objects;
}

function sampleUntil(fn, limit) {
    for (let i = 0; i < (limit || 40); i++) {
        global.Game.time++;
        fn();
        const model = dm.forRoom('W1N1');
        if (model && dm.ready(model)) return model;
    }
    return dm.forRoom('W1N1');
}

function testFallback() {
    boot();
    const cold = {n: 2, lo: 90, cl: 0, he: 0, la: 0, sp: 0, al: 0, ss: 100};
    assert(dm.ready(cold) === false, 'a handful of shots is not a model');
    assert(dm.assignDamage(cold, [{id: 'a', x: 1, y: 1, hits: 100, hitsMax: 100}], [{x: 10, y: 10}]) === null,
        'callers keep the raw dump until the model is ready');
    assert(dm.waveDump(cold, 2400) === 2400, 'wave size stays on the raw dump');
    assert(dm.footprintIncoming(cold, 2, 2, [{x: 10, y: 10}]) === null, 'a tile with no model is not rescored');
}

function testLowHpFocus() {
    const objects = boot();
    const low = creep('low', 10, 20, 100, 1000, true);
    const full = creep('full', 12, 20, 1000, 1000, false);
    const towers = [tower('t1', 25, 20), tower('t2', 25, 22)];
    const events = [
        {event: ATTACK, objectId: 't1', data: {targetId: 'low', attackType: RANGED}},
        {event: ATTACK, objectId: 't2', data: {targetId: 'low', attackType: RANGED}},
    ];
    const model = sampleUntil(function () {
        dm.observe(room(events, towers), [low, full]);
    });
    assert(model && dm.ready(model), 'six agreeing samples make the model ready, n=' + (model && model.n));
    assert(dm.focusMode(model) === 'low', 'towers that hit the wounded creep are a low-hp focus, got ' + dm.focusMode(model));
    const assigned = dm.assignDamage(model, [
        {id: 'low', x: 10, y: 20, hits: 100, hitsMax: 1000, heal: 1},
        {id: 'full', x: 12, y: 20, hits: 1000, hitsMax: 1000, heal: 0},
    ], [{x: 25, y: 20}, {x: 25, y: 22}]);
    assert(assigned && assigned[0] > assigned[1], 'the wounded body takes the towers, got ' + JSON.stringify(assigned));
    assert(assigned[1] === 0, 'the healthy body is not charged the full dump');
    const packed = global.INTEL.W1N1._dm;
    assert(typeof packed === 'string' && packed.indexOf(',') > 0, 'the row is stored on room intel');
    dm.clearDefenderModel();
    const again = dm.forRoom('W1N1');
    assert(again && dm.focusMode(again) === 'low', 'a reset reloads the intel row');
    objects.ramp = {id: 'ramp', pos: {x: 8, y: 20}, structureType: 'rampart'};
}

function testSpreadAndRepair() {
    boot();
    const a = creep('a', 10, 20, 500, 500, false);
    const b = creep('b', 14, 20, 500, 500, true);
    const towers = [tower('t1', 20, 20), tower('t2', 22, 20)];
    const events = [
        {event: ATTACK, objectId: 't1', data: {targetId: 'a', attackType: RANGED}},
        {event: ATTACK, objectId: 't2', data: {targetId: 'b', attackType: RANGED}},
        {event: REPAIR, objectId: 't1', data: {targetId: 'ramp', amount: 800, energySpent: 10}},
    ];
    global.Game.getObjectById = function (id) {
        if (id === 'ramp') return {id: 'ramp', pos: {x: 8, y: 20}, structureType: 'rampart'};
        return null;
    };
    const model = sampleUntil(function () {
        dm.observe(room(events, towers), [a, b]);
    });
    assert(dm.focusMode(model) === 'spread', 'towers that split targets are a spread, got ' + dm.focusMode(model));
    const raw = tile.footprintDamage(10, 20, [{x: 20, y: 20}, {x: 22, y: 20}]);
    const predicted = dm.footprintIncoming(model, 10, 20, [{x: 20, y: 20}, {x: 22, y: 20}]);
    assert(predicted != null && predicted < raw, 'a spread 2×2 is scored under the raw worst corner, ' + predicted + ' vs ' + raw);
    assert((model.rp || 0) > 0 && model.rx === 8 && model.ry === 20, 'repair is remembered on that rampart, rp=' + model.rp);
    assert(dm.wallBreakable(3000000, 1000, model.rp, 1000) === false, 'repair that meets our output is not a breakable wall');
    assert(pick.winnable({hps: 8000, damage: 1200, rampartHP: 3000000, dps: 1000, repair: model.rp, ttl: 1000}) === false,
        'the siege pick uses that repair');
    assert(pick.winnable({hps: 8000, damage: 1200, rampartHP: 1000, dps: 6000}) === true, 'no repair leaves the old check');
    const plan = tile.planWorkTile({
        towers: [{x: 20, y: 20}, {x: 22, y: 20}],
        anchors: [{x: 10, y: 20}, {x: 40, y: 40}],
        hps: 1000,
        margin: 0.8,
        incoming: function (x, y) { return dm.footprintIncoming(model, x, y, [{x: 20, y: 20}, {x: 22, y: 20}]); },
    });
    assert(plan && plan.x === 40, 'the work tile uses the predicted dump and keeps the cold anchor, got ' + JSON.stringify(plan));
}

function testDefendersAndWave() {
    boot();
    const me = creep('me', 20, 20, 1000, 1000, true);
    const guard = {
        id: 'g', pos: {x: 18, y: 20}, body: [
            {type: 'attack', hits: 100}, {type: 'heal', hits: 100},
        ],
    };
    const towers = [tower('t1', 30, 20, 500)];
    const events = [
        {event: ATTACK, objectId: 't1', data: {targetId: 'me', attackType: RANGED}},
        {event: ATTACK, objectId: 'g', data: {targetId: 'me', attackType: 1, damage: 30}},
        {event: HEAL, objectId: 'g', data: {targetId: 'g', amount: 12}},
    ];
    let previous = 800;
    const model = sampleUntil(function () {
        towers[0].store.energy = previous;
        previous -= 10;
        dm.observe(room(events, towers, [guard]), [me]);
    });
    assert(dm.ready(model), 'the fight was sampled');
    assert((model.ak || 0) > 0 && (model.hl || 0) > 0, 'defenders that both hit and heal are recorded');
    assert(model.rg === 1, 'melee swings set the range, got ' + model.rg);
    assert((model.md || 0) > 0, 'their attack body is the expected damage');
    const wave = dm.waveDump(model, 2400);
    assert(wave > 2400 * 0.7 && wave < 2400 + 500, 'the wave keeps most of the tower dump and adds the defenders, got ' + wave);
    assert(dm.addDefenders(model, 1800) >= 1800, 'a planned tile does not shrink, it only adds defenders');
    const ours = 40;
    const bumped = dm.escalationParts(model, 10, ours, 3600);
    assert(bumped > ours, 'a dump the squad cannot heal escalates the next wave, got ' + bumped);
    assert(dm.escalationParts(model, 10, 0, 3600) === 10, 'an empty room does not invent a gap');
    const threats = dm.scaleThreats(model, [{x: 18, y: 20, melee: 120, ranged: 80, fatigue: 0}]);
    assert(threats[0].ranged === 0, 'a melee-only habit drops the ranged shot');
    const hit = dm.creepIncoming(model, 20, 20, [{x: 18, y: 20, melee: 120, ranged: 80, fatigue: 0}]);
    assert(hit > 0 && hit <= 120, 'the melee still lands from range 2, got ' + hit);
}

function testQuadMoves() {
    boot();
    const model = {n: 10, lo: 0, cl: 90, he: 0, la: 0, sp: 10, al: 0, ss: 100, ak: 80, hl: 10, rg: 1, md: 120, rd: 0, rp: 0, rx: -1, ry: -1};
    const members = [
        {id: 'nw', x: 20, y: 20, hits: 1000, hitsMax: 1000, heal: 0, tough: 0},
        {id: 'ne', x: 21, y: 20, hits: 1000, hitsMax: 1000, heal: 0, tough: 0},
        {id: 'sw', x: 20, y: 21, hits: 1000, hitsMax: 1000, heal: 0, tough: 0},
        {id: 'se', x: 21, y: 21, hits: 1000, hitsMax: 1000, heal: 0, tough: 400},
    ];
    const towers = [{x: 18, y: 20, mult: 1}];
    const face = dm.planFireFace(model, members, towers, []);
    assert(face && face.moves, 'the quad turns toward the fire, got ' + JSON.stringify(face));
    let tough = null;
    for (let i = 0; i < face.moves.length; i++) {
        if (face.moves[i].id === 'se') tough = face.moves[i];
    }
    assert(tough && tough.dx === -1, 'the tough body steps onto the west edge, got ' + JSON.stringify(tough));
    const melee = [{x: 18, y: 18, melee: 200, ranged: 0, fatigue: 0}];
    const slip = dm.planSideSlip(model, members, [], melee, function () { return true; });
    assert(slip && slip.dx === 1 && slip.dy === 0, 'the square side-slips off the melee, got ' + JSON.stringify(slip));
    const blocked = dm.planSideSlip(model, members, [], melee, function () { return false; });
    assert(blocked === null, 'a walled slip is not taken');
    const held = dm.planFireFace(model, [
        {id: 'nw', x: 20, y: 20, hits: 1000, hitsMax: 1000, tough: 400},
        {id: 'ne', x: 21, y: 20, hits: 1000, hitsMax: 1000, tough: 0},
        {id: 'sw', x: 20, y: 21, hits: 1000, hitsMax: 1000, tough: 400},
        {id: 'se', x: 21, y: 21, hits: 1000, hitsMax: 1000, tough: 0},
    ], [{x: 18, y: 20, mult: 1}], []);
    assert(held && held.kind === 'hold', 'a tough body already on the fire is left there, got ' + JSON.stringify(held));
}

function testExpiry() {
    boot();
    global.INTEL.W1N1._dm = '8,80,10,10,10,10,10,0,-1,-1,0,0,3,0,0,100,0,100';
    dm.clearDefenderModel();
    global.Game.time = 100;
    assert(dm.forRoom('W1N1') && dm.forRoom('W1N1').lo === 80, 'a fresh row is readable');
    dm.clearDefenderModel();
    global.Game.time = 100 + 8001;
    assert(dm.forRoom('W1N1') === null, 'a row older than 8000 ticks is gone');
    assert(!global.INTEL.W1N1._dm, 'the expired row is deleted from intel');
}

testFallback();
testLowHpFocus();
testSpreadAndRepair();
testDefendersAndWave();
testQuadMoves();
testExpiry();

if (failed) {
    console.error(failed + ' failed');
    process.exit(1);
}
console.log('defender model ok');
