/*
 * Formation path, choke downgrade, exit crossing, one intent, retreat latch.
 * Run: node test/squad-engine-harness.js
 */

'use strict';

const path = require('path');
const engine = require(path.join(__dirname, '../default/modules/squadEngine.js'));
const shape = require(path.join(__dirname, '../default/modules/siegeSquad.js'));

let failed = 0;
function assert(cond, msg) {
    if (!cond) {
        failed++;
        console.error('FAIL ' + msg);
    }
}

function wallGrid(blocks) {
    const set = Object.create(null);
    const list = blocks || [];
    for (let i = 0; i < list.length; i++) set[list[i].x + ',' + list[i].y] = list[i].kind || 'wall';
    return engine.openCost(function (x, y) {
        return set[x + ',' + y] || 'plain';
    });
}

function testFootprint() {
    const mask = engine.MASKS[0];
    const cost = wallGrid([{x: 11, y: 10, kind: 'wall'}]);
    assert(engine.footprintCost(10, 10, mask, cost) === engine.BLOCKED, 'a wall under the mask blocks the anchor');
    assert(engine.footprintCost(12, 12, mask, cost) === engine.PLAIN, 'open ground is cost 1');
    const swamp = wallGrid([{x: 5, y: 5, kind: 'swamp'}]);
    assert(engine.footprintCost(5, 5, mask, swamp) === engine.SWAMP, 'one swamp tile costs the whole footprint 5');
    assert(engine.footprintCost(49, 49, mask, engine.openCost(null)) === engine.BLOCKED, 'a mask that leaves the map is blocked');
    assert(engine.stepCost(0, 0, 8, engine.FILE_MASK, engine.openCost(null)) === 0, 'a corner step off the map is not a step');
}

function testPlainsGap() {
    const blocks = [];
    for (let x = 0; x < 50; x++) {
        if (x === 8 || x === 9) continue;
        if (x === 40) blocks.push({x: x, y: 20, kind: 'swamp'});
        else blocks.push({x: x, y: 20, kind: 'wall'});
    }
    blocks.push({x: 39, y: 20, kind: 'wall'});
    blocks.push({x: 41, y: 20, kind: 'wall'});
    const cost = wallGrid(blocks);
    const pack = engine.searchPath({x: 25, y: 30}, {x: 25, y: 10}, cost, engine.MASKS[0], 0, 4000);
    assert(pack.incomplete === false, 'the 2x2 path crosses the plains gap, incomplete=' + pack.incomplete);
    let west = false;
    let east = false;
    const path = pack.path || [];
    for (let i = 0; i < path.length; i++) {
        if (path[i].y <= 21 && path[i].x <= 10) west = true;
        if (path[i].x === 40 && path[i].y <= 21) east = true;
    }
    assert(west && !east, 'the packed path uses the west plains gap, not the east swamp');
    const onlyChoke = [];
    for (let x = 0; x < 50; x++) {
        if (x === 40) onlyChoke.push({x: x, y: 20, kind: 'swamp'});
        else onlyChoke.push({x: x, y: 20, kind: 'wall'});
    }
    const chokeCost = wallGrid(onlyChoke);
    const file = engine.searchPath({x: 40, y: 30}, {x: 40, y: 10}, chokeCost, engine.FILE_MASK, 0, 4000);
    assert(file.incomplete === false, 'a single file fits the east swamp choke');
    const packedChoke = engine.searchPath({x: 40, y: 30}, {x: 40, y: 10}, chokeCost, engine.MASKS[0], 0, 4000);
    assert(packedChoke.incomplete === true, 'the 2x2 mask does not fit the one-tile choke');
}

function testChokeDowngrade() {
    const blocks = [];
    for (let x = 0; x < 50; x++) {
        if (x !== 25) blocks.push({x: x, y: 15, kind: 'wall'});
        if (x !== 25) blocks.push({x: x, y: 16, kind: 'wall'});
    }
    const cost = wallGrid(blocks);
    const members = [
        {name: 'L', x: 25, y: 18, room: 'W0N3', leader: true},
        {name: 'a', x: 26, y: 18, room: 'W0N3'},
        {name: 'b', x: 25, y: 19, room: 'W0N3'},
        {name: 'c', x: 26, y: 19, room: 'W0N3'},
    ];
    const planned = engine.plan({
        members: members,
        time: 10,
        sq: {phase: 'travel', since: 1, shape: 'pack', why: 'route', squareTicks: 4, fittingTicks: 4},
        committed: true,
        dest: 'W0N4',
        goalRoom: 'W0N4',
        costAt: cost,
        facing: 0,
    });
    assert(planned.shape === 'file' && planned.choke, 'a 1-wide wall drops the mask, shape=' + planned.shape);
    assert(planned.why === 'choke', 'the reason is choke, got ' + planned.why);
    assert(planned.intents.L && planned.intents.L.source === 'file', 'the leader snakes, got ' + JSON.stringify(planned.intents.L));
    const again = engine.plan({
        members: members,
        time: 12,
        sq: planned.sq,
        committed: true,
        dest: 'W0N4',
        goalRoom: 'W0N4',
        costAt: cost,
        facing: 0,
        choke: true,
    });
    assert(again.shape === 'file', 'one open-looking tick does not restore the square');
}

