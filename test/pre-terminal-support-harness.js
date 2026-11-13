/*
 * Pre-terminal sponsorship. No Screeps VM.
 * Run: node test/pre-terminal-support-harness.js
 */

'use strict';

const path = require('path');
const pt = require(path.join(__dirname, '../default/modules/module.preTerminal'));

let failed = 0;
function assert(cond, msg) {
    if (!cond) {
        failed++;
        console.error('FAIL ' + msg);
    }
}

function child(over) {
    return Object.assign({
        name: 'E5S5',
        owned: true,
        rcl: 3,
        terminal: false,
        towers: 0,
        ramparts: 0,
        hostiles: 0,
        threat: 0,
        invasionRisk: false,
    }, over);
}

function parent(over) {
    return Object.assign({
        name: 'E7S5',
        rcl: 8,
        recovery: false,
        siege: false,
        lowEnergy: false,
        critical: false,
        surplusBoosts: false,
        energy: 400000,
    }, over);
}

function empire(over) {
    return Object.assign({govOn: true, cpuRatio: 0.4, bucket: 8000}, over);
}

function plan(children, parents, opts) {
    const options = Object.assign({empire: empire()}, opts);
    return pt.planEmpire(children, parents, options);
}

function order(plans, role) {
    const orders = pt.ordersFor(plans);
    for (let i = 0; i < orders.length; i++) {
        if (orders[i].role === role) return orders[i];
    }
    return null;
}

assert(pt.roomLinearDistance('E1S1', 'E2S1') === 1, 'east neighbor is one room away');
assert(pt.roomLinearDistance('E1S1', 'E1S4') === 3, 'south rooms count the gap');
assert(pt.roomLinearDistance('E0N0', 'W0N0') === 1, 'E0 and W0 share a border');
assert(pt.roomLinearDistance('E5S5', 'E7S5') === 2, 'the fixture parent is two rooms off');
assert(pt.roomLinearDistance('E5S5', 'E13S5') === 8, 'eight rooms is the haul edge');
assert(pt.roomLinearDistance('E5S5', 'E14S5') === 9, 'nine rooms is past the haul');

assert(pt.isSponsorChild(child({rcl: 1})) === true, 'RCL 1 with no terminal is a child');
assert(pt.isSponsorChild(child({rcl: 2})) === true, 'RCL 2 with no terminal is a child');
assert(pt.isSponsorChild(child({rcl: 5})) === true, 'RCL 5 with no terminal is a child');
assert(pt.isSponsorChild(child({rcl: 6, terminal: false})) === true,
    'RCL 6 without a terminal is still a child');
assert(pt.isSponsorChild(child({rcl: 5, terminal: true})) === true,
    'a terminal structure below RCL 6 is not the funnel handoff');
assert(pt.isSponsorChild(child({rcl: 6, terminal: true})) === false,
    'RCL 6 with a terminal is handed to planFunnelEnergy');
assert(pt.isSponsorChild(child({rcl: 8, terminal: true})) === false, 'RCL 8 is not a child');
assert(pt.isSponsorChild(child({rcl: 7, terminal: false})) === false, 'RCL 7 is not sponsored');
assert(pt.isSponsorChild(child({rcl: 0})) === false, 'an unclaimed controller is not a child');
assert(pt.isSponsorChild(child({owned: false, rcl: 3})) === false, 'an unowned room is not a child');
assert(pt.terminalReady(child({rcl: 6, terminal: true})) === true, 'RCL 6 plus terminal is ready');
assert(pt.terminalReady(child({rcl: 5, terminal: true})) === false, 'RCL 5 is not funnel-ready');

assert(pt.parentCanHaul(parent()) === true, 'a healthy RCL 8 room can haul');
assert(pt.parentCanHaul(parent({rcl: 7})) === true, 'a healthy RCL 7 room can haul');
assert(pt.parentCanHaul(parent({rcl: 6})) === false, 'RCL 6 is not a parent');
assert(pt.parentCanHaul(parent({rcl: 9})) === false, 'above RCL 8 is not a parent');
assert(pt.parentCanHaul(parent({recovery: true})) === false, 'energy recovery cannot haul');
assert(pt.parentCanHaul(parent({siege: true})) === false, 'a sieged room cannot haul');
assert(pt.parentCanHaul(parent({lowEnergy: true})) === false, 'a low-energy room cannot haul');
assert(pt.parentCanGuard(parent({lowEnergy: true, critical: false})) === true,
    'a low but not empty parent can still guard');
