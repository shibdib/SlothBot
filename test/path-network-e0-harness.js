'use strict';
// e0 telemetry harness: verifies networkEligibleMove and the counter placement in pathMove.js.
// Loads only the helper source (no heavy pathMove deps).

const fs = require('fs');
const path = require('path');

const SRC_PATH = path.join(__dirname, '../default/modules/pathFinder/pathMove.js');
const src = fs.readFileSync(SRC_PATH, 'utf8');

const start = src.indexOf('const NETWORK_MIN_RANGE');
const fnStart = src.indexOf('function networkEligibleMove');
if (start < 0 || fnStart < 0) {
    console.log('FAIL helper not found in pathMove.js');
    process.exit(1);
}
const end = src.indexOf('\n}\n', fnStart) + 3;
const body = src.slice(start, end);

const COMBAT_ROLES = ['attacker'];

function build(rooms, intel, myUsername) {
    const game = {rooms: rooms || {}};
    return new Function('Game', 'INTEL', 'MY_USERNAME', 'COMBAT_ROLES',
        body + '\nreturn networkEligibleMove;')(game, intel || {}, myUsername, COMBAT_ROLES);
}

let failed = 0;
function check(name, got, want) {
    if (got !== want) {
        failed++;
        console.log('FAIL', name, 'got', got, 'want', want);
    }
}

const ownedRooms = {W1N1: {controller: {my: true}}};
const hauler = {memory: {role: 'hauler'}};
const from = {x: 10, y: 10, roomName: 'W1N1'};
const far = {x: 20, y: 10, roomName: 'W1N1'};
const near = {x: 13, y: 10, roomName: 'W1N1'};

check('owned range 10 hauler', build(ownedRooms, {}, 'Bob')(hauler, from, far), true);
check('range 3 false', build(ownedRooms, {}, 'Bob')(hauler, from, near), false);
check('different rooms false', build(ownedRooms, {}, 'Bob')(hauler, from,
    {x: 20, y: 10, roomName: 'W1N2'}), false);

const reservedBob = {W1N1: {controller: {my: false, reservation: {username: 'Bob'}}}};
const reservedOther = {W1N1: {controller: {my: false, reservation: {username: 'Other'}}}};
const noCtrl = {W1N1: {}};
check('reserved by Bob true', build(reservedBob, {}, 'Bob')(hauler, from, far), true);
check('reserved by Other false', build(reservedOther, {}, 'Bob')(hauler, from, far), false);
check('no controller false', build(noCtrl, {}, 'Bob')(hauler, from, far), false);

check('threatLevel 2 false', build(ownedRooms, {W1N1: {threatLevel: 2}}, 'Bob')(hauler, from, far), false);
check('attacker false', build(ownedRooms, {}, 'Bob')({memory: {role: 'attacker'}}, from, far), false);

// Source checks on counter placement.
check('inRoomLong present', src.includes("notePath('inRoomLong')"), true);
check('inRoomCache present', src.includes("notePath('inRoomCache')"), true);
check('inRoomPf present', src.includes("notePath('inRoomPf')"), true);
const pfIdx = src.indexOf("notePath('inRoomPf')");
const mainSearchIdx = src.indexOf('const result = pfSearch(origin, goals');
check('inRoomPf before main search', pfIdx >= 0 && mainSearchIdx > pfIdx, true);

if (failed) {
    console.log('path-network-e0-harness failed:', failed);
    process.exit(1);
}
console.log('path-network-e0-harness ok');
process.exit(0);
