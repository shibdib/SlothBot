/*
 * Hauler destinations: stale/wrong-room pickup ids, warehouse dump fallback,
 * idle park off exits and road chokepoints.
 * No Screeps VM. Run: node test/hauler-destination-harness.js
 */
'use strict';

const fs = require('fs');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');
const CREEP = path.join(ROOT, 'default/prototypes/prototype.creep.js');
const HAULER = path.join(ROOT, 'default/roles/role.hauler.js');
const REMOTE = path.join(ROOT, 'default/roles/role.remoteHauler.js');

global.RESOURCE_ENERGY = 'energy';

let failed = 0;
function assert(cond, msg) {
    if (!cond) {
        failed++;
        console.error('FAIL ' + msg);
    }
}

function extract(src, begin, end) {
    const a = src.indexOf(begin);
    const b = src.indexOf(end);
    assert(a >= 0 && b > a, begin + ' markers present');
    return src.slice(a + begin.length, b);
}

const creepSrc = fs.readFileSync(CREEP, 'utf8');
const haulerSrc = fs.readFileSync(HAULER, 'utf8');
const remoteSrc = fs.readFileSync(REMOTE, 'utf8');

const pickupDestLive = new Function(
    extract(creepSrc, '// BEGIN pickupDestLive', '// END pickupDestLive') + '; return pickupDestLive;'
)();
const warehouseEnergyDump = new Function(
    extract(creepSrc, '// BEGIN warehouseEnergyDump', '// END warehouseEnergyDump') + '; return warehouseEnergyDump;'
)();
const haulerShouldWalkToHub = new Function(
    extract(haulerSrc, '// BEGIN haulerShouldWalkToHub', '// END haulerShouldWalkToHub') + '; return haulerShouldWalkToHub;'
)();
const pickupInRoom = new Function(
    extract(remoteSrc, '// BEGIN pickupInRoom', '// END pickupInRoom') + '; return pickupInRoom;'
)();

function store(energy, freeEnergy) {
    return {
        energy: energy,
        getUsedCapacity(type) {
            if (type === 'energy' || type === RESOURCE_ENERGY) return energy;
            return energy;
        },
        getFreeCapacity(type) {
            if (type === 'energy' || type === RESOURCE_ENERGY) return freeEnergy;
            return freeEnergy;
        },
    };
}

// --- pickupDestLive --------------------------------------------------------
assert(pickupDestLive(null, 'W1N1') === false, 'missing dest is not live');
assert(pickupDestLive({amount: 0, store: store(0, 2000), pos: {roomName: 'W1N1'}}, 'W1N1') === false,
    'empty container in-room is not live');
assert(pickupDestLive({amount: 0, store: store(400, 1600), pos: {roomName: 'W2N1'}}, 'W1N1') === false,
    'loaded container in the wrong room is not live');
assert(pickupDestLive({amount: 0, store: store(400, 1600), pos: {roomName: 'W1N1'}}, 'W1N1') === true,
    'loaded container in this room is live');
assert(pickupDestLive({amount: 80, pos: {roomName: 'W1N1'}}, 'W1N1') === true,
    'dropped energy in this room is live');
assert(pickupDestLive({amount: 80, pos: {roomName: 'W3N1'}}, 'W1N1') === false,
    'dropped energy in another room is not live');

// --- warehouseEnergyDump ---------------------------------------------------
assert(warehouseEnergyDump(null) === null, 'no room has no dump');
const storage = {id: 'S', store: store(50000, 4000)};
const terminal = {id: 'T', store: store(20000, 8000)};
assert(warehouseEnergyDump({storage: storage, terminal: terminal}) === storage,
    'storage is preferred when it has energy space');
assert(warehouseEnergyDump({storage: {id: 'S', store: store(990000, 0)}, terminal: terminal}) === terminal,
    'full storage falls through to the terminal');
assert(warehouseEnergyDump({
    storage: {id: 'S', store: store(990000, 0)},
    terminal: {id: 'T', store: store(300000, 0)},
}) === null, 'both full means no dump');
assert(warehouseEnergyDump({terminal: terminal}) === terminal, 'terminal-only room dumps to the terminal');

