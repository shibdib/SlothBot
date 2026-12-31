// An explorer with no exploration candidate must not idle in a dead end
// outside an owned room. It is sent back to its OWN home (the room that
// spawned it), which is not necessarily MY_ROOMS[0]. An explorer already in
// an owned room with nothing to do still idles.
const fs = require('fs');
const path = require('path');
const vm = require('vm');

let failed = 0;
function check(name, fn) {
    try {
        fn();
        console.log('ok ' + name);
    } catch (e) {
        failed++;
        console.log('FAIL ' + name + ': ' + e.message);
    }
}
function assert(cond, msg) {
    if (!cond) throw new Error(msg);
}

const file = path.join(__dirname, '..', 'default', 'roles', 'role.explorer.js');
const code = fs.readFileSync(file, 'utf8');

function run(roomName, memory) {
    const mod = {exports: {}};
    const state = {idle: 0, moves: []};
    const stubs = {
        'tools.profiler': {registerClass() {}, registerObject() {}},
        'module.season': {needsThoriumIntel: () => false, roomNorthValue: () => 0},
    };
    const sandbox = {
        module: mod,
        exports: mod.exports,
        require(name) {
            if (!(name in stubs)) throw new Error('unexpected require: ' + name);
            return stubs[name];
        },
        console: {log() {}, error() {}},
        log: {a() {}, e() {}, d() {}},
        _: {
            filter: (l, f) => l.filter(f),
            min: (l, f) => l.reduce((b, x) => (b === null || f(x) < f(b) ? x : b), null),
        },
        Game: {
            time: 1000,
            creeps: {},
            map: {
                describeExits: () => ({}),
                getRoomLinearDistance: () => 1,
            },
        },
        Memory: {},
        INTEL: {
            // Fully known, nothing left to learn here.
            W5N5: {name: 'W5N5', sources: 0, lastObservation: 990},
            W2N2: {name: 'W2N2', sources: 0, lastObservation: 990},
        },
        MY_ROOMS: ['W1N1', 'W2N2'],
        ICONS: {eye: 'eye'},
        CREEP_LIFE_TIME: 1500,
        SIGN_ROOMS: false,
        roomStatus: () => 'open',
        RoomPosition: function (x, y, roomName) {
            this.x = x;
            this.y = y;
            this.roomName = roomName;
        },
    };
    sandbox.global = sandbox;
    vm.createContext(sandbox);
    vm.runInContext(code, sandbox);

    const room = {name: roomName, portals: [], hostileCreeps: []};
    const creep = {
        name: 'explorer1',
        room,
        memory: memory,
        ticksToLive: 1000,
        say() {},
        idleFor() { state.idle++; },
        shibMove(target) { state.moves.push(target); },
    };
    new mod.exports(creep);
    return {creep, state};
}

check('outside owned rooms with no target, goes to its own home (not MY_ROOMS[0])', () => {
    const {creep, state} = run('W5N5', {role: 'explorer', overlord: 'W2N2'});
    assert(creep.memory.destination === 'W2N2',
        'destination should be own home W2N2, got ' + creep.memory.destination);
    assert(state.idle === 0, 'should not idle in a dead end');
});

check('inside an owned home with no target, still idles', () => {
    const {creep, state} = run('W2N2', {role: 'explorer', overlord: 'W2N2'});
    assert(!creep.memory.destination, 'should not get a destination, got ' + creep.memory.destination);
    assert(state.idle === 1, 'should idle once, idled ' + state.idle);
});

check('outside owned rooms without a valid home, does not fall back to another owned room', () => {
    const {creep, state} = run('W5N5', {role: 'explorer'});
    assert(!creep.memory.destination, 'should not borrow MY_ROOMS[0], got ' + creep.memory.destination);
    assert(state.idle === 1, 'should idle once, idled ' + state.idle);
});

if (failed) {
    console.log(failed + ' check(s) failed');
    process.exit(1);
}
console.log('all checks passed');
