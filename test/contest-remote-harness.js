/*
 * Contested-remote longbow squads must not recycle at home and re-queue.
 * No Screeps VM. Run: node test/contest-remote-harness.js
 */
'use strict';

const fs = require('fs');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');
const spawnState = require(path.join(ROOT, 'default/modules/spawning/spawnState.js'));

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

function extractMethod(src, name) {
    const re = new RegExp(name + '\\([^)]*\\) \\{');
    const m = re.exec(src);
    if (!m) throw new Error('missing ' + name);
    let depth = 0;
    let quote = '';
    for (let i = m.index; i < src.length; i++) {
        const ch = src[i];
        if (quote) {
            if (ch === '\\') { i++; continue; }
            if (ch === quote) quote = '';
            continue;
        }
        if (ch === '"' || ch === "'" || ch === '`') { quote = ch; continue; }
        if (ch === '{') depth++;
        else if (ch === '}') {
            depth--;
            if (depth === 0) return src.slice(m.index, i + 1);
        }
    }
    throw new Error('unclosed ' + name);
}

function between(src, start, end) {
    const a = src.indexOf(start);
    const b = src.indexOf(end, a + start.length);
    if (a < 0 || b < 0) throw new Error('missing ' + start);
    return src.slice(a, b);
}

const roleSrc = read('default/roles/role.longbowSquad.js');
const remoteSrc = read('default/modules/spawning/spawnRemote.js');
const buildSrc = read('default/modules/spawning/spawnBuild.js');

global.Game = {time: 10000};
global.CREEP_LIFE_TIME = 1500;
global.INTEL = {};
global.Memory = {rooms: {E36S13: {}, E39S16: {}}, targetRooms: {}, auxiliaryTargets: {}};

const role = new Function('spawnState', 'Memory', `
    return {
        ${extractMethod(roleSrc, 'destOpLive')},
        ${extractMethod(roleSrc, 'destSiegeLive')},
        ${extractMethod(roleSrc, 'cancelledDestAtHome')},
        ${extractMethod(roleSrc, 'noteContestRecycle')}
    };
`)(spawnState, global.Memory);

function creep(over) {
    const memory = Object.assign({
        role: 'longbowSquad',
        operation: 'contestRemote',
        destination: 'E37S13',
        colony: 'E36S13',
        misc: {waitFor: 2, formColony: 'E36S13'},
    }, over && over.memory);
    return {
        room: {name: (over && over.room) || 'E36S13'},
        memory: memory,
        recycleCreep() { this.recycled = true; },
    };
}

function reset() {
    global.Game.time = 10000;
    global.CREEP_LIFE_TIME = 1500;
    global.INTEL = {};
    global.Memory.rooms = {E36S13: {}, E39S16: {}};
    global.Memory.targetRooms = {};
    global.Memory.auxiliaryTargets = {};
    for (const key in spawnState.contestedRemotes) delete spawnState.contestedRemotes[key];
}

reset();

assert(spawnState.CONTEST_REQUEUE_TICKS === 1500, 'the re-queue cooldown is 1500 ticks');

spawnState.contestedRemotes.E36S13 = 'E37S13';
assert(spawnState.contestDestLive('E36S13', 'E37S13') === true,
    'the colony contested-remote entry keeps the dest live');
delete spawnState.contestedRemotes.E36S13;
global.INTEL.E37S13 = {armedHostile: global.Game.time - 1499};
assert(spawnState.contestDestLive('E36S13', 'E37S13') === true,
    'armed hostiles inside a creep lifetime keep the dest live');
global.INTEL.E37S13.armedHostile = global.Game.time - 1500;
assert(spawnState.contestDestLive('E36S13', 'E37S13') === false,
    'an armed-hostile stamp exactly one lifetime old is not live');
global.INTEL.E37S13.armedHostile = undefined;
assert(spawnState.contestDestLive('E36S13', 'E37S13') === false,
    'a cold remote with no colony entry is not live');
assert(spawnState.contestDestLive('E36S13', '') === false, 'an empty dest is not live');

const homeSquad = creep();
spawnState.contestedRemotes.E36S13 = 'E37S13';
assert(role.cancelledDestAtHome(homeSquad) === false,
    'a contest squad at home does not recycle while the colony still claims the remote');

delete spawnState.contestedRemotes.E36S13;
global.INTEL.E37S13 = {armedHostile: global.Game.time - 10};
assert(role.cancelledDestAtHome(homeSquad) === false,
    'a contest squad at home does not recycle while armed hostiles are fresh');

