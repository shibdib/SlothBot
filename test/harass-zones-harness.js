/*
 * Per-owner harassment zones: partition, spawn spread, and cooldown.
 * No Screeps VM. Run: node test/harass-zones-harness.js
 */
'use strict';

const fs = require('fs');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');

let failed = 0;
function assert(cond, msg) {
    if (!cond) {
        failed++;
        console.error('FAIL ' + msg);
    }
}

function read(rel) {
    return fs.readFileSync(path.join(ROOT, rel), 'utf8');
}

const EXITS = Object.create(null);
global.Game = {time: 10000, creeps: {}, map: {describeExits: (name) => EXITS[name] || null}};
global.INTEL = {};
global.Memory = {avoidRemotes: [], avoidRooms: []};
global.FRIENDLIES = [];
global.NO_DIRECT_ATTACKS = [];
global.THREATS = [];
global.WAR_TARGETS = [];
global.roomExits = (name) => EXITS[name] || null;

function isHarassOwner(user) {
    if (!user) return false;
    if (global.FRIENDLIES.indexOf(user) !== -1) return false;
    if (global.NO_DIRECT_ATTACKS.indexOf(user) !== -1) return false;
    if (global.THREATS.indexOf(user) !== -1) return true;
    const war = global.WAR_TARGETS;
    if (war) {
        for (let i = 0; i < war.length; i++) {
            if (war[i] && war[i].user === user) return true;
        }
    }
    const camp = global.Memory && global.Memory._campaign;
    if (camp && camp.user === user) return true;
    return false;
}
global.isHarassOwner = isHarassOwner;
global.getIntelIndexes = () => global.INTEL_INDEX;

const zones = require(path.join(ROOT, 'default/operations/harassUtils.js'));

function reset() {
    global.Game.time = 10000;
    global.Game.creeps = {};
    global.INTEL = {};
    global.Memory = {_campaign: null, avoidRemotes: [], avoidRooms: []};
    global.FRIENDLIES = ['Ally'];
    global.NO_DIRECT_ATTACKS = [];
    global.THREATS = ['Bob', 'Cara'];
    global.WAR_TARGETS = [{user: 'Bob'}];
    global.INTEL_INDEX = {byOwner: {}, harassRemotes: new Set()};
    global._harassZones = null;
    global._harassCool = null;
    global._harassBusy = null;
    for (const key in EXITS) delete EXITS[key];
}

function link(a, b) {
    if (!EXITS[a]) EXITS[a] = {};
    if (!EXITS[b]) EXITS[b] = {};
    const ak = String(Object.keys(EXITS[a]).length + 1);
    const bk = String(Object.keys(EXITS[b]).length + 1);
    EXITS[a][ak] = b;
    EXITS[b][bk] = a;
}

function owned(name, user, extra) {
    const intel = Object.assign({name: name, owner: user}, extra || {});
    global.INTEL[name] = intel;
    const list = global.INTEL_INDEX.byOwner[user] || (global.INTEL_INDEX.byOwner[user] = []);
    list.push(intel);
    return intel;
}

function remote(name) {
    global.INTEL[name] = {name: name, sources: 2};
    global.INTEL_INDEX.harassRemotes.add(name);
    return global.INTEL[name];
}

function findPlan(plan, owner) {
    for (let i = 0; i < plan.length; i++) {
        if (plan[i].owner === owner) return plan[i];
    }
    return null;
}

reset();

// Flat pool stays a flat list. Zone logic does not filter it.
remote('W1N1');
remote('W3N3');
global.INTEL.W3N3.owner = 'Bob';
const flat = zones.collectThreatRemotes();
assert(flat.indexOf('W1N1') !== -1 && flat.indexOf('W3N3') !== -1,
    'collectThreatRemotes still returns the indexed pool, including a stale owned entry');
assert(zones.collectThreatRemotes(['W1N1']).indexOf('W1N1') === -1,
    'collectThreatRemotes still honors the visited list');
