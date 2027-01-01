'use strict';
/*
 * Energy-ledger sample pairs must FIND dropped energy on both ticks or
 * neither. Skipping FIND on only the close tick (slice budget already spent
 * by creepIndex / marketFlows) makes stock delta equal the pile.
 *
 * Run: node -r ./test/screeps-resolve.js -r ./test/screeps-globals.js test/energy-ledger-pair-find-harness.js
 */
require('./screeps-globals');
const fs = require('fs');
const path = require('path');
const assert = require('assert');

assert(Array.isArray(RESOURCES_ALL) && RESOURCES_ALL.length > 50,
    'full Screeps constants are preloaded');

const ROOT = path.join(__dirname, '..');
const ledger = require('module.energyLedger');
const ts = require('module.tickSchedule');

let failed = 0;
function check(cond, msg) {
    if (!cond) {
        failed++;
        console.error('FAIL ' + msg);
    }
}

const PILE = 5000;
let drops = 0;
let used = 0;

function makeRoom() {
    return {
        name: 'W1N1',
        controller: {my: true, level: 8},
        containers: [], links: [], towers: [], spawns: [], extensions: [], labs: [],
        storage: null, terminal: null, nuker: null, powerSpawn: null, factory: null,
        tombstones: [], ruins: [], hostileCreeps: [], sources: [],
        events: [],
        find(type) {
            if (type === FIND_DROPPED_RESOURCES) {
                drops++;
                return [{id: 'pile1', resourceType: RESOURCE_ENERGY, amount: PILE}];
            }
            return [];
        },
        getEventLog() { return this.events; },
    };
}

function world() {
    used = 0;
    drops = 0;
    const room = makeRoom();
    global.MY_ROOMS = ['W1N1'];
    global.ROOM_REMOTE_TARGETS = {};
    global.Memory = {cpuWatch: {}};
    global.Game = {
        time: 206,
        cpu: {bucket: 10000, limit: 20, tickLimit: 500, getUsed: () => used},
        creeps: {},
        rooms: {W1N1: room},
        market: {incomingTransactions: [], outgoingTransactions: [], orders: {}, calcTransactionCost: () => 0},
        getObjectById: () => null,
    };
    ledger.reset();
    return room;
}

function cheapCreeps() {
    delete Game.creeps;
    Game.creeps = {};
}

function expensiveCreeps() {
    delete Game.creeps;
    Object.defineProperty(Game, 'creeps', {
        configurable: true,
        enumerable: true,
        get() { used += 1; return {}; },
    });
}

function lastDelta() {
    const r = ledger._heap().rooms.W1N1;
    if (!r || !r.n) return null;
    const i = (r.idx + ledger.WINDOW - 1) % ledger.WINDOW;
    const flow = r.ring[i];
    return flow ? flow.d : null;
}

// Close tick spends >0.5 CPU on the creep walk before FIND. Old code skipped
// FIND only on close, so stock dropped by the pile. Both sides must FIND.
{
    world();
    cheapCreeps();
    Game.time = 206;
    used = 0;
    ledger.run();
    const beforeDrops = drops;
    const pending = ledger._heap().pending.W1N1;
    check(beforeDrops === 1, 'snap FIND_DROPPED with headroom, got ' + beforeDrops);
    check(pending && pending.includeFind === true, 'pair stores includeFind true');
    check(pending && pending.before.total === PILE, 'snap stock includes the pile, got ' + (pending && pending.before.total));

    expensiveCreeps();
    Game.time = 207;
    used = 0;
    drops = 0;
    ledger.run();
    const d = lastDelta();
    check(drops === 1, 'close FIND_DROPPED matches snap (not one-sided skip), got ' + drops);
    check(d !== null, 'pair closed');
    check(Math.abs(d) !== PILE, 'stock delta is not the pile (one-sided skip), d=' + d);
    check(Math.abs(d) < 100, 'stock delta stays small when both sides FIND, d=' + d);
}