global.INTEL.E37S13.armedHostile = global.Game.time - 2000;
assert(role.cancelledDestAtHome(homeSquad) === true,
    'a contest squad at home recycles once the remote is no longer contested');

const legacy = creep({memory: {operation: undefined}});
spawnState.contestedRemotes.E36S13 = 'E37S13';
assert(role.cancelledDestAtHome(legacy) === false,
    'a squad queued before the operation tag still stays while the remote is contested');

const away = creep({room: 'E37S13'});
delete spawnState.contestedRemotes.E36S13;
global.INTEL.E37S13.armedHostile = undefined;
assert(role.cancelledDestAtHome(away) === false,
    'a squad that already left home is not the at-home recycle');

for (const op of ['borderPatrol', 'guard', 'harass', 'rebuild']) {
    assert(role.cancelledDestAtHome(creep({memory: {operation: op}})) === false,
        op + ' is still exempt from the at-home recycle');
}

global.Memory.targetRooms = {};
const deadSiege = creep({memory: {operation: 'roomDenial'}});
spawnState.contestedRemotes.E36S13 = 'E37S13';
global.INTEL.E37S13 = {armedHostile: global.Game.time};
assert(role.cancelledDestAtHome(deadSiege) === true,
    'a dead room-denial still recycles at home when the siege op is gone');
global.Memory.targetRooms.E37S13 = {type: 'roomDenial'};
assert(role.cancelledDestAtHome(deadSiege) === false,
    'a live room-denial does not recycle');
global.Memory.targetRooms.E37S13 = {type: 'stronghold'};
assert(role.cancelledDestAtHome(creep({memory: {operation: 'stronghold'}})) === false,
    'a live stronghold does not recycle');
global.Memory.targetRooms = {};
assert(role.cancelledDestAtHome(creep({memory: {operation: 'stronghold'}})) === true,
    'a dead stronghold still recycles even if the room is a contested remote');

const goneSrc = extractMethod(roleSrc, 'hasFullSquad');
const goneAt = goneSrc.indexOf('const destGone');
const goneEnd = goneSrc.indexOf(';', goneAt);
const destGone = new Function('dest', 'siegeOp', 'home', 'spawnState', `
    ${goneSrc.slice(goneAt, goneEnd + 1)}
    return destGone;
`);
function gone(dest, siegeOp, home) {
    return destGone.call(role, dest, siegeOp, home, spawnState);
}
assert(gone('E37S13', false, 'E36S13') === false,
    'destGone is false while the contested remote is live');
delete spawnState.contestedRemotes.E36S13;
global.INTEL.E37S13 = {armedHostile: global.Game.time - 5000};
assert(gone('E37S13', false, 'E36S13') === true,
    'destGone is true once the contest and the op are both gone');
spawnState.contestedRemotes.E36S13 = 'E37S13';
assert(gone('E37S13', true, 'E36S13') === true,
    'a siege destGone check ignores the contested-remote latch');
global.Memory.targetRooms.E37S13 = {type: 'roomDenial'};
assert(gone('E37S13', true, 'E36S13') === false,
    'a live room-denial is not destGone');

const intel = {};
global.INTEL.E38S15 = intel;
assert(spawnState.noteContestBody('E39S16', 'longbowSquad', 'contestRemote', 'E38S15') === true, 'a contest squad spawn counts');
assert(intel.contestingCount === 1, 'the first spawn sets contestingCount to 1');
spawnState.noteContestBody('E39S16', 'longbowSquad', 'contestRemote', 'E38S15');
assert(intel.contestingCount === 2, 'each later spawn increments contestingCount');
spawnState.contestedRemotes.E39S16 = 'E38S15';
spawnState.noteContestBody('E39S16', 'longbow', undefined, 'E38S15');
assert(intel.contestingCount === 3, 'the solo contest longbow counts on spawn');
spawnState.noteContestBody('E39S16', 'longbow', 'borderPatrol', 'E38S15');
spawnState.noteContestBody('E39S16', 'longbowSquad', 'roomDenial', 'E38S15');
spawnState.noteContestBody('E39S16', 'longbow', undefined, 'E38S16');
assert(intel.contestingCount === 3, 'border patrol, siege, and a different remote do not count');
assert(spawnState.noteContestBody('E39S16', 'longbowSquad', 'contestRemote', 'E0S0') === false,
    'a spawn with no intel does not throw');

