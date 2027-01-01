'use strict';
/*
 * E31S16 dynamic rebuild at hub 21,12, replayed on the official engine
 * (construction-direct). The rebuild must complete with 60 extensions and every
 * core structure on the new plan, with nothing left off plan. Fails on a tree
 * without the rebuild fixes.
 * Run: node test/e31s16-rebuild-harness.js
 */
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const {spawnSync} = require('child_process');
const {loadRoomPositionPrototype} = require('./screeps-resolve');
const roomPositionPrototypeFile = loadRoomPositionPrototype();
assert.ok(roomPositionPrototypeFile && fs.existsSync(roomPositionPrototypeFile),
    'real checkForImpassible definition loaded: ' + roomPositionPrototypeFile);
assert.strictEqual(typeof RoomPosition.prototype.checkForImpassible, 'function',
    'shared RoomPosition.checkForImpassible installed from the bot prototype module');

const ROOT = path.resolve(__dirname, '..');
const REPLAY = path.join(__dirname, 'construction-direct', 'rebuild-replay.js');
const FIXTURE = path.join(__dirname, 'fixtures', 'live-rooms', 'E31S16.json');
assert.ok(fs.existsSync(FIXTURE), 'live-room fixture is committed: ' + FIXTURE);

const out = path.join(os.tmpdir(), 'e31s16-rebuild-' + process.pid + '.json');
const run = spawnSync(process.execPath, [
    '--no-node-snapshot', REPLAY,
    '--bot', ROOT,
    '--room', 'E31S16',
    '--ticks', '600',
    '--opts', JSON.stringify({mode: 'dynamic', newHub: {x: 21, y: 12}}),
    '--json', out,
], {encoding: 'utf8', maxBuffer: 64 * 1024 * 1024});
assert.ok(fs.existsSync(out), 'replay wrote results: ' + String(run.stderr || '').slice(0, 800));
const res = JSON.parse(fs.readFileSync(out, 'utf8'));
fs.unlinkSync(out);

assert.ok(res.result && res.result.ok, 'dynamic rebuild started: ' + JSON.stringify(res.result));
assert.deepStrictEqual(res.result.hub, {x: 21, y: 12}, 'rebuild lands on hub 21,12');
assert.deepStrictEqual(res.errors, [], 'replay raised no errors');
assert.strictEqual(res.spawnGapTicks, 0, 'a spawn stayed up for the whole rebuild');

const built = (type) => res.finalStructs.filter((s) => s.type === type).length;
assert.strictEqual(built('extension'), 60, 'extensions');
assert.strictEqual(built('spawn'), 3, 'spawns');
assert.strictEqual(built('storage'), 1, 'storage');
assert.strictEqual(built('terminal'), 1, 'terminal');
assert.strictEqual(built('lab'), 10, 'labs');
assert.strictEqual(built('factory'), 1, 'factory');
assert.strictEqual(built('powerSpawn'), 1, 'power spawn');
assert.strictEqual(built('nuker'), 1, 'nuker');
assert.strictEqual(built('observer'), 1, 'observer');
assert.strictEqual(built('tower'), 6, 'towers');

const offPlan = (res.finalSummary && res.finalSummary.offPlan) || {};
for (const type of Object.keys(offPlan)) {
    assert.deepStrictEqual(offPlan[type], [], 'nothing off plan: ' + type);
}
assert.ok(res.finalSummary.layers.extensions >= 60, 'extension layer holds the validated plan');
assert.strictEqual(res.labs.labsEnd, 10, 'labs end at cap');
assert.strictEqual(res.labs.dropsBeforeSeal, 0, 'no lab dropped before the new seal was built');
assert.ok(res.sealPlanned && res.sealPlanned.length, 'new seal was planned during the rebuild');
assert.ok(res.finalSummary.onPlanCount && res.finalSummary.onPlanCount.extension >= 60,
    'on-plan extensions counted: ' + JSON.stringify(res.finalSummary.onPlanCount));

console.log('e31s16-rebuild-harness ok');
