/*
 * Burst harvester size and the empire remote CPU budget.
 * Run: node test/harvest-cpu-harness.js
 */

'use strict';

const harvest = require('../default/modules/harvestCpu');
const budget = require('../default/modules/remoteBudget');

let failed = 0;
function assert(cond, msg) {
    if (!cond) {
        failed++;
        console.error('FAIL ' + msg);
    }
}

function testBurstWork() {
    const floor = harvest.burstWorkParts({
        yieldPerCpu: 0,
        sourceEnergy: 3000,
        costPerWork: 100,
        floor: 6,
        harvestPower: 2,
        regenTime: 300,
        life: 1500,
    });
    assert(floor === 6, 'no yield stays at the continuous floor, got ' + floor);

    const parked = harvest.burstWorkParts({
        yieldPerCpu: 15,
        sourceEnergy: 3000,
        costPerWork: 100,
        floor: 6,
        harvestPower: 2,
        regenTime: 300,
        life: 1500,
    });
    assert(parked === 15, 'yield 15 on a stationary miner is 15 WORK, got ' + parked);

    const cap = harvest.bufferWorkCap(3000, 2000, 2, 300);
    assert(cap === 15, 'a 2000 container holds a 15 WORK burst, got ' + cap);
    const linked = harvest.bufferWorkCap(3000, 2800, 2, 300);
    assert(linked > cap, 'a link plus a container holds a larger burst, got ' + linked);
    assert(harvest.bufferWorkCap(3000, 0, 2, 300) === 0, 'no buffer does not raise the cap');

    const carry = harvest.transferCarryParts({
        yieldPerCpu: 15,
        sourceEnergy: 3000,
        moveRatio: 0,
        life: 1500,
        maxCarry: 6,
    });
    assert(carry >= 2 && carry <= 6, 'a burst miner keeps a few CARRY, got ' + carry);
    assert(harvest.transferCarryParts({yieldPerCpu: 0}) === 1, 'idle CPU does not grow carry');
    assert(harvest.haulerCpuPrice(0) === 0, 'no yield adds no hauler price');
    assert(Math.abs(harvest.haulerCpuPrice(15) - 3) < 0.01, 'yield 15 prices a second hauler at 3 energy/tick');
}

function testDouble() {
    const common = {
        yieldPerCpu: 15,
        sourceEnergy: 3000,
        moveRatio: 1,
        maxWork: 15,
        harvestPower: 2,
        regenTime: 300,
        life: 1500,
        carry: 1,
    };
    assert(harvest.doubleHarvestPays(Object.assign({}, common, {gap: 8})) === true,
        'a short gap lets one miner take both sources');
    assert(harvest.doubleHarvestPays(Object.assign({}, common, {gap: 30})) === false,
        'a long walk does not finish inside the refill');
    assert(harvest.doubleHarvestPays(Object.assign({}, common, {gap: 8, yieldPerCpu: 0})) === false,
        'two miners stay split when CPU is not scarce');
}

function row(room, epc, cpu, extra) {
    return Object.assign({
        room: room,
        cpu: cpu,
        energyPerCpu: epc,
        measured: true,
        held: false,
        sticky: false,
    }, extra);
}

function testBudget() {
    assert(Math.abs(budget.empireBudget(292) - 102.2) < 0.01, '292 CPU keeps a 102.2 remote budget');

    const open = budget.selectRows([
        row('W1N1', 20, 2),
        row('W2N1', 10, 2),
    ], 10, {hysteresis: 0.15, holdSlack: 1.15, defaultCpu: 1.2});
    assert(open.closed === false, 'a roomy budget is not closed');
    assert(open.yieldPerCPU === 0, 'yield is 0 when every remote fits');
    assert(open.rooms.length === 2, 'both remotes are kept');

    const tight = budget.selectRows([
        row('W1N1', 20, 4, {held: true}),
        row('W2N1', 11, 4),
        row('W3N1', 10, 4, {held: true}),
    ], 8, {hysteresis: 0.15, holdSlack: 1.15, defaultCpu: 1.2});
    assert(tight.rooms.indexOf('W1N1') !== -1, 'the best remote is kept');
    assert(tight.rooms.indexOf('W3N1') !== -1, 'a held remote beats a slightly richer new one');
    assert(tight.rooms.indexOf('W2N1') === -1, 'the new remote waits outside the hysteresis band');
    assert(tight.closed === true, 'a full budget closes');
    assert(Math.abs(tight.yieldPerCPU - 11) < 0.01, 'yield is the best remote that did not fit, got ' + tight.yieldPerCPU);

    const neighbor = budget.selectRows([
        row('W9N9', 1, 3, {sticky: true}),
        row('W8N8', 30, 6),
    ], 4, {hysteresis: 0.15, holdSlack: 1.15, defaultCpu: 1.2});
    assert(neighbor.rooms.indexOf('W9N9') !== -1, 'an exit neighbor that fits leftover budget is kept');
    assert(neighbor.rooms.indexOf('W8N8') === -1, 'a richer remote that does not fit is left out');
    assert(neighbor.yieldPerCPU === 30, 'the excluded remote still sets yield');

    const fresh = budget.selectRows([
        row('W1N1', 20, 5, {held: true}),
        row('W4N4', 0, 0, {measured: false, held: true}),
    ], 6, {hysteresis: 0.15, holdSlack: 1.15, defaultCpu: 1.2});
    assert(fresh.rooms.indexOf('W4N4') !== -1, 'a held remote with no sample yet stays');

    const overrun = budget.selectRows([
        row('W1N1', 20, 5, {held: true}),
        row('W4N4', 0, 0, {measured: false, held: true}),
    ], 5, {hysteresis: 0.15, holdSlack: 1.15, defaultCpu: 1.2});
    assert(overrun.rooms.indexOf('W4N4') === -1, 'an unmeasured hold does not push far past the slack');
}

testBurstWork();
testDouble();
testBudget();

if (failed) {
    console.error(failed + ' failed');
    process.exit(1);
}
console.log('harvest cpu harness ok');