assert(zones.collectThreatRemotes(['W1N1']).indexOf('W3N3') !== -1,
    'a visited room does not hide the rest of the pool');

reset();

// Campaign Alice, war Bob, threat Cara. Remotes need a second exit so they are not dead ends.
owned('W1N2', 'Alice');
owned('W2N2', 'Bob');
owned('W3N2', 'Cara');
owned('W4N2', 'Ally');
remote('W1N1');
link('W1N1', 'W1N2');
link('W1N1', 'W1N0');
remote('W2N1');
link('W2N1', 'W2N2');
link('W2N1', 'W2N0');
remote('W3N1');
link('W3N1', 'W3N2');
link('W3N1', 'W3N0');
remote('W4N1');
link('W4N1', 'W4N2');
link('W4N1', 'W4N0');
remote('W5N1');
link('W5N1', 'W1N2');
link('W5N1', 'W2N2');
link('W5N1', 'W5N0');
remote('W6N1');
link('W6N1', 'W2N2');
link('W6N1', 'W3N2');
link('W6N1', 'W6N0');
remote('W7N1');
global.INTEL.W7N1.owner = 'Cara';
link('W7N1', 'W3N2');
link('W7N1', 'W7N0');
remote('W8N1');
global.INTEL.W8N1.isHighway = true;
link('W8N1', 'W3N2');
link('W8N1', 'W8N0');
remote('W9N1');
link('W9N1', 'W3N2');
const avoidRemotes = ['W9N1'];
const avoidRooms = ['W0N0'];
global.Memory.avoidRemotes = avoidRemotes;
global.Memory.avoidRooms = avoidRooms;
global.Memory._campaign = {user: 'Alice'};

const partitioned = zones.partitionHarassZones();
assert(partitioned.Alice && partitioned.Alice.indexOf('W1N1') !== -1, 'campaign owner gets their own remote');
assert(partitioned.Bob && partitioned.Bob.indexOf('W2N1') !== -1, 'war owner gets their own remote');
assert(partitioned.Cara && partitioned.Cara.indexOf('W3N1') !== -1, 'threat owner gets their own remote');
assert(!partitioned.Ally, 'a friendly neighbor does not get a zone');
assert(JSON.stringify(partitioned).indexOf('W4N1') === -1, 'a remote beside only a friendly is not a target');
assert(partitioned.Alice.indexOf('W5N1') !== -1, 'a remote on a campaign border and a war border goes to the campaign');
assert(!partitioned.Bob || partitioned.Bob.indexOf('W5N1') === -1, 'that shared remote is not also given to the war owner');
assert(partitioned.Bob.indexOf('W6N1') !== -1, 'a remote on a war border and a threat border goes to the war owner');
assert(!partitioned.Cara || partitioned.Cara.indexOf('W6N1') === -1, 'the war owner keeps the shared remote');
assert(JSON.stringify(partitioned).indexOf('W7N1') === -1, 'an owned room is not a harass target');
assert(JSON.stringify(partitioned).indexOf('W8N1') === -1, 'a highway is not a harass target');
assert(JSON.stringify(partitioned).indexOf('W9N1') === -1, 'a manual avoidRemotes entry is left out of every zone');
assert(global.Memory.avoidRemotes === avoidRemotes && avoidRemotes.length === 1 && avoidRemotes[0] === 'W9N1',
    'partition does not rewrite avoidRemotes');
assert(global.Memory.avoidRooms === avoidRooms && avoidRooms.length === 1 && avoidRooms[0] === 'W0N0',
    'partition does not rewrite avoidRooms');

// Two equal threats. The shared remote goes to the owner who does not already have one.
reset();
global.THREATS = ['Bob', 'Cara'];
global.WAR_TARGETS = [];
owned('W2N2', 'Bob');
owned('W3N2', 'Cara');
remote('W2N1');
link('W2N1', 'W2N2');
link('W2N1', 'W2N0');
remote('W6N1');
link('W6N1', 'W2N2');
link('W6N1', 'W3N2');
link('W6N1', 'W6N0');
let tied = zones.partitionHarassZones();
assert(tied.Bob.indexOf('W2N1') !== -1, 'Bob keeps the remote that only he borders');
assert(tied.Cara.indexOf('W6N1') !== -1, 'the shared remote goes to the owner with fewer remotes');
assert(tied.Bob.indexOf('W6N1') === -1, 'Bob does not also receive the shared remote');

