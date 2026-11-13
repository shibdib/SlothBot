/*
 * Remote pressure: mode pick, exit camp, cheap bodies, cooldown, stats.
 * No Screeps VM. Run: node test/remote-pressure-harness.js
 */
'use strict';

const path = require('path');

let failed = 0;
function assert(cond, msg) {
    if (!cond) {
        failed++;
        console.error('FAIL ' + msg);
    }
}

const EXITS = Object.create(null);
const TERRAIN = Object.create(null);

global.Game = {
    time: 10000,
    creeps: {},
    rooms: {},
    map: {
        describeExits: (name) => EXITS[name] || null,
        getRoomTerrain: (name) => {
            const rows = TERRAIN[name];
            return {
                get: (x, y) => (rows && rows[y + ',' + x]) || 0,
            };
        },
    },
};
global.INTEL = {};
global.Memory = {};
global.FRIENDLIES = [];
global.MY_USERNAME = 'Sloth';
global.MY_ROOMS = [];
global.roomExits = (name) => EXITS[name] || null;

const press = require(path.join(__dirname, '..', 'default/operations/remotePressure.js'));

function reset() {
    global.Game.time = 10000;
    global.Game.creeps = {};
    global.Game.rooms = {};
    global.INTEL = {};
    global.Memory = {targetRooms: {}};
    global.FRIENDLIES = ['Ally'];
    global.MY_USERNAME = 'Sloth';
    global.MY_ROOMS = ['E39S16'];
    press.resetCaches();
    for (const key in EXITS) delete EXITS[key];
    for (const key in TERRAIN) delete TERRAIN[key];
}

function link(a, b) {
    if (!EXITS[a]) EXITS[a] = {};
    if (!EXITS[b]) EXITS[b] = {};
    const ak = String(Object.keys(EXITS[a]).length + 1);
    const bk = String(Object.keys(EXITS[b]).length + 1);
    EXITS[a][ak] = b;
    EXITS[b][bk] = a;
}

function wall(room, x, y) {
    if (!TERRAIN[room]) TERRAIN[room] = {};
    TERRAIN[room][y + ',' + x] = 1;
}

reset();

// Bodies stay cheap.
assert(press.pressWork(12000) === 6, 'decon caps at 6 WORK');
assert(press.pressWork(300) === 2, 'decon scales to energy');
assert(press.pressWork(100) === 1, 'decon keeps one WORK');
assert(press.pressClaim(8000) === 4, 'claim caps at 4');
assert(press.pressClaim(700) === 1, 'one CLAIM at 700');
assert(press.pressClaim(400) === 0, 'claim refuses a body it cannot pay');
const fat = press.pressRanged(5000);
assert(fat.rangedAttack === 2 && fat.heal === 1, 'raid body is 2 ranged and 1 heal');
const thin = press.pressRanged(400);
assert(thin.rangedAttack === 1 && !thin.heal, 'raid drops heal before it drops the shot');

// Reservation beats structures while it still has time left.
const claim = press.selectMode({
    now: 10000,
    enemy: 'Vaz',
    intel: {
        reservation: 'Vaz',
        reservationExpires: 15000,
        sources: 2,
        _ps: {c: 3, rd: 2, l: 0, x: 0},
    },
    hostilePower: 0,
});
assert(claim.mode === 'k' && claim.score >= 100, 'long reservation selects claim');

// A dying reservation leaves the containers.
const decon = press.selectMode({
    now: 10000,
    enemy: 'Vaz',
    intel: {
        reservation: 'Vaz',
        reservationExpires: 10040,
        sources: 2,
        _ps: {c: 2, rd: 1},
    },
    hostilePower: 0,
});
assert(decon.mode === 'd', 'short reservation with containers selects decon');

const boxes = press.selectMode({
    now: 10000,
    enemy: 'Vaz',
    intel: {sources: 2, _ps: {c: 1, rd: 4, l: 1, x: 2}},
    hostilePower: 0,
});
assert(boxes.mode === 'd', 'containers, roads, links, and extensions select decon');

