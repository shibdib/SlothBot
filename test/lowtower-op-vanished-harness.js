/*
 * Dojo siege-attack-lowtower-*: holdSector campaign labels the seeded
 * roomDenial as phase 'siege', then manageMilitary used to pause-delete
 * it (stallPoint op-vanished, Memory.targetRooms {}). Spawn then queued
 * a scout (waitFor=1) instead of the unboosted quad.
 * Run: node -r ./test/screeps-resolve.js test/lowtower-op-vanished-harness.js
 */

'use strict';

const fs = require('fs');
const path = require('path');
const vm = require('vm');

const ROOT = path.resolve(__dirname, '..');
const abs = (rel) => path.join(ROOT, rel);

let failed = 0;
function assert(cond, msg) {
    if (!cond) {
        failed++;
        console.error('FAIL ' + msg);
    }
}

const queued = [];
const logs = [];

function lodashStub() {
    return {
        size(o) { return o ? Object.keys(o).length : 0; },
        isEmpty(o) { return !o || !Object.keys(o).length; },
        includes(collection, value) {
            if (!collection) return false;
            return Array.isArray(collection) ? collection.indexOf(value) >= 0 : value in collection;
        },
        filter(collection, fn) {
            if (!collection) return [];
            const arr = Array.isArray(collection) ? collection : Object.values(collection);
            return arr.filter(fn);
        },
        defaults(obj, defs) {
            for (const k in defs) if (obj[k] === undefined) obj[k] = defs[k];
            return obj;
        },
    };
}

function installGlobals() {
    global._ = lodashStub();
    global.MY_USERNAME = 'Bob';
    global.MY_ROOMS = ['W0N1'];
    global.FRIENDLIES = [];
    global.THREATS = [];
    global.NO_DIRECT_ATTACKS = [];
    global.HOLD_SECTOR = true;
    global.MAX_LEVEL = 8;
    global.PRIORITIES = {high: 1, priority: 1};
    global.CREEP_LIFE_TIME = 1500;
    global.ATTACK_COOLDOWN = 3000;
    global.HEAL = 'heal';
    global.MOVE = 'move';
    global.RANGED_ATTACK = 'ranged_attack';
    global.HEAL_POWER = 12;
    global.log = {a(m) { logs.push(String(m)); }, d() {}, e() {}};
    global.roomLink = (r) => r;
    global.getSectorKey = (r) => {
        if (r === 'W0N4' || r === 'W0N1') return 'E0N0';
        return r;
    };
    global.findClosestOwnedRoom = () => 'W0N1';
    global.myRoomInSectorCheck = () => true;
    global.SIEGE_LOWTOWER_ENABLED = true;
    delete global.SIEGE_ENABLED;
    global.Game = {
        time: 153,
        creeps: {},
        rooms: {},
        cpu: {getUsed() { return 0; }, bucket: 10000, limit: 20, tickLimit: 500},
        map: {describeExits() { return {}; }},
    };
    global.Memory = {targetRooms: {}, auxiliaryTargets: {}};
    global.INTEL = {};
    global.CREEP_QUEUES = {global: {}};
    global.HARASSMENT_OPERATIONS = [];
}

function loadLt() {
    return require(abs('default/modules/siegeLowTower.js'));
}

function loadPause() {
    return require(abs('default/modules/siegePause.js'));
}

function loadCampaign() {
    return require(abs('default/modules/highCommand/hcCampaign.js'));
}

function vmLoad(rel, stubs) {
    const file = abs(rel);
    const mod = {exports: {}};
    vm.runInThisContext('(function (exports, require, module) {\n' + fs.readFileSync(file, 'utf8') + '\n})', {filename: file})(
        mod.exports,
        (n) => {
            if (Object.prototype.hasOwnProperty.call(stubs, n)) return stubs[n];
            throw new Error('unstubbed ' + n + ' in ' + rel);
        },
        mod
    );
    return mod.exports;
}

