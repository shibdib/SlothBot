'use strict';
/*
 * Heavy planner work keeps its progress across over-budget ticks.
 * Loads the real planState, planAccess and util.minCut.
 * Run: node test/planner-resume-harness.js
 */
require('./screeps-globals');
const assert = require('assert');
const path = require('path');
const Module = require('module');

const PLANNER = path.join(__dirname, '../default/modules/roomPlanner');

let reads = 0;
const terrain = {
    get() {
        reads++;
        return 0;
    },
};
let used = 0;
let step = 10;
global.Memory = {constructionCheck: true};
global.Game = {
    time: 1000,
    cpu: {tickLimit: 500, getUsed() { used += step; return used; }},
    map: {getRoomTerrain: () => terrain},
};

const origLoad = Module._load;
Module._load = function (request) {
    if (request === 'planState') {
        return origLoad.call(this, path.join(PLANNER, 'planState.js'), module, false);
    }
    return origLoad.apply(this, arguments);
};

const planAccess = require(path.join(PLANNER, 'planAccess.js'));
const minCut = require(path.join(__dirname, '../default/misc/util.minCut.js'));

function testTerrainLabellingResumes() {
    const spec = {roomName: 'W1N1', sources: [{x: 10, y: 10}], minerals: [], exits: {}};
    const check = () => planAccess.keyPathsStayOpen(terrain, {x: 25, y: 25}, new Set(), spec);
    console.log = () => {};
    // Construction-direct is exempt from the CPU budget, so run this case as a live pass.
    const constructionCheck = Memory.constructionCheck;
    Memory.constructionCheck = false;
    for (let i = 0; i < 12; i++) {
        Game.time++;
        used = 0;
        const result = check();
        assert.strictEqual(result.deferred, true, 'over-budget check is deferred');
        assert.strictEqual(result.ok, false, 'deferred check is not a success');
    }
    step = 0;
    used = 0;
    Game.time += 20;
    assert.strictEqual(check().ok, true, 'check completes with budget');
    assert.ok(reads < 3000, 'terrain was scanned once, not once per tick: ' + reads);
    Memory.constructionCheck = constructionCheck;
}

function testMinCutResumes() {
    const tiles = [];
    for (let x = 22; x <= 28; x++) {
        for (let y = 22; y <= 28; y++) tiles.push({x, y});
    }
    const expected = minCut.GetCutTilesFromTiles('W2N2', tiles);
    minCut.resetCutJobs();
    let allowance = 0;
    const shouldYield = () => --allowance < 0;
    let result = {pending: true};
    let ticks = 0;
    while (result.pending && ticks < 20000) {
        ticks++;
        allowance = 20;
        result = minCut.GetCutTilesFromTiles('W2N2', tiles, undefined, {shouldYield});
    }
    assert.ok(ticks > 1, 'the solve was actually sliced');
    assert.deepStrictEqual(result, expected, 'sliced cut matches the unsliced cut');
}

const write = console.log;
testTerrainLabellingResumes();
testMinCutResumes();
write('planner-resume-harness: ok');
