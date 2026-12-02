'use strict';

/*
 * rek1 harness: the remote estimate cache key is derived from the estimator inputs.
 *   - any estimate input change inside EST_TTL runs the heavy path;
 *   - an unchanged key inside EST_TTL still hits;
 *   - a window-only change reblends without the heavy path;
 *   - a role-CPU sample change that staffScore reads runs the heavy path;
 *   - statsFor stays a cache read.
 * No Screeps VM. Run: node test/remote-estimate-key-harness.js
 */

const path = require('path');
const est = require(path.join(__dirname, '..', 'default', 'modules', 'remoteEstimate.js'));

let failed = 0;
function assert(cond, msg) {
    if (!cond) {
        failed++;
        console.error('FAIL ' + msg);
    }
}

const prevGame = global.Game;
const prevIntel = global.INTEL;

global.INTEL = {E3N3: {name: 'E3N3', sources: 1, reservation: 'Sloth', threatLevel: 0}};
global.Game = {
    time: 1000,
    cpu: {bucket: 10000, limit: 20, getUsed() { return 0; }},
    rooms: {},
    map: {getRoomLinearDistance() { return 1; }},
};
delete global._remoteEst;

const room = {name: 'E3S3', level: 7, energyCapacityAvailable: 5600, controller: {level: 7}};

function base() {
    return {sources: 1, keeper: false, reserved: true, hops: 1, walk: 50, roads: true};
}

function setState(o) {
    const opts = Object.assign(base(), o.opts || {});
    room.level = o.level != null ? o.level : 7;
    room.energyCapacityAvailable = o.energy != null ? o.energy : 5600;
    global.INTEL.E3N3.threatLevel = o.threat || 0;
    return opts;
}

function heavy() {
    return est.heavyCount();
}

// Prime the cache on the base state.
est.forRemote(room, 'E3N3', setState({}));
const prime = est.forRemote(room, 'E3N3', setState({}));
assert(prime && prime.epc > 0, 'prime call produces an estimate');

// (1) Each estimate input change inside EST_TTL runs the heavy path.
function step(label, state, check) {
    const before = heavy();
    const r = est.forRemote(room, 'E3N3', setState(state));
    assert(heavy() === before + 1, label + ' inside EST_TTL runs the heavy path');
    if (check) assert(check(r), label + ' result follows the new input');
    return r;
}

step('sources', {opts: {sources: 2}}, (r) => r.harvesters === 2);
step('reserved', {opts: {reserved: false}}, (r) => r.reserved === 0);
step('roads', {opts: {roads: false}});
step('walk', {opts: {walk: 120}}, (r) => r.walk === 120);
step('hops', {opts: {hops: 2}}, (r) => r.hops === 2);
step('keeper', {opts: {keeper: true}}, (r) => r.keeper === 1);
step('level', {level: 4});
step('energy', {energy: 800});
const threatRow = step('threat', {threat: 2}, (r) => r.invader > prime.invader);
assert(threatRow.invader > prime.invader, 'threat raises the invader loss in the result');

// An unchanged key on the next tick still hits.
setState({});
est.forRemote(room, 'E3N3', setState({}));
global.Game.time += 1;
const hitBefore = heavy();
const hit = est.forRemote(room, 'E3N3', setState({}));
assert(heavy() === hitBefore, 'an unchanged key inside EST_TTL does not run the heavy path');
assert(hit.epc > 0, 'the unchanged key still returns the cached estimate');

// (2) A window-only change reblends without the heavy path; a cleared window drops the blend.
const hw = heavy();
const winOpts = Object.assign(setState({}), {stat: {ticks: 100, energyTicks: 100, cpu: 0.6, net: -4.8}});
const blended = est.forRemote(room, 'E3N3', winOpts);
assert(heavy() === hw, 'a window-only change does not run the heavy path');
assert(blended.w > 0, 'a window-only change blends in the live window');
const cleared = est.forRemote(room, 'E3N3', setState({}));
assert(heavy() === hw, 'clearing the window does not run the heavy path');
assert(cleared.w === 0 && Math.abs(cleared.bEpc - cleared.epc) < 1e-9, 'a cleared window drops the blend');

// (3) A role-CPU sample staffScore reads is a miss.
const beforeRole = est.forRemote(room, 'E3N3', setState({}));
const hr = heavy();
est.noteRoleCpu('remoteHauler', 4, 1);
const afterRole = est.forRemote(room, 'E3N3', setState({}));
assert(heavy() === hr + 1, 'a role-CPU sample change runs the heavy path');
assert(afterRole.cpu > beforeRole.cpu, 'the result uses the new remoteHauler CPU, not the previous cpu');

// (4) statsFor is a cache read.
const hs = heavy();
const stats = est.statsFor('E3N3');
assert(stats && typeof stats.estEpc === 'number', 'statsFor returns compact estimate numbers');
assert(heavy() === hs, 'statsFor does not run the heavy path');

if (prevGame === undefined) delete global.Game; else global.Game = prevGame;
if (prevIntel === undefined) delete global.INTEL; else global.INTEL = prevIntel;

if (failed) {
    console.error(failed + ' failed');
    process.exit(1);
}
console.log('rek1 remote estimate key harness ok');