function manageStubs(lt, pause) {
    return {
        hcState: {SIEGE_LIMIT: 1, OPERATION_LIMIT: 4},
        hcUtils: {
            intelOwner: (intel) => intel && (intel.owner || intel.user),
            checkForNap: () => false,
            empireDistance: () => 1,
            SIEGE_RING: 3,
            minEmpireDist: () => 1,
            warTargetUserSet: () => new Set(['Enemy']),
            keepOffensiveOp: (owner, room) => {
                if (!owner) return false;
                const c = Memory._campaign;
                return !!(c && c.focus === room);
            },
            isSiegeCounted: (op) => {
                if (op && op.lowTower && lt.enabled()) return false;
                return !!(op && op.type === 'roomDenial');
            },
            isSectorCrushOp: () => false,
            isCampaignTarget: (owner, room) => {
                const c = Memory._campaign;
                return !!(c && (!owner || owner === c.user) && (c.focus === room || (c.rooms && c.rooms.indexOf(room) !== -1)));
            },
        },
        hcTargets: {stampOperationCooldown() {}, strongholdAttacksEnabled: () => true},
        'module.notifications': {notifySiegeEnd() {}, notifySiegeLaunch() {}},
        hcNukes: {tryOffensiveNuke() {}, offensiveNukePossible: () => false, beginNukeFollowUp: () => false, hasPendingNuke: () => false},
        'module.expansion': {tryQueueClaimMission() {}},
        siegePause: pause,
        offensiveGate: {
            applyDenialBackoff: () => ({delay: 1000, until: 2000, losses: 0, waves: 0}),
            tagDenialWhy() {},
            siegeAbortReason: () => '',
        },
        siegeLowTower: lt,
        spawnQueue: {clearOpQueueRole() {}},
        spawnOperations: {hasUncommittedWaitForWave: () => false},
        'module.boostClaim': {abortFormingTarget: () => 'abort'},
        playerIntel: {noteStruggle() {}, blocked: () => false},
        siegeReserve: {clearHold() {}, stampQueueWhy() {}},
        siegeLog: {bodyFailCount: () => 0, noteAbort() {}},
        hcMilitaryOps: {roomHasRemote: () => false},
    };
}

function spawnStubs(lt) {
    queued.length = 0;
    return {
        spawnState: {
            lastGlobalOpSignature: null,
            GLOBAL_QUEUE_FULL_SCAN_INTERVAL: 1,
            MILITARY_SUSTAIN_OPS: {has: () => false},
        },
        hcState: {SIEGE_LIMIT: 1, OPERATION_LIMIT: 4, ALLOW_NEW_OPS: true},
        hcReadiness: {getEmpireReadiness: () => ({canLaunchOps: true})},
        harassUtils: {
            partitionHarassZones: () => [],
            planHarassAssignments: () => [],
            harassmentBudget: () => 0,
            harassAssignment: () => null,
            tallyLiveHarassers: () => 0,
        },
        spawnCounts: {getCreepCount: () => 0, getBodyAbilityPower: () => ({})},
        hcAuxiliaryOps: {rebuildIsSafe: () => true},
        powerPlan: {haulersDue: () => false},
        spawnQueue: {
            queueCreepIfNeeded(entry) { queued.push(entry); },
            pruneQueueCache() {},
            clearOpQueueRole() {},
        },
        spawnOperations: {
            buildOperationsSignature: () => 'ops-' + Game.time,
            pruneEmptyOperations() {},
            getPriority: () => 1,
            resolvePendingAssignments() {},
        },
        'module.bodyGenerator': {closeTowerDump: () => 0},
        bodySiegeBoosts: {
            SIEGE_REQUIRED_BOOSTS: [],
            SIEGE_OPTIONAL_BOOSTS: [],
            siegeLabBoosts: () => [],
            siegeMeleeLabBoosts: () => [],
            siegeDismantleLabBoosts: () => [],
            getSiegeTowerDamage: () => 600,
            getMaxSiegeHealParts: () => 20,
        },
        hcNukes: {isNukeHold: () => false},
        hcCombatAdapt: {escalatedWaitFor: (n) => n, decayLevel: (level, at) => ({level: level, at: at})},
        militaryBudget: {
            blocked: () => false,
            opCounts: () => ({forming: 0, committed: 0}),
            holdFreshWave: () => false,
            cappedWait: () => 4,
            noteWave() {},
            strongholdDecision: () => ({queue: false, waitFor: 2, reason: ''}),
        },
        offensiveGate: {coreSquadPlan: () => ({base: 2, escalate: false, waveLimit: 2}), applyCoreWaveLimit() {}},
        'module.colonyProfile': {getColonyProfile: () => ({})},
        'module.expansion': {},
        lootValue: {},
        'module.depositEconomics': {commodityMinerCount: () => 0},
        'module.preTerminal': {queueSponsorship() {}},
        'module.highCommand': {operationSustainability() {}},
        siegeLowTower: lt,
        siegeReserve: {stampQueueWhy() {}, readyToQueue: () => true, assignSiegeBoosts() { return null; }},
        siegePick: {
            safePlan: (intel, now) => {
                if (intel && intel.safemode > now) return 'wait';
                if (intel && (intel.safeModeAvailable || 0) > 0) return 'poke';
                return 't3';
            },
            waveDue: () => true,
        },
        siegeTile: {remember() {}},
        remotePressure: {plan: () => ({jobs: []})},
        defenderModel: {forRoom: () => null, ready: () => false, waveDump: (m, raw) => raw},
        playerIntel: {sizedWait: (u, w) => w},
    };
}

