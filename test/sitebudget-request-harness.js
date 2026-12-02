'use strict';
/*
 * siteBudget.request() placement math is unchanged; the diagnostic snapshot
 * is built only if a caller reads req.snapshot. No Screeps VM.
 * Run: node test/sitebudget-request-harness.js
 */
const assert = require('assert');
const path = require('path');
const Module = require('module');

const ROOT = path.resolve(__dirname, '..');
let utilsCalls = 0;
const origLoad = Module._load;
Module._load = function (request) {
    if (request === 'planUtils') {
        return {
            globalConstructionSiteLimit: () => 100,
            maxConstructionSitesPerRoom: () => 10,
            countGlobalConstructionSites: () => { utilsCalls++; return 20; },
            countRoomConstructionSites: () => { utilsCalls++; return 2; },
            countRoomConstructionSitesOfType: () => 0,
            globalConstructionSiteBudget: () => 80,
            roomConstructionSiteBudget: () => 8,
            canPlaceConstructionSite: () => true,
            tryCreateConstructionSite: () => 0,
            invalidateRoomConstructionSiteCache: () => {},
        };
    }
    if (request === 'planDoc') {
        return origLoad.call(this, path.join(ROOT, 'default/modules/roomPlanner/planDoc.js'));
    }
    if (request === 'planFlag') return {isPlannerShadow: () => false};
    if (request === 'bodyHelpers') {
        return {
            bootstrapDefersStructure: () => false,
            roomBootstrapping: () => false,
        };
    }
    return origLoad.apply(this, arguments);
};

global.Game = {
    time: 1000,
    rooms: {W1N1: {name: 'W1N1'}},
    map: {getRoomTerrain: () => ({get: () => 0})},
};
global.OK = 0;
global.ERR_FULL = -8;
global.ERR_INVALID_TARGET = -10;
global.ERR_RCL_NOT_ENOUGH = -14;
global.STRUCTURE_ROAD = 'road';
global.STRUCTURE_EXTRACTOR = 'extractor';

const budget = require(path.join(ROOT, 'default/modules/roomPlanner/planSiteBudget.js'));

let failed = 0;
function check(name, cond) {
    if (!cond) {
        failed++;
        console.error('FAIL ' + name);
    }
}

const room = {name: 'W1N1'};

function testRequestMath() {
    Game.time = 1000;
    const ext = budget.request(room, 'extensions', 5);
    check('extensions allowed 5 in an empty room with roomBudget 8', ext.allowed === 5 && ext.ok === true && ext.code === null);
    check('extensions want is 5', ext.want === 5);
    check('rawBudget is 8', ext.rawBudget === 8);

    budget.reserve(room, 'extensions', 5);
    const roads = budget.request(room, 'roads', 5, {layoutPending: true});
    // Higher reserve 5 + layout residual max(0, 3-5)=0 → 8-5-0=3
    check('roads see higher-priority reserve', roads.allowed === 3 && roads.ok === true);
    check('roads reservedHigher is 5', roads.reservedHigher === 5);

    const none = budget.request(room, 'roads', 5, {layoutPending: true, applySteadyReserve: true});
    check('roads still allowed 3 with layout pending (policy residual 0)', none.allowed === 3);

    Game.time = 1001;
    const full = budget.request(room, 'spawn', 1);
    budget.reserve(room, 'spawn', 8);
    const denied = budget.request(room, 'roads', 4);
    check('roads denied when room budget is reserved', denied.allowed === 0 && denied.ok === false);
    check('denial code is BUDGET_RESERVED_FOR_HIGHER or SITE_BUDGET_ROOM',
        denied.code === 'BUDGET_RESERVED_FOR_HIGHER' || denied.code === 'SITE_BUDGET_ROOM');
}

function testSnapshotLazy() {
    Game.time = 2000;
    utilsCalls = 0;
    const req = budget.request(room, 'towers', 1);
    const afterRequest = utilsCalls;
    check('request() hits world counters', afterRequest > 0);
    const desc = Object.getOwnPropertyDescriptor(req, 'snapshot');
    check('snapshot is a getter, not an eager object', !!(desc && desc.get) && !req._snapshotCache);
    const mid = utilsCalls;
    check('unread snapshot does not walk layers', mid === afterRequest);
    const snap = req.snapshot;
    check('reading snapshot still returns byLayer', !!(snap && snap.byLayer && snap.byLayer.towers));
    check('reading snapshot still returns raw budget', snap.raw && snap.raw.roomBudget === 8);
    check('first snapshot read walks layers (extra counter calls)', utilsCalls > mid);
    const afterFirst = utilsCalls;
    const snap2 = req.snapshot;
    check('second snapshot read is cached', snap2 === snap && utilsCalls === afterFirst);
}

function testTryPlaceUnchanged() {
    Game.time = 3000;
    const pos = {x: 10, y: 10, roomName: 'W1N1', checkForWall: () => false};
    const ok = budget.tryPlace(room, 'extensions', pos, 'extension');
    check('tryPlace still succeeds when budget remains', ok.ok === true && ok.result === 0 && ok.code === null);
    check('tryPlace request is present', !!(ok.request && ok.request.ok));

    Game.time = 3001;
    budget.reserve(room, 'spawn', 8);
    const full = budget.tryPlace(room, 'roads', pos, 'road', {layoutPending: true});
    check('tryPlace still returns ERR_FULL when higher layers hold the room cap',
        full.ok === false && full.result === -8);
    check('tryPlace still attaches the request denial', !!(full.request && full.request.ok === false));
}

testRequestMath();
testSnapshotLazy();
testTryPlaceUnchanged();

if (failed) {
    console.error(failed + ' failed');
    process.exit(1);
}
console.log('sitebudget-request-harness: ok');