assert(pt.parentCanGuard(parent({critical: true})) === false, 'a critical parent cannot guard');
assert(pt.parentCanGuard(parent({recovery: true})) === false, 'recovery cannot guard');

assert(pt.economyOpen(empire()) === true, 'an open governor with CPU spare sponsors');
assert(pt.economyOpen(empire({govOn: false})) === false, 'Memory._energyGov off pauses the haul');
assert(pt.economyOpen(empire({cpuRatio: pt.CPU_ECONOMY_RATIO})) === true,
    'CPU at the line still sponsors');
assert(pt.economyOpen(empire({cpuRatio: pt.CPU_ECONOMY_RATIO + 0.01})) === false,
    'CPU above 90% of the limit pauses the haul');
assert(pt.economyOpen(empire({bucket: pt.BUCKET_ECONOMY})) === true, 'a bucket of 5000 still sponsors');
assert(pt.economyOpen(empire({bucket: pt.BUCKET_ECONOMY - 1})) === false,
    'a bucket under 5000 pauses the haul');

const near = plan([child()], [parent()]);
assert(near.length === 1, 'a nearby healthy parent sponsors an RCL 3 room');
assert(near[0].parent === 'E7S5' && near[0].child === 'E5S5', 'the pair is the close parent and the child');
assert(near[0].haulers === 1, 'a two-room hop is one hauler');
assert(near[0].builders === 2, 'RCL 3 gets two workers');
assert(near[0].guards === 0, 'a quiet room does not get a guard');
assert(near[0].boosted === false, 'no surplus boosts means plain workers');

const farChild = plan([child()], [parent({name: 'E14S5'})]);
assert(farChild.length === 0, 'nine rooms is too far to sponsor');

const edge = plan([child({name: 'E5S5'})], [parent({name: 'E13S5'})]);
assert(edge.length === 1 && edge[0].haulers === 2, 'eight rooms still sponsors, with two haulers');

const maze = plan([child()], [parent()], {pathDistance: function () { return pt.MAX_PATH + 1; }});
assert(maze.length === 0, 'a cached path longer than 10 crossings is not used');

const shortPath = plan([child()], [parent()], {pathDistance: function () { return 4; }});
assert(shortPath.length === 1, 'a short cached path does not block a close parent');

const closer = plan(
    [child()],
    [parent({name: 'E8S5', energy: 900000}), parent({name: 'E6S5', rcl: 7, energy: 200000})]
);
assert(closer.length === 1 && closer[0].parent === 'E6S5',
    'the closer RCL 7 parent beats a richer room two steps farther');

const sieged = plan(
    [child()],
    [parent({name: 'E6S5', siege: true}), parent({name: 'E8S5'})]
);
assert(sieged.length === 1 && sieged[0].parent === 'E8S5', 'a sieged neighbor is skipped');

const recovering = plan([child()], [parent({recovery: true})]);
assert(recovering.length === 0, 'the only parent in recovery sponsors nothing');

const govOff = plan([child()], [parent()], {empire: empire({govOn: false})});
assert(govOff.length === 0, 'the governor off sends no hauler and no worker');

const cpuTight = plan([child()], [parent()], {empire: empire({cpuRatio: 0.95})});
assert(cpuTight.length === 0, 'tight CPU sends no hauler');

const lowBucket = plan([child()], [parent()], {empire: empire({bucket: 4000})});
assert(lowBucket.length === 0, 'a low bucket sends no hauler');

const handed = plan([child({rcl: 6, terminal: true})], [parent()]);
assert(handed.length === 0, 'an operational terminal ends sponsorship');

const stillYoung = plan([child({rcl: 6, terminal: false})], [parent()]);
assert(stillYoung.length === 1 && stillYoung[0].haulers > 0,
    'RCL 6 keeps the hauler until the terminal exists');
assert(stillYoung[0].builders === 1, 'RCL 4+ is one worker');