function seedOp(extraIntel, extraOp) {
    Memory.targetRooms.W0N4 = Object.assign({
        type: 'roomDenial',
        tick: 6,
        assignedRoom: 'W0N1',
        priority: 1,
    }, extraOp || {});
    INTEL.W0N4 = Object.assign({
        name: 'W0N4',
        towers: 1,
        level: 8,
        safemode: 0,
        safeModeAvailable: 1,
    }, extraIntel || {});
}

function runManage(lt, pause) {
    const manage = vmLoad('default/modules/highCommand/hcManageMilitary.js', manageStubs(lt, pause));
    manage.manageMilitary();
}

function runSpawn(lt) {
    queued.length = 0;
    const spawn = vmLoad('default/modules/spawning/spawnGlobal.js', spawnStubs(lt));
    spawn.globalCreepQueue();
}

function quadQueued() {
    return queued.find((e) => e && e.role === 'longbowSquad' && e.misc && e.misc.waitFor === 4 && Array.isArray(e.misc.boosts) && e.misc.boosts.length === 0);
}

function scoutOnlyCombat() {
    const combat = queued.filter((e) => e && (e.role === 'longbowSquad' || e.role === 'longbow' || e.role === 'siegeDuo'));
    const squad = combat.find((e) => e.role === 'longbowSquad' && e.misc && e.misc.waitFor === 4);
    return !squad && queued.some((e) => e && e.role === 'scout' && e.numberNeeded === 1);
}

function testHandoffPersists() {
    installGlobals();
    const lt = loadLt();
    const pause = loadPause();
    if (typeof pause._resetForTest === 'function') pause._resetForTest();
    logs.length = 0;
    seedOp();
    Memory._campaign = {
        user: 'Enemy',
        sector: 'E0N0',
        rooms: ['W0N4'],
        phase: 'siege',
        focus: 'W0N4',
        started: 153,
        reason: 'holdSector',
    };
    assert(lt.applies(Memory.targetRooms.W0N4, INTEL.W0N4, 'W0N4') === true,
        'seeded 1-tower roomDenial applies without owner so pause cannot delete it');
    runManage(lt, pause);
    const op = Memory.targetRooms.W0N4;
    assert(!!op && op.type === 'roomDenial',
        'op-vanished: roomDenial survives campaign siege handoff, got ' + JSON.stringify(Memory.targetRooms));
    assert(op && op.lowTower === 1, 'sweep stamps the surviving op, got ' + JSON.stringify(op));
    assert(logs.some((m) => m.indexOf('SIEGE PAUSED') !== -1) === false,
        'pause loop does not log SIEGE PAUSED for the low-tower op, got ' + JSON.stringify(logs));
    assert(logs.some((m) => m.indexOf('Canceling roomDenial') !== -1) === false,
        'pause/trim does not cancel the low-tower op, got ' + JSON.stringify(logs));
}

function testCampaignRefreshThenPause() {
    installGlobals();
    const lt = loadLt();
    const pause = loadPause();
    if (typeof pause._resetForTest === 'function') pause._resetForTest();
    const camp = loadCampaign();
    seedOp({owner: 'Enemy'});
    Memory._campaign = {
        user: 'Enemy',
        sector: 'E0N0',
        rooms: ['W0N4'],
        phase: 'hold',
        focus: 'W0N4',
        started: 153,
        reason: 'holdSector',
    };
    camp.refreshCampaign({byOwner: {Enemy: [INTEL.W0N4]}, strongholdActive: new Set()});
    assert(Memory._campaign && Memory._campaign.reason === 'holdSector' && Memory._campaign.focus === 'W0N4',
        'holdSector campaign focuses W0N4, got ' + JSON.stringify(Memory._campaign));
    assert(Memory._campaign.phase === 'siege',
        'existing roomDenial sets campaign phase to siege, got ' + Memory._campaign.phase);
    runManage(lt, pause);
    assert(Memory.targetRooms.W0N4 && Memory.targetRooms.W0N4.type === 'roomDenial',
        'roomDenial still in targetRooms after refreshCampaign + manageMilitary');
}

