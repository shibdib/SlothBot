'use strict';

/*
 * E41S23 live fixes: hauler link pickup filter and reboot harvester replacement.
 * No Screeps VM. Run: node test/e41s23-hauler-harvester-harness.js
 */

const fs = require('fs');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');
global.WORK = 'work';
global.RESOURCE_ENERGY = 'energy';
global.LINK_CAPACITY = 800;

let failed = 0;
function assert(cond, msg) {
    if (!cond) {
        failed++;
        console.error('FAIL ' + msg);
    }
}

// FIX A: link pickup filter in locateEnergy.
const creepSrc = fs.readFileSync(path.join(ROOT, 'default/prototypes/prototype.creep.js'), 'utf8');
const linksStart = creepSrc.indexOf("if (idx.includeLinks && role !== 'shuttle')");
const linksEnd = creepSrc.indexOf('const closest = closestByRange(this.pos, potentialEnergy);', linksStart);
assert(linksStart !== -1 && linksEnd > linksStart, 'includeLinks block found in prototype.creep.js');
const linksBlock = creepSrc.slice(linksStart, linksEnd);
assert(linksBlock.indexOf("if (ctrlLinkId && s.id === ctrlLinkId && role !== 'upgrader') continue;") !== -1,
    'the controller link is skipped as a pickup');
assert(linksBlock.indexOf('Math.min(freeCapacity, linkCap) * 0.5') !== -1,
    'trickle links below the claimed-share threshold are skipped');

// FIX A2: locateEnergy sticky block drops link targets that fail the pickup rule.
const stickyStart = creepSrc.indexOf('Creep.prototype.locateEnergy = function');
const stickyEnd = creepSrc.indexOf("if (this.memory.role === 'hauler' && isRoomStockpile", stickyStart);
assert(stickyStart !== -1 && stickyEnd > stickyStart, 'locateEnergy sticky block found in prototype.creep.js');
if (stickyStart !== -1 && stickyEnd > stickyStart) {
    assert(creepSrc.slice(stickyStart, stickyEnd).indexOf('linkWorthPickup(this, room, dest)') !== -1,
        'locateEnergy sticky block calls linkWorthPickup');
}
const helperMatch = creepSrc.match(/function linkWorthPickup\([\s\S]*?\n}\n/);
assert(helperMatch !== null, 'linkWorthPickup is defined in prototype.creep.js');
if (helperMatch) {
    const linkWorthPickup = new Function(helperMatch[0] + '\nreturn linkWorthPickup;')();
    const creepWithFree = (free) => ({store: {getFreeCapacity: () => free}});
    const roomWithCtrl = {memory: {controllerLink: 'CTRL'}};
    const roomNoCtrl = {memory: {}};
    assert(linkWorthPickup(creepWithFree(1438), roomWithCtrl, {id: 'CTRL', store: {energy: 500}}) === false,
        'controller link is never a pickup');
    assert(linkWorthPickup({memory: {role: 'upgrader'}, store: {getFreeCapacity: () => 100}}, roomWithCtrl, {id: 'CTRL', store: {energy: 500}}) === true,
        'a mobile upgrader may still draw from the controller link');
    assert(linkWorthPickup(creepWithFree(1438), roomNoCtrl, {id: 'L1', store: {energy: 72}}) === false,
        '72-energy link is a trickle for a creep with 1438 free');
    assert(linkWorthPickup(creepWithFree(1438), roomNoCtrl, {id: 'L2', store: {energy: 500}}) === true,
        '500-energy link is worth it for a creep with 1438 free');
    assert(linkWorthPickup(creepWithFree(40), roomNoCtrl, {id: 'L3', store: {energy: 30}}) === true,
        '30-energy link is worth it for a creep with 40 free');
}

// FIX B: reboot harvester replacement in spawnEssential.
const essSrc = fs.readFileSync(path.join(ROOT, 'default/modules/spawning/spawnEssential.js'), 'utf8');
assert(essSrc.indexOf('numberNeeded: replaceReboot ? 2 : 1') !== -1,
    'stationary harvester queues a second body while a reboot harvester lives');
const fnStart = essSrc.indexOf('function liveRebootHarvester(');
assert(fnStart !== -1, 'liveRebootHarvester is defined in spawnEssential.js');
if (fnStart !== -1) {
    const fnEnd = essSrc.indexOf('\n}\n', fnStart) + 3;
    const liveRebootHarvester = new Function(essSrc.slice(fnStart, fnEnd) + '\nreturn liveRebootHarvester;')();

    function harvester(source, work, opts) {
        const o = opts || {};
        const body = [];
        for (let i = 0; i < work; i++) body.push({type: 'work', hits: 100});
        return {
            spawning: !!o.spawning,
            memory: {
                role: 'stationaryHarvester',
                other: {source: source, reboot: !!o.reboot},
                recycling: o.recycling,
            },
            getActiveBodyparts: (type) => (type === 'work' ? body.length : 0),
        };
    }
    const room = (creeps) => ({myCreeps: creeps});

    assert(liveRebootHarvester(room([harvester('S1', 2, {reboot: true})]), 'S1') === true,
        '2 WORK reboot harvester on S1 triggers replacement');
    assert(liveRebootHarvester(room([harvester('S1', 13)]), 'S1') === false,
        '13 WORK non-reboot harvester does not trigger replacement');
    assert(liveRebootHarvester(room([harvester('S1', 2, {reboot: true, spawning: true})]), 'S1') === false,
        'a spawning reboot harvester does not trigger replacement');
    assert(liveRebootHarvester(room([harvester('S2', 2, {reboot: true})]), 'S1') === false,
        'a reboot harvester on another source does not trigger replacement');
}

if (failed) {
    console.error(failed + ' failed');
    process.exit(1);
}
console.log('OK e41s23-harness');
