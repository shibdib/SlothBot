'use strict';
/*
 * Shared periodic-job schedule: Grafana, both energy-ledger ticks, and every
 * other periodic job never share a tick, including GRAFANA_PHASE overrides.
 * Run: node -r ./test/screeps-resolve.js -r ./test/screeps-globals.js test/periodic-jobs-harness.js
 */
require('./screeps-globals');
const assert = require('assert');
const jobs = require('../default/modules/module.periodicJobs.js');
const memoryPersist = require('../default/modules/module.memoryPersist.js');

let failed = 0;
function check(cond, msg) {
    if (!cond) {
        failed++;
        console.error('FAIL ' + msg);
    }
}

function testReservedDefaults() {
    const closed = [];
    for (let t = 0; t < 20; t++) {
        if (!jobs.tickOpen(t)) closed.push(t);
    }
    check(closed.indexOf(6) !== -1, 'energy snapshot tick 6 is reserved');
    check(closed.indexOf(7) !== -1, 'energy close tick 7 is reserved');
    check(closed.indexOf(11) !== -1 && closed.indexOf(12) !== -1, 'extra ledger pair 11/12 is reserved');
    check(closed.indexOf(16) !== -1 && closed.indexOf(17) !== -1, 'extra ledger pair 16/17 is reserved');
    check(closed.indexOf(13) !== -1, 'grafana tick 13 is reserved');
    check(closed.length === 7, 'ledger slots plus grafana are reserved, got ' + closed.length);
    check(jobs.isEnergyLedgerTick(6) && jobs.isEnergyLedgerTick(7), 'energy ledger ticks identified');
    check(jobs.isEnergyLedgerTick(11) && jobs.isEnergyLedgerTick(12), 'extra ledger pair 11/12 identified');
    check(jobs.isEnergyLedgerTick(16) && jobs.isEnergyLedgerTick(17), 'extra ledger pair 16/17 identified');
    check(jobs.isGrafanaTick(13) && jobs.isGrafanaTick(33), 'grafana ticks identified');
    check(jobs.tickOpen(1) && jobs.tickOpen(15) && jobs.tickOpen(0), 'gameplay ticks stay open');
}

function testAgreesWithStatsPhase() {
    for (let t = 0; t < 40; t++) {
        const grafana = memoryPersist.statsWriteDue(t, 1000, true, 20);
        check(jobs.isGrafanaTick(t) === grafana,
            'isGrafanaTick agrees with statsWriteDue at t=' + t);
        if (grafana) check(!jobs.tickOpen(t), 'grafana tick is not open at t=' + t);
    }
}

function testGrafanaOverride() {
    global.GRAFANA_PHASE = 3;
    jobs._resetForTest();
    try {
        check(jobs.grafanaPhase(20) === 3, 'grafanaPhase follows GRAFANA_PHASE=3');
        check(!jobs.tickOpen(3) && !jobs.tickOpen(23), 'phase 3 reserved under override');
        check(jobs.tickOpen(13), 'default grafana 13 is open when overridden');
        check(!jobs.tickOpen(6) && !jobs.tickOpen(7), 'energy ledger ticks stay reserved');
        check(memoryPersist.statsWriteDue(23, 1000, true, 20), 'statsWriteDue still on 3');
        check(!jobs.tickOpen(23), 'overridden grafana tick still vetoes other jobs');
    } finally {
        delete global.GRAFANA_PHASE;
        jobs._resetForTest();
    }
}

function testOverrideOntoEnergyTick() {
    global.GRAFANA_PHASE = 6;
    jobs._resetForTest();
    try {
        check(!jobs.tickOpen(6), 'grafana+energy snapshot still reserved');
        check(!jobs.tickOpen(7), 'energy close still reserved');
        check(jobs.tickOpen(13), 'old grafana slot is free');
        const closed = [];
        for (let t = 0; t < 20; t++) if (!jobs.tickOpen(t)) closed.push(t);
        check(closed.indexOf(6) !== -1 && closed.indexOf(7) !== -1,
            'collision of grafana onto 6 still leaves 6 and 7 closed');
    } finally {
        delete global.GRAFANA_PHASE;
        jobs._resetForTest();
    }
}

function testLedgerMarketMutex() {
    jobs._resetForTest();
    global.Game = {time: 1};
    check(jobs.claimKind(jobs.KIND.LEDGER, 1), 'ledger claims an open tick');
    check(!jobs.claimKind(jobs.KIND.MARKET, 1), 'market cannot share the ledger tick');
    check(jobs.claimKind(jobs.KIND.LEDGER, 1), 'same kind may re-claim');
    check(jobs.claimKind(jobs.KIND.MARKET, 2), 'market claims the next open tick');
    check(!jobs.claimKind(jobs.KIND.LEDGER, 2), 'ledger cannot share the market tick');
    check(!jobs.claimKind(jobs.KIND.LEDGER, 6), 'neither kind claims a reserved tick');
    check(!jobs.claimKind(jobs.KIND.MARKET, 13), 'market does not claim grafana');
}

function testEmpireSyncAvoidsGrafana() {
    jobs._resetForTest();
    const hits = [];
    for (let t = 0; t < 200; t++) {
        if (jobs.empireSyncDue(t)) hits.push(t);
    }
    check(hits.length === 4, 'empire sync once per 50 ticks in 200, got ' + hits.length);
    check(hits.every((t) => t % 20 !== 13), 'empire sync never on grafana 13');
    check(hits.every((t) => t % 20 !== 6 && t % 20 !== 7), 'empire sync never on energy ledger');
    global.GRAFANA_PHASE = 0;
    jobs._resetForTest();
    try {
        const ov = [];
        for (let t = 0; t < 100; t++) if (jobs.empireSyncDue(t)) ov.push(t);
        check(ov.every((t) => t % 20 !== 0), 'empire sync moves off GRAFANA_PHASE=0');
        check(ov.every((t) => jobs.tickOpen(t)), 'empire sync stays on open ticks under override');
    } finally {
        delete global.GRAFANA_PHASE;
        jobs._resetForTest();
    }
}

testReservedDefaults();
testAgreesWithStatsPhase();
testGrafanaOverride();
testOverrideOntoEnergyTick();
testLedgerMarketMutex();
testEmpireSyncAvoidsGrafana();

if (failed) {
    console.error('periodic-jobs-harness: ' + failed + ' failed');
    process.exit(1);
}
console.log('periodic-jobs-harness: ok');
