'use strict';

// Regression: getWallerTargetIds must read claims from room.myCreeps (never
// global Game.creeps) and must report claims under the room the waller is in,
// so two wallers in the same room do not claim the same rampart.

const fs = require('fs');
const path = require('path');
const vm = require('vm');

const WALLER = path.join(__dirname, '..', 'default', 'roles', 'role.waller.js');

let failed = 0;
function check(cond, msg) {
    if (cond) {
        console.log('PASS ' + msg);
    } else {
        failed++;
        console.error('FAIL ' + msg);
    }
}

function loadWaller(game) {
    const sandbox = {
        console: console,
        module: {exports: {}},
        require: (name) => {
            if (name === 'tools.profiler') return {registerFN: (fn) => fn, registerClass() {}};
            if (name === 'spawnFlow') return {
                spawnEnergyState: () => 0,
                RCL8_BARRIER_FLOOR: 0,
                barrierHitsTarget: () => 0,
                barrierHitsFor: () => 0,
                nukeHitsAt: () => 0,
                nukeDefenseStatus: () => ({short: 0, eta: 0}),
                widestNukeGap: () => null,
                hasRampartPressure: () => false,
                lowestAdjusted: () => null,
                pickLowestRampart: () => null,
                HUNGRY_POOR_WALL_CHUNK: 0,
            };
            if (name === 'module.threatDecay') return {readThreat: () => 0};
            throw new Error('require not stubbed: ' + name);
        },
        Game: game,
        INTEL: {},
        STRUCTURE_RAMPART: 'rampart',
        STRUCTURE_WALL: 'constructedWall',
        RAMPART_HITS_MAX: {},
        SAFE_RAMPART_HITS: 0,
        ICONS: {},
    };
    vm.runInNewContext(fs.readFileSync(WALLER, 'utf8'), sandbox, {filename: WALLER});
    return sandbox.module.exports;
}

function testClaimsReadFromRoomCreeps() {
    // Any enumeration of global Game.creeps throws, proving the lookup avoids it.
    const game = {time: 100};
    Object.defineProperty(game, 'creeps', {
        get() { throw new Error('Game.creeps must not be enumerated'); },
    });

    const room = {
        name: 'W1N1',
        myCreeps: [
            {my: true, memory: {role: 'waller', currentTarget: 'r1', colony: 'elsewhere'}},
            {my: true, memory: {role: 'waller', currentTarget: 'r2'}},
        ],
    };
    game.rooms = {W1N1: room};

    const Waller = loadWaller(game);
    let ids = null;
    let threw = false;
    try {
        ids = Waller.getWallerTargetIds('W1N1');
    } catch (e) {
        threw = true;
    }

    check(!threw, 'getWallerTargetIds does not enumerate global Game.creeps');
    check(!!ids && ids.has('r1'), 'claim of first waller visible to room lookup');
    check(!!ids && ids.has('r2'), 'claim of second waller visible to room lookup');
}

testClaimsReadFromRoomCreeps();

if (failed) {
    console.error(failed + ' check(s) failed');
    process.exit(1);
}
console.log('All waller target claim checks passed');