const boosted = plan([child()], [parent({surplusBoosts: true})]);
assert(boosted[0].boosted === true, 'surplus carry, build, and move boosts mark the crew');
const haulOrder = order(boosted, 'preHauler');
const buildOrder = order(boosted, 'drone');
assert(haulOrder && haulOrder.misc.boosts.indexOf('carry') !== -1 && haulOrder.misc.boosts.indexOf('move') !== -1,
    'the hauler is dispatched with carry and move boosts');
assert(haulOrder.misc.boosts.indexOf('work') === -1, 'the hauler does not take a work boost');
assert(buildOrder && buildOrder.misc.preTerm === 1, 'the worker is marked pre-terminal');
assert(buildOrder.misc.boosts.indexOf('work') !== -1
    && buildOrder.misc.boosts.indexOf('carry') !== -1
    && buildOrder.misc.boosts.indexOf('move') !== -1,
    'the worker is dispatched with work, carry, and move boosts');
assert(haulOrder.priority === pt.PRIORITY_HAULER && buildOrder.priority === pt.PRIORITY_BUILDER,
    'sponsor bodies sit behind the parent\'s own haulers and drones');
assert(!haulOrder.operation, 'the hauler is not a military operation');

const plain = order(near, 'drone');
assert(plain && !plain.misc.boosts, 'without surplus the worker is not boosted');

const sticky = plan(
    [child()],
    [parent({name: 'E7S5', energy: 100000}), parent({name: 'E6S5', energy: 100000})],
    {sticky: {E5S5: 'E7S5'}}
);
assert(sticky.length === 1 && sticky[0].parent === 'E7S5',
    'a parent one room farther stays sticky');

const unstick = plan(
    [child()],
    [parent({name: 'E10S5'}), parent({name: 'E6S5'})],
    {sticky: {E5S5: 'E10S5'}}
);
assert(unstick.length === 1 && unstick[0].parent === 'E6S5',
    'a parent more than two rooms closer replaces the sticky one');

const crowd = plan([
    child({name: 'E5S5', rcl: 4}),
    child({name: 'E5S6', rcl: 2}),
    child({name: 'E5S7', rcl: 3}),
], [parent({name: 'E8S5'})]);
assert(crowd.length === pt.MAX_CHILDREN, 'one parent sponsors two children');
const crowdNames = crowd.map(function (row) { return row.child; }).sort();
assert(crowdNames[0] === 'E5S6' && crowdNames[1] === 'E5S7',
    'the two youngest rooms get the slots');

const hotFirst = plan([
    child({name: 'E5S5', rcl: 4, hostiles: 1, invasionRisk: true}),
    child({name: 'E5S6', rcl: 2}),
    child({name: 'E5S7', rcl: 1}),
], [parent({name: 'E8S5'})]);
const hotNames = hotFirst.map(function (row) { return row.child; });
assert(hotNames.indexOf('E5S5') !== -1, 'a room with hostiles takes a slot ahead of a quiet elder');
assert(hotNames.indexOf('E5S7') !== -1, 'the youngest quiet room keeps the other slot');

assert(pt.towerCovered(child({rcl: 2, towers: 1, ramparts: 1})) === false, 'RCL 2 has no tower cap');
assert(pt.towerCovered(child({rcl: 3, towers: 1, ramparts: 0})) === false, 'a tower with no rampart is not covered');
assert(pt.towerCovered(child({rcl: 3, towers: 1, ramparts: 1})) === true, 'RCL 3 with its tower and a rampart is covered');
assert(pt.towerCovered(child({rcl: 5, towers: 1, ramparts: 3})) === false, 'RCL 5 wants both towers');
assert(pt.towerCovered(child({rcl: 5, towers: 2, ramparts: 1})) === true, 'RCL 5 with both towers and a rampart is covered');

const guarded = plan([child({hostiles: 1, invasionRisk: true})], [parent()]);
assert(guarded.length === 1 && guarded[0].guards === 1 && guarded[0].haulers === 1,
    'one hostile adds a guard on top of the haul');
const guardOrder = order(guarded, 'longbow');
assert(guardOrder && guardOrder.operation === 'preTerm' && guardOrder.numberNeeded === 1,
    'the guard is a preTerm longbow from the parent');