// Reverse: snap skipped FIND, close has headroom. Must skip FIND on close too.
{
    world();
    expensiveCreeps();
    Game.time = 226;
    used = 0;
    ledger.run();
    const pending = ledger._heap().pending.W1N1;
    check(drops === 0, 'snap skips FIND_DROPPED without headroom, got ' + drops);
    check(pending && pending.includeFind === false, 'pair stores includeFind false');

    cheapCreeps();
    Game.time = 227;
    used = 0;
    drops = 0;
    ledger.run();
    const d = lastDelta();
    check(drops === 0, 'close skips FIND_DROPPED with the snap (not one-sided add), got ' + drops);
    check(d !== null, 'pair closed when both sides skip FIND');
    check(Math.abs(d) !== PILE, 'stock delta is not the pile when both skip FIND, d=' + d);
}

// Shared schedule: terminal / remote / planner own distinct ticks, and the
// live callers actually gate on those phases.
{
    const s = ts.resolve();
    check(s.terminalPhase === 8 && s.remotePhase === 9 && s.plannerPhase === 10,
        'default job phases 8/9/10, got ' + s.terminalPhase + '/' + s.remotePhase + '/' + s.plannerPhase);
    const ticks = [s.snapPhase, s.closePhase, s.terminalPhase, s.remotePhase, s.plannerPhase, s.grafanaPhase];
    check(new Set(ticks).size === ticks.length, 'jobs share a tick: ' + ticks.join(','));
    check(s.remotePhases.length > 1, 'remote refreshes spread across leftover phases, got ' + s.remotePhases.length);
    check(s.plannerPhases.length === 4, 'planner owns four phases for period 5');
    check(s.slots.length === 1 && ts.MAX_LEDGER_SLOTS === 1, 'ledger keeps a single snap/close pair, got ' + s.slots.length);
    let planner5 = 0, planner10 = 0, planner20 = 0;
    for (let t = 0; t < 20; t++) {
        if (ts.isPlanner(t, 5)) planner5++;
        if (ts.isPlanner(t, 10)) planner10++;
        if (ts.isPlanner(t, 20)) planner20++;
    }
    check(planner5 === 4 && planner10 === 2 && planner20 === 1,
        'plannerPeriod 5/10/20 uses 4/2/1 ticks, got ' + planner5 + '/' + planner10 + '/' + planner20);
    const termSrc = fs.readFileSync(path.join(ROOT, 'default/modules/terminal/termNetwork.js'), 'utf8');
    const remoteSrc = fs.readFileSync(path.join(ROOT, 'default/modules/spawning/spawnRemote.js'), 'utf8');
    const worldSrc = fs.readFileSync(path.join(ROOT, 'default/main.world.js'), 'utf8');
    check(termSrc.indexOf('ts.canResume(Game.time)') !== -1, 'in-progress terminal ledger resumes on free ticks');
    check(termSrc.indexOf("isJob(Game.time, 'terminal')") !== -1, 'terminal ledger starts on tickSchedule');
    check(remoteSrc.indexOf('isRemoteFor(roomName, Game.time') !== -1, 'remote refresh spreads by colony');
    check(worldSrc.indexOf('isPlanner(Game.time, period)') !== -1, 'planner honors plannerPeriod');
}

// Full creep/body-part walk only on the snap/close pair (2 of every 20 ticks).
{
    world();
    cheapCreeps();
    const before = ledger._creepWalks();
    let ran = 0;
    for (let t = 200; t < 220; t++) {
        Game.time = t;
        used = 0;
        if (ledger.run()) ran++;
    }
    const walks = ledger._creepWalks() - before;
    check(walks === 2, 'ledger full creep walk 2 times per 20 ticks, got ' + walks);
    check(ran === 2, 'ledger collection ran 2 ticks per 20, got ' + ran);
}

// room.tombstones getter must not run when includeFind is false.
{
    world();
    let tombFinds = 0;
    const room = Game.rooms.W1N1;
    Object.defineProperty(room, 'tombstones', {
        configurable: true,
        get() {
            tombFinds++;
            return room.find(FIND_TOMBSTONES);
        },
    });
    expensiveCreeps();
    Game.time = 226;
    used = 0;
    ledger.run();
    check(tombFinds === 0, 'snap does not evaluate room.tombstones when skipping FIND, got ' + tombFinds);
}

if (failed) {
    console.error('energy-ledger-pair-find-harness: ' + failed + ' failed');
    process.exit(1);
}
console.log('energy-ledger-pair-find-harness: PASS');
