'use strict';

/*
 * Regression: a freshly claimed room (or a spawn-in respawn) lists its own
 * controller, and on season shards the neutral terminalNode, in
 * room.structures. The fastfill blocker scan counted those as developed
 * structures, so fresh rooms (E2N27, E2N28) fell through to bunker/dynamic.
 * Developed rooms must stay excluded.
 */

const assert = require('assert');
const path = require('path');

// Standard Screeps constants the planner reads.
Object.assign(global, {
    OK: 0,
    STRUCTURE_SPAWN: 'spawn',
    STRUCTURE_EXTENSION: 'extension',
    STRUCTURE_ROAD: 'road',
    STRUCTURE_WALL: 'constructedWall',
    STRUCTURE_RAMPART: 'rampart',
    STRUCTURE_KEEPER_LAIR: 'keeperLair',
    STRUCTURE_PORTAL: 'portal',
    STRUCTURE_CONTROLLER: 'controller',
    STRUCTURE_LINK: 'link',
    STRUCTURE_STORAGE: 'storage',
    STRUCTURE_TOWER: 'tower',
    STRUCTURE_OBSERVER: 'observer',
    STRUCTURE_POWER_BANK: 'powerBank',
    STRUCTURE_POWER_SPAWN: 'powerSpawn',
    STRUCTURE_EXTRACTOR: 'extractor',
    STRUCTURE_LAB: 'lab',
    STRUCTURE_TERMINAL: 'terminal',
    STRUCTURE_CONTAINER: 'container',
    STRUCTURE_NUKER: 'nuker',
    STRUCTURE_FACTORY: 'factory',
    STRUCTURE_INVADER_CORE: 'invaderCore',
    FIND_STRUCTURES: 107,
    FIND_HOSTILE_CREEPS: 103,
    FIND_CONSTRUCTION_SITES: 111,
    TERRAIN_MASK_WALL: 1,
    TERRAIN_MASK_SWAMP: 2,
});

const planDoc = require(path.join(__dirname, '../default/modules/roomPlanner/planDoc.js'));

const ROOMS = ['E2N27', 'E2N28'];

function struct(type, my) {
    return {structureType: type, my: my !== false, pos: {x: 25, y: 25}};
}

function makeRoom(name, opts) {
    const o = opts || {};
    const structures = (o.structures || []).slice();
    const spawns = structures.filter(function (s) { return s.structureType === 'spawn'; });
    return {
        name: name,
        memory: Object.assign({}, o.memory || {}),
        controller: struct('controller'),
        structures: structures,
        spawns: spawns,
        storage: structures.filter(function (s) { return s.structureType === 'storage'; })[0] || null,
        terminal: structures.filter(function (s) { return s.structureType === 'terminal'; })[0] || null,
    };
}

for (let i = 0; i < ROOMS.length; i++) {
    const name = ROOMS[i];

    // Fresh claim: only the controller.
    let room = makeRoom(name, {structures: [struct('controller')]});
    assert.strictEqual(planDoc.roomEligibleForFastfill(room), true,
        name + ': fresh claim with controller in room.structures commits fastfill');

    // Fresh claim on a season shard: controller plus the neutral terminalNode.
    room = makeRoom(name, {structures: [struct('controller'), struct('terminalNode', false)]});
    assert.strictEqual(planDoc.roomEligibleForFastfill(room), true,
        name + ': fresh claim with controller + terminalNode commits fastfill');

    // Spawn-in respawn: the lone collar spawn and its road/rampart.
    room = makeRoom(name, {
        structures: [struct('controller'), struct('spawn'), struct('road'), struct('rampart')],
    });
    assert.strictEqual(planDoc.roomEligibleForFastfill(room), true,
        name + ': spawn-in respawn commits fastfill');

    // Developed rooms stay excluded.
    const developed = {
        storage: [struct('controller'), struct('spawn'), struct('storage')],
        terminal: [struct('controller'), struct('spawn'), struct('terminal')],
        extension: [struct('controller'), struct('spawn'), struct('extension')],
        'second spawn': [struct('controller'), struct('spawn'), struct('spawn')],
        tower: [struct('controller'), struct('spawn'), struct('tower')],
    };
    Object.keys(developed).forEach(function (label) {
        const r = makeRoom(name, {structures: developed[label]});
        assert.strictEqual(planDoc.roomEligibleForFastfill(r), false,
            name + ': developed room (' + label + ') is not eligible for fastfill');
    });

    // Existing committed layouts stay excluded even with a bare structure list.
    room = makeRoom(name, {structures: [struct('controller')], memory: {bunkerHub: {x: 25, y: 25}}});
    assert.strictEqual(planDoc.roomEligibleForFastfill(room), false,
        name + ': room with a committed bunker hub is not eligible');
    room = makeRoom(name, {structures: [struct('controller')], memory: {dynamicLayout: true}});
    assert.strictEqual(planDoc.roomEligibleForFastfill(room), false,
        name + ': room with a dynamic layout is not eligible');

    // Opening rooms (RCL < 3, no storage) are eligible for fastfill like any
    // other fresh claim; fit is decided by the selection checks below.
    room = makeRoom(name, {structures: [struct('controller'), struct('spawn')]});
    room.controller.level = 2;
    assert.strictEqual(planDoc.roomEligibleForFastfill(room), true,
        name + ': RCL2 spawn-in room is eligible');

    // Explicit staged rebuild still forces fastfill on a developed room.
    room = makeRoom(name, {
        structures: [struct('controller'), struct('storage')],
        memory: {forceFastfill: true},
    });
    assert.strictEqual(planDoc.roomEligibleForFastfill(room), true,
        name + ': forceFastfill still wins');
}

// Selection decision: a fresh RCL1/RCL2 claim with a fitting stamp chooses
// fastfill, and falls back to bunker/dynamic when no stamp fits.
for (const freshName of ROOMS) {
    for (const freshLevel of [1, 2]) {
        const fresh = makeRoom(freshName, {structures: [struct('controller'), struct('spawn')]});
        fresh.controller.level = freshLevel;
        const label = freshName + ' RCL' + freshLevel;

        assert.strictEqual(planDoc.roomEligibleForFastfill(fresh), true,
            label + ': fresh claim is eligible for fastfill');

        const fits = planDoc.selectFreshPlanMode(fresh, {fastfillFits: true, bunkerFits: false});
        assert.strictEqual(fits.mode, 'fastfill',
            label + ': fresh claim with a fitting stamp chooses fastfill');

        const noFit = planDoc.selectFreshPlanMode(fresh, {fastfillFits: false, bunkerFits: true});
        assert.notStrictEqual(noFit.mode, 'fastfill',
            label + ': fresh claim without a fitting stamp does not choose fastfill');
    }
}

// Developed rooms never reach the fastfill search, even when a stamp would fit.
for (const devName of ROOMS) {
    const developedRoom = makeRoom(devName, {
        structures: [struct('controller'), struct('spawn'), struct('storage')],
    });
    assert.strictEqual(planDoc.roomEligibleForFastfill(developedRoom), false,
        devName + ': developed room with storage is not eligible for fastfill');
}

console.log('fastfill-fresh-claim-blocker-harness: ok');