function testExitCross() {
    const members = [
        {name: 'lead', x: 24, y: 49, room: 'W0N2', leader: true},
        {name: 'a', x: 24, y: 1, room: 'W0N1'},
        {name: 'b', x: 24, y: 0, room: 'W0N1'},
        {name: 'c', x: 25, y: 4, room: 'W0N1'},
    ];
    const intents = engine.exitIntents(members, 1, 'W0N2');
    assert(intents.lead.action === 'inland' && intents.lead.dir === 1, 'the far side steps inland, got ' + JSON.stringify(intents.lead));
    assert(intents.a.action === 'toExit' && intents.a.dir, 'y=1 walks at the exit, got ' + JSON.stringify(intents.a));
    assert(intents.b.action === 'cross' && intents.b.dir === 1, 'the exit tile crosses');
    assert(intents.c.action === 'toExit', 'a body off the door walks toward it');
    const held = engine.exitIntents([{name: 'lead', x: 24, y: 46, room: 'W0N2', leader: true}], 1, 'W0N2');
    assert(held.lead.action === 'hold' && held.lead.dir === 0, 'three tiles inland holds during the cross');
}

function testDoorDoesNotPark() {
    const members = [
        {name: 'L', x: 24, y: 46, room: 'W0N2', leader: true},
        {name: 'a', x: 25, y: 46, room: 'W0N2'},
        {name: 'b', x: 24, y: 47, room: 'W0N2'},
        {name: 'c', x: 25, y: 47, room: 'W0N2'},
    ];
    const planned = engine.plan({
        members: members,
        time: 20,
        sq: {phase: 'reform', since: 18, shape: 'pack', why: 'ashore', squareTicks: 2, fittingTicks: 2},
        committed: true,
        dest: 'W0N4',
        goalRoom: 'W0N4',
        costAt: engine.openCost(null),
        facing: 0,
    });
    assert(planned.phase === 'travel' || planned.phase === 'reform', 'the landing square leaves reform, got ' + planned.phase);
    const travel = engine.plan({
        members: members,
        time: 22,
        sq: {phase: 'travel', since: 20, shape: 'pack', why: 'route', squareTicks: 4, fittingTicks: 4},
        committed: true,
        dest: 'W0N4',
        goalRoom: 'W0N4',
        costAt: engine.openCost(null),
        facing: 0,
    });
    assert(travel.phase === 'travel', 'travel stays travel, got ' + travel.phase);
    assert(travel.intents.L && travel.intents.L.dir === 1, 'the anchor steps north toward the next exit, got ' + JSON.stringify(travel.intents.L));
    const dirs = [travel.intents.L.dir, travel.intents.a.dir, travel.intents.b.dir, travel.intents.c.dir];
    assert(dirs[0] === dirs[1] && dirs[1] === dirs[2] && dirs[2] === dirs[3], 'the square shares one direction');
}

function testPhaseLatch() {
    let sq = {phase: 'travel', since: 1, shape: 'pack', why: 'route', squareTicks: 3, fittingTicks: 3};
    const base = {
        committed: true, edgeDepth: 20, onEdge: false, split: false, nearExit: false, squareTicks: 0,
    };
    sq = engine.stepPhase(sq, Object.assign({}, base, {squareTicks: 0}), 2);
    assert(sq.phase === 'travel', 'a broken square does not leave travel');
    const reform = engine.stepPhase(
        {phase: 'reform', since: 1, shape: 'pack', why: 'square'},
        Object.assign({}, base, {squareTicks: 1, inDest: false, edgeDepth: 10}),
        2
    );
    assert(reform.phase === 'reform', 'one tick of square does not finish reform');
    const held = engine.stepPhase(
        {phase: 'reform', since: 1, shape: 'pack', why: 'square'},
        Object.assign({}, base, {squareTicks: 2, edgeDepth: 10}),
        3
    );
    assert(held.phase === 'travel' && held.why === 'square-held', 'two ticks of square resume travel, got ' + held.phase + ' ' + held.why);
    const file = engine.stepPhase(
        {phase: 'travel', since: 1, shape: 'file', why: 'choke'},
        Object.assign({}, base, {fittingTicks: 1, choke: true}),
        4
    );
    assert(file.shape === 'file', 'file stays file until the step has fit twice, got ' + file.shape);
}

