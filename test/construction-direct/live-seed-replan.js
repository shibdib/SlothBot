'use strict';
/**
 * Mirrors live-plan-diff.js: pre-seed built structures, run the planner, and
 * compare removals to dev. Non-road built structures the PR removes and dev
 * keeps must be 0. Road removals stay within 5% of dev.
 *
 *   node live-seed-replan.js [--dev /path/to/dev]
 */
const path = require('path');
const {load} = require('./officialEngine');
const {planOnce} = require('./planDirect');

const DEV = process.argv.includes('--dev')
    ? process.argv[process.argv.indexOf('--dev') + 1]
    : path.resolve(__dirname, '../../../slothbot-dev');
const PR = path.resolve(__dirname, '../..');

function layout(room, seeds, towers) {
    const terrain = new Array(2500).fill(0);
    for (let i = 0; i < 50; i++) {
        terrain[i] = 1;
        terrain[49 * 50 + i] = 1;
        terrain[i * 50] = 1;
        terrain[i * 50 + 49] = 1;
    }
    const seedMemory = {
        towerLayoutVersion: 7,
        towerSealLocked: 1,
        towerSealKey: 'live',
    };
    if (towers && towers.length) {
        seedMemory.towerHubs = towers.map(function (t) { return {x: t.x, y: t.y}; });
    }
    return {
        id: 'live-' + room,
        room,
        terrain,
        controller: {x: 10, y: 10},
        sources: [{x: 40, y: 30}],
        mineral: {x: 30, y: 40, type: 'H'},
        seedStructures: seeds,
        seedMemory,
    };
}

const ROOMS = [
    layout('E39S16', [
        {type: 'spawn', x: 25, y: 25},
        {type: 'tower', x: 13, y: 41},
        {type: 'tower', x: 16, y: 43},
        {type: 'tower', x: 17, y: 31},
        {type: 'rampart', x: 13, y: 41},
        {type: 'road', x: 24, y: 25},
        {type: 'road', x: 23, y: 25},
        {type: 'road', x: 22, y: 30},
        {type: 'road', x: 18, y: 31},
    ], [
        {x: 13, y: 41}, {x: 16, y: 43}, {x: 17, y: 31},
    ]),
    layout('E36S13', [
        {type: 'spawn', x: 20, y: 20},
        {type: 'extension', x: 7, y: 8},
        {type: 'road', x: 19, y: 20},
        {type: 'road', x: 8, y: 8},
    ]),
    layout('E42S26', [
        {type: 'spawn', x: 25, y: 20},
        {type: 'extension', x: 35, y: 17},
        {type: 'road', x: 34, y: 17},
        {type: 'road', x: 24, y: 20},
    ]),
    layout('E43S23', [
        {type: 'spawn', x: 19, y: 27},
        {type: 'extension', x: 17, y: 33},
        {type: 'lab', x: 18, y: 29}, {type: 'lab', x: 18, y: 30}, {type: 'lab', x: 18, y: 31},
        {type: 'lab', x: 19, y: 29}, {type: 'lab', x: 19, y: 30}, {type: 'lab', x: 19, y: 31},
        {type: 'lab', x: 20, y: 29}, {type: 'lab', x: 20, y: 30},
        {type: 'road', x: 18, y: 27}, {type: 'road', x: 17, y: 32},
    ]),
    layout('E44S23', [
        {type: 'spawn', x: 20, y: 25},
        {type: 'extension', x: 6, y: 40},
        {type: 'road', x: 19, y: 25},
        {type: 'road', x: 7, y: 40},
    ]),
];

function key(o) {
    return o.type + '@' + o.x + ',' + o.y;
}

function present(objects) {
    const set = new Set();
    for (const o of objects || []) {
        if (!o || o.x == null || o.type === 'constructionSite') continue;
        set.add(key(o));
    }
    return set;
}

function run(botDir, lay) {
    const engine = load();
    const planned = planOnce(lay, engine, botDir, {maxTicks: 300});
    return present(planned.objects);
}

let failed = 0;
function assert(cond, msg) {
    if (!cond) {
        failed++;
        console.error('FAIL ' + msg);
    }
}

let prRoad = 0;
let devRoad = 0;
for (const lay of ROOMS) {
    const seeded = lay.seedStructures.map(key);
    const dev = run(DEV, lay);
    const pr = run(PR, lay);
    for (const k of seeded) {
        const type = k.split('@')[0];
        const devKept = dev.has(k);
        const prKept = pr.has(k);
        if (type === 'road') {
            if (!devKept) devRoad++;
            if (!prKept) prRoad++;
            continue;
        }
        if (devKept && !prKept) {
            assert(false, lay.room + ' PR removed built ' + k + ' that dev kept');
        }
    }
    console.log(lay.room + ' non-road seeded still in PR where dev kept them');
}

const cap = Math.ceil(devRoad * 1.05);
assert(prRoad <= cap, 'PR road removals ' + prRoad + ' exceed 5% over dev ' + devRoad + ' (cap ' + cap + ')');
console.log('road removals pr=' + prRoad + ' dev=' + devRoad);
if (failed) {
    console.error(failed + ' assertion(s) failed');
    process.exit(1);
}
console.log('live seed replan ok');
