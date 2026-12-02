/*
 * Wave boost reservation and heal-boost production gates.
 * Does not need the Screeps VM.
 * Run: node test/siege-reserve-harness.js
 */

'use strict';

const path = require('path');
const plan = require(path.join(__dirname, '../default/modules/siegeReserve.js'));

let failed = 0;
function assert(cond, msg) {
    if (!cond) {
        failed++;
        console.error('FAIL ' + msg);
    }
}

function testReservation() {
    const duo = plan.waveNeed('melee', 2);
    assert(duo.XLHO2 === 1000 && duo.XGHO2 === 500 && duo.XUH2O === 500 && duo.XZHO2 === 750, 'a duo reserves half of a four-body wave, got ' + JSON.stringify(duo));
    const quad = plan.waveNeed('ranged', 4);
    assert(quad.XLHO2 === 2000 && quad.XKHO2 === 1000 && !quad.XUH2O, 'a ranged quad reserves a full wave of ranged boosts, got ' + JSON.stringify(quad));
    const dismantle = plan.waveNeed('dismantle', 4);
    assert(dismantle.XZH2O === 1000 && dismantle.XZHO2 === 1500 && dismantle.XLHO2 === 2000 && !dismantle.XUH2O, 'a dismantle quad reserves work and move, not attack, got ' + JSON.stringify(dismantle));

    const rooms = [
        {name: 'E37S16', launch: 0, dist: 1},
        {name: 'E35S17', launch: 1, dist: 4},
    ];
    const empty = () => ({});
    const picked = plan.pickRoom(rooms, duo, empty);
    assert(picked.name === 'E35S17', 'an empty launch room is preferred over a closer frontier, got ' + picked.name);

    const stocked = (name) => name === 'E37S16' ? {XLHO2: 1000, XGHO2: 500, XUH2O: 500, XZHO2: 750} : {};
    const readyRoom = plan.pickRoom(rooms, duo, stocked);
    assert(readyRoom.name === 'E37S16', 'a room that already holds the wave wins, got ' + readyRoom.name);

    const first = plan.decide({
        dest: 'E37S12', loadout: 'melee', waitFor: 2, now: 1000, hold: null, rooms: rooms, stocksOf: empty,
    });
    assert(first.queue === false && first.reason === 'pull' && first.hold.room === 'E35S17' && first.hold.dest === 'E37S12', 'the first siege pulls into the launch room, got ' + JSON.stringify(first));

    const second = plan.decide({
        dest: 'E38S13', loadout: 'melee', waitFor: 4, now: 1100, hold: first.hold, rooms: rooms, stocksOf: empty,
    });
    assert(second.queue === false && second.reason === 'busy' && second.hold.dest === 'E37S12', 'a second destination does not take the reservation');

    const filled = (name) => name === 'E35S17' ? {XLHO2: 1000, XGHO2: 500, XUH2O: 500, XZHO2: 800} : {};
    const go = plan.decide({
        dest: 'E37S12', loadout: 'melee', waitFor: 2, now: 1200, hold: first.hold, rooms: [], stocksOf: filled,
    });
    assert(go.queue === true && go.reason === 'ready' && go.hold.tick === 1000, 'the wave queues once that room holds the minerals, and the hold tick stays');

    const expired = plan.decide({
        dest: 'E38S13', loadout: 'ranged', waitFor: 4, now: 1000 + plan.HOLD_TICKS, hold: first.hold, rooms: rooms, stocksOf: empty,
    });
    assert(expired.hold.dest === 'E38S13', 'an expired hold can move to the next siege, got ' + expired.hold.dest);
}

