/*
 * Terminal Node chain check, backoff, send/deal wrap, and hop pick.
 * No Screeps VM. Run: node test/terminal-nodes-harness.js
 */

'use strict';

const path = require('path');
const fs = require('fs');

const ROOT = path.resolve(__dirname, '..');
const nodes = require(path.join(ROOT, 'default/modules/terminal/termNodes.js'));

let failed = 0;
function assert(cond, msg) {
    if (!cond) {
        failed++;
        console.error('FAIL ' + msg);
    }
}

function src(rel) {
    return fs.readFileSync(path.join(ROOT, rel), 'utf8');
}

function resetGame(opts) {
    const o = opts || {};
    const links = o.links || {};
    global.OK = 0;
    global.ERR_NO_PATH = -2;
    global.ERR_INVALID_TARGET = -7;
    global.Game = {
        time: o.time || 1000,
        shard: {name: o.shard || 'shard3'},
        rooms: o.rooms || {},
        map: {
            hasTerminalConnection: o.hasTerminalConnection,
            getRoomLinearDistance: (a, b) => (a === b ? 0 : 2),
            describeExits: () => null,
        },
        market: {
            deal: o.deal || (() => 0),
            orders: o.orders || {},
        },
        cpu: {getUsed: () => 0, tickLimit: 500, bucket: 10000},
        creeps: {},
    };
    if (!o.hasTerminalConnection) delete Game.map.hasTerminalConnection;
    else {
        Game.map.hasTerminalConnection = function (a, b) {
            if (a === b) return true;
            const key = a < b ? a + '>' + b : b + '>' + a;
            if (Object.prototype.hasOwnProperty.call(links, key)) return !!links[key];
            if (typeof o.hasTerminalConnection === 'function') return o.hasTerminalConnection(a, b);
            return true;
        };
    }
    global.MY_ROOMS = o.myRooms || [];
    global.isSeason = () => o.shard === 'shardSeason';
    global.log = {w() {}, a() {}, i() {}};
    nodes.resetForTest();
}

// 1) Without the API, every pair is treated as connected (live before launch).
resetGame({time: 10});
assert(nodes.apiPresent() === false, 'API absent before nodes exist');
assert(nodes.roomsConnected('W1N1', 'W5N3') === true, 'missing API is a no-op connect');
assert(nodes.canSend('W1N1', 'W5N3') === true, 'missing API allows sends');
assert(nodes.canDealFrom('W1N1', {roomName: 'E1N1'}) === true, 'missing API allows deals');

// 2) With the API, disconnected pairs fail and then back off.
resetGame({
    time: 100,
    hasTerminalConnection: true,
    links: {'W1N1>W5N3': false, 'W1N1>W2N1': true, 'W2N1>W5N3': true},
});
assert(nodes.apiPresent() === true, 'API present');
assert(nodes.roomsConnected('W1N1', 'W1N1') === true, 'a room is connected to itself');
assert(nodes.roomsConnected('W1N1', 'W5N3') === false, 'broken chain is disconnected');
assert(nodes.canSend('W1N1', 'W5N3') === false, 'canSend is false on a broken chain');
assert(nodes.pairBackedOff('W1N1', 'W5N3') === true, 'first miss starts backoff');
Game.time = 100 + 49;
assert(nodes.canSend('W1N1', 'W5N3') === false, 'still backed off before the wait ends');
assert(nodes.roomsConnected('W1N1', 'W5N3') === false, 'live check still sees the break');
Game.time = 100 + nodes.BACKOFF_START;
assert(nodes.pairBackedOff('W1N1', 'W5N3') === false, 'backoff expires at BACKOFF_START');
assert(nodes.canSend('W1N1', 'W5N3') === false, 'expired backoff rechecks and fails again');
assert(nodes.pairBackedOff('W1N1', 'W5N3') === true, 'second miss doubles the wait');
Game.time = 100 + nodes.BACKOFF_START + nodes.BACKOFF_START * 2 - 1;
assert(nodes.pairBackedOff('W1N1', 'W5N3') === true, 'second wait is 2x');
Game.time = 100 + nodes.BACKOFF_START + nodes.BACKOFF_START * 2;
assert(nodes.pairBackedOff('W1N1', 'W5N3') === false, 'second wait ends');