assert(guardOrder.priority === pt.PRIORITY_GUARD, 'the guard sits a step behind the parent defender');
assert(guardOrder.misc.preTerm === 1 && !guardOrder.misc.boosts, 'the guard is not boosted');

const heavy = plan([child({hostiles: 3, threat: 2})], [parent()]);
assert(heavy[0].guards === 2, 'three hostiles get two longbows');
const player = plan([child({hostiles: 1, threat: 3})], [parent()]);
assert(player[0].guards === 2, 'a player-level threat gets two longbows');

const covered = plan([child({rcl: 3, hostiles: 2, towers: 1, ramparts: 1})], [parent()]);
assert(covered.length === 1 && covered[0].guards === 0 && covered[0].haulers > 0,
    'full tower coverage does not take a guard');

const riskOnly = plan([child({invasionRisk: true, threat: 1})], [parent()]);
assert(riskOnly[0].guards === 1 && riskOnly[0].haulers > 0, 'a decaying threat keeps one guard');

const donorOverGuard = plan(
    [child({hostiles: 1, invasionRisk: true})],
    [parent({name: 'E6S5', lowEnergy: true}), parent({name: 'E8S5'})]
);
assert(donorOverGuard.length === 1 && donorOverGuard[0].parent === 'E8S5'
    && donorOverGuard[0].haulers > 0 && donorOverGuard[0].guards === 1,
    'a room that can haul beats a closer parent that can only guard');

const lowParent = plan(
    [child({hostiles: 2, invasionRisk: true})],
    [parent({lowEnergy: true, critical: false})]
);
assert(lowParent.length === 1 && lowParent[0].haulers === 0 && lowParent[0].builders === 0
    && lowParent[0].guards === 1,
    'a low parent sends a guard and no energy crew');

const critical = plan(
    [child({hostiles: 2})],
    [parent({lowEnergy: true, critical: true})]
);
assert(critical.length === 0, 'a critical parent sends neither crew nor guard');

const recoveryGuard = plan(
    [child({hostiles: 2})],
    [parent({name: 'E6S5', recovery: true}), parent({name: 'E8S5'})]
);
assert(recoveryGuard.length === 1 && recoveryGuard[0].parent === 'E8S5' && recoveryGuard[0].guards === 1,
    'the guard comes from the parent that is not in recovery');

const govGuard = plan(
    [child({hostiles: 1, invasionRisk: true})],
    [parent()],
    {empire: empire({govOn: false})}
);
assert(govGuard.length === 1 && govGuard[0].guards === 1 && govGuard[0].haulers === 0,
    'the governor off still defends a room that has hostiles');

const cpuHostiles = plan(
    [child({hostiles: 1})],
    [parent()],
    {empire: empire({cpuRatio: 0.97, bucket: 1000})}
);
assert(cpuHostiles.length === 1 && cpuHostiles[0].guards === 1 && cpuHostiles[0].haulers === 0,
    'live hostiles still get a guard when CPU and the bucket are tight');

const cpuRisk = plan(
    [child({invasionRisk: true, threat: 1})],
    [parent()],
    {empire: empire({cpuRatio: pt.CPU_GUARD_RATIO + 0.01})}
);
assert(cpuRisk.length === 0, 'a decaying threat waits when CPU is past the guard line');

const bucketRisk = plan(
    [child({invasionRisk: true, threat: 1})],
    [parent()],
    {empire: empire({bucket: pt.BUCKET_GUARD - 1})}
);
assert(bucketRisk.length === 0, 'a decaying threat waits when the bucket is under 2000');

const terminalFight = plan([child({rcl: 6, terminal: true, hostiles: 4})], [parent()]);
assert(terminalFight.length === 0, 'a live terminal ends the guard as well as the haul');

const memory = pt.applyMemory(near, {});
assert(memory._preTerm && memory._preTerm.E5S5.parent === 'E7S5' && memory._preTerm.E5S5.haulers === 1,
    'Memory._preTerm records the parent and the haul');
const cleared = pt.applyMemory([], memory);
assert(!cleared._preTerm, 'an empty plan deletes Memory._preTerm');