const raid = press.selectMode({
    now: 10000,
    enemy: 'Vaz',
    intel: {sources: 2, _ps: {hl: 2, hv: 1}},
    hostilePower: 0,
});
assert(raid.mode === 'r' && raid.score >= 70, 'haulers select a raid over a bare source');

const choke = press.selectMode({
    now: 10000,
    enemy: 'Vaz',
    intel: {sources: 2},
    camp: {narrow: true, walk: 2, exits: 1, duo: true},
    hostilePower: 0,
});
assert(choke.mode === 'c' && choke.count === 2, 'a two-tile exit camps a duo');

const wide = press.selectMode({
    now: 10000,
    enemy: 'Vaz',
    intel: {sources: 2},
    camp: {narrow: true, walk: 12, exits: 1, duo: false},
    hostilePower: 0,
});
assert(wide.mode === 'c' && wide.count === 1, 'the only exit still camps one longbow');

const probe = press.selectMode({
    now: 10000,
    enemy: 'Vaz',
    intel: {sources: 2},
    hostilePower: 0,
});
assert(probe.mode === 'r' && probe.score === 20, 'a source with no other intel is a raid probe');

// A real defender beats every cheap body.
const held = press.selectMode({
    now: 10000,
    enemy: 'Vaz',
    intel: {sources: 2, _ps: {c: 2, hl: 1}},
    hostilePower: 90,
});
assert(held.mode === null && held.cd === 10000 + press.COOLDOWN, 'stronger defender sets the cooldown');

// Soft contact blocks dismantle and claim, and the raid still goes.
const soft = press.selectMode({
    now: 10000,
    enemy: 'Vaz',
    intel: {sources: 2, reservation: 'Vaz', reservationExpires: 20000, _ps: {c: 2, hl: 1}},
    hostilePower: 20,
});
assert(soft.mode === 'r', 'a light defender skips decon and claim');

const cooling = press.selectMode({
    now: 10000,
    enemy: 'Vaz',
    intel: {sources: 2, _ps: {hl: 3}},
    cd: 12000,
    hostilePower: 0,
});
assert(cooling.mode === null && cooling.cd === 12000, 'an open cooldown blocks the remote');

const blind = press.selectMode({
    now: 10000,
    enemy: 'Vaz',
    intel: {sources: 2, armedHostile: 9950},
    hostilePower: null,
});
assert(blind.mode === null && blind.cd === 9950 + 150, 'a fresh armed sighting holds without vision');

const seenClear = press.selectMode({
    now: 10000,
    enemy: 'Vaz',
    intel: {sources: 2, armedHostile: 9950, _ps: {hl: 1}},
    hostilePower: 0,
});
assert(seenClear.mode === 'r', 'vision of an empty room ignores a stale armed flag');

// Exit tile is the middle of the opening, one step inland.
for (let x = 0; x < 50; x++) wall('E38S12', x, 0);
for (let x = 0; x < 50; x++) wall('E38S12', x, 1);
TERRAIN['E38S12']['0,20'] = 0;
TERRAIN['E38S12']['0,21'] = 0;
TERRAIN['E38S12']['1,20'] = 0;
TERRAIN['E38S12']['1,21'] = 0;
const spot = press.computeCamp('E38S12', 'E38S11', {1: 'E38S11', 3: 'E39S12'}, (x, y) => TERRAIN['E38S12'][y + ',' + x] || 0, 10000);
assert(spot && spot.walk === 2 && spot.duo && spot.narrow, 'two open exit tiles are a duo choke');
assert(spot.tiles[0].x === 20 && spot.tiles[0].y === 1, 'camp stands one tile inland');
assert(spot.tiles[1].x === 21 && spot.tiles[1].y === 1, 'the second camp tile is the other gap');

