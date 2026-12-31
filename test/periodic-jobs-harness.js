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
    check(closed.indexOf(13) !== -1, 'grafana tick 13 is reserved');
    check(closed.length === 3, 'exactly three reserved phases by default, got ' + closed.length);
    check(jobs.isEnergyLedgerTick(6) && jobs.isEnergyLedgerTick(7), 'energy ledger ticks identified');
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

function closedPhases() {
    const closed = [];
    for (let t = 0; t < 20; t++) if (!jobs.tickOpen(t)) closed.push(t);
    return closed;
}

function testOverrideOntoEnergyTick() {
    // Grafana overridden onto the energy snapshot tick: the ledger relocates
    // to its fallback pair 16/17 so the two never share a tick.
    global.GRAFANA_PHASE = 6;
    jobs._resetForTest();
    check(jobs.grafanaPhase(20) === 6, 'grafana phase is 6 under GRAFANA_PHASE=6');
    check(!jobs.tickOpen(6), 'grafana on 6 keeps 6 reserved');
    check(jobs.tickOpen(7), 'energy close 7 is free once the ledger relocates');
    check(!jobs.tickOpen(16) && !jobs.tickOpen(17), 'relocated ledger pair 16/17 reserved');
    check(jobs.tickOpen(13), 'old grafana slot is free');
    check(jobs.isEnergyLedgerTick(16) && jobs.isEnergyLedgerTick(17), 'ledger samples on 16/17');
    check(!jobs.isEnergyLedgerTick(6), 'ledger no longer samples on grafana tick 6');
    check(jobs.isGrafanaTick(6), 'grafana publishes on 6');
    check(JSON.stringify(closedPhases()) === JSON.stringify([6, 16, 17]),
        'GRAFANA_PHASE=6 closes exactly [6,16,17], got ' + JSON.stringify(closedPhases()));
    delete global.GRAFANA_PHASE;
    jobs._resetForTest();

    // Symmetric case: Grafana onto the energy close tick.
    global.GRAFANA_PHASE = 7;
    jobs._resetForTest();
    check(!jobs.tickOpen(7), 'grafana on 7 keeps 7 reserved');
    check(jobs.tickOpen(6), 'energy snapshot 6 is free once the ledger relocates');
    check(!jobs.tickOpen(16) && !jobs.tickOpen(17), 'relocated ledger pair 16/17 reserved (7)');
    check(jobs.tickOpen(13), 'old grafana slot is free (7)');
    check(jobs.isEnergyLedgerTick(16) && jobs.isEnergyLedgerTick(17), 'ledger samples on 16/17 (7)');
    check(!jobs.isEnergyLedgerTick(7), 'ledger no longer samples on grafana tick 7');
    check(JSON.stringify(closedPhases()) === JSON.stringify([7, 16, 17]),
        'GRAFANA_PHASE=7 closes exactly [7,16,17], got ' + JSON.stringify(closedPhases()));
    delete global.GRAFANA_PHASE;
    jobs._resetForTest();
}

