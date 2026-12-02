/*
 * Energy sinks the stats used to miss, offensive room gates, siege backoff,
 * and invader-core squad size. Does not need the Screeps VM.
 * Run: node test/energy-offense-harness.js
 */

'use strict';

const fs = require('fs');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');
const sinks = require(path.join(ROOT, 'default/modules/energySinks.js'));
const gate = require(path.join(ROOT, 'default/modules/offensiveGate.js'));

let failed = 0;
function assert(cond, msg) {
    if (!cond) {
        failed++;
        console.error('FAIL ' + msg);
    }
}

function testMarketAndWriteoff() {
    assert(sinks.storedEnergyEquiv('energy', 1000) === 1000, 'energy cargo is itself');
    assert(sinks.storedEnergyEquiv('battery', 50) === 540, '50 batteries are 540 stored energy');
    assert(sinks.storedEnergyEquiv('H', 1000) === 0, 'a mineral sale is not stored energy');
    assert(sinks.marketPayloadDelta('energy', 800, true) === 800, 'an energy sale is spent');
    assert(sinks.marketPayloadDelta('energy', 800, false) === -800, 'an energy buy is income');
    assert(sinks.marketPayloadDelta('battery', 50, true) === 540, 'a battery sale leaves the stock');

    assert(sinks.unamortizedSpawn(1500, 0, 1500, 1500) === 0, 'a full life is already amortized');
    assert(sinks.unamortizedSpawn(1500, 100, 850, 1500) === 750, 'a half life writes off half the body');
    assert(sinks.unamortizedSpawn(2000, 10, 10, 1500) === 2000, 'a death at birth writes off the whole body');
    assert(sinks.unamortizedSpawn(0, 0, 10, 1500) === 0, 'a free body writes off nothing');
    assert(sinks.unamortizedSpawn(1300, 0, 600, 600) === 0, 'a full claim life is already amortized');
    assert(sinks.unamortizedSpawn(1300, 0, 0, 600) === 1300, 'a claim death at birth writes off the whole body');
    assert(sinks.unamortizedSpawn(1300, 0, 300, 600) === 650, 'half a claim life writes off half');
    assert(sinks.unamortizedSpawn(1300, 0, 600, 1500) === 780, 'the same death on a 1500 life would still write off 60%');

    const bumps = [];
    global.bumpEnergyExpense = (kind, room, amount) => bumps.push({kind, room, amount});
    const mem = {_ec: 3000, _eb: 0, colony: 'E49S24'};
    assert(sinks.noteCreepWriteoff(mem, 500) === 2000, 'writeoff is the unlived third');
    assert(bumps.length === 1 && bumps[0].kind === 'attrition' && bumps[0].room === 'E49S24' && bumps[0].amount === 2000, 'writeoff bumps attrition on the colony');

    global.CREEP_LIFE_TIME = 1500;
    bumps.length = 0;
    const claimFull = sinks.noteCreepWriteoff({_ec: 600, _eb: 0, _el: 600, colony: 'E49S24'}, 600);
    assert(claimFull === 0 && bumps.length === 0, 'a claim body that lived 600 writes off nothing, got ' + claimFull);
    const claimHalf = sinks.noteCreepWriteoff({_ec: 1200, _eb: 100, _el: 600, colony: 'E8N8'}, 400);
    assert(claimHalf === 600, '300 ticks of a 600 claim life writes off half, not the 1500 share, got ' + claimHalf);
    assert(bumps.length === 1 && bumps[0].kind === 'attrition' && bumps[0].room === 'E8N8' && bumps[0].amount === 600, 'the claim write-off bumps that colony');
    assert(sinks.unamortizedSpawn(1200, 100, 400, 1500) === 960, 'that same death amortized over 1500 would write off 960');
    const claimBirth = sinks.noteCreepWriteoff({_ec: 600, _eb: 0, _el: 600, colony: 'E49S24'}, 0);
    assert(claimBirth === 600, 'a claim death at birth still writes off the whole body, got ' + claimBirth);
    bumps.length = 0;
    const recycledClaim = sinks.noteCreepWriteoff({_ec: 600, _eb: 0, _el: 600, recycling: true, colony: 'E49S24'}, 0);
    const recycledPlain = sinks.noteCreepWriteoff({_ec: 1500, _eb: 0, recycling: true, colony: 'E10N10'}, 100);
    assert(recycledClaim === 0 && recycledPlain === 0 && bumps.length === 0, 'a recycling creep writes off nothing');
    delete global.CREEP_LIFE_TIME;

    sinks.resetDealt();
    const cursor = {};
    const history = sinks.noteMarketLists(
        [{transactionId: 'old', resourceType: 'energy', amount: 9000, from: 'E1N1', to: 'E2N2', order: {id: 'o'}}],
        [],
        cursor,
        5
    );
    assert(history.terminal === 0 && cursor.out === 'old', 'the first market sight does not replay history');

    sinks.noteDealt('E1N1', 'energy', 4000, 6);
    bumps.length = 0;
    const dealt = sinks.noteMarketLists(
        [
            {transactionId: 'new', resourceType: 'energy', amount: 4000, from: 'E1N1', to: 'E8N8', order: {id: 'd'}},
            {transactionId: 'old', resourceType: 'energy', amount: 1, from: 'E1N1', to: 'E2N2', order: {id: 'o'}},
        ],
        [],
        cursor,
        6
    );
    assert(dealt.terminal === 0 && bumps.length === 0, 'an active deal is not counted again from the transaction list');

    cursor.in = 'older-in';
    const passive = sinks.noteMarketLists(
        [
            {transactionId: 'fill', resourceType: 'energy', amount: 2500, from: 'E1N1', to: 'E9N9', order: {id: 's'}},
            {transactionId: 'new'},
        ],
        [
            {transactionId: 'buy', resourceType: 'battery', amount: 50, to: 'E1N1', from: 'E3N3', order: {id: 'b'}},
            {transactionId: 'older-in'},
        ],
        cursor,
        7
    );
    assert(passive.terminal === 2500 - 540, 'a passive energy sale and a battery buy net in the terminal bag, got ' + passive.terminal);
    assert(bumps.some(b => b.kind === 'terminal' && b.amount === 2500), 'the passive sale bumps the sender');
    assert(bumps.some(b => b.kind === 'terminal' && b.amount === -540), 'the battery buy credits the receiver');

    bumps.length = 0;
    sinks.noteMarketLists(
        [{transactionId: 'send', resourceType: 'energy', amount: 5000, from: 'E1N1', to: 'E2N2'}],
        [],
        cursor,
        8
    );
    assert(bumps.length === 0, 'an owned terminal.send has no market order and is left to the send hook');
}

