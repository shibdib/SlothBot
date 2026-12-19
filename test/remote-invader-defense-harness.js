/*
 * Remote NPC invader defense: detection, sizing, core clear, and cancel.
 * No Screeps VM. Run: node test/remote-invader-defense-harness.js
 *
 * Scenarios:
 *   1. one small invader
 *   2. a 2-3 invader group with a healer
 *   3. an L0 Invader core
 *   4. an invader leaving before the defender arrives
 */

'use strict';

const fs = require('fs');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');
const hd = require(path.join(ROOT, 'default/modules/module.homeDefense.js'));
const sched = require(path.join(ROOT, 'default/modules/module.scheduler.js'));
const mb = require(path.join(ROOT, 'default/modules/militaryBudget.js'));

const spawnSrc = fs.readFileSync(path.join(ROOT, 'default/modules/spawning/spawnRemote.js'), 'utf8');
const patrolModSrc = fs.readFileSync(path.join(ROOT, 'default/modules/spawning/spawnRemotePatrol.js'), 'utf8');
const coreModSrc = fs.readFileSync(path.join(ROOT, 'default/modules/spawning/spawnRemoteCoreClear.js'), 'utf8');
const miscSrc = fs.readFileSync(path.join(ROOT, 'default/modules/spawning/spawnMisc.js'), 'utf8');
const remoteSrc = fs.readFileSync(path.join(ROOT, 'default/modules/spawning/remoteMining.js'), 'utf8');
const roomSrc = fs.readFileSync(path.join(ROOT, 'default/prototypes/prototype.room.js'), 'utf8');
const obsSrc = fs.readFileSync(path.join(ROOT, 'default/modules/module.observerController.js'), 'utf8');

let failed = 0;
function assert(cond, msg) {
    if (!cond) {
        failed++;
        console.error('FAIL ' + msg);
    }
}

