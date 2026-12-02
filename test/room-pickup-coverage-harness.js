/*
 * Owned-room energy that ends up on the floor (E43S9, Nov 2026):
 *  - a prespawned replacement hauler recycled on its first tick because the
 *    expiring veteran still counted as a live hauler (1499-energy tombstones);
 *  - dropped piles under a quarter of a big hauler's free capacity were never
 *    claimed and decayed;
 *  - a hauler at TTL 6 picked up a tombstone load and died holding it.
 * Run: node test/room-pickup-coverage-harness.js
 */

'use strict';

const fs = require('fs');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');
const DIRS = ['TOP', 'TOP_RIGHT', 'RIGHT', 'BOTTOM_RIGHT', 'BOTTOM', 'BOTTOM_LEFT', 'LEFT', 'TOP_LEFT'];
for (let i = 0; i < DIRS.length; i++) if (global[DIRS[i]] == null) global[DIRS[i]] = i + 1;
global.Game = {time: 1000};

let failed = 0;
function assert(cond, msg) {
    if (!cond) {
        failed++;
        console.error('FAIL ' + msg);
    }
}

// --- burstTenderRole: the veteran inside its replacement window is leaving ---
const hub = require(path.join(ROOT, 'default/modules/spawning/spawnHub.js'));
function body(n) {
    const out = [];
    for (let i = 0; i < n; i++) out.push({type: i % 3 ? 'carry' : 'move', hits: 100});
    return out;
}
function hauler(name, born, ttl, parts) {
    return {name, spawning: false, ticksToLive: ttl, body: body(parts || 30),
        memory: {role: 'hauler', colony: 'E43S9', _eb: born}};
}
{
    const veteran = hauler('hau5728', 8729873, 130);
    const replacement = hauler('hau5811', 8731243, 1499);
    const list = [veteran, replacement];
    assert(hub.burstTenderRole(replacement, list, false) === 'keep',
        'replacement for an expiring veteran keeps working (was retire -> recycle on tick 1)');
    assert(hub.burstTenderRole(veteran, list, false) === 'keep', 'the expiring veteran is not recycled either');
}
{
    const veteran = hauler('hau100', 10, 900);
    const tender = hauler('hau200', 80, 1400);
    const list = [veteran, tender];
    assert(hub.burstTenderRole(tender, list, false) === 'retire', 'a real second hauler still retires once the bank catches up');
    assert(hub.burstTenderRole(tender, list, true) === 'burst', 'a real second hauler still bursts while the bank lags');
    assert(hub.burstTenderRole(veteran, list, false) === 'keep', 'healthy veteran keeps');
}
{
    // Just outside the window (3*30 + 50 + 80 = 220): still a second body.
    const veteran = hauler('hau300', 10, 221);
    const tender = hauler('hau400', 80, 1400);
    assert(hub.burstTenderRole(tender, [veteran, tender], false) === 'retire', 'veteran at TTL 221 still counts');
    const dying = hauler('hau301', 10, 220);
    assert(hub.burstTenderRole(tender, [dying, tender], false) === 'keep', 'veteran at TTL 220 is being replaced');
}

// --- droppedPileWorthClaim: capped per-claim share ---
const creepSrc = fs.readFileSync(path.join(ROOT, 'default/prototypes/prototype.creep.js'), 'utf8');
const capMatch = creepSrc.match(/const DROPPED_SHARE_CAP = (\d+);/);
const fnMatch = creepSrc.match(/function droppedPileWorthClaim\([\s\S]*?\n}\n/);
assert(!!capMatch && !!fnMatch, 'droppedPileWorthClaim and its cap are defined');
if (capMatch && fnMatch) {
    const worth = new Function('const DROPPED_SHARE_CAP = ' + capMatch[1] + ';\n' + fnMatch[0] + '\nreturn droppedPileWorthClaim;')();
    assert(worth(228, 0, 1, 1500) === true, '228 pile is worth a 1500 hauler (old rule needed 375)');
    assert(worth(99, 0, 1, 1500) === false, '99 pile is below one capped share');
    assert(worth(150, 1, 1, 1500) === false, 'second claim on a 150 pile is refused');
    assert(worth(200, 1, 1, 1500) === true, 'second claim on a 200 pile is allowed');
    assert(worth(150, 0, 2, 1500) === false, 'drone penalty still doubles the share');
    assert(worth(40, 0, 1, 200) === false && worth(60, 0, 1, 200) === true, 'small carrier keeps the quarter-capacity rule');
    const block = creepSrc.slice(creepSrc.indexOf('const filterPenalty = role === \'drone\' ? 2 : 1;'),
        creepSrc.indexOf('if (CONTAINER_ENERGY_ROLES.has(role)'));
    assert(block.indexOf('droppedPileWorthClaim(r.amount, claimed(r.id), filterPenalty, freeCapacity)') !== -1,
        'locateEnergy uses droppedPileWorthClaim for dropped energy');
}

// --- haulerTooOldToPickup ---
const haulerSrc = fs.readFileSync(path.join(ROOT, 'default/roles/role.hauler.js'), 'utf8');
const ttlMatch = haulerSrc.match(/const HAULER_PICKUP_MIN_TTL = (\d+);/);
const oldMatch = haulerSrc.match(/function haulerTooOldToPickup\([\s\S]*?\n}\n/);
assert(!!ttlMatch && !!oldMatch, 'haulerTooOldToPickup is defined in role.hauler.js');
if (ttlMatch && oldMatch) {
    const tooOld = new Function('const HAULER_PICKUP_MIN_TTL = ' + ttlMatch[1] + ';\n' + oldMatch[0] + '\nreturn haulerTooOldToPickup;')();
    const store = (used) => ({getUsedCapacity: () => used});
    assert(tooOld({ticksToLive: 6, store: store(0)}) === true, 'empty hauler at TTL 6 does not start a pickup');
    assert(tooOld({ticksToLive: 6, store: store(500)}) === false, 'loaded hauler at TTL 6 still delivers');
    assert(tooOld({ticksToLive: 400, store: store(0)}) === false, 'healthy hauler picks up');
    assert(tooOld({spawning: true, store: store(0)}) === false, 'spawning hauler (no TTL) is not old');
    const find = haulerSrc.slice(haulerSrc.indexOf('    findResource() {'), haulerSrc.indexOf('    parkIdle() {'));
    assert(find.indexOf('haulerTooOldToPickup(creep)') !== -1
        && find.indexOf('haulerTooOldToPickup(creep)') < find.indexOf('noteNoEnergy(room, free)'),
    'findResource checks age before the shared no-energy miss');
}

if (failed) {
    console.error(failed + ' failed');
    process.exit(1);
}
console.log('room pickup coverage harness ok');
