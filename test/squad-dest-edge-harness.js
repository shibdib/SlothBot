'use strict';
// Slice 4: dest-edge collapsed into enter. One rule — y=49 always inland;
// y=48 inland iff rear is on y=49; depth >= 3 never yanked. Stage4 roll-in,
// 0-def 46↔47, and home y=1 regroup live in this file so a later patch
// cannot keep one and break another. Node does not auto-transfer on y=0/49;
// dest-edge steps are checked against that Screeps rule explicitly.
// Run: node test/squad-dest-edge-harness.js
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const engine = require(path.join(__dirname, '../default/modules/squadEngine.js'));

const DX = [0, 0, 1, 1, 1, 0, -1, -1, -1];
const DY = [0, -1, -1, 0, 1, 1, 1, 0, -1];

function snapshot(members) {
    return members.map(function (m) {
        return m.name + '@' + m.room + ':' + m.x + ',' + m.y;
    }).join(' ');
}

function cloneMembers(members) {
    return members.map(function (m) {
        const out = {name: m.name, x: m.x, y: m.y, room: m.room};
        if (m.leader) out.leader = true;
        return out;
    });
}

function landing(m, intent) {
    const dir = intent && intent.dir || 0;
    return {x: m.x + (dir ? DX[dir] : 0), y: m.y + (dir ? DY[dir] : 0)};
}

// Screeps transfers a creep that ends the tick on an exit tile, including
// a hold. Node fixtures never do this on their own.
function endsOnExit(m, intent) {
    const at = landing(m, intent);
    return at.x <= 0 || at.y <= 0 || at.x >= 49 || at.y >= 49;
}

function applyStep(members, intents) {
    for (let i = 0; i < members.length; i++) {
        const at = landing(members[i], intents[members[i].name]);
        if (at.x < 0 || at.y < 0 || at.x > 49 || at.y > 49) continue;
        members[i].x = at.x;
        members[i].y = at.y;
    }
}

// After the step (or hold), a body still on y=0/49 leaves the room.
function applyScreepsTransfer(members, northRoom, southRoom) {
    for (let i = 0; i < members.length; i++) {
        const m = members[i];
        if (m.room === northRoom && m.y >= 49) {
            m.room = southRoom;
            m.y = 0;
        } else if (m.room === southRoom && m.y <= 0) {
            m.room = northRoom;
            m.y = 49;
        }
    }
}

function planDest(members, time, sq) {
    return engine.plan({
        members: members,
        time: time,
        sq: sq,
        committed: true,
        dest: 'W0N4',
        goalRoom: 'W0N4',
        colony: 'W0N1',
        goal: {x: 24, y: 40, range: 3},
        costAt: engine.openCost(null),
        facing: 0,
    });
}