// Same coverage and rank: the name decides, so the pick does not flicker.
reset();
global.THREATS = ['Bob', 'Cara'];
global.WAR_TARGETS = [];
owned('W2N2', 'Bob');
owned('W3N2', 'Cara');
remote('W6N1');
link('W6N1', 'W2N2');
link('W6N1', 'W3N2');
link('W6N1', 'W6N0');
tied = zones.partitionHarassZones();
assert(tied.Bob && tied.Bob.indexOf('W6N1') !== -1 && !tied.Cara,
    'an even split is given to the earlier owner name');

// byOwner supplies the owner when the neighbor intel object has no owner field.
reset();
global.THREATS = ['Alice'];
global.WAR_TARGETS = [];
global.INTEL.W1N2 = {name: 'W1N2'};
global.INTEL_INDEX.byOwner.Alice = [{name: 'W1N2', owner: 'Alice'}];
remote('W1N1');
link('W1N1', 'W1N2');
link('W1N1', 'W1N0');
const fromIndex = zones.partitionHarassZones();
assert(fromIndex.Alice && fromIndex.Alice.indexOf('W1N1') !== -1,
    'byOwner still links a remote when the neighbor intel has no owner field');

// Safe mode on the owned room drops the border. A dead-end remote is dropped.
reset();
global.THREATS = ['Alice'];
global.WAR_TARGETS = [];
owned('W1N2', 'Alice', {safemode: global.Game.time + 100});
remote('W1N1');
link('W1N1', 'W1N2');
link('W1N1', 'W1N0');
remote('W2N1');
link('W2N1', 'W1N2');
const safe = zones.partitionHarassZones();
assert(!safe.Alice, 'a safemoded neighbor is not a harass border');
assert(JSON.stringify(safe).indexOf('W2N1') === -1, 'a one-exit remote is not a target');

// No index: the INTEL scan still builds a zone.
reset();
global.THREATS = ['Alice'];
global.WAR_TARGETS = [];
global.getIntelIndexes = () => null;
global.INTEL.W1N2 = {name: 'W1N2', owner: 'Alice'};
global.INTEL.W1N1 = {name: 'W1N1', sources: 2};
link('W1N1', 'W1N2');
link('W1N1', 'W1N0');
const scanned = zones.partitionHarassZones();
assert(scanned.Alice && scanned.Alice.indexOf('W1N1') !== -1,
    'zones still build from INTEL when the index is missing');
global.getIntelIndexes = () => global.INTEL_INDEX;

function legacyBudget(combatReady, threatCount, warCount, campaignOn, pool, ratio, hardCap) {
    return Math.min(
        Math.max(1, Math.ceil(combatReady * ratio)),
        Math.max(threatCount, warCount, campaignOn ? 1 : 0),
        pool,
        hardCap
    );
}
assert(zones.harassmentBudget(40, 8, 2, true, 20, 0.15, 3) === legacyBudget(40, 8, 2, true, 20, 0.15, 3),
    'the harass budget matches the old cap, ratio, and threat count');
assert(zones.harassmentBudget(40, 8, 2, true, 20, 0.15, 3) === 3, 'HARASSMENT_MAX still caps the squad');
assert(zones.harassmentBudget(10, 5, 0, false, 10, 0.15, 3) === 2, 'the budget ratio still scales combat-ready rooms');
assert(zones.harassmentBudget(0, 2, 0, false, 4, 0.15, 3) === 1, 'one harasser still spawns when combat-ready is zero');
assert(zones.harassmentBudget(100, 0, 0, false, 5, 0.15, 3) === 0, 'no threat, war, or campaign means no budget');
assert(zones.harassmentBudget(10, 3, 0, false, 0, 0.15, 3) === 0, 'an empty remote pool means no budget');