// --- idle walk back to the hub ---------------------------------------------
assert(haulerShouldWalkToHub(9) === true, 'range 9 walks back toward the hub');
assert(haulerShouldWalkToHub(8) === false, 'range 8 stays put');
assert(haulerShouldWalkToHub(3) === false, 'range 3 stays put');
assert(haulerShouldWalkToHub(0) === false, 'on the hub stays put');

// --- pickupInRoom ----------------------------------------------------------
assert(pickupInRoom(null, 'W3N1') === false, 'missing object is not in-room');
assert(pickupInRoom({pos: {roomName: 'W1N1'}}, 'W3N1') === false, 'other-room object is rejected');
assert(pickupInRoom({pos: {roomName: 'W3N1'}}, 'W3N1') === true, 'same-room object is accepted');

// --- locateEnergy / withdrawResource / haulerDelivery wiring ---------------
assert(creepSrc.indexOf('if (!pickupDestLive(dest, room && room.name))') !== -1,
    'locateEnergy drops dests that pickupDestLive rejects');
assert(creepSrc.indexOf('destination.pos.roomName !== this.pos.roomName') !== -1,
    'withdrawResource drops a dest in another room');
assert(creepSrc.indexOf('const dump = warehouseEnergyDump(this.room);') !== -1,
    'haulerDelivery leftover dump uses warehouseEnergyDump');
const leftover = creepSrc.slice(creepSrc.indexOf('Leftover after a cancelled fill'),
    creepSrc.indexOf('function warehouseEnergyDump'));
assert(leftover.indexOf('if (!holdEnergy && fallback') === -1,
    'leftover dump is no longer skipped when low-power holdEnergy is on');

assert(creepSrc.indexOf("!(this.memory && this.memory.role === 'hauler') && this.parkOffBunkerTraffic(false)") !== -1
    || creepSrc.indexOf("!(creep.memory && creep.memory.role === 'hauler') && creep.parkOffBunkerTraffic(false)") !== -1,
    'idle getter does not push colony haulers to the edge');


assert(haulerSrc.indexOf('this.creep.store.getUsedCapacity() > 0') !== -1
    && haulerSrc.indexOf('this.deliverResource()') !== -1
    && haulerSrc.indexOf('this.parkIdle()') !== -1,
    'low-power loaded haulers still deliver; empty ones park');
assert(haulerSrc.indexOf('if (this.creep.memory.energyDestination) delete this.creep.memory.energyDestination') !== -1,
    'delivering a load drops a stale pickup dest');
assert(haulerSrc.indexOf('creep.shibMove(hub, {range: 4, offRoad: true})') !== -1,
    'idle haulers far from the hub walk back off-road');

assert(remoteSrc.indexOf('if (!pickupInRoom(dest, this.room.name))') !== -1,
    'remote findResource drops a dest in another room');
assert(remoteSrc.indexOf('if (!pickupInRoom(container, this.room.name))') !== -1,
    'remote findResource drops a containerID in another room');
assert(remoteSrc.indexOf('return waitAtPickup(this.creep);') !== -1,
    'a remote hauler with no pickup parks instead of sitting');
assert(remoteSrc.indexOf('if (!pickupInRoom(container, creep.room && creep.room.name)) return false;') !== -1,
    'pickupFromAssignedContainer refuses a container in another room');

function noTickSkip(src, label) {
    const gated = src.replace(/Game\.time\s*%\s*\d+/g, '');
    assert(gated.indexOf('Game.time %') < 0, label + ' has no tick skipping');
}
noTickSkip(extract(creepSrc, 'Creep.prototype.locateEnergy = function', 'function haulerFillStore'), 'locateEnergy');
noTickSkip(extract(haulerSrc, 'parkIdle() {', 'runLabDuty() {'), 'hauler parkIdle');
noTickSkip(extract(remoteSrc, 'function waitAtPickup', 'function waitOffOwnedExit'), 'waitAtPickup');

if (failed) {
    process.exit(1);
}
console.log('hauler-destination-harness: PASS');
process.exit(0);