function testSpawnRoomPin() {
    const rooms = [
        {name: 'E41S23', launch: 1, dist: 3},
        {name: 'E37S16', launch: 0, dist: 1},
    ];
    const need = plan.waveNeed('ranged', 4);
    const heldElsewhere = (name) => name === 'E41S23' ? Object.assign({}, need) : {};
    const pinned = plan.decide({
        dest: 'E38S13', loadout: 'ranged', waitFor: 4, now: 5000, hold: null, rooms: rooms,
        spawnRoom: 'E37S16', stocksOf: heldElsewhere,
    });
    assert(pinned.hold.room === 'E37S16' && pinned.queue === false && pinned.reason === 'pull',
        'the hold is the room the wave spawns in, not the room that already has the boosts, got ' + JSON.stringify(pinned));

    const stale = {room: 'E41S23', dest: 'E38S13', tick: 4000, need: need};
    const moved = plan.decide({
        dest: 'E38S13', loadout: 'ranged', waitFor: 4, now: 5000, hold: stale, rooms: [],
        spawnRoom: 'E37S16', stocksOf: heldElsewhere,
    });
    assert(moved.hold.room === 'E37S16' && moved.hold.tick === 5000 && moved.queue === false,
        'a fresh hold in the wrong room moves to the spawn room, got ' + JSON.stringify(moved));

    const unpinned = plan.decide({
        dest: 'E38S13', loadout: 'ranged', waitFor: 4, now: 5000, hold: null, rooms: rooms, stocksOf: heldElsewhere,
    });
    assert(unpinned.hold.room === 'E41S23', 'with no assigned room the old pick still applies');
}

function testReservedElsewhere() {
    const saved = {Memory: global.Memory, Game: global.Game};
    const need = plan.waveNeed('ranged', 4);
    global.Memory = {_boostHold: {room: 'E37S16', dest: 'E38S13', tick: 100, need: need}};
    global.Game = {time: 200, rooms: {}};
    assert(plan.reservedElsewhere('E41S23', 'XLHO2') === true, 'a holder may send reserved heal while the staging room is short');
    assert(plan.reservedElsewhere('E37S16', 'XLHO2') === false, 'the staging room itself is not a donor');
    assert(plan.reservedElsewhere('E41S23', 'XUH2O') === false, 'an unreserved boost keeps its normal floor');
    global.Game.time = 100 + plan.HOLD_TICKS;
    assert(plan.reservedElsewhere('E41S23', 'XLHO2') === false, 'an expired hold frees nobody');
    global.Memory = saved.Memory;
    global.Game = saved.Game;
}

function testHealProduction() {
    assert(plan.HEAL_WAVE === 2000, 'one heal wave is 2000 mineral');
    assert(plan.healLabTarget(872, 16944) === 'XLHO2', 'T3 under a wave is the lab target');
    assert(plan.healLabTarget(1999, 5000) === 'XLHO2', '1999 T3 is still short');
    assert(plan.healLabTarget(2000, 100) === 'LHO2', 'a short precursor is next once T3 is stocked');
    assert(plan.healLabTarget(5000, 2000) === null, 'a stocked heal chain is not forced');

    assert(plan.holdHealFeed('X', 872) === true, 'catalyst is not sold while T3 heal is short');
    assert(plan.holdHealFeed('LO', 872) === true, 'LO is not sold while T3 heal is short');
    assert(plan.holdHealFeed('XLHO2', 872) === false, 'the heal boost itself is not this sale hold');
    assert(plan.holdHealFeed('H', 872) === false, 'a base mineral still sells');
    assert(plan.holdHealFeed('X', 2000) === false, 'catalyst sells again once T3 covers a wave');
    assert(plan.holdHealFeed('LO', 5000) === false, 'LO sells again once T3 covers a wave');
}