reset();
global.Memory._campaign = {user: 'Alice'};
const spreadZones = {Alice: ['W1N1', 'W1N3'], Bob: ['W2N1'], Cara: ['W3N1']};
let plan = zones.planHarassAssignments(spreadZones, 3, {}, 0);
assert(findPlan(plan, 'Alice').count === 1, 'the first body goes to the campaign when coverage is tied');
assert(findPlan(plan, 'Bob').count === 1, 'the war owner gets a body before a second campaign body');
assert(findPlan(plan, 'Cara').count === 1, 'the threat owner gets a body before anyone is doubled up');

plan = zones.planHarassAssignments(spreadZones, 3, {Alice: 1, Bob: 1}, 2);
assert(findPlan(plan, 'Alice').count === 1, 'a covered campaign is not stacked while another owner has nobody');
assert(findPlan(plan, 'Bob').count === 1, 'the war owner keeps the body they already have');
assert(findPlan(plan, 'Cara').count === 1, 'the open slot goes to the owner who is not covered yet');

plan = zones.planHarassAssignments(spreadZones, 4, {Alice: 1, Bob: 1, Cara: 1}, 3);
assert(findPlan(plan, 'Alice').count === 2, 'once every owner has a body, the extra stacks the campaign');
assert(findPlan(plan, 'Bob').count === 1 && findPlan(plan, 'Cara').count === 1,
    'covered owners stay at one while the campaign takes the extra');

plan = zones.planHarassAssignments(spreadZones, 2, {Alice: 1}, 1);
assert(findPlan(plan, 'Alice').count === 1, 'a covered campaign keeps a replacement slot');
assert(findPlan(plan, 'Bob').count === 1, 'the open slot goes to the uncovered war owner');
assert(!findPlan(plan, 'Cara'), 'a third owner waits when the budget is already spoken for');

plan = zones.planHarassAssignments({Alice: ['W1N1']}, 3, {}, 0);
assert(findPlan(plan, 'Alice').count === 1, 'an owner is not given more creeps than remotes');

plan = zones.planHarassAssignments(spreadZones, 1, {}, 1);
assert(plan.length === 0, 'an unassigned harasser already fills the budget');

plan = zones.planHarassAssignments(spreadZones, 3, {Dave: 3}, 3);
assert(plan.length === 0, 'live harassers at the cap block another spawn');

const tallied = zones.tallyLiveHarassers([
    {memory: {operation: 'harass', harassOwner: 'Alice'}},
    {memory: {operation: 'harass', other: {harassOwner: 'Bob'}}},
    {memory: {operation: 'harass'}},
    {memory: {operation: 'harass', harassOwner: 'Dave'}},
    {memory: {operation: 'guard', harassOwner: 'Alice'}},
]);
assert(tallied.total === 4, 'only harass creeps count toward the cap');
assert(tallied.counts.Alice === 1 && tallied.counts.Bob === 1, 'top-level and other.harassOwner both count');
assert(tallied.unassigned === 2, 'a creep with no owner, or a dropped owner, does not hold a zone slot');
assert(!tallied.counts.Dave, 'Dave is not a threat, so that creep is unassigned');

// Cooldown is per owner. The other zone still works, and the manual lists stay put.
reset();
global.Memory._campaign = {user: 'Alice'};
global.Memory.avoidRemotes = avoidRemotes;
global.Memory.avoidRooms = avoidRooms;
owned('W1N2', 'Alice');
owned('W2N2', 'Bob');
remote('W1N1');
link('W1N1', 'W1N2');
link('W1N1', 'W1N0');
remote('W2N1');
link('W2N1', 'W2N2');
link('W2N1', 'W2N0');
zones.noteHarassDrivenOut('Alice', 'W1N1', global.Game.time);
assert(zones.harassRoomCooled('Alice', 'W1N1', global.Game.time + 1), 'the driven-out room cools for that owner');
assert(!zones.harassRoomCooled('Bob', 'W1N1', global.Game.time + 1), 'the same room is not cooled for another owner');
assert(avoidRemotes.length === 1 && avoidRemotes[0] === 'W9N1', 'a cooldown does not append avoidRemotes');
assert(avoidRooms.length === 1 && avoidRooms[0] === 'W0N0', 'a cooldown does not append avoidRooms');
assert(zones.eligibleRemotes('Alice', [], global.Game.time + 1).indexOf('W1N1') === -1,
    'Alice does not immediately re-pick the room that drove her out');