function makeClearable() {
    const fnMatch = remoteSrc.match(/function visHasHostileTower\([\s\S]*?\nfunction clearableInvaderCore\([\s\S]*?\n}\n/);
    assert(fnMatch !== null, 'coreBlocksRoom + clearableInvaderCore are defined');
    return fnMatch[0];
}

function makePatrolNeed() {
    const fnMatch = patrolModSrc.match(/function isAssignedRemote\([\s\S]*?\nfunction assignedRemoteNeedsPatrol\([\s\S]*?\n}\n/);
    assert(fnMatch !== null, 'assignedRemoteNeedsPatrol is defined');
    return fnMatch[0];
}

function makeThreatView() {
    const fnMatch = miscSrc.match(/function patrolAlreadyThere\([\s\S]*?\nfunction remoteThreatView\([\s\S]*?\n}\n/);
    assert(fnMatch !== null, 'remoteThreatView is defined');
    return fnMatch[0];
}

const clearableSrc = makeClearable();
const patrolSrc = makePatrolNeed();
const threatSrc = makeThreatView();

function buildGates(INTEL, Game) {
    return new Function('INTEL', 'Game',
        clearableSrc + '\nreturn {clearableInvaderCore, coreBlocksRoom};')(INTEL, Game);
}

function buildClearable(INTEL, Game) {
    return buildGates(INTEL, Game).clearableInvaderCore;
}

function patrolNeed(Game, INTEL, ROOM_REMOTE_TARGETS, remoteMining) {
    return new Function(
        'Game', 'INTEL', 'ROOM_REMOTE_TARGETS', 'require', 'remoteMining',
        patrolSrc + '\nreturn assignedRemoteNeedsPatrol;'
    )(Game, INTEL, ROOM_REMOTE_TARGETS, (name) => {
        if (name === 'module.homeDefense') return hd;
        throw new Error('unexpected require ' + name);
    }, remoteMining);
}

function threatView(Game) {
    return new Function('Game', 'require', threatSrc + '\nreturn remoteThreatView;')(Game, (name) => {
        if (name === 'module.homeDefense') return hd;
        throw new Error('unexpected require ' + name);
    });
}

function scenarioSmallInvader() {
    const reservation = hd.remoteInvaderCheckApplies({
        owner: undefined, reservation: 'Invader', myUser: 'Sloth',
        assigned: true, nearby: true,
    });
    assert(reservation.ok === true, '1: Invader reservation still stamps threat intel');
    assert(hd.invaderCheckCooldownTicks({hostiles: 1}) === 0,
        '1: live hostiles skip the empty-room invaderCheck wait');

    global.Game = {time: 50, cpu: {bucket: 10000, limit: 292, tickLimit: 500, getUsed: () => 10}};
    sched.beginTick();
    const fresh = {microUpdate: 50, cached: 50, threatLevel: 0};
    assert(sched.remoteIntelDue({hostileCreeps: [{id: 'inv'}]}, fresh, 50) === true,
        '1: a harvester that still sees the invader runs intel this tick');
    delete global.Game;

    const plan = hd.remoteResponsePlan({
        armed: true, threatLevel: 2, hostilePower: 80,
        parts: {attack: 2, ranged: 1, heal: 0, work: 0},
        ttl: 400, distance: 1, soloPower: 300,
    });
    assert(plan.queue === 'solo' && plan.reason === 'sized',
        '1: one small invader is one longbow, got ' + plan.queue + '/' + plan.reason);

    const Game = {time: 1000, rooms: {E36S14: {hostileCreeps: [{
        owner: {username: 'Invader'},
        body: [{type: 'attack', hits: 100}, {type: 'move', hits: 100}],
        ticksToLive: 400,
    }]}}, map: {getRoomLinearDistance: () => 1}};
    const INTEL = {E36S14: {threatLevel: 2, hostilePower: 80, invaderTTL: 1400}};
    const need = patrolNeed(Game, INTEL, {E36S13: [{room: 'E36S14'}]}, {
        isKeeperYieldRoom: () => false,
    });
    assert(need('E36S14', 'E36S13') === true, '1: assigned remote with a live invader needs a patrol');
}

function scenarioHealerGroup() {
    const plan = hd.remoteResponsePlan({
        armed: true, threatLevel: 2, hostilePower: 220,
        parts: {attack: 6, ranged: 4, heal: 4, work: 0},
        ttl: 800, distance: 1, soloPower: 300,
    });
    assert(plan.queue === 'squad', '2: a 2-3 invader group with a healer is a duo, got ' + plan.queue);
    assert(plan.queue !== 'solo', '2: a healer group is not one longbow');

    const gated = mb.borderDecision({needSquad: true, wantQuad: false, gated: true, forming: 0, committed: 0});
    assert(gated.queue === 'squad' && gated.waitFor === 2,
        '2: a gated patrol still sends the duo; a solo would flee the healer');

    const Game = {
        time: 1000,
        rooms: {},
        creeps: {},
        map: {getRoomLinearDistance: () => 1},
    };
    const viewFn = threatView(Game);
    const view = viewFn({name: 'E36S13'}, 'E36S14', {
        threatLevel: 2,
        hostilePower: 220,
        invaderTTL: 1800,
        hostileParts: {attack: 6, ranged: 4, heal: 4, work: 0},
    });
    const sized = hd.remoteResponsePlan(Object.assign({soloPower: 300}, view));
    assert(view.parts.heal === 4 && view.armed === true,
        '2: after civilians flee, INTEL.hostileParts still count the healer');
    assert(sized.queue === 'squad', '2: stamped healer parts still size a duo, got ' + sized.queue);
}

function scenarioL0Core() {
    const Game = {time: 100, rooms: {}};
    let INTEL = {R1: {invaderCore: 200, invaderCoreLevel: 0}};
    let gates = buildGates(INTEL, Game);
    assert(gates.clearableInvaderCore('R1') === true, '3: L0 core with no towers is clearable');
    assert(gates.coreBlocksRoom('R1').block === false, '3: L0 does not shut the room');

    INTEL = {R1: {invaderCore: 200, invaderCoreLevel: 1}};
    gates = buildGates(INTEL, Game);
    assert(gates.clearableInvaderCore('R1') === true, '3: L1 core with no towers is clearable');

    INTEL = {R1: {invaderCore: 200, invaderCoreLevel: 2}};
    gates = buildGates(INTEL, Game);
    assert(gates.clearableInvaderCore('R1') === false, '3: L2 core is skipped');
    assert(gates.coreBlocksRoom('R1').block === true, '3: L2 shuts the room');

    INTEL = {R1: {invaderCore: 200, invaderCoreLevel: 0, towers: 2}};
    gates = buildGates(INTEL, Game);
    assert(gates.clearableInvaderCore('R1') === false, '3: a core with towers is skipped');
    assert(gates.coreBlocksRoom('R1').reason === 'tower', '3: towers shut the room');

    INTEL = {SK1: {invaderCore: 200, invaderCoreLevel: 0, sk: true}};
    Game.rooms.SK1 = {towers: [], invaderCore: {level: 0}, hostileCreeps: []};
    gates = buildGates(INTEL, Game);
    assert(gates.coreBlocksRoom('SK1').block === false, '3: visible SK L0 does not shut the room');
    assert(gates.clearableInvaderCore('SK1') === true, '3: visible SK L0 is still clearable');
    delete Game.rooms.SK1;
    INTEL = {SK1: {invaderCore: 200, invaderCoreLevel: 0, sk: true}};
    gates = buildGates(INTEL, Game);
    assert(gates.coreBlocksRoom('SK1').block === false, '3: intel-only SK L0 does not shut the room');
    INTEL = {SK1: {invaderCore: 200, sk: true}};
    gates = buildGates(INTEL, Game);
    assert(gates.coreBlocksRoom('SK1').reason === 'unknown', '3: unknown SK core level shuts (safe)');

    global.Game = {time: 50, cpu: {bucket: 10000, limit: 292, tickLimit: 500, getUsed: () => 10}};
    sched.beginTick();
    assert(sched.remoteIntelDue({invaderCore: {level: 0}, hostileCreeps: []},
        {microUpdate: 50, cached: 50}, 50) === true,
        '3: a visible L0 core bypasses a fresh intel window');
    const staleCore = {microUpdate: 50, cached: 50, threatLevel: 0, invaderCore: 200};
    assert(sched.remoteIntelDue({hostileCreeps: []}, staleCore, 50) === true,
        '3: leftover invaderCore still refreshes so a gone core can resume');
    delete global.Game;

    assert(coreModSrc.indexOf('if (!remoteMining.clearableInvaderCore(remoteName)) return;') !== -1,
        '3: handleInvaderCore refuses L2+ cores');
    assert(patrolModSrc.indexOf('require(\'spawnMisc\').queueBorderPatrol(room, remoteName)') !== -1,
        '3: a spotted threat queues the patrol on the remote pass, not 12 ticks later');
    assert(roomSrc.indexOf('collectInvaderCoreIntel') !== -1,
        '3: invader cores stamp on every vision, not the 150-tick light cadence');
}

function scenarioInvaderLeft() {
    const dying = hd.remoteResponsePlan({
        armed: true, threatLevel: 2, hostilePower: 80,
        parts: {attack: 2, ranged: 1, heal: 0},
        ttl: 40, distance: 1, soloPower: 300,
    });
    assert(dying.queue === 'none' && dying.reason === 'gone',
        '4: a body that dies on the walk is not a spawn');

    const empty = hd.remoteResponsePlan({armed: false, threatLevel: 0, ttl: 0});
    assert(empty.queue === 'none', '4: an empty room is quiet');

    const Game = {
        time: 1000,
        rooms: {E36S14: {hostileCreeps: []}},
        map: {getRoomLinearDistance: () => 1},
    };
    const INTEL = {E36S14: {threatLevel: 2, hostilePower: 80, invaderTTL: 1800,
        hostileParts: {attack: 2, ranged: 1, heal: 0}}};
    const need = patrolNeed(Game, INTEL, {E36S13: [{room: 'E36S14'}]}, {
        isKeeperYieldRoom: () => false,
    });
    assert(need('E36S14', 'E36S13') === false,
        '4: vision of an empty remote cancels the patrol even if invaderTTL is still set');

    const viewFn = threatView({
        time: 1000,
        rooms: {E36S14: {hostileCreeps: []}},
        creeps: {},
        map: {getRoomLinearDistance: () => 1},
    });
    const gone = viewFn({name: 'E36S13'}, 'E36S14', INTEL);
    assert(gone.armed === false && gone.ttl === 0,
        '4: live empty vision zeros the wave so queueBorderPatrol drops the body');

    global.Game = {time: 50, cpu: {bucket: 10000, limit: 292, tickLimit: 500, getUsed: () => 10}};
    sched.beginTick();
    assert(sched.remoteIntelDue({hostileCreeps: []},
        {microUpdate: 50, cached: 50, threatLevel: 2, invaderTTL: 400}, 50) === true,
        '4: leftover invaderTTL still runs intel so the empty look can resume');
    delete global.Game;

    assert(obsSrc.indexOf('r.invaderTTL && r.invaderTTL > ct') !== -1,
        '4: observer re-looks a remote with invaderTTL so a gone wave can cancel');
    assert(obsSrc.indexOf('observed.invaderCheck()') !== -1,
        '4: observer stamps threat on the observe tick, not only cacheRoomIntel');
    assert(spawnSrc.indexOf('if (prevPatrol && prevPatrol !== room.memory.borderPatrol) forgetBorderPatrol(room, prevPatrol)') !== -1,
        '4: dropping the patrol target also drops the queued body');
}

function wiring() {
    assert(hd.remoteInvaderCheckApplies({
        reservation: 'Invader', myUser: 'Sloth', assigned: true,
    }).ok === true, 'Invader reservation is not treated as a foreign skip');
    assert(hd.remoteInvaderCheckApplies({
        reservation: 'Bob', myUser: 'Sloth', assigned: true,
    }).ok === false, 'a player reservation is still skipped');
    assert(hd.remoteInvaderCheckApplies({
        myUser: 'Sloth', assigned: true, nearby: false,
    }).ok === true, 'an assigned remote past linear 2 still stamps');
    assert(hd.remoteInvaderCheckApplies({
        myUser: 'Sloth', assigned: false, nearby: false,
    }).ok === false, 'a far unassigned room is still skipped');
    assert(hd.invaderCheckCooldownTicks({hostiles: 0, threatLevel: 0}) === 15,
        'empty rooms keep the 15-tick wait');
    const tally = hd.tallyCombatParts([
        {type: 'attack', hits: 100},
        {type: 'ranged_attack', hits: 100},
        {type: 'heal', hits: 100},
        {type: 'move', hits: 100},
    ]);
    assert(tally.attack === 1 && tally.ranged === 1 && tally.heal === 1,
        'tallyCombatParts counts attack/ranged/heal');
    assert(roomSrc.indexOf('roomData.hostileParts = parts') !== -1,
        'invaderCheck stamps hostileParts for sizing after civilians flee');
    assert(miscSrc.indexOf('queueBorderPatrol') !== -1, 'misc still queues a patrol as a backstop');
    assert(spawnSrc.indexOf('OFFENSIVE_OPS') === -1, 'this path does not touch offensive ops');
}

scenarioSmallInvader();
scenarioHealerGroup();
scenarioL0Core();
scenarioInvaderLeft();
wiring();

if (failed) {
    console.error(failed + ' failed');
    process.exit(1);
}
console.log('remote-invader-defense-harness: ok');