function testBoostTier() {
    const base = {healParts: 20, bodies: 1};
    const withDamage = (damage) => Object.assign({damage: damage}, base);
    const light = plan.siegeBoostPlan({towers: 1}, 'E37S12', withDamage(180));
    assert(light.tier === 'none', 'a light dump is out-healed unboosted, got ' + JSON.stringify(light));
    const low = plan.siegeBoostPlan({towers: 1}, 'E37S12', withDamage(400));
    assert(low.tier === 't1', 'the cheapest covering tier is picked (t1), got ' + JSON.stringify(low));
    const mid = plan.siegeBoostPlan({towers: 3}, 'E37S12', withDamage(600));
    assert(mid.tier === 't2', 'the minimal viable tier is t2, not always T3, got ' + JSON.stringify(mid));
    const heavy = plan.siegeBoostPlan({towers: 6}, 'E37S12', withDamage(1800));
    assert(heavy.tier === 't3', 'a heavy dump needs T3, got ' + JSON.stringify(heavy));
    const blind = plan.siegeBoostPlan({towers: 1}, 'E37S12', {damage: 0});
    assert(blind.tier === 't3', 'no modeled damage keeps the T3 requirement, got ' + JSON.stringify(blind));

    const required = ['tough', 'heal'];
    const optional = ['ranged_attack', 'move'];
    const op = {boostDecision: 'no-boost-stock', boostDecisionTick: 5, boostShort: ['XLHO2 0/2000']};
    plan.assignSiegeBoosts(op, {towers: 1}, 'E37S12', required, optional, withDamage(180));
    assert(op.boostTier === 'none' && op.boosts === undefined && op.optionalBoosts === undefined,
        'an unboosted plan leaves boosts and optionalBoosts empty, got ' + JSON.stringify(op));
    assert(op.boostDecision === undefined, 'an unboosted plan drops a stale stock decision');
    plan.assignSiegeBoosts(op, {towers: 6}, 'E37S12', required, optional, withDamage(1800));
    assert(op.boostTier === 't3' && op.boosts.join() === required.join() && op.boosts !== required,
        'a boosted plan copies the required list, got ' + JSON.stringify(op));
    assert(op.optionalBoosts.join() === optional.join(), 'a boosted plan copies the optional list');

    const none = plan.waveNeed('ranged', 4, 'none');
    assert(Object.keys(none).length === 0, 'an unboosted wave reserves nothing, got ' + JSON.stringify(none));
    const t2 = plan.waveNeed('ranged', 4, 't2');
    assert(t2.LHO2 === 2000 && t2.GHO2 === 1000 && !t2.XLHO2 && !t2.XGHO2,
        'a t2 wave reserves LHO2 and GHO2 in place of the T3, got ' + JSON.stringify(t2));
    const t3 = plan.waveNeed('ranged', 4, 't3');
    assert(t3.XLHO2 === 2000 && t3.XGHO2 === 1000, 'a t3 wave is the unchanged T3 reservation');
}

function testTierSubstitution() {
    const t3Only = {XLHO2: 5000, XGHO2: 5000};
    const a = plan.waveNeed('ranged', 4, 't2', t3Only);
    assert(a.XLHO2 === 2000 && a.XGHO2 === 1000 && !a.LHO2 && !a.GHO2,
        'a T3-only pad covers a t2 need with its T3, got ' + JSON.stringify(a));
    const both = plan.waveNeed('ranged', 4, 't2', {XLHO2: 5000, XGHO2: 5000, LHO2: 5000, GHO2: 5000});
    assert(both.LHO2 === 2000 && both.GHO2 === 1000 && !both.XLHO2, 'the asked tier is preferred when it is stocked');
    const none = plan.waveNeed('ranged', 4, 't2', {});
    assert(none.LHO2 === 2000 && none.GHO2 === 1000, 'with nothing stocked the need names the asked tier');
    const short = plan.waveNeed('ranged', 4, 't2', {XLHO2: 1000, XGHO2: 5000});
    assert(short.LHO2 === 2000 && short.XGHO2 === 1000, 'a better tier too small to cover is not used, got ' + JSON.stringify(short));
    const t1 = plan.waveNeed('ranged', 4, 't1', {LHO2: 3000, GHO2: 3000});
    assert(t1.LHO2 === 2000 && t1.GHO2 === 1000 && !t1.LO, 'a t1 need is covered by a stocked t2');
    const t1none = plan.waveNeed('ranged', 4, 't1', {});
    assert(t1none.LO === 2000 && t1none.GO === 1000, 'a t1 need with no stock names LO and GO');
    assert(plan.waveNeed('ranged', 4, 't3', {LHO2: 9999}).XLHO2 === 2000, 't3 never falls back to a lower tier');

    const base = {dest: 'W0N4', loadout: 'ranged', waitFor: 1, now: 154, hold: null, tier: 't2', spawnRoom: 'W0N1', rooms: []};
    const padOf = (bag) => (name) => (name === 'W0N1' ? bag : {});
    const covered = plan.decide(Object.assign({}, base, {stocksOf: padOf({XLHO2: 10000, XGHO2: 10000, XKHO2: 10000, XZHO2: 10000})}));
    assert(covered.queue === true && covered.reason === 'ready',
        'a T3-stocked pad queues a t2 wave, got ' + JSON.stringify(covered));
    const dry = plan.decide(Object.assign({}, base, {stocksOf: padOf({})}));
    assert(dry.queue === false && dry.reason === 'pull' && dry.hold.need.LHO2 > 0,
        'an empty pad holds for the t2 tier, got ' + JSON.stringify(dry));
    const picked = plan.pickRoom([{name: 'A', launch: 0, dist: 1}, {name: 'B', launch: 0, dist: 5}],
        (stocks) => plan.waveNeed('ranged', 1, 't2', stocks), (name) => (name === 'B' ? {XLHO2: 9000, XGHO2: 9000, XKHO2: 9000, XZHO2: 9000} : {}));
    assert(picked && picked.name === 'B', 'pickRoom scores each room against its own substituted need');
}

