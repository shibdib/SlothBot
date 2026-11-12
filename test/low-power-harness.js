/*
 * Enter and exit decisions for per-room low-power mode.
 * No Screeps VM. Run: node test/low-power-harness.js
 */
'use strict';

const assert = require('assert');
const path = require('path');

const lowPower = require(path.join(__dirname, '../default/modules/module.lowPower.js'));

function room(over) {
    return Object.assign({
        level: 8,
        funnel: false,
        energyState: 3,
        storageFree: 500000,
        terminalFree: 150000,
    }, over);
}

function full(over) {
    return room(Object.assign({storageFree: 10000, terminalFree: 10000}, over));
}

function testEnterExit() {
    assert.strictEqual(lowPower.wantsLowPower(false, room()), false, 'open stores stay out');
    assert.strictEqual(lowPower.wantsLowPower(false, room({storageFree: 10000})), false, 'storage alone is not enough');
    assert.strictEqual(lowPower.wantsLowPower(false, room({terminalFree: 10000})), false, 'terminal alone is not enough');

    assert.strictEqual(lowPower.wantsLowPower(false, full()), true, 'both near capacity enters');
    assert.strictEqual(
        lowPower.wantsLowPower(false, room({storageFree: lowPower.ENTER_STORAGE_FREE, terminalFree: 0})),
        false,
        'the enter line is free space under the Overmind cap, not equal to it'
    );
    assert.strictEqual(
        lowPower.wantsLowPower(false, room({
            storageFree: lowPower.ENTER_STORAGE_FREE - 1,
            terminalFree: lowPower.ENTER_TERMINAL_FREE - 1,
        })),
        true
    );

    const mid = room({storageFree: 150000, terminalFree: 70000});
    assert.strictEqual(lowPower.wantsLowPower(false, mid), false, 'the band between the lines does not enter');
    assert.strictEqual(lowPower.wantsLowPower(true, mid), true, 'a room already in the band stays');

    const storageOpened = room({storageFree: lowPower.EXIT_STORAGE_FREE, terminalFree: 10000});
    assert.strictEqual(lowPower.wantsLowPower(true, storageOpened), false, 'storage opening past the exit line leaves');
    const terminalOpened = room({storageFree: 10000, terminalFree: lowPower.EXIT_TERMINAL_FREE});
    assert.strictEqual(lowPower.wantsLowPower(true, terminalOpened), false, 'one terminal send-width of space leaves');

    const stillTight = room({
        storageFree: lowPower.EXIT_STORAGE_FREE - 1,
        terminalFree: lowPower.EXIT_TERMINAL_FREE - 1,
    });
    assert.strictEqual(lowPower.wantsLowPower(true, stillTight), true, 'both stores still inside the exit line stay');

    assert.strictEqual(lowPower.wantsLowPower(true, full()), true);
    assert.strictEqual(lowPower.wantsLowPower(false, full({level: 7})), false, 'a climbing room keeps its income');
    assert.strictEqual(lowPower.wantsLowPower(true, full({level: 7})), false);
    assert.strictEqual(lowPower.wantsLowPower(false, full({funnel: true})), false, 'the funnel is the energy sink');
    assert.strictEqual(lowPower.wantsLowPower(true, full({funnel: true})), false);
    assert.strictEqual(lowPower.wantsLowPower(false, full({gclSink: true})), false, 'the GCL sink does not enter low power');
    assert.strictEqual(lowPower.wantsLowPower(true, full({gclSink: true})), false, 'a sink refresh clears low power');
    assert.strictEqual(lowPower.wantsLowPower(true, full({level: 7, gclSink: true, funnel: true})), false, 'the live sink is below RCL8 and the funnel');
    assert.strictEqual(lowPower.wantsLowPower(false, full({energyState: 1})), false, 'below the operating target still needs energy');
    assert.strictEqual(lowPower.wantsLowPower(true, full({energyState: 1})), false, 'spending the reserve exits immediately');
    assert.strictEqual(lowPower.wantsLowPower(false, full({energyState: 2})), true, 'at the operating target is enough');
    assert.strictEqual(lowPower.wantsLowPower(false, full({storageFree: null})), false);
    assert.strictEqual(lowPower.wantsLowPower(false, full({terminalFree: null})), false);
    assert.strictEqual(lowPower.wantsLowPower(false, null), false);
}

