'use strict';
// Real hcUtils and real hcTargets, loaded in vm sandboxes. No hand-written
// launch policy: the flag, tower cap and RCL floors come from hcUtils itself.
// Policy under test: STRONGHOLD_ATTACKS_ENABLED flag, 1-3 towers only
// (4+ towers held), RCL 6 for one tower and RCL 8 for two or three.
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const assert = require('assert');

const DIR = path.join(__dirname, '..', 'default', 'modules', 'highCommand');
const UTILS_FILE = path.join(DIR, 'hcUtils.js');
const TARGETS_FILE = path.join(DIR, 'hcTargets.js');

function newWorld() {
    return {
        Game: {time: 1000},
        Memory: {},
        INTEL: {
            W1N1: {name: 'W1N1', owner: 'Enemy', level: 5, towers: 4},
            W2N2: {name: 'W2N2', owner: 'Enemy', level: 5, towers: 5},
            W3N3: {name: 'W3N3', owner: 'Enemy', level: 5, towers: 1},
            W4N4: {name: 'W4N4', owner: 'Enemy', level: 5, towers: 2},
            W5N5: {name: 'W5N5', owner: 'Enemy', level: 5, towers: 3},
        },
        debug: [],
    };
}

function makeSandbox(world, sharedGlobal, maxLevel, requireFn) {
    return {
        console,
        module: {exports: {}},
        require: requireFn,
        Game: world.Game,
        Memory: world.Memory,
        INTEL: world.INTEL,
        MY_ROOMS: [],
        MY_USERNAME: 'Me',
        MAX_LEVEL: maxLevel,
        PRIORITIES: {priority: 1, secondary: 10},
        THREATS: [],
        FRIENDLIES: [],
        NO_DIRECT_ATTACKS: [],
        ATTACK_COOLDOWN: 3000,
        global: sharedGlobal,
        log: {
            a() {},
            d(msg) { world.debug.push(msg); },
            e() {},
            w() {},
            i() {},
        },
        roomLink: (r) => r,
    };
}

function runInSandbox(file, sandbox) {
    sandbox.exports = sandbox.module.exports;
    vm.createContext(sandbox);
    vm.runInContext(fs.readFileSync(file, 'utf8'), sandbox, {filename: file});
    return sandbox.module.exports;
}

function loadUtils(world, sharedGlobal, maxLevel) {
    const sandbox = makeSandbox(world, sharedGlobal, maxLevel, (name) => {
        throw new Error('unexpected require from hcUtils: ' + name);
    });
    return runInSandbox(UTILS_FILE, sandbox);
}

function loadTargets(world, sharedGlobal, maxLevel, utils) {
    const stubs = {
        hcUtils: utils,
        hcCombatAdapt: {decayLevel: (level, at) => ({level, at})},
        'module.notifications': {notifySiegeLaunch() {}, notifySiegeEvent() {}},
        bodySiegeBoosts: {SIEGE_REQUIRED_BOOSTS: [], SIEGE_OPTIONAL_BOOSTS: []},
        siegePause: {siegesEnabled: () => true, notePaused() {}},
    };
    const sandbox = makeSandbox(world, sharedGlobal, maxLevel, (name) => {
        if (!(name in stubs)) throw new Error('unexpected require: ' + name);
        return stubs[name];
    });
    return runInSandbox(TARGETS_FILE, sandbox);
}