function testGate() {
    assert(gate.ENERGY_FLOOR === 150000, 'offensive floor is 150k');
    assert(gate.SPAWN_CAP === 1, 'one offensive spawn per room');
    const rich = {energy: 150000, rampartMin: 200000, rampartTarget: 200000};
    assert(gate.roomEligible(rich) === true, '150k and a quiet origin may spawn offense');
    assert(gate.roomEligible({energy: 149999, rampartMin: 9e6, rampartTarget: 1e6}) === false, 'under 150k is gated');
    assert(gate.roomEligible({energy: 400000, rampartMin: 199999, rampartTarget: 200000}) === true, 'our own rampart state is not a gate');
    assert(gate.roomEligible({energy: 400000, threat: 'under attack'}) === false, 'a threatened origin is gated');
    assert(gate.roomEligible({energy: 0, rampartMin: 0, rampartTarget: 1e6, defense: true}) === true, 'defense ignores the gate');
    assert(gate.roomEligible({energy: 400000, rampartMin: 0, rampartTarget: 0}) === true, 'no rampart target does not block a rich room');

    assert(gate.canStartSpawn({offensive: true, energy: 200000, rampartMin: 10, rampartTarget: 10, busy: 0}) === true, 'an idle eligible room can start');
    assert(gate.canStartSpawn({offensive: true, energy: 200000, rampartMin: 10, rampartTarget: 10, busy: 1}) === false, 'a busy room does not start a second offensive spawn');
    assert(gate.canStartSpawn({offensive: false, energy: 0, busy: 3}) === true, 'economy spawns are not capped');

    const squad = {role: 'longbowSquad', operation: 'roomDenial'};
    assert(gate.isOffensiveWork(squad, false) === true, 'a room-denial squad is offensive');
    assert(gate.isOffensiveWork(squad, true) === false, 'the same squad defending an owned room is not');
    assert(gate.isOffensiveWork({role: 'defender', operation: 'guard'}, false) === false, 'a defender is never offensive');
    assert(gate.isOffensiveWork({role: 'scout', operation: 'roomDenial'}, false) === false, 'a scout is not an offensive body');
    assert(gate.isOffensiveWork({role: 'longbow', operation: 'harass'}, false) === true, 'harass longbows are offensive');
    assert(gate.isOffensiveWork({role: 'longbowSquad', operation: 'borderPatrol'}, false) === false, 'border-patrol squads are defense, not offense');
    assert(gate.isOffensiveWork({role: 'longbow', operation: 'borderPatrol'}, false) === false, 'a border-patrol longbow is not gated by the offensive origin gate');
    assert(gate.roomEligible({energy: 400000, threat: 'recently attacked'}) === false, 'a recent attack still blocks offense');
    assert(gate.isOffensiveWork({role: 'longbow', operation: 'stronghold'}, false) === true, 'stronghold stays gated under the same floor');
    assert(gate.isOffensiveWork({role: 'longbow', operation: 'harass'}, false) === true, 'harass stays gated under the same floor');
    assert(gate.isOffensiveWork({role: 'longbowSquad', operation: 'stronghold'}, false) === true, 'stronghold squads are offensive');
    assert(gate.isOffensiveWork({role: 'SKAttacker', operation: 'remote'}, false) === false, 'source-keeper work is not this gate');
}

