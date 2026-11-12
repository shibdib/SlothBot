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
}

testReservation();
testHealProduction();
testWiring();

if (failed) {
    console.error(failed + ' failed');
    process.exit(1);
}
console.log('siege reserve ok');