// 3) A success clears backoff.
resetGame({
    time: 200,
    hasTerminalConnection: (a, b) => a === b,
});
assert(nodes.canSend('W1N1', 'W9N9') === false, 'disconnected pair fails');
nodes.noteOk('W1N1', 'W9N9');
assert(nodes.pairBackedOff('W1N1', 'W9N9') === false, 'noteOk clears backoff');

// Re-set links so default-false is explicit. The helper treats missing keys as true
// unless a function is passed. Reset with a function that is false except listed.
resetGame({
    time: 300,
    hasTerminalConnection: (a, b) => a === b || (a === 'W1N1' && b === 'W2N1') || (a === 'W2N1' && b === 'W1N1')
        || (a === 'W2N1' && b === 'W5N3') || (a === 'W5N3' && b === 'W2N1'),
    rooms: {
        W1N1: {name: 'W1N1', terminal: {my: true}, controller: {level: 7, my: true}},
        W2N1: {name: 'W2N1', terminal: {my: true}, controller: {level: 8, my: true}},
        W5N3: {name: 'W5N3', terminal: {my: true}, controller: {level: 7, my: true}},
    },
    myRooms: ['W1N1', 'W2N1', 'W5N3'],
});
assert(nodes.roomsConnected('W1N1', 'W5N3') === false, 'W1N1 cannot reach W5N3');
assert(nodes.roomsConnected('W1N1', 'W2N1') === true, 'W1N1 reaches the bridge');
assert(nodes.roomsConnected('W2N1', 'W5N3') === true, 'bridge reaches W5N3');
assert(nodes.pickBridge('W1N1', 'W5N3') === 'W2N1', 'pickBridge hops through the connected owned room');
assert(nodes.resolveDest('W1N1', 'W5N3') === 'W2N1', 'resolveDest retargets to the hop');
assert(nodes.resolveDest('W1N1', 'W5N3', {noHop: true}) === null, 'ally/noHop does not retarget');
assert(nodes.resolveDest('W1N1', 'W2N1') === 'W2N1', 'a connected dest is unchanged');

// 4) Send wrap: disconnected skip never calls native; connected does.
resetGame({
    time: 400,
    shard: 'shard3',
    hasTerminalConnection: (a, b) => a === b || a === 'W2N1' || b === 'W2N1',
});
let nativeCalls = 0;
function Terminal() {
    this.room = {name: 'W1N1'};
}
Terminal.prototype.send = function (res, amt, dest) {
    nativeCalls++;
    return 0;
};
global.StructureTerminal = Terminal;
assert(nodes.install() === true, 'install wraps send');
const t = new Terminal();
const blocked = t.send('energy', 1000, 'W9N9');
assert(blocked === -2, 'disconnected send returns ERR_NO_PATH, got ' + blocked);
assert(nativeCalls === 0, 'disconnected send does not call native');
const ok = t.send('energy', 1000, 'W2N1');
assert(ok === 0, 'connected send returns OK');
assert(nativeCalls === 1, 'connected send calls native once');

// 5) Season still refuses a dest we do not own; live does not.
resetGame({
    time: 500,
    shard: 'shardSeason',
    hasTerminalConnection: () => true,
    rooms: {
        W2N1: {name: 'W2N1', terminal: {my: false}},
    },
});
nativeCalls = 0;
function SeasonTerm() { this.room = {name: 'W1N1'}; }
SeasonTerm.prototype.send = function () { nativeCalls++; return 0; };
global.StructureTerminal = SeasonTerm;
nodes.install();
const st = new SeasonTerm();
assert(st.send('energy', 100, 'W2N1') === -7, 'season blocks a send to a terminal we do not own');
assert(nativeCalls === 0, 'season own-terminal skip does not call native');