function testLedgerNeverOverlapsGrafana() {
    // Every override, including the fallback pair 16/17 itself, keeps the
    // ledger's two phases distinct from each other and from Grafana.
    for (let p = 0; p < 20; p++) {
        global.GRAFANA_PHASE = p;
        jobs._resetForTest();
        const ledger = jobs.ledgerPhases(20);
        check(ledger.length === 2 && ledger[0] !== ledger[1],
            'ledger has two distinct phases under GRAFANA_PHASE=' + p);
        check(ledger.indexOf(jobs.grafanaPhase(20)) === -1,
            'ledger never shares the grafana tick under GRAFANA_PHASE=' + p);
        for (let t = 0; t < 20; t++) {
            check(!(jobs.isGrafanaTick(t) && jobs.isEnergyLedgerTick(t)),
                'grafana and ledger overlap at t=' + t + ' under GRAFANA_PHASE=' + p);
        }
        check(closedPhases().length === 3,
            'exactly three reserved phases under GRAFANA_PHASE=' + p);
    }
    delete global.GRAFANA_PHASE;
    jobs._resetForTest();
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

function testCollectionSharesWithinCombinedCap() {
    jobs._resetForTest();
    // Collection alone, then alongside one other slice: 1.5 + 1.5 = 3 CPU.
    check(jobs.claimKind(jobs.KIND.COLLECT, 1), 'collection claims an open tick');
    check(jobs.claimKind(jobs.KIND.COLLECT, 1), 'collection may re-claim its tick');
    check(jobs.claimKind(jobs.KIND.LEDGER, 1), 'ledger step may share a tick with one collection slice');
    check(!jobs.claimKind(jobs.KIND.MARKET, 1), 'market still excluded once ledger owns the tick');
    check(jobs.claimedCpu(1) <= jobs.COMBINED_CPU_CAP,
        'combined periodic cost on tick 1 stays within cap, got ' + jobs.claimedCpu(1));

    // A slice that would push the combined cost over the cap yields.
    check(jobs.claimKind(jobs.KIND.LEDGER, 2, 2), 'ledger claims tick 2 with a 2 CPU slice');
    check(!jobs.claimKind(jobs.KIND.COLLECT, 2), 'collection yields when combined cost would exceed 3 CPU');
    check(jobs.claimedCpu(2) === 2, 'rejected collection adds no cost, got ' + jobs.claimedCpu(2));

    check(jobs.claimKind(jobs.KIND.MARKET, 3), 'market claims tick 3');
    check(jobs.claimKind(jobs.KIND.COLLECT, 3), 'collection shares tick 3 with market within the cap');
    check(!jobs.claimKind(jobs.KIND.LEDGER, 3), 'ledger cannot join market on tick 3');

    check(jobs.claimKind(jobs.KIND.COLLECT, 4, 2), 'collection claims tick 4 with a 2 CPU slice');
    check(!jobs.claimKind(jobs.KIND.MARKET, 4), 'market yields to a 2 CPU collection slice (2 + 1.5 > 3)');

    // Reserved ticks are never claimable by collection, including relocated ones.
    check(!jobs.claimKind(jobs.KIND.COLLECT, 6), 'collection refuses energy ledger tick 6');
    check(!jobs.claimKind(jobs.KIND.COLLECT, 7), 'collection refuses energy ledger tick 7');
    check(!jobs.claimKind(jobs.KIND.COLLECT, 13), 'collection refuses grafana tick 13');

    global.GRAFANA_PHASE = 6;
    jobs._resetForTest();
    check(!jobs.claimKind(jobs.KIND.COLLECT, 6), 'collection refuses grafana tick 6 under override');
    check(!jobs.claimKind(jobs.KIND.COLLECT, 16), 'collection refuses relocated ledger tick 16');
    check(!jobs.claimKind(jobs.KIND.COLLECT, 17), 'collection refuses relocated ledger tick 17');
    check(jobs.claimKind(jobs.KIND.COLLECT, 7), 'collection may use freed tick 7');
    delete global.GRAFANA_PHASE;
    jobs._resetForTest();

    // Sweep: no tick in a cycle ever carries more than the combined cap.
    const kinds = [jobs.KIND.COLLECT, jobs.KIND.LEDGER, jobs.KIND.MARKET];
    for (let t = 100; t < 120; t++) {
        for (let i = 0; i < kinds.length; i++) jobs.claimKind(kinds[i], t);
        check(jobs.claimedCpu(t) <= jobs.COMBINED_CPU_CAP,
            'combined periodic cost within cap at t=' + t + ', got ' + jobs.claimedCpu(t));
        if (!jobs.tickOpen(t)) check(jobs.claimedCpu(t) === 0, 'reserved tick carries no claims at t=' + t);
    }
    jobs._resetForTest();
}

// Sweep every GRAFANA_PHASE override: no job kind (collection included) ever claims
// the grafana tick or a ledger tick, and every other tick stays claimable.
function testCollectionNeverOnReservedTicks() {
    const kinds = [jobs.KIND.COLLECT, jobs.KIND.LEDGER, jobs.KIND.MARKET];
    for (let p = -1; p < 20; p++) {
        if (p < 0) delete global.GRAFANA_PHASE;
        else global.GRAFANA_PHASE = p;
        jobs._resetForTest();
        for (let t = 100; t < 140; t++) {
            const grafanaTick = jobs.isGrafanaTick(t);
            const ledgerTick = jobs.isEnergyLedgerTick(t);
            check(!(grafanaTick && ledgerTick),
                'grafana and ledger overlap at t=' + t + ' override=' + p);
            for (let k = 0; k < kinds.length; k++) {
                jobs._resetForTest();
                const got = jobs.claimKind(kinds[k], t);
                check(got === (!grafanaTick && !ledgerTick),
                    kinds[k] + ' claim=' + got + ' at t=' + t + ' override=' + p);
            }
        }
        check(closedPhases().length === 3, 'exactly three reserved phases under override=' + p);
    }
    delete global.GRAFANA_PHASE;
    jobs._resetForTest();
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
testLedgerNeverOverlapsGrafana();
testLedgerMarketMutex();
testCollectionSharesWithinCombinedCap();
testCollectionNeverOnReservedTicks();
testEmpireSyncAvoidsGrafana();

if (failed) {
    console.error('periodic-jobs-harness: ' + failed + ' failed');
    process.exit(1);
}
console.log('periodic-jobs-harness: ok');
