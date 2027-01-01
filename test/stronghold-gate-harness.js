/*
 * Node checks for the stronghold attack gate in hcTargets.js.
 * Run: node test/stronghold-gate-harness.js
 */

'use strict';

const fs = require('fs');
const path = require('path');
const vm = require('vm');

const ROOT = path.resolve(__dirname, '..');
const HC_TARGETS = path.join(ROOT, 'default/modules/highCommand/hcTargets.js');
const HC_UTILS = path.join(ROOT, 'default/modules/highCommand/hcUtils.js');

global.Game = {time: 40000};
global.Memory = {};
global.INTEL = {E36S15: {name: 'E36S15', towers: 2}};
const debugLogs = [];
global.log = {a() {}, d(msg) { debugLogs.push(String(msg)); }, e() {}};
global.roomLink = (r) => r;
global.MY_ROOMS = [];
global.PRIORITIES = {priority: 1, secondary: 5};
global.MAX_LEVEL = 8;

const stubs = {
    hcCombatAdapt: {decayLevel: (level, at) => ({level: level, at: at})},
    'module.notifications': {notifySiegeLaunch() {}, notifySiegeEvent() {}},
    bodySiegeBoosts: {SIEGE_REQUIRED_BOOSTS: [], SIEGE_OPTIONAL_BOOSTS: []},
    siegePause: require(path.join(ROOT, 'default/modules/siegePause.js')),
};

function load(file) {
    const src = fs.readFileSync(file, 'utf8');
    const module = {exports: {}};
    const wrapper = vm.runInThisContext(
        '(function (exports, require, module, __filename, __dirname) {\n' + src + '\n})',
        {filename: file}
    );
    const req = (name) => {
        if (!(name in stubs)) throw new Error('unstubbed require ' + name);
        return stubs[name];
    };
    wrapper(module.exports, req, module, file, path.dirname(file));
    return module.exports;
}

let failed = 0;
function check(cond, msg) {
    if (cond) {
        console.log('PASS ' + msg);
    } else {
        failed++;
        console.error('FAIL ' + msg);
    }
}

// Real hcUtils, so hcTargets gets the same launch gate as production.
stubs.hcUtils = load(HC_UTILS);
const targets = load(HC_TARGETS);
check(targets.strongholdAttacksEnabled === stubs.hcUtils.strongholdAttacksEnabled,
    'hcTargets re-exports the hcUtils strongholdAttacksEnabled (single source)');

// Flag unset: stronghold attacks are disabled.
check(targets.strongholdAttacksEnabled() === false, 'strongholdAttacksEnabled is false when flag unset');
targets.setTarget('E36S15', 'stronghold', 1);
check(!Memory.targetRooms || !Memory.targetRooms.E36S15,
    'stronghold op is not created while disabled');
check(targets.strongholdBlockedCount() === 1,
    'blocked counter is 1 after one blocked stronghold, got ' + targets.strongholdBlockedCount());

targets.setTarget('E1S1', 'guard', 1);
check(!!Memory.targetRooms && !!Memory.targetRooms.E1S1,
    'guard op is still created while stronghold attacks are disabled');
check(targets.strongholdBlockedCount() === 1,
    'guard op does not touch the stronghold blocked counter');

// Flag set: stronghold attacks are enabled.
global.STRONGHOLD_ATTACKS_ENABLED = true;
check(targets.strongholdAttacksEnabled() === true, 'strongholdAttacksEnabled is true when flag set');
targets.setTarget('E36S15', 'stronghold', 1);
check(!!Memory.targetRooms && !!Memory.targetRooms.E36S15,
    'stronghold op is created when enabled');
check(targets.strongholdBlockedCount() === 1,
    'blocked counter is unchanged when enabled, got ' + targets.strongholdBlockedCount());

// Tower cap and RCL floors apply through the real launch gate.
const gate = stubs.hcUtils.strongholdLaunchReason;
check(typeof gate === 'function', 'real hcUtils exports strongholdLaunchReason');
check(gate({towers: 1}) === null, 'one tower is launchable at RCL 8');
check(gate({towers: 3}) === null, 'three towers are launchable at RCL 8');
check(gate({towers: 4}) !== null, 'four towers are held by the tower cap');
global.MAX_LEVEL = 7;
check(gate({towers: 2}) !== null, 'two towers are blocked below RCL 8');
check(gate({towers: 1}) === null, 'one tower is still launchable at RCL 7');
global.MAX_LEVEL = 5;
check(gate({towers: 1}) !== null, 'one tower is blocked below RCL 6');
global.MAX_LEVEL = 8;