function testWiring() {
    const fs = require('fs');
    const root = path.join(__dirname, '..');
    const read = (rel) => fs.readFileSync(path.join(root, rel), 'utf8');
    const spawn = read('default/modules/spawning/spawnGlobal.js');
    assert(spawn.indexOf('siegeWaveReady') !== -1, 'siege squads wait for the reservation');
    const keep = read('default/modules/terminal/termKeep.js');
    assert(keep.indexOf('keepAmount') !== -1 && keep.indexOf('keepFor') !== -1, 'the reserved room demands the wave');
    const lab = read('default/modules/module.labController.js');
    assert(lab.indexOf('healWaveTarget') !== -1, 'labs check the heal wave before the normal list');
    const sell = read('default/modules/terminal/termInventory.js');
    assert(sell.indexOf('blockHealFeedSale') !== -1, 'surplus sale asks before listing X and LO');
    assert(spawn.indexOf('opCounts(key, operation).forming') !== -1, 'a forming wave is not cleared when its boosts are partly used');
    const tech = read('default/roles/role.labTech.js');
    assert(tech.indexOf("require('siegeReserve').keepFor(name)") !== -1, 'holders stage reserved boosts into their terminal');
    const transfers = read('default/modules/terminal/termTransfers.js');
    assert(transfers.indexOf('reservedElsewhere') !== -1, 'a launch keep does not block a reserved wave');
    assert(plan.decide.toString().indexOf('spawnRoom') !== -1, 'the hold follows the assigned spawn room');
    const world = read('default/main.world.js');
    assert(world.indexOf("rollEnergyExpense('attrition'") !== -1, 'attrition is a per-tick bag, not a running total');
    assert(spawn.indexOf('assignBoostTier(operation, rdIntel, key)') !== -1, 'room denial boosts come from the tier model');
    assert(spawn.indexOf('assignBoostTier(operation, intel, key)') !== -1, 'stronghold boosts come from the tier model');
    const targetsSrc = read('default/modules/highCommand/hcTargets.js');
    assert(targetsSrc.indexOf('assignSiegeBoosts') !== -1, 'promoteToRoomDenial assigns boosts from the tier model');
}

testReservation();
testSpawnRoomPin();
testReservedElsewhere();
testHealProduction();
testBoostTier();
testTierSubstitution();
testWiring();

if (failed) {
    console.error(failed + ' failed');
    process.exit(1);
}
console.log('siege reserve ok');