const src = fs.readFileSync(path.join(__dirname, '../default/modules/squadEngine.js'), 'utf8');
assert.ok(src.indexOf('function enterEdgeStep') >= 0, 'enterEdgeStep is the dest-edge owner');
assert.ok(!/function markChain\(/.test(src), 'inland chain pack is gone');
assert.ok(!/depth === g\.rear/.test(src), 'destBodyIntent does not yank the dest rear rank');

// --- 1. Stage4 roll-in: front on y=48, rear on y=49. Both inland. A hold
// on y=49 would auto-transfer to W0N3 y=0; the enter rule must not hold. ---
{
    const members = [
        {name: 'A0', x: 24, y: 48, room: 'W0N4', leader: true},
        {name: 'A1', x: 25, y: 48, room: 'W0N4'},
        {name: 'A2', x: 24, y: 49, room: 'W0N4'},
        {name: 'A3', x: 25, y: 49, room: 'W0N4'},
    ];
    const held = cloneMembers(members);
    applyScreepsTransfer(held, 'W0N4', 'W0N3');
    assert.strictEqual(held.filter(function (m) { return m.room === 'W0N3' && m.y === 0; }).length, 2,
        'a hold on dest y=49 auto-transfers to W0N3 y=0, ' + snapshot(held));
    assert.strictEqual(held.filter(function (m) { return m.room === 'W0N4'; }).length, 2,
        'the y=48 rank would still be in dest after that transfer, ' + snapshot(held));

    const planned = planDest(members, 12, {
        phase: 'exit-cross', since: 1, shape: 'pack', why: 'crossing',
        cross: {dir: 1, along: 24, from: 'W0N3', to: 'W0N4'},
    });
    const names = ['A0', 'A1', 'A2', 'A3'];
    for (let i = 0; i < names.length; i++) {
        const step = planned.intents[names[i]];
        assert.ok(step && step.dir === 1 && step.reason === 'roll-in',
            names[i] + ' rolls inland off dest y=48/49, got ' + JSON.stringify(step));
        assert.ok(!endsOnExit(members[i], step),
            names[i] + ' would auto-transfer if it ended on the exit, ' + JSON.stringify(step));
    }
    const after = cloneMembers(members);
    applyStep(after, planned.intents);
    applyScreepsTransfer(after, 'W0N4', 'W0N3');
    assert.ok(after.every(function (m) { return m.room === 'W0N4' && m.y >= 47 && m.y <= 48; }),
        'after the roll and Screeps transfer the square is still in dest, ' + snapshot(after));
}

// --- 2. 0-def 46↔47: a formed dest 2×2 at y=46-47 is not yanked inland,
// including when a rank sits at y=48 with nobody on y=49. ---
{
    const formed = [
        {name: 'A0', x: 24, y: 46, room: 'W0N4', leader: true},
        {name: 'A1', x: 25, y: 46, room: 'W0N4'},
        {name: 'A2', x: 24, y: 47, room: 'W0N4'},
        {name: 'A3', x: 25, y: 47, room: 'W0N4'},
    ];
    let sq = {
        phase: 'engage', since: 10, shape: 'pack', why: 'fight',
        squareTicks: 4, fittingTicks: 4,
    };
    const bands = [];
    for (let t = 1; t <= 8; t++) {
        const planned = planDest(formed, 40 + t, sq);
        sq = planned.sq;
        let yanked = false;
        for (let i = 0; i < formed.length; i++) {
            const step = planned.intents[formed[i].name];
            const reason = step && step.reason;
            if (reason === 'stay' || reason === 'roll-in') yanked = true;
            assert.ok(!endsOnExit(formed[i], step),
                formed[i].name + ' dest combat step would auto-transfer, ' + JSON.stringify(step));
        }
        assert.ok(!yanked, 'tick ' + t + ' dest 46-47 is not an enter yank, '
            + JSON.stringify(planned.intents));
        applyStep(formed, planned.intents);
        applyScreepsTransfer(formed, 'W0N4', 'W0N3');
        let minY = 99;
        let maxY = 0;
        for (let i = 0; i < formed.length; i++) {
            assert.strictEqual(formed[i].room, 'W0N4',
                formed[i].name + ' left dest, ' + snapshot(formed));
            if (formed[i].y < minY) minY = formed[i].y;
            if (formed[i].y > maxY) maxY = formed[i].y;
        }
        bands.push(minY + '-' + maxY);
    }
    const bounced = [];
    for (let i = 1; i < bands.length; i++) {
        if (bands[i] === '46-47' && bands[i - 1] === '45-46') bounced.push(bands[i - 1] + '→' + bands[i]);
        if (bands[i] === '45-46' && bands[i - 1] === '46-47') bounced.push(bands[i - 1] + '→' + bands[i]);
        if (bands[i] === '46-47' && bands[i - 1] === '47-48') bounced.push(bands[i - 1] + '→' + bands[i]);
        if (bands[i] === '47-48' && bands[i - 1] === '46-47') bounced.push(bands[i - 1] + '→' + bands[i]);
    }
    assert.strictEqual(bounced.length, 0, '0-def dest does not oscillate 46↔47, bands ' + bands.join(' '));

    const shallow = [
        {name: 'A0', x: 24, y: 47, room: 'W0N4', leader: true},
        {name: 'A1', x: 25, y: 47, room: 'W0N4'},
        {name: 'A2', x: 24, y: 48, room: 'W0N4'},
        {name: 'A3', x: 25, y: 48, room: 'W0N4'},
    ];
    const shallowPlan = planDest(shallow, 60, {
        phase: 'engage', since: 10, shape: 'pack', why: 'fight',
        squareTicks: 4, fittingTicks: 4,
    });
    const south = [shallowPlan.intents.A2, shallowPlan.intents.A3];
    for (let i = 0; i < south.length; i++) {
        const step = south[i];
        assert.ok(!step || step.reason !== 'roll-in',
            'y=48 without a mate on y=49 is not rolled inland, ' + JSON.stringify(shallowPlan.intents));
        assert.ok(!step || step.reason !== 'stay',
            'y=48 without a mate on y=49 is not a whole-squad stay yank, ' + JSON.stringify(shallowPlan.intents));
    }
}

// --- 3. Home y=1 regroup: a body at y=1 still steps inland. Depth >= 3
// mates are not yanked. The squad squares up off the staging edge. ---
{
    const members = [
        {name: 'A0', x: 25, y: 2, room: 'W0N1', leader: true},
        {name: 'A1', x: 25, y: 1, room: 'W0N1'},
        {name: 'A2', x: 24, y: 3, room: 'W0N1'},
        {name: 'A3', x: 25, y: 3, room: 'W0N1'},
    ];
    const planned = engine.plan({
        members: members,
        time: 8,
        sq: {phase: 'retreat', since: 1, shape: 'file', why: 'latched'},
        committed: true,
        retreating: true,
        latch: true,
        dest: 'W0N4',
        goalRoom: 'W0N1',
        safeRoom: 'W0N1',
        costAt: engine.openCost(null),
    });
    assert.strictEqual(planned.phase, 'regroup', 'staging becomes regroup, got ' + planned.phase);
    const a1 = planned.intents.A1;
    const a1y = a1 && a1.dir ? 1 + DY[a1.dir] : 1;
    assert.ok(a1 && a1.dir && a1y > 1, 'the body at y=1 steps inland, got ' + JSON.stringify(a1));
    assert.ok(!endsOnExit(members[1], a1),
        'home y=1 inland must not auto-transfer off the staging edge, ' + JSON.stringify(a1));
    const a2 = planned.intents.A2;
    if (a2 && a2.dir) {
        const ny = 3 + DY[a2.dir];
        assert.ok(a2.reason !== 'stay' && a2.reason !== 'roll-in',
            'a depth-3 home body is not an enter yank, ' + JSON.stringify(a2));
        assert.ok(ny >= 2, 'a depth-3 home body is not yanked onto the edge, ' + JSON.stringify(a2));
    }
    let sq = planned.sq;
    const group = cloneMembers(members);
    let phase = planned.phase;
    applyStep(group, planned.intents);
    applyScreepsTransfer(group, 'W0N2', 'W0N1');
    for (let t = 9; t < 16; t++) {
        const step = engine.plan({
            members: group,
            time: t,
            sq: sq,
            committed: true,
            retreating: true,
            latch: true,
            dest: 'W0N4',
            goalRoom: 'W0N1',
            safeRoom: 'W0N1',
            costAt: engine.openCost(null),
        });
        sq = step.sq;
        phase = step.phase;
        for (let i = 0; i < group.length; i++) {
            assert.ok(!endsOnExit(group[i], step.intents[group[i].name]),
                group[i].name + ' regroup step would auto-transfer, ' + JSON.stringify(step.intents[group[i].name]));
        }
        applyStep(group, step.intents);
        applyScreepsTransfer(group, 'W0N2', 'W0N1');
    }
    let minDepth = 99;
    for (let i = 0; i < group.length; i++) {
        assert.strictEqual(group[i].room, 'W0N1', group[i].name + ' left home, ' + snapshot(group));
        const d = engine.edgeDepth(group[i].x, group[i].y);
        if (d < minDepth) minDepth = d;
    }
    assert.strictEqual(phase, 'regroup', 'regroup stays latched, got ' + phase);
    assert.ok(minDepth >= 2, 'everyone is at least 2 inland, depth ' + minDepth + ' ' + snapshot(group));
    assert.ok(engine.isSquare(group), 'the retreat squares up, ' + snapshot(group));
}

// --- 4. Split dest enter: front already in W0N4 at y=48, rear on W0N3
// y=0. No saved cross latch. Dest reform used to hold dest y=49 after
// the rear transferred in; Screeps bounced them back (stage4 oscillate). ---
{
    const members = [
        {name: 'A0', x: 25, y: 48, room: 'W0N4', leader: true},
        {name: 'A1', x: 26, y: 48, room: 'W0N4'},
        {name: 'A2', x: 26, y: 0, room: 'W0N3'},
        {name: 'A3', x: 25, y: 0, room: 'W0N3'},
    ];
    let sq = {phase: 'travel', since: 1, shape: 'pack', why: 'route'};
    let entered = false;
    for (let t = 1; t <= 8; t++) {
        const planned = planDest(members, 1000 + t, sq);
        sq = planned.sq;
        const stillSplit = members.some(function (m) { return m.room !== 'W0N4'; })
            && members.some(function (m) { return m.room === 'W0N4'; });
        const destExit = members.some(function (m) {
            return m.room === 'W0N4' && (m.y === 0 || m.y === 49);
        });
        if (stillSplit || destExit) {
            assert.strictEqual(planned.phase, 'exit-cross',
                'tick ' + t + ' split dest is enter, got ' + planned.phase
                + ' ' + planned.why + ' ' + snapshot(members));
        }
        for (let i = 0; i < members.length; i++) {
            const m = members[i];
            const step = planned.intents[m.name];
            const dir = step && step.dir || 0;
            if (m.room === 'W0N3' && m.y === 0) {
                assert.notStrictEqual(dir, 5,
                    m.name + ' tick ' + t + ' must not step south off the dest door, '
                    + JSON.stringify(step));
            }
            if (m.room === 'W0N4' && m.y === 49) {
                assert.ok(dir === 1 && !endsOnExit(m, step),
                    m.name + ' tick ' + t + ' dest y=49 must roll inland, '
                    + JSON.stringify(step));
            }
        }
        applyStep(members, planned.intents);
        applyScreepsTransfer(members, 'W0N4', 'W0N3');
        if (members.every(function (m) { return m.room === 'W0N4'; })) entered = true;
    }
    assert.ok(entered, 'rear pair enters dest, ' + snapshot(members));
    assert.ok(members.every(function (m) { return m.room === 'W0N4'; }),
        'nobody bounced back to W0N3, ' + snapshot(members));
    assert.ok(members.every(function (m) { return m.y < 49; }),
        'dest y=49 did not re-hold, ' + snapshot(members));
}

console.log('squad-dest-edge-harness: PASS');