// Second call with the same edge is cached by the planner heap via computeCamp purity.
const again = press.computeCamp('E38S12', 'E38S11', {1: 'E38S11'}, (x, y) => TERRAIN['E38S12'][y + ',' + x] || 0, 11000);
assert(again.walk === 2 && again.t === 11000, 'camp math does not depend on the heap');

assert(press.isOurMine({reservation: 'Sloth', sources: 2}, 'Vaz', 10000), 'our reservation is not a target');
assert(press.isOurMine({remoteRoom: ['E39S16'], sources: 2}, 'Vaz', 10000), 'our unreserved mine is not a target');
assert(!press.isOurMine({reservation: 'Vaz', reservationExpires: 20000, remoteRoom: ['E39S16']}, 'Vaz', 10000),
    'an enemy reservation is still a target when we also list the room');

// Planner: Vaz in E38S13, reserved neighbor and a container neighbor.
reset();
EXITS['E38S13'] = {1: 'E38S12', 3: 'E39S13', 7: 'E37S13'};
global.INTEL['E38S13'] = {owner: 'Vaz', level: 7};
global.INTEL['E38S12'] = {sources: 2, reservation: 'Vaz', reservationExpires: 18000};
global.INTEL['E39S13'] = {sources: 2, _ps: {c: 2, rd: 1, t: 10000}};
global.INTEL['E37S13'] = {sources: 2};
global.Memory.targetRooms['E38S13'] = {type: 'remoteDenial'};
const planned = press.plan('E38S13', 10000);
assert(planned.jobs.length === 2, 'two remotes are queued');
assert(planned.jobs[0].remote === 'E38S12' && planned.jobs[0].mode === 'k', 'the reservation is the first job');
assert(planned.jobs[0].role === 'claimAttacker', 'claim uses the claim attacker');
assert(planned.jobs[1].remote === 'E39S13' && planned.jobs[1].mode === 'd', 'containers are the second job');
assert(planned.jobs[1].role === 'attacker', 'decon uses the attacker role');
assert(global.Memory._rpress['E38S12'].m === 'k', 'the mode is stored on the remote');
assert(global.Memory._rpress['E39S13'].own === 'E38S13', 'the parent room is stored');

// A defender in the container room drops that job and writes the cooldown.
reset();
EXITS['E38S13'] = {3: 'E39S13'};
global.INTEL['E38S13'] = {owner: 'Vaz'};
global.INTEL['E39S13'] = {sources: 2, _ps: {c: 1}};
global.Game.rooms['E39S13'] = {
    name: 'E39S13',
    hostileCreeps: [{
        owner: {username: 'Vaz'},
        combatPower: 120,
        hasActiveBodyparts: (part) => part === 'attack',
        getActiveBodyparts: () => 0,
    }],
    containers: [],
    roads: [],
    links: [],
    extensions: [],
    sources: [],
};
const scared = press.plan('E38S13', 20000);
assert(scared.jobs.length === 0, 'a visible defender sends no body');
assert(global.Memory._rpress['E39S13'].cd === 20000 + press.COOLDOWN, 'the remote cooldown is recorded');

// Stats roll up onto the op.
reset();
global.Memory.targetRooms['E38S13'] = {type: 'remoteDenial'};
press.note('E38S12', 'E38S13', 'sd');
press.note('E38S12', 'E38S13', 'sd');
press.note('E38S12', 'E38S13', 'ek');
press.note('E38S12', 'E38S13', 'rs');
assert(global.Memory._rpress['E38S12'].sd === 2, 'structures destroyed accumulate');
assert(global.Memory._rpress['E38S12'].ek === 1, 'kills accumulate');
assert(global.Memory._rpress['E38S12'].rs === 1, 'a stripped reservation is counted');
assert(global.Memory.targetRooms['E38S13'].rp.sd === 2, 'the op mirrors the structure total');
assert(global.Memory.targetRooms['E38S13'].rp.ek === 1, 'the op mirrors the kill total');
const line = press.summaryFor(['E38S13']);
assert(line.indexOf('E38S12') !== -1 && line.indexOf('sd2') !== -1 && line.indexOf('rs1') !== -1,
    'campaign summary lists the remote totals');