global.Game.time = 20000;
spawnState.noteContestRecycle('E36S13', 'E37S13');
assert(global.Memory.rooms.E36S13._crc.E37S13 === 21500, 'a recycle blocks that remote for 1500 ticks');
assert(spawnState.contestRequeueBlocked('E36S13', 'E37S13') === true, 'the colony cannot re-queue during the cooldown');
assert(spawnState.contestRequeueBlocked('E39S16', 'E37S13') === false, 'another colony is not blocked');
assert(spawnState.contestRequeueBlocked('E36S13', 'E38S15') === false, 'another remote is not blocked');
global.Game.time = 21000;
spawnState.noteContestRecycle('E36S13', 'E37S13');
assert(global.Memory.rooms.E36S13._crc.E37S13 === 22500, 'a second recycle restarts the 1500 ticks');
global.Memory.rooms.E36S13._crc.E38S15 = 1;
global.Game.time = 22500;
assert(spawnState.contestRequeueBlocked('E36S13', 'E37S13') === false, 'the cooldown is open on the until tick');
assert(!global.Memory.rooms.E36S13._crc, 'expired entries are deleted');
spawnState.noteContestRecycle('E99S99', 'E37S13');
assert(true, 'a missing room memory does not throw');

const contestCreep = creep();
role.noteContestRecycle(contestCreep);
assert(global.Memory.rooms.E36S13._crc.E37S13 === global.Game.time + 1500,
    'the role records the cooldown for a contestRemote recycle');
const before = global.Memory.rooms.E36S13._crc.E37S13;
role.noteContestRecycle(creep({memory: {operation: 'roomDenial'}}));
role.noteContestRecycle(creep({memory: {operation: 'stronghold'}}));
assert(global.Memory.rooms.E36S13._crc.E37S13 === before, 'a siege recycle does not write the contest cooldown');

const handled = between(remoteSrc, 'function handleContestedRoom', 'function handleBlockedRoom');
assert(handled.indexOf("operation: 'contestRemote'") !== -1, 'the contested squad queue is tagged contestRemote');
assert(handled.indexOf('contestingCount++') === -1 && handled.indexOf('contestingCount = 1') === -1,
    'handleContestedRoom does not increment contestingCount when it queues');
assert(handled.indexOf('contestRequeueBlocked') !== -1, 'the queue respects the re-queue cooldown');
assert(handled.indexOf('noteContestRecycle') !== -1, 'the casualty abort starts the cooldown');
assert(handled.indexOf('handleReservation') !== -1, 'reservation still runs from the contested room');
const longbowQueue = handled.slice(handled.indexOf("role: 'longbow',"));
assert(longbowQueue.indexOf('contestRemote') === -1, 'the solo longbow keeps destination management');

const spawned = between(buildSrc, 'function spawnQueuedCreep', 'function processBuildQueue');
const reuseAt = spawned.indexOf('idleMilitary.claim');
const spawnAt = spawned.indexOf('spawnCreep');
const noteAt = spawned.indexOf('noteContestBody');
assert(reuseAt !== -1 && spawnAt !== -1 && noteAt > spawnAt && reuseAt < spawnAt,
    'contestingCount moves on spawnCreep success, not on an idle reuse');
assert(spawned.indexOf('noteContestBody', noteAt + 1) === -1, 'a spawn counts once');

assert(extractMethod(roleSrc, 'cancelledDestAtHome').indexOf('spawnState.contestDestLive(home, dest)') !== -1,
    'cancelledDestAtHome treats a contested dest as live');
assert(goneSrc.indexOf('spawnState.contestDestLive(home, dest)') !== -1,
    'the destGone check treats a contested dest as live');
assert(extractMethod(roleSrc, 'cancelledDestAtHome').indexOf('this.destSiegeLive(dest)') !== -1,
    'siege still uses destSiegeLive');
assert(extractMethod(roleSrc, 'recycleLone').indexOf('this.noteContestRecycle(creep)') !== -1,
    'the at-home recycle records the cooldown');
assert(extractMethod(roleSrc, 'recycleWave').indexOf('this.noteContestRecycle(creep)') !== -1,
    'a forming abort records the cooldown');
const rules = read('.aiassistant/rules/SCREEPS_BOT.md');
assert(rules.indexOf('room.memory._crc') !== -1, 'the cooldown key is documented');
assert(rules.indexOf('contest-remote-harness') !== -1, 'the changelog names this test');

if (failed) {
    console.error(failed + ' failed');
    process.exit(1);
}
console.log('contest-remote-harness ok');