function testRetreatLatch() {
    const staging = [
        {name: 'L', x: 25, y: 0, room: 'W0N1', leader: true},
        {name: 'a', x: 24, y: 2, room: 'W0N2'},
    ];
    const planned = engine.plan({
        members: staging,
        time: 5,
        sq: {phase: 'retreat', since: 1, shape: 'file', why: 'latched'},
        committed: true,
        retreating: true,
        latch: true,
        dest: 'W0N2',
        goalRoom: 'W0N1',
        safeRoom: 'W0N1',
        costAt: engine.openCost(null),
    });
    assert(planned.phase === 'exit-cross' || planned.phase === 'retreat', 'retreat stays on the way out, got ' + planned.phase);
    assert(planned.intents.L && planned.intents.L.dir === 5, 'the staging door steps inland south, got ' + JSON.stringify(planned.intents.L));
    assert(planned.intents.L.dir !== 1, 'the body does not step back into the destination');
    const deep = engine.plan({
        members: [{name: 'L', x: 25, y: 4, room: 'W0N1', leader: true}],
        time: 8,
        sq: {phase: 'regroup', since: 6, shape: 'file', why: 'staging'},
        committed: true,
        retreating: true,
        latch: true,
        dest: 'W0N2',
        goalRoom: 'W0N1',
        safeRoom: 'W0N1',
        costAt: engine.openCost(null),
    });
    assert(deep.phase === 'regroup', 'three inland with the latch on is regroup, got ' + deep.phase);
    assert(!deep.intents.L || deep.intents.L.dir !== 1, 'regroup does not walk back north');
    assert(shape.retreatLatch(true, true, 0, true) === true, 'the latch stays on inside the target');
    assert(shape.retreatLatch(true, false, 10, true) === true, 'leaving does not clear the latch on the next tick');
    assert(shape.retreatLatch(true, false, 30, true) === false, 'a recovered squad may leave retreat after the latch');
}

function testSingleIntent() {
    const tiredThenOk = [
        {via: 'move', nested: false, rc: -11},
        {via: 'move', nested: false, rc: 0},
    ];
    assert(shape.engineIntentCount(tiredThenOk) === 1, 'ERR_TIRED then OK is one intent, got ' + shape.engineIntentCount(tiredThenOk));
    const twice = [
        {via: 'move', nested: false, rc: 0},
        {via: 'move', nested: false, rc: 0},
    ];
    assert(shape.engineIntentCount(twice) === 2, 'two OK moves are two intents');
    const wrapped = [
        {via: 'move', nested: true, rc: 0},
        {via: 'shibMove', nested: false, rc: 0},
    ];
    assert(shape.engineIntentCount(wrapped) === 1, 'a wrapped move is still one intent');
    assert(shape.dojoFault({kind: 'dir-wall', blocks: [{kind: 'wall'}], edgeExit: true}) === '',
        'an edge exit that samples as wall is not dir-wall');
    assert(shape.dojoFault({kind: 'dir-wall', blocks: [{kind: 'wall'}]}) === 'dir-wall',
        'a wall step inside the room is still dir-wall');
    assert(engine.edgeExitStep(25, 0, 1) === true, 'north off y=0 is an exit step');
    assert(engine.edgeExitStep(25, 10, 1) === false, 'north from mid-room is not an exit step');
    const names = {};
    const planned = engine.plan({
        members: [
            {name: 'L', x: 10, y: 10, room: 'W0N1', leader: true},
            {name: 'a', x: 11, y: 10, room: 'W0N1'},
            {name: 'b', x: 10, y: 11, room: 'W0N1'},
            {name: 'c', x: 11, y: 11, room: 'W0N1'},
        ],
        time: 3,
        sq: {phase: 'travel', since: 1, shape: 'pack', why: 'route', squareTicks: 4, fittingTicks: 4},
        committed: true,
        dest: 'W0N2',
        goalRoom: 'W0N2',
        costAt: engine.openCost(null),
        facing: 0,
    });
    const keys = Object.keys(planned.intents);
    for (let i = 0; i < keys.length; i++) {
        assert(!names[keys[i]], 'one intent per creep');
        names[keys[i]] = 1;
        const intent = planned.intents[keys[i]];
        const dirs = intent.dir ? 1 : 0;
        assert(dirs <= 1, 'a creep has at most one direction');
    }
    assert(keys.length === 4, 'each member is listed once, got ' + keys.length);
}

function testExitRoute() {
    const hop = engine.exitToward('W0N1', 'W0N2');
    assert(hop && hop.dir === 1 && hop.y === 0, 'W0N1 to W0N2 is the north exit, got ' + JSON.stringify(hop));
    const back = engine.exitToward('W0N2', 'W0N1');
    assert(back && back.dir === 5 && back.y === 49, 'the retreat exit is south, got ' + JSON.stringify(back));
    const west = engine.exitToward('W0N3', 'W1N3');
    assert(west && west.dir === 7, 'a west room is the west exit, got ' + JSON.stringify(west));
}

testFootprint();
testPlainsGap();
testChokeDowngrade();
testExitCross();
testDoorDoesNotPark();
testPhaseLatch();
testRetreatLatch();
testSingleIntent();
testExitRoute();

if (failed) {
    console.error(failed + ' failed');
    process.exit(1);
}
console.log('squad engine ok');