function testCoresAndAbort() {
    const l2 = gate.coreSquadPlan(2, 1, 600, 8);
    assert(l2.waitFor === 2 && l2.escalate === false && l2.waveLimit === 2, 'an L2 core stays a duo for two waves, got ' + JSON.stringify(l2));
    const l2towers = gate.coreSquadPlan(2, 6, 4000, 4);
    assert(l2towers.waitFor === 2, 'tower count does not promote an L2');
    const l3 = gate.coreSquadPlan(3, 3, 1800, 4);
    assert(l3.waitFor === 4 && l3.escalate === false && l3.waveLimit === 3, 'an L3 with three towers is a quad and does not promote further');
    const l3duo = gate.coreSquadPlan(3, 1, 600, 4);
    assert(l3duo.waitFor === 2 && l3duo.waveLimit === 3, 'a one-tower L3 stays a duo');
    const l4 = gate.coreSquadPlan(4, 1, 600, 2);
    assert(l4.base === 2 && l4.waitFor === 4 && l4.escalate === true && l4.waveLimit === 4, 'L4+ may promote a duo once and stops at four waves');
    const l5 = gate.coreSquadPlan(5, 6, 3600, 0);
    assert(l5.base === 4 && l5.waitFor === 4 && l5.waveLimit === 4, 'a towered L5 is a quad without a further step');
    const unknown = gate.coreSquadPlan(null, 6, 3600, 8);
    assert(unknown.base === 4 && unknown.escalate === false && unknown.waveLimit === 4, 'an unseen core uses towers and does not escalate');

    const op = {type: 'stronghold', waves: 0, waveLimit: 8};
    assert(gate.applyCoreWaveLimit(op, l2) === 2 && op.waveLimit === 2, 'a fresh L2 op takes the small wave cap');
    op.waves = 3;
    op.waveLimit = 8;
    assert(gate.applyCoreWaveLimit(op, l2) === 3, 'a cap does not erase waves already sent');
    const manual = {manual: true, waveLimit: 8, waves: 0};
    assert(gate.applyCoreWaveLimit(manual, l2) === 8, 'a manual op keeps its wave limit');

    const fresh = {type: 'roomDenial', routeLosses: 7, waves: 0};
    assert(gate.shouldAbortSiege(fresh, 1000) === false, 'seven losses still get another try');
    fresh.routeLosses = 8;
    assert(gate.shouldAbortSiege(fresh, 1000) === true, 'eight losses and no wave abort');
    fresh.waves = 1;
    assert(gate.shouldAbortSiege(fresh, 1000) === false, 'a landed wave is not a no-wave abort');
    fresh.waves = 0;
    fresh.manual = true;
    assert(gate.shouldAbortSiege(fresh, 1000) === false, 'a manual siege is not aborted');
    delete fresh.manual;
    fresh.nukeLaunched = true;
    assert(gate.shouldAbortSiege(fresh, 1000) === false, 'a launched nuke holds the siege');
    delete fresh.nukeLaunched;
    fresh.dDay = 5000;
    assert(gate.shouldAbortSiege(fresh, 1000) === false, 'a future impact holds the siege');
    assert(gate.shouldAbortSiege({type: 'guard', routeLosses: 20, waves: 0}, 1000) === false, 'guard is not this abort');

    const stalled = {type: 'roomDenial', tick: 1000, waves: 0, routeLosses: 2};
    assert(gate.siegeAbortReason(stalled, 3999) === '', '2999 ticks is still inside the window');
    assert(gate.siegeAbortReason(stalled, 4000) === 'stall', '3000 ticks with no launch is a stall');
    assert(gate.shouldAbortSiege(stalled, 4000) === true, 'a stall aborts');
    stalled.launchTick = 2500;
    assert(gate.siegeAbortReason(stalled, 9000) === '', 'a squad that left home is not a stall');
    delete stalled.launchTick;
    stalled.lastWave = 3000;
    assert(gate.siegeLaunched(stalled) === true, 'lastWave counts as a launch');
    delete stalled.lastWave;
    stalled.bodyFails = 19;
    stalled.tick = 3900;
    assert(gate.siegeAbortReason(stalled, 4000) === '', '19 body failures still get another try');
    stalled.bodyFails = 20;
    assert(gate.siegeAbortReason(stalled, 4000) === 'body', '20 body failures abort before the time window');
    stalled.launchTick = 3950;
    assert(gate.siegeAbortReason(stalled, 4000) === '', 'body failures after a launch do not abort the wave');
    delete stalled.launchTick;
    stalled.manual = true;
    assert(gate.siegeAbortReason(stalled, 9000) === '', 'a manual stall is not aborted');

    assert(gate.downgradeStall('stall', 'roomDenial', true) === true, 'a stalled denial with a remote is downgraded');
    assert(gate.downgradeStall('body', 'roomDenial', true) === true, 'a body-fail denial with a remote is downgraded');
    assert(gate.downgradeStall('stall', 'roomDenial', false) === false, 'no remote means the op is deleted');
    assert(gate.downgradeStall('losses', 'roomDenial', true) === false, 'route losses still delete');
    assert(gate.downgradeStall('stall', 'stronghold', true) === false, 'a stronghold stall does not become remote denial');
    assert(gate.STALL_TICKS === 3000 && gate.BODY_FAIL_ABORT === 20, 'stall window and body-fail cap');

    const whyIntel = {};
    gate.applyDenialBackoff(whyIntel, 1000, 2, 0);
    gate.tagDenialWhy(whyIntel, 'stall');
    assert(whyIntel.denialWhy === 'stall' && whyIntel.denialUntil === 2500, 'the stall reason is stored on intel');
    gate.clearDenialBackoff(whyIntel);
    assert(whyIntel.denialWhy == null, 'a landed wave clears the stall reason');

    assert(gate.nextDenialDelay(0) === 1500, 'the first backoff is one attack cooldown');
    assert(gate.nextDenialDelay(1500) === 3000, 'the second backoff doubles');
    assert(gate.nextDenialDelay(12000) === 24000, 'the delay keeps doubling');
    assert(gate.nextDenialDelay(24000) === 24000, 'the delay caps at 24000');
    const intel = {};
    const outcome = gate.applyDenialBackoff(intel, 10000, 8, 0);
    assert(outcome.delay === 1500 && outcome.until === 11500 && intel.denialUntil === 11500 && intel.denialStep === 1500, 'the outcome is stored on the target');
    const again = gate.applyDenialBackoff(intel, 20000, 8, 0);
    assert(again.delay === 3000 && again.until === 23000, 'a retry reads the previous delay');
    gate.clearDenialBackoff(intel);
    assert(intel.denialUntil == null && intel.denialStep == null, 'a landed wave clears the backoff');
}