function creep(over) {
    return Object.assign({
        lowPower: true,
        role: 'remoteHauler',
        job: false,
        fleeNuke: false,
        operation: false,
        military: false,
        recycling: false,
        sk: false,
        threat: false,
        onExit: false,
        energy: 0,
        outside: true,
    }, over);
}

function testPark() {
    const haul = lowPower.parkDecision(creep({energy: 800}));
    assert.strictEqual(haul.park, true);
    assert.strictEqual(haul.drop, true, 'a haul outside the colony is dropped');

    const home = lowPower.parkDecision(creep({energy: 800, outside: false}));
    assert.strictEqual(home.park, true);
    assert.strictEqual(home.drop, false, 'energy already in the colony is not dumped on the floor');

    const miner = lowPower.parkDecision(creep({role: 'remoteHarvester', energy: 50}));
    assert.strictEqual(miner.park, true);
    assert.strictEqual(miner.drop, true);

    assert.deepStrictEqual(lowPower.parkDecision(creep({lowPower: false, energy: 800})), {park: false, drop: false});
    assert.deepStrictEqual(lowPower.parkDecision(creep({role: 'hauler'})), {park: false, drop: false}, 'the local hauler still fills towers');
    assert.deepStrictEqual(lowPower.parkDecision(creep({role: 'defender'})), {park: false, drop: false});
    assert.deepStrictEqual(lowPower.parkDecision(creep({role: 'labTech'})), {park: false, drop: false});
    assert.deepStrictEqual(lowPower.parkDecision(creep({role: 'shuttle'})), {park: false, drop: false}, 'shuttles idle in their own role');
    assert.deepStrictEqual(lowPower.parkDecision(creep({job: true})), {park: false, drop: false}, 'safe-mode and breach jobs are not parked');
    assert.deepStrictEqual(lowPower.parkDecision(creep({fleeNuke: true})), {park: false, drop: false});
    assert.deepStrictEqual(lowPower.parkDecision(creep({sk: true})), {park: false, drop: false}, 'a keeper room still runs safety');
    assert.deepStrictEqual(lowPower.parkDecision(creep({threat: true})), {park: false, drop: false});
    assert.deepStrictEqual(lowPower.parkDecision(creep({onExit: true})), {park: false, drop: false});
    assert.deepStrictEqual(lowPower.parkDecision(creep({operation: true})), {park: false, drop: false});
    assert.deepStrictEqual(lowPower.parkDecision(null), {park: false, drop: false});
}

function worker(over) {
    return Object.assign({
        lowPower: true,
        towerLow: false,
        spawnHungry: false,
        carriedOther: false,
        job: false,
    }, over);
}

function testWorkers() {
    assert.strictEqual(lowPower.workerShouldIdle(worker()), true, 'nothing to fill, so do not pack storage');
    assert.strictEqual(lowPower.workerShouldIdle(worker({lowPower: false})), false);
    assert.strictEqual(lowPower.workerShouldIdle(worker({towerLow: true})), false, 'a low tower still gets energy');
    assert.strictEqual(lowPower.workerShouldIdle(worker({spawnHungry: true})), false);
    assert.strictEqual(lowPower.workerShouldIdle(worker({carriedOther: true})), false, 'minerals still reach the terminal');
    assert.strictEqual(lowPower.workerShouldIdle(worker({job: true})), false, 'the charge and the evacuation load keep the creep');
    assert.strictEqual(lowPower.workerShouldIdle(null), false);
}

testEnterExit();
testPark();
testWorkers();
console.log('low-power-harness ok');
