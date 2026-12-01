'use strict';
// Harness for the owned-room dashboard cache in default/modules/module.hud.js.
// Loads the real module in a vm sandbox with stubbed requires and counts
// renders, exports and imports to prove replay vs rebuild behavior.

const fs = require('fs');
const path = require('path');
const vm = require('vm');

const HUD_SRC = path.join(__dirname, '..', 'default', 'modules', 'module.hud.js');

let failed = 0;
let passed = 0;

function check(cond, msg) {
    if (cond) {
        passed++;
    } else {
        failed++;
        console.error('FAIL ' + msg);
    }
}

const STUBS = {
    'tools.profiler': new Proxy({}, {get: () => () => {}}),
    'pathUtils': {getShibMove: () => null},
    'hcState': {EMPIRE_READINESS: null},
    'hcReadiness': {
        getEmpireReadiness: () => ({}),
        getOpsPauseReason: () => null,
        getOpsStressNote: () => null,
        isLiveCombatReady: () => false,
        getCombatReadyFailReason: () => '',
    },
    'module.colonyProfile': {
        getColonyRole: () => '',
        rawEnergyTarget: () => 0,
        isFunnelRoom: () => false,
    },
};

function loadHud(gclProgress) {
    const sandbox = {
        console: {log() {}, error() {}},
        Game: {
            time: 100,
            gcl: {progress: gclProgress},
            cpu: {getUsed: () => 1, limit: 20, bucket: 10000},
        },
        Memory: {tickInfo: {tickLength: 3}},
        RESOURCE_ENERGY: 'energy',
        INTEL: {},
        require: (name) => STUBS[name] || {},
        module: {exports: {}},
        exports: {},
    };
    sandbox.global = sandbox;
    vm.createContext(sandbox);
    vm.runInContext(fs.readFileSync(HUD_SRC, 'utf8'), sandbox, {filename: HUD_SRC});
    return sandbox;
}

function makeVisual() {
    return {
        buf: '',
        exports: 0,
        imports: 0,
        text(s) { this.buf += '[' + s + ']'; },
        export() { this.exports++; return this.buf; },
        import(s) { this.imports++; this.buf += s; },
    };
}

function makeRoom() {
    return {
        name: 'W1N1',
        level: 6,
        controller: {level: 6, progress: 1000, progressTotal: 45000, safeMode: 0},
        energyInfo: {income: 10, expense: 5, trend: 0, flowStressed: false},
        energyDiag: {},
        hostileCreeps: [],
        visual: makeVisual(),
    };
}

function makeHud(env) {
    const HUD = env.module.exports;
    const hud = new HUD();
    const counter = {renders: 0};
    // Stub the heavy panel renderer so the harness only counts cache behavior.
    hud.renderDashboard = (room) => {
        counter.renders++;
        room.visual.text('PANEL');
    };
    return {hud, counter};
}

function testRebuildThenSameTickReplay() {
    const env = loadHud(500);
    const {hud, counter} = makeHud(env);
    const room = makeRoom();

    hud.paintRoomDashboard(room, false);
    check(counter.renders === 1, 'first paint rebuilds the dashboard');
    check(room.visual.exports === 2, 'a rebuild exports the visual exactly twice');
    check(room.visual.buf.indexOf('[PANEL]') >= 0, 'a rebuild draws the panel');

    hud.paintRoomDashboard(room, false);
    check(counter.renders === 1, 'same-tick repaint with same inputs does not rebuild');
    check(room.visual.exports === 2, 'same-tick replay does not export again');
    check(room.visual.imports === 1, 'same-tick replay imports the cached string');
    check(room.visual.buf.split('[PANEL]').length - 1 === 2, 'replay draws the cached panel again');
}

function testPersistOnlyImportsWithoutExport() {
    const env = loadHud(500);
    const {hud, counter} = makeHud(env);
    const room = makeRoom();

    hud.paintRoomDashboard(room, false);
    env.Game.time = 101;
    hud.paintRoomDashboard(room, true);
    check(counter.renders === 1, 'persistOnly path does not rebuild the dashboard');
    check(room.visual.exports === 2, 'persistOnly path does not export twice');
    check(room.visual.imports === 1, 'persistOnly path imports the cached string');

    const cold = makeRoom();
    hud.paintRoomDashboard(cold, true);
    check(counter.renders === 1, 'persistOnly with no cache does not rebuild');
    check(cold.visual.exports === 0, 'persistOnly with no cache does not export');
}

function testCadenceRebuildsThenReplays() {
    const env = loadHud(500);
    const {hud, counter} = makeHud(env);
    const room = makeRoom();

    hud.paintRoomDashboard(room, false);
    env.Game.time = 105;
    hud.paintRoomDashboard(room, false);
    check(counter.renders === 2, 'cadence due after 5 ticks rebuilds the dashboard');
    check(room.visual.exports === 4, 'cadence rebuild exports twice more');

    env.Game.time = 106;
    hud.paintRoomDashboard(room, false);
    check(counter.renders === 2, 'tick after a cadence rebuild replays the cache');
    check(room.visual.imports === 1, 'tick after a cadence rebuild imports the cache');
}

function testInputChangeRebuildsAndRefreshesCache() {
    const env = loadHud(500);
    const {hud, counter} = makeHud(env);
    const room = makeRoom();

    hud.paintRoomDashboard(room, false);
    room.energyInfo.income = 99;
    env.Game.time = 101;
    hud.paintRoomDashboard(room, false);
    check(counter.renders === 2, 'a changed energy input rebuilds the dashboard');

    env.Game.gcl.progress = 900;
    env.Game.time = 102;
    hud.paintRoomDashboard(room, false);
    check(counter.renders === 3, 'a changed GCL progress rebuilds the dashboard');

    env.Game.time = 103;
    hud.paintRoomDashboard(room, false);
    check(counter.renders === 3, 'unchanged inputs after a rebuild replay the new cache');
}

function testTightCpuSkipsRebuild() {
    const env = loadHud(500);
    const {hud, counter} = makeHud(env);
    const room = makeRoom();
    env.Game.rooms = {W1N1: room};
    env.MY_ROOMS = ['W1N1'];
    hud.updateRCLData = () => {};

    hud.paintRoomDashboard(room, false);
    env.Game.time = 101;
    env.Game.cpu.getUsed = () => 25;
    env.Game.cpu.bucket = 1500;
    hud.run();
    check(counter.renders === 1, 'tight CPU / low bucket run() does not rebuild the dashboard');
    check(room.visual.exports === 2, 'tight CPU / low bucket run() does not export again');
    check(room.visual.imports === 1, 'tight CPU / low bucket run() replays the cached string');
}

testRebuildThenSameTickReplay();
testPersistOnlyImportsWithoutExport();
testCadenceRebuildsThenReplays();
testInputChangeRebuildsAndRefreshesCache();
testTightCpuSkipsRebuild();

if (failed) {
    console.error(`hud-harness: ${failed} failed, ${passed} passed`);
    process.exitCode = 1;
} else {
    console.log(`hud-harness: ${passed} passed`);
}
