/*
 * planValidate budget gate: validateRoomPlan must skip (return null, no memory
 * write) when the CPU budget is spent or another room already scored this tick.
 * No Screeps VM. Run: node test/plan-validate-budget-harness.js
 */
'use strict';
const assert = require('assert');
const path = require('path');
const Module = require('module');

const STUBS = {
    planDoc: {
        getHub: (room) => room.hub,
        getPlan: (room) => room.plan,
        rebuildActive: () => false,
    },
    planLabs: {
        livePack: (room) => ({
            layout: {terrain: {get: () => 0}, sources: [], mineral: null, controller: null},
            objects: [],
            plan: room.plan,
        }),
    },
    planGeomExtensions: {DYNAMIC_EXTENSION_FLOOR: 0},
    planTemplates: {FASTFILL_HAULER_WALK_MAX: 12, FASTFILL_SEAT_OFFSETS: []},
};
const origLoad = Module._load;
Module._load = function (req, ...rest) {
    if (Object.prototype.hasOwnProperty.call(STUBS, req)) return STUBS[req];
    return origLoad.call(this, req, ...rest);
};

const validate = require(path.join(__dirname, '../default/modules/roomPlanner/planValidate.js')).validateRoomPlan;

function makeRoom(name) {
    return {
        name: name,
        controller: {my: true, level: 6},
        memory: {},
        hub: {x: 25, y: 25},
        plan: {
            mode: 'bunker',
            anchors: {hub: {x: 25, y: 25}, labCap: 0},
            layers: {extensions: {packed: [1]}},
            meta: {},
        },
        labs: [],
        constructionSites: [],
    };
}

function testBudgetSkipsWhenSpent() {
    global.Game = {time: 100, cpu: {getUsed: () => 200, tickLimit: 500}};
    global._pvScored = undefined;
    const room = makeRoom('W1N1');
    const out = validate(room);
    assert.strictEqual(out, null, 'spent budget returns null');
    assert.strictEqual(room.memory.planCheck, undefined, 'spent budget writes no planCheck');
    assert.strictEqual(room.memory.planFallback, undefined, 'spent budget writes no fallback');
}

function testLowCpuScores() {
    global.Game = {time: 101, cpu: {getUsed: () => 10, tickLimit: 500}};
    global._pvScored = undefined;
    const room = makeRoom('W1N1');
    const out = validate(room);
    assert.ok(out && out.ok === true, 'low cpu scores the plan');
    assert.ok(room.memory.planCheck && room.memory.planCheck.key === out.key, 'planCheck written');
    assert.strictEqual(room.memory.planFallback, undefined, 'clean plan is not tagged');
}

function testOneScorePerTick() {
    global.Game = {time: 200, cpu: {getUsed: () => 10, tickLimit: 500}};
    global._pvScored = undefined;
    const a = makeRoom('W2N2');
    const b = makeRoom('W3N3');
    assert.ok(validate(a), 'first room scores this tick');
    assert.strictEqual(validate(b), null, 'second room the same tick is skipped');
    assert.strictEqual(b.memory.planCheck, undefined, 'skipped room writes nothing');
    assert.ok(validate(a), 'same room same tick still returns its cached result');
    global.Game.time = 201;
    assert.ok(validate(b), 'second room scores on the next tick');
    assert.ok(b.memory.planCheck, 'planCheck written on the next tick');
}

function testNoCpuApiUnchanged() {
    global.Game = {time: 300};
    global._pvScored = undefined;
    const room = makeRoom('W4N4');
    const out = validate(room);
    assert.ok(out && out.ok === true, 'missing Game.cpu scores as before');
    assert.ok(room.memory.planCheck, 'planCheck written without Game.cpu');
}

function main() {
    testBudgetSkipsWhenSpent();
    testLowCpuScores();
    testOneScorePerTick();
    testNoCpuApiUnchanged();
    console.log('plan-validate-budget-harness: ok');
}

main();