const queues = {
    E7S5: {
        haul: {
            role: 'preHauler', destination: 'E5S5', operation: '', numberNeeded: 1,
            misc: {preTerm: 1},
        },
        work: {
            role: 'drone', destination: 'E5S5', operation: '', numberNeeded: 2,
            misc: {boosts: ['work', 'carry', 'move'], preTerm: 1},
        },
        guard: {
            role: 'longbow', destination: 'E5S5', operation: 'preTerm', numberNeeded: 1,
            misc: {preTerm: 1},
        },
        claim: {
            role: 'drone', destination: 'E5S5', operation: '', numberNeeded: 2,
            misc: {boosts: ['work']},
        },
    },
};
const shut = plan([child()], [parent({recovery: true})]);
assert(pt.ordersFor(shut).length === 0, 'recovery produces no spawn orders');
const removed = pt.prunePreTermQueues(queues, pt.ordersFor(shut));
assert(removed === 3, 'recovery drops the hauler, the worker, and the guard');
assert(!queues.E7S5.haul && !queues.E7S5.work && !queues.E7S5.guard, 'those rows are gone');
assert(queues.E7S5.claim && queues.E7S5.claim.role === 'drone',
    'a claim drone without the pre-terminal mark stays queued');

const again = plan([child({surplusBoosts: false})], [parent({surplusBoosts: true})]);
const keepQueues = {
    E7S5: {
        haul: {
            role: 'preHauler', destination: 'E5S5', operation: '', numberNeeded: 1,
            misc: {boosts: ['carry', 'move'], preTerm: 1},
        },
    },
};
assert(pt.prunePreTermQueues(keepQueues, pt.ordersFor(again)) === 0,
    'a matching boosted hauler stays queued');
assert(keepQueues.E7S5.haul, 'the hauler row is still there');

const moved = {
    E6S5: {
        haul: {
            role: 'preHauler', destination: 'E5S5', operation: '', numberNeeded: 1,
            misc: {preTerm: 1},
        },
    },
};
assert(pt.prunePreTermQueues(moved, pt.ordersFor(near)) === 1,
    'a hauler queued in the old parent is dropped when the parent changes');
assert(!moved.E6S5.haul, 'the old parent queue is clear');

const terminalQueues = {
    E7S5: {
        haul: {role: 'preHauler', destination: 'E5S5', numberNeeded: 1, misc: {preTerm: 1}},
        work: {role: 'drone', destination: 'E5S5', numberNeeded: 2, misc: {preTerm: 1}},
    },
};
const done = plan([child({rcl: 6, terminal: true})], [parent()]);
assert(pt.prunePreTermQueues(terminalQueues, pt.ordersFor(done)) === 2,
    'an operational terminal clears the hauler and the worker');
assert(!terminalQueues.E7S5.haul && !terminalQueues.E7S5.work, 'the parent queue has no sponsor rows');

global.Memory = {_preTerm: {E5S5: {parent: 'E7S5', haulers: 1, builders: 2, guards: 0}}};
assert(pt.preTermActive({destination: 'E5S5', colony: 'E7S5', role: 'preHauler'}, 'haul') === true,
    'a live haul keeps the hauler on the road');
assert(pt.preTermActive({destination: 'E5S5', colony: 'E6S5', role: 'preHauler'}, 'haul') === false,
    'a hauler from the previous parent stands down');
global.Memory._preTerm.E5S5.haulers = 0;
assert(pt.preTermActive({destination: 'E5S5', colony: 'E7S5', role: 'preHauler'}, 'haul') === false,
    'a zero haul tells the hauler to recycle');
global.Memory._preTerm.E5S5.guards = 1;
assert(pt.preTermActive({destination: 'E5S5', colony: 'E7S5', role: 'longbow', operation: 'preTerm'}, 'guard') === true,
    'a guard stays while the plan still wants one');
delete global.Memory._preTerm;
assert(pt.preTermActive({destination: 'E5S5', colony: 'E7S5'}, 'haul') === false,
    'no plan means the crew stands down');

if (failed) {
    console.error(failed + ' failed');
    process.exit(1);
}
console.log('pre-terminal support harness ok');