assert(zones.eligibleRemotes('Bob', [], global.Game.time + 1).indexOf('W2N1') !== -1,
    'Bob still works his own remote while Alice is cooled');

const cooled = {other: {visited: []}, harassOwner: 'Alice', targetRoom: 'W1N1'};
assert(zones.selectHarassRemote(cooled, global.Game.time + 1, 'a') === 'W2N1',
    'an owner with no open remote falls back to another zone');
assert(cooled.harassOwner === 'Bob' && cooled.other.harassOwner === 'Bob',
    'the fallback owner is stored on the creep');
assert(cooled.assignment === zones.harassAssignment('Bob'), 'the fallback updates the spawn assignment');

const stuck = {other: {}, harassOwner: 'Alice', targetRoom: 'W1N1'};
global.INTEL_INDEX.harassRemotes.delete('W2N1');
global._harassZones = null;
assert(zones.selectHarassRemote(stuck, global.Game.time + 1, 'a') === null,
    'the only cooled remote is not picked again');
assert(!stuck.targetRoom, 'a cooled target is cleared so the creep does not walk back in');
assert(stuck.harassOwner === 'Alice', 'the creep keeps its owner while that owner is still a threat');
assert(!zones.harassRoomCooled('Alice', 'W1N1', global.Game.time + zones.HARASS_COOLDOWN_TICKS),
    'the cooldown expires');

// Dropped owner, and a legacy creep that only has other.harassOwner.
global._harassZones = null;
global.INTEL_INDEX.harassRemotes.add('W2N1');
const legacy = {other: {harassOwner: 'Bob'}};
assert(zones.selectHarassRemote(legacy, global.Game.time + zones.HARASS_COOLDOWN_TICKS, 'leg') === 'W2N1',
    'a creep spawned with other.harassOwner stays on that zone');
assert(legacy.harassOwner === 'Bob', 'the zone is copied to harassOwner');

const dropped = {other: {}, harassOwner: 'Dave', targetRoom: 'W1N1'};
assert(zones.selectHarassRemote(dropped, global.Game.time + zones.HARASS_COOLDOWN_TICKS, 'd') === 'W1N1',
    'an owner who left the threat list gives the creep to a live zone');
assert(dropped.harassOwner === 'Alice', 'the campaign zone takes the orphaned creep');

const gone = {other: {}, harassOwner: 'Dave'};
global.THREATS = [];
global.WAR_TARGETS = [];
global.Memory._campaign = null;
global._harassZones = null;
assert(zones.selectHarassRemote(gone, global.Game.time, 'g') === null, 'no live zone means no target');
assert(!gone.harassOwner && !gone.assignment, 'a dropped owner is cleared when nothing replaces them');

// Two creeps on one owner take different rooms.
reset();
global.THREATS = ['Alice'];
global.WAR_TARGETS = [];
owned('W1N2', 'Alice');
remote('W1N1');
link('W1N1', 'W1N2');
link('W1N1', 'W1N0');
remote('W1N3');
link('W1N3', 'W1N2');
link('W1N3', 'W1N4');
global.Game.creeps.a = {name: 'a', memory: {operation: 'harass', harassOwner: 'Alice', targetRoom: 'W1N1'}};
const second = {other: {}, harassOwner: 'Alice'};
assert(zones.selectHarassRemote(second, global.Game.time, 'b') === 'W1N3',
    'a second attacker on the same owner takes the room the first is not in');