function main() {
    const world = newWorld();
    const sharedGlobal = {STRONGHOLD_ATTACKS_ENABLED: true};

    // RCL 8: 1-3 towers launch, 4+ are held by the tower cap.
    const hc8 = loadUtils(world, sharedGlobal, 8);
    assert.strictEqual(hc8.STRONGHOLD_MAX_TOWERS, 3, 'tower cap is 3');
    assert.strictEqual(hc8.strongholdAttacksEnabled(), true, 'flag is read from global');
    assert.strictEqual(hc8.strongholdLaunchReason({towers: 0}), 'no towers');
    for (const towers of [1, 2, 3]) {
        assert.strictEqual(hc8.strongholdLaunchReason({towers}), null, towers + ' towers launchable at RCL 8');
        assert.strictEqual(hc8.strongholdLaunchable({towers}), true, towers + ' towers launchable');
    }
    for (const towers of [4, 5]) {
        assert.notStrictEqual(hc8.strongholdLaunchReason({towers}), null, towers + ' towers must be held');
        assert.strictEqual(hc8.strongholdLaunchable({towers}), false, towers + ' towers not launchable');
        assert.strictEqual(hc8.strongholdSiegeLevel(towers), false, 'strongholdSiegeLevel rejects ' + towers);
    }
    assert.strictEqual(hc8.strongholdSiegeLevel(3), true, 'strongholdSiegeLevel accepts 3');
    assert.strictEqual(hc8.scoreOriginMinLevel('stronghold', {towers: 1}), 7, 'origin floor stays RCL 7');

    // RCL floors: RCL 6 for one tower, RCL 8 for two or three.
    const hc7 = loadUtils(world, sharedGlobal, 7);
    assert.strictEqual(hc7.strongholdLaunchReason({towers: 1}), null, 'one tower at RCL 7');
    assert.strictEqual(hc7.strongholdLaunchReason({towers: 2}), 'needs RCL 8 for 2 towers');
    const hc5 = loadUtils(world, sharedGlobal, 5);
    assert.strictEqual(hc5.strongholdLaunchReason({towers: 1}), 'needs RCL 6 for one tower');

    // Flag off blocks every tower count.
    sharedGlobal.STRONGHOLD_ATTACKS_ENABLED = false;
    assert.strictEqual(hc8.strongholdAttacksEnabled(), false);
    assert.strictEqual(hc8.strongholdLaunchReason({towers: 1}), 'attacks disabled until dojo-tested');
    sharedGlobal.STRONGHOLD_ATTACKS_ENABLED = true;

    // setTarget through the real hcTargets.
    const t8 = loadTargets(world, sharedGlobal, 8, hc8);
    assert.strictEqual(t8.strongholdAttacksEnabled, hc8.strongholdAttacksEnabled,
        'hcTargets re-exports the hcUtils flag check (single source)');
    t8.setTarget('W3N3', 'stronghold', 1, true);
    assert.ok(world.Memory.targetRooms && world.Memory.targetRooms.W3N3, '1-tower stronghold launches at RCL 8');
    assert.strictEqual(world.Memory.targetRooms.W3N3.type, 'stronghold');
    t8.setTarget('W5N5', 'stronghold', 1, true);
    assert.ok(world.Memory.targetRooms && world.Memory.targetRooms.W5N5, '3-tower stronghold launches at RCL 8');
    assert.strictEqual(world.Memory.targetRooms.W5N5.type, 'stronghold');
    assert.strictEqual(t8.strongholdBlockedCount(), 0, 'launched strongholds do not touch the blocked counter');

    // Regression: 4- and 5-tower strongholds must not launch even when enabled.
    t8.setTarget('W1N1', 'stronghold', 1, true);
    t8.setTarget('W2N2', 'stronghold', 1, true);
    assert.ok(!world.Memory.targetRooms.W1N1, '4-tower stronghold is held when enabled');
    assert.ok(!world.Memory.targetRooms.W2N2, '5-tower stronghold is held when enabled');
    assert.strictEqual(t8.strongholdBlockedCount(), 2, 'both held strongholds are counted');
    assert.ok(world.debug.some((m) => m.indexOf('W1N1') !== -1 && m.indexOf('more than 3 towers') !== -1),
        'held four-tower stronghold logs the gate reason');

    // Flag off blocks a 2-tower stronghold through setTarget.
    sharedGlobal.STRONGHOLD_ATTACKS_ENABLED = false;
    t8.setTarget('W4N4', 'stronghold', 1, true);
    assert.ok(!world.Memory.targetRooms.W4N4, 'flag off blocks setTarget');
    sharedGlobal.STRONGHOLD_ATTACKS_ENABLED = true;

    // Below the RCL 8 floor, a 2-tower stronghold is blocked through setTarget.
    const t7 = loadTargets(world, sharedGlobal, 7, hc7);
    t7.setTarget('W4N4', 'stronghold', 1, true);
    assert.ok(!world.Memory.targetRooms.W4N4, '2-tower stronghold blocked below RCL 8');

    console.log('stronghold-launch-gate-stub-harness: ok');
}

main();