function testSpawnQueuesQuad() {
    installGlobals();
    const lt = loadLt();
    seedOp();
    lt.stamp(Memory.targetRooms.W0N4, INTEL.W0N4, 'W0N4');
    runSpawn(lt);
    const wave = quadQueued();
    assert(!!wave, 'stage-2 spawn queues an unboosted longbowSquad waitFor=4 under poke/unseen intel, got ' + JSON.stringify(queued));
    assert(wave && wave.numberNeeded === 4, 'numberNeeded is 4, got ' + (wave && wave.numberNeeded));
    assert(wave && wave.operation === 'roomDenial', 'operation is roomDenial');
    assert(!scoutOnlyCombat(), 'spawn does not fall back to scout-only waitFor=1');

    installGlobals();
    seedOp({cached: Game.time});
    lt.stamp(Memory.targetRooms.W0N4, INTEL.W0N4, 'W0N4');
    runSpawn(lt);
    assert(!!quadQueued(), 'cached intel still queues waitFor=4 when safeModeAvailable makes the launch plan poke, got ' + JSON.stringify(queued));
}

function testZeroTowerAndTwoTower() {
    installGlobals();
    const lt = loadLt();
    const pause = loadPause();
    if (typeof pause._resetForTest === 'function') pause._resetForTest();
    seedOp({towers: 0, owner: undefined, safeModeAvailable: 1});
    Memory._campaign = {user: 'Enemy', sector: 'E0N0', rooms: ['W0N4'], phase: 'siege', focus: 'W0N4', started: 153, reason: 'holdSector'};
    runManage(lt, pause);
    assert(Memory.targetRooms.W0N4 && Memory.targetRooms.W0N4.lowTower === 1,
        'towerless seeded roomDenial survives and is stamped');
    runSpawn(lt);
    assert(!!quadQueued(), 'towerless stage-2 still queues waitFor=4, got ' + JSON.stringify(queued));

    installGlobals();
    const lt2 = loadLt();
    const pause2 = loadPause();
    if (typeof pause2._resetForTest === 'function') pause2._resetForTest();
    seedOp({towers: 2, owner: 'Enemy'});
    Memory._campaign = {user: 'Enemy', sector: 'E0N0', rooms: ['W0N4'], phase: 'siege', focus: 'W0N4', started: 153, reason: 'holdSector'};
    runManage(lt2, pause2);
    assert(!Memory.targetRooms.W0N4,
        'a two-tower roomDenial is still pause-deleted, got ' + JSON.stringify(Memory.targetRooms));
}

function testFlagOffStillPaused() {
    installGlobals();
    delete global.SIEGE_LOWTOWER_ENABLED;
    const lt = loadLt();
    const pause = loadPause();
    if (typeof pause._resetForTest === 'function') pause._resetForTest();
    seedOp({owner: 'Enemy'});
    runManage(lt, pause);
    assert(!Memory.targetRooms.W0N4,
        'flag off: pause still deletes a roomDenial, got ' + JSON.stringify(Memory.targetRooms));
}

function testActiveSafemodeHolds() {
    installGlobals();
    const lt = loadLt();
    seedOp({owner: 'Enemy', safemode: 200, safeModeAvailable: 0});
    lt.stamp(Memory.targetRooms.W0N4, INTEL.W0N4, 'W0N4');
    runSpawn(lt);
    assert(!quadQueued(), 'active safemode holds the unboosted quad, got ' + JSON.stringify(queued));
}

testHandoffPersists();
testCampaignRefreshThenPause();
testSpawnQueuesQuad();
testZeroTowerAndTwoTower();
testFlagOffStillPaused();
testActiveSafemodeHolds();

if (failed) {
    console.error(failed + ' failed');
    process.exit(1);
}
console.log('PASS lowtower-op-vanished-harness ok');