// Visited rooms are skipped until the list wraps, and an owned target is refused.
const walker = {other: {visited: ['W1N3']}, harassOwner: 'Alice', targetRoom: 'W1N3'};
global.Game.creeps = {};
global._harassBusy = null;
assert(zones.selectHarassRemote(walker, global.Game.time, 'b') === 'W1N1',
    'a visited remote is not the next pick');
assert(walker.other.visited.indexOf('W1N3') !== -1, 'the previous target stays visited');
global.INTEL.W1N1.owner = 'Alice';
global._harassZones = null;
assert(zones.remoteEligible('Alice', 'W1N1') === false, 'a room that gains an owner is no longer eligible');
assert(zones.eligibleRemotes('Alice', [], global.Game.time).indexOf('W1N1') === -1,
    'eligible remotes drop a room once it is owned');

// Over-budget live harassers shed desired seats so the plan fits the cap.
reset();
global.THREATS = ['Alice', 'Bob', 'Cara'];
global.WAR_TARGETS = [];
const crowded = {
    Alice: ['W1N1', 'W1N3', 'W1N5', 'W1N7', 'W1N9'],
    Bob: ['W2N1', 'W2N3', 'W2N5', 'W2N7', 'W2N9'],
    Cara: ['W3N1', 'W3N3', 'W3N5', 'W3N7', 'W3N9'],
};
const sumCounts = (p) => p.reduce((s, e) => s + e.count, 0);

const over = zones.planHarassAssignments(crowded, 3, {Alice: 5, Bob: 4, Cara: 2}, 11);
assert(sumCounts(over) === 3, 'live harassers above the cap are shed so the plan sums to the budget');
const liveOver = {Alice: 5, Bob: 4, Cara: 2};
for (let i = 0; i < over.length; i++) {
    assert(over[i].count <= liveOver[over[i].owner],
        'no owner is planned above its live count when over budget (' + over[i].owner + ')');
}

const filled = zones.planHarassAssignments(crowded, 3, {Alice: 1}, 1);
assert(sumCounts(filled) === 3, 'spare slots still fill to the budget when under cap');

const harassSrc = read('default/operations/operation.harass.js');
const spawnSrc = read('default/modules/spawning/spawnGlobal.js');
const buildSrc = read('default/modules/spawning/spawnBuild.js');
const idleSrc = read('default/modules/spawning/spawnIdleMilitary.js');
const rules = read('.aiassistant/rules/SCREEPS_BOT.md');
assert(harassSrc.indexOf('selectHarassRemote') !== -1, 'harass uses the zone picker');
assert(harassSrc.indexOf('noteHarassDrivenOut') !== -1, 'a defender response cools the room');
assert(harassSrc.indexOf('remoteEligible') !== -1, 'travel refuses a room that is no longer a remote');
assert(harassSrc.indexOf('_.sample') === -1, 'the flat random pool is no longer the picker');
assert(spawnSrc.indexOf('harassOwner: slot.owner') !== -1, 'spawn queues the owner on the creep');
assert(spawnSrc.indexOf('planHarassAssignments') !== -1, 'spawn spreads the budget across zones');
assert(spawnSrc.indexOf('HARASSMENT_BUDGET_RATIO') !== -1 && spawnSrc.indexOf('HARASSMENT_MAX') !== -1,
    'spawn still reads the budget ratio and the hard cap');
assert(buildSrc.indexOf('harassOwner: other && other.harassOwner') !== -1,
    'spawn memory copies harassOwner onto the new creep');
assert(idleSrc.indexOf('mem.harassOwner = queued.other.harassOwner') !== -1,
    'a reused military body takes the queued zone');
assert(rules.indexOf('harass-zones-harness') !== -1, 'the changelog names this test');
assert(rules.indexOf('harassOwner') !== -1, 'the changelog records the zone field');

if (failed) {
    console.error(failed + ' failed');
    process.exit(1);
}
console.log('harass-zones-harness ok');
