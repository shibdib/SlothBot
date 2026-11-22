'use strict';
/**
 * A real-shaped live replan, not the official 24-room snapshot.
 * Terrain has interior walls and swamp, a full base (spawn, storage, terminal,
 * towers, a lab cluster, extensions two tiles south of it) and a dense road
 * net. The loop is the worker's buildRoom/completeSites loop with the lab
 * cooldown jump left off, so those ticks still run.
 *
 * HomeServer's live-plan-diff.js on the real 24-room snapshot remains the
 * arbiter. This only checks the same removal rule on one built base.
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

function terrain() {
    const t = new Array(2500).fill(0);
    const wall = (x, y) => { if (x >= 0 && x < 50 && y >= 0 && y < 50) t[y * 50 + x] = 1; };
    const swamp = (x, y) => { if (x >= 0 && x < 50 && y >= 0 && y < 50 && t[y * 50 + x] === 0) t[y * 50 + x] = 2; };
    for (let i = 0; i < 50; i++) {
        wall(i, 0); wall(i, 49); wall(0, i); wall(49, i);
        if (i > 2 && i < 18) wall(i, 14);
        if (i > 30 && i < 46) wall(34, i);
    }
    for (let y = 8; y < 14; y++) for (let x = 8; x < 16; x++) swamp(x, y);
    for (let y = 36; y < 44; y++) for (let x = 36; x < 46; x++) swamp(x, y);
    return t;
}

function base() {
    const seeds = [
        {type: 'spawn', x: 20, y: 22},
        {type: 'storage', x: 22, y: 22},
        {type: 'terminal', x: 23, y: 22},
        {type: 'tower', x: 13, y: 41},
        {type: 'tower', x: 16, y: 43},
        {type: 'tower', x: 17, y: 31},
        {type: 'tower', x: 28, y: 18},
        {type: 'tower', x: 11, y: 18},
        {type: 'tower', x: 30, y: 27},
        {type: 'rampart', x: 13, y: 41},
    ];
    // Lab cluster (the live E43S23 shape, shifted next to the spawn).
    const labs = [[18, 29], [18, 30], [18, 31], [19, 29], [19, 30], [19, 31], [20, 29], [20, 30]];
    labs.forEach(function (xy) { seeds.push({type: 'lab', x: xy[0], y: xy[1]}); });
    // Extensions two tiles south of that cluster, plus the four live removals
    // placed where they still sit on open ground.
    [[17, 33], [18, 33], [19, 33], [20, 33], [7, 8], [35, 17], [6, 40]].forEach(function (xy) {
        seeds.push({type: 'extension', x: xy[0], y: xy[1]});
    });
    const road = {};
    const addRoad = (x, y) => {
        if (x < 2 || x > 47 || y < 2 || y > 47) return;
        if (terrain()[y * 50 + x] === 1) return;
        road[x + ',' + y] = {type: 'road', x: x, y: y};
    };
    for (let x = 2; x <= 47; x += 2) {
        for (let y = 2; y <= 47; y++) addRoad(x, y);
    }
    for (let y = 2; y <= 47; y += 2) {
        for (let x = 2; x <= 47; x++) addRoad(x, y);
    }
    Object.keys(road).forEach(function (k) { seeds.push(road[k]); });
    return seeds;
}

const T = terrain();
const SEEDS = base();
const LAYOUT = {
    id: 'live-shaped-E43S23',
    room: 'E43S23',
    terrain: T,
    controller: {x: 12, y: 8},
    sources: [{x: 42, y: 12}, {x: 8, y: 40}],
    mineral: {x: 40, y: 42, type: 'H'},
    seedStructures: SEEDS,
    seedMemory: {
        towerLayoutVersion: 7,
        towerSealLocked: 1,
        towerSealKey: 'live',
        towerHubs: [
            {x: 13, y: 41}, {x: 16, y: 43}, {x: 17, y: 31},
            {x: 28, y: 18}, {x: 11, y: 18}, {x: 30, y: 27},
        ],
    },
};

function keyOf(o) { return o.type + '@' + o.x + ',' + o.y; }

function present(objects) {
    const set = new Set();
    for (const o of objects || []) {
        if (!o || o.x == null || o.type === 'constructionSite') continue;
        set.add(keyOf(o));
    }
    return set;
}

function run(botDir) {
    const engine = load();
    const planned = planOnce(LAYOUT, engine, botDir, {maxTicks: 300, noLabJump: true});
    return present(planned.objects);
}

let failed = 0;
function assert(cond, msg) {
    if (!cond) {
        failed++;
        console.error('FAIL ' + msg);
    }
}

const dev = run(DEV);
const pr = run(PR);
let prRoad = 0;
let devRoad = 0;
let roads = 0;
for (let i = 0; i < SEEDS.length; i++) {
    const k = keyOf(SEEDS[i]);
    if (SEEDS[i].type === 'road') {
        roads++;
        if (!dev.has(k)) devRoad++;
        if (!pr.has(k)) prRoad++;
        continue;
    }
    if (dev.has(k) && !pr.has(k)) assert(false, 'PR removed built ' + k + ' that dev kept');
}
const cap = Math.ceil(devRoad * 1.05);
assert(prRoad <= cap, 'PR road removals ' + prRoad + ' exceed 5% over dev ' + devRoad + ' (cap ' + cap + ')');
console.log('seeded roads ' + roads + ' removals pr=' + prRoad + ' dev=' + devRoad);
if (failed) {
    console.error(failed + ' assertion(s) failed');
    process.exit(1);
}
console.log('live-shaped replan ok (not the official 24-room snapshot)');