function testWiring() {
    const read = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8');
    const spawn = read('default/modules/spawning/spawnGlobal.js');
    assert(spawn.indexOf('coreSquadPlan') !== -1 && spawn.indexOf('strongholdDecision') !== -1, 'strongholds size from the core plan and still use the wave decision');
    const build = read('default/modules/spawning/spawnBuild.js');
    assert(build.indexOf('isOffensiveRequest') !== -1 && build.indexOf('SPAWN_CAP') !== -1, 'the spawn queue caps offensive work');
    assert(build.indexOf('_ec') !== -1 && build.indexOf('_eb') !== -1, 'a new body records its cost and birth tick');
    assert(build.indexOf('_el') !== -1 && build.indexOf('CREEP_CLAIM_LIFE_TIME') !== -1, 'a claim body records its 600-tick life');
    const sinksSrc = read('default/modules/energySinks.js');
    assert(sinksSrc.indexOf('mem._el') !== -1 && sinksSrc.indexOf('mem.recycling') !== -1, 'the write-off uses the recorded life and skips a recycle');
    const graf = read('default/modules/module.grafana.js');
    assert(graf.indexOf('offensiveGatedRooms') !== -1 && graf.indexOf('denialBackoff') !== -1, 'segment 30 reports the gate and the backoff');
    assert(graf.indexOf('attrition') !== -1 && graf.indexOf('factory') !== -1 && graf.indexOf('terminal') !== -1, 'segment 30 breaks out the sink categories');
    const tracker = read('default/modules/module.energyTracker.js');
    assert(tracker.indexOf("'attrition'") !== -1, 'attrition is in the expense ring');
    const room = read('default/prototypes/prototype.room.js');
    assert(room.indexOf('invaderCoreLevel') !== -1, 'intel stores the invader core level');
    const hc = read('default/modules/highCommand/hcManageMilitary.js');
    assert(hc.indexOf('siegeAbortReason') !== -1 && hc.indexOf('downgradeStall') !== -1, 'high command aborts a stalled siege and can downgrade it');
    assert(hc.indexOf('dropSiegeQueue') !== -1, 'an abort drops the queued siege bodies');
    const squad = read('default/roles/role.longbowSquad.js');
    assert(squad.indexOf('launchTick') !== -1 && squad.indexOf('recycleLone') !== -1, 'leaving home stamps the launch, and a cancelled wave recycles');
    const utils = read('default/modules/highCommand/hcUtils.js');
    assert(utils.indexOf('denialUntil') !== -1, 'a backoff is not re-picked');
}

testMarketAndWriteoff();
testGate();
testCoresAndAbort();
testWiring();

if (failed) {
    console.error(failed + ' failed');
    process.exit(1);
}
console.log('energy-offense-harness ok');