resetGame({
    time: 510,
    shard: 'shard3',
    hasTerminalConnection: () => true,
    rooms: {
        W2N1: {name: 'W2N1', terminal: {my: false}},
    },
});
nativeCalls = 0;
function LiveTerm() { this.room = {name: 'W1N1'}; }
LiveTerm.prototype.send = function () { nativeCalls++; return 0; };
global.StructureTerminal = LiveTerm;
nodes.install();
const lt = new LiveTerm();
assert(lt.send('energy', 100, 'W2N1') === 0, 'live still sends to a foreign terminal when the chain is up');
assert(nativeCalls === 1, 'live foreign send calls native');

// 6) Deal wrap: skip a disconnected order room and back off.
resetGame({
    time: 600,
    hasTerminalConnection: (a, b) => a === b,
    orders: {ord1: {id: 'ord1', roomName: 'E1N1'}},
});
let dealCalls = 0;
Game.market.deal = function (id, amount, room) {
    dealCalls++;
    return 0;
};
nodes.install();
const dealBlocked = Game.market.deal('ord1', 100, 'W1N1');
assert(dealBlocked === -2, 'disconnected deal returns ERR_NO_PATH');
assert(dealCalls === 0, 'disconnected deal does not call native');
assert(nodes.pairBackedOff('W1N1', 'E1N1') === true, 'failed deal backs off that pair');

// Pixel deals (no roomName argument) still reach native.
dealCalls = 0;
const pixel = Game.market.deal('px1', 10);
assert(pixel === 0 && dealCalls === 1, 'account-bound deal with no room still calls native');

// Native ERR_NO_PATH also backs off.
resetGame({
    time: 700,
    hasTerminalConnection: () => true,
    orders: {ord2: {id: 'ord2', roomName: 'E2N2'}},
});
Game.market.deal = function () { return -2; };
nodes.install();
assert(Game.market.deal('ord2', 50, 'W1N1') === -2, 'native ERR_NO_PATH is returned');
assert(nodes.pairBackedOff('W1N1', 'E2N2') === true, 'native ERR_NO_PATH starts backoff');
Game.time = 701;
assert(Game.market.deal('ord2', 50, 'W1N1') === -2, 'backed-off deal does not need another native fail');

// 7) Wiring: live is not gated to season, backoff lives in termNodes, hops at addTransfer.
const globals = src('default/misc/globals.js');
assert(globals.includes("require('termNodes').install()"), 'globals installs termNodes');
assert(globals.includes('installSeason12SendGuard'), 'main.js boot alias is kept');
assert(!/if \(!global\.isSeason\(\)/.test(globals.split('installSeasonTerminalGuard')[1].slice(0, 400)),
    'install itself is not gated to isSeason');
const transfers = src('default/modules/terminal/termTransfers.js');
assert(transfers.includes('termNodes.resolveDest'), 'addTransfer retargets along a live chain');
assert(transfers.includes('termNodes.canSend'), 'executeTransfer checks the chain before send');
const deals = src('default/modules/terminal/termDeals.js');
assert(deals.includes('termNodes.canDealFrom'), 'market deals skip unreachable order rooms');
const run = src('default/modules/terminal/termRun.js');
assert(run.includes('termNodes.guardKeyNodes'), 'terminal tick considers key-node guards');
const defender = src('default/roles/role.defender.js');
assert(defender.includes("op !== 'nodeGuard'"), 'defenders travel for nodeGuard');
const parked = src('default/modules/terminal/termTransfers.js');
assert(!parked.includes("const SEASON_KINDS"), 'did not take the parked Season-11 drop-log patch');

if (failed) {
    console.error(failed + ' failed');
    console.error('terminal-nodes-harness: FAIL');
    process.exit(1);
}
console.log('terminal-nodes-harness: PASS');
process.exit(0);