// Regression: a four-tower stronghold must not launch even with the flag on.
global.INTEL.E40S40 = {name: 'E40S40', towers: 4};
const heldBefore = targets.strongholdBlockedCount();
targets.setTarget('E40S40', 'stronghold', 1);
check(!Memory.targetRooms || !Memory.targetRooms.E40S40,
    'four-tower stronghold op is not created when enabled');
check(targets.strongholdBlockedCount() === heldBefore + 1,
    'four-tower block is counted through the shared gate');
check(debugLogs.some((m) => m.indexOf('E40S40') !== -1 && m.indexOf('more than 3 towers') !== -1),
    'four-tower block logs the gate reason');

// Mining gates: a deploying L0 core is not a stronghold and does not shut the room.
const remoteSrc = fs.readFileSync(path.join(ROOT, 'default/modules/spawning/remoteMining.js'), 'utf8');
check(remoteSrc.indexOf('function coreBlocksRoom(roomName)') !== -1, 'coreBlocksRoom is the shared core/tower rule');
check(remoteSrc.indexOf('if (clearableInvaderCore(remoteName)) return false;') !== -1,
    'clearable L0/L1 cores still skip the persistent block');
const gateSrc = remoteSrc.match(/function visHasHostileTower\([\s\S]*?\nfunction remotePersistentBlock\([\s\S]*?\n}\n/);
const liveSrc = remoteSrc.match(/function liveStronghold\(roomName\) \{\n[\s\S]*?\n}\n/);
check(!!gateSrc, 'coreBlocksRoom block is extractable');
check(!!liveSrc, 'liveStronghold is extractable');
if (gateSrc && liveSrc) {
    const api = new Function('INTEL', 'Game',
        gateSrc[0] + '\n' + liveSrc[0]
        + '\nreturn {coreBlocksRoom, clearableInvaderCore, remotePersistentBlock, liveStronghold};');
    let Game = {time: 40000, rooms: {}};
    let INTEL = {E36S15: {invaderCore: 50000, invaderCoreLevel: 0}};
    let g = api(INTEL, Game);
    check(g.coreBlocksRoom('E36S15').block === false, 'intel L0 core does not block mining');
    check(g.liveStronghold('E36S15') === false, 'L0 core without towers is not a live stronghold');
    INTEL = {E36S15: {invaderCore: 50000, invaderCoreLevel: 1}};
    g = api(INTEL, Game);
    check(g.coreBlocksRoom('E36S15').block === true, 'L1 core blocks mining');
    INTEL = {E36S15: {invaderCore: 50000, invaderCoreLevel: 0, towers: 2}};
    g = api(INTEL, Game);
    check(g.coreBlocksRoom('E36S15').reason === 'tower', 'any core plus intel towers blocks');
    check(g.liveStronghold('E36S15') === true, 'core plus towers is a live stronghold');
    INTEL = {E36S15: {invaderCore: 50000, invaderCoreLevel: 0}};
    Game.rooms.E36S15 = {towers: [], invaderCore: {level: 0}};
    g = api(INTEL, Game);
    check(g.coreBlocksRoom('E36S15').block === false, 'visible L0 core does not block mining');
    Game.rooms.E36S15 = {towers: [{my: false}], invaderCore: {level: 0}};
    g = api(INTEL, Game);
    check(g.coreBlocksRoom('E36S15').reason === 'tower', 'visible L0 plus hostile tower blocks');
    INTEL = {E36S15: {invaderCore: 50000}};
    Game.rooms = {};
    g = api(INTEL, Game);
    check(g.coreBlocksRoom('E36S15').reason === 'unknown', 'unknown core level blocks (safe)');
}

if (failed) {
    console.error(failed + ' failed');
    process.exit(1);
}
console.log('stronghold gate harness ok');