// A dismantler already out is not swapped for a raider when haulers appear.
reset();
EXITS['E38S13'] = {3: 'E39S13'};
global.INTEL['E38S13'] = {owner: 'Vaz'};
global.INTEL['E39S13'] = {sources: 2, _ps: {c: 1, hl: 2, t: 30000}};
global.Game.creeps['att1'] = {
    memory: {assignment: 'press:E39S13', press: 'd', operation: 'remoteDenial'},
};
const stuck = press.plan('E38S13', 30000);
assert(stuck.jobs.length === 1 && stuck.jobs[0].mode === 'd' && stuck.jobs[0].role === 'attacker',
    'a live dismantler keeps decon when haulers show up');

const claimer = {
    memory: {destination: 'E38S12', other: {opRoom: 'E38S13'}, press: 'k'},
    room: {hostileCreeps: []},
    fleeHome: function () { this.fled = true; },
};
claimer.room.hostileCreeps.push({
    owner: {username: 'Vaz'},
    combatPower: 40,
    hasActiveBodyparts: () => true,
});
assert(press.claimThreatened(claimer) === true && claimer.fled, 'a claimer leaves when a player is armed');
assert(global.Memory._rpress['E38S12'].cd > 10000, 'the claimer cooldown is on that remote');

// The campaign focus is the owned room. Missing intel must not make it a probe.
reset();
EXITS['E38S13'] = {1: 'E38S12', 7: 'E37S13'};
global.Memory._campaign = {user: 'Vaz', focus: 'E37S13', rooms: ['E38S13', 'E37S13']};
global.INTEL['E38S13'] = {owner: 'Vaz'};
global.INTEL['E38S12'] = {sources: 2, _ps: {hl: 1, t: 10000}};
const away = press.plan('E38S13', 10000);
assert(away.jobs.length === 1 && away.jobs[0].remote === 'E38S12', 'pressure stays on the remote');
assert(!away.jobs.some((job) => job.remote === 'E37S13'), 'the focus room is not a pressure target');

// A ready defender model on the remote counts as threat even with no creep in view.
reset();
const dm = require(path.join(__dirname, '..', 'default/modules/defenderModel.js'));
global._defenderModel = dm;
dm.clearDefenderModel();
EXITS['E38S13'] = {3: 'E39S13'};
global.INTEL['E38S13'] = {owner: 'Vaz'};
global.INTEL['E39S13'] = {
    sources: 2,
    _ps: {c: 2, t: 40000},
    _dm: '6,0,80,0,0,0,0,0,-1,-1,100,0,3,90,0,100,0,40000',
};
global.Game.time = 40000;
const modeled = press.plan('E38S13', 40000);
assert(modeled.jobs.length === 0, 'learned defender damage sends no cheap body');
assert(global.Memory._rpress['E39S13'].cd === 40000 + press.COOLDOWN, 'the model sets the remote cooldown');

// A press death is a remote hit. It does not open a struggle row on the focus.
reset();
global.INTEL['E38S13'] = {owner: 'Vaz'};
const pi = require(path.join(__dirname, '..', 'default/modules/playerIntel.js'));
const blamed = pi.noteDeath({
    operation: 'remoteDenial',
    destination: 'E38S12',
    other: {opRoom: 'E38S13'},
}, 10000);
assert(blamed === 'Vaz', 'the death is charged to the owner of the parent room');
assert(global.Memory._pi.Vaz.h === 3 && global.Memory._pi.Vaz.r === 1, 'it counts as a remote hit');
const struggle = global.Memory._pi.Vaz.x;
assert(!struggle || !struggle['E38S13'], 'the focus room is not marked as a failed siege');

if (failed) {
    console.error(failed + ' failed');
    process.exit(1);
}
console.log('remote-pressure harness ok');
