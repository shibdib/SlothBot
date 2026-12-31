'use strict';

/**
 * Regression test: RoomPosition.prototype.checkForObstacleStructure must not
 * call lookFor(LOOK_CONSTRUCTION_SITES) on the hot path. It should use the
 * room's cached constructionSites instead.
 *
 * Run: node test/construction-site-obstacle-harness.js
 */

const assert = require('assert');
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const FILE = path.join(__dirname, '..', 'default', 'prototypes', 'prototype.roomPosition.js');
const ROOM_NAME = 'W1N1';

function setup(sites) {
    const lookCalls = {constructionSites: 0};
    const room = {name: ROOM_NAME, constructionSites: sites};

    class Pos {
        constructor(x, y, roomName) {
            this.x = x;
            this.y = y;
            this.roomName = roomName;
        }

        lookFor(type) {
            if (type === 'constructionSites') {
                lookCalls.constructionSites++;
                return sites.filter(s => s.pos.x === this.x && s.pos.y === this.y);
            }
            return [];
        }
    }

    const sandbox = {
        console,
        RoomPosition: Pos,
        Game: {time: 1, rooms: {[ROOM_NAME]: room}},
        LOOK_STRUCTURES: 'structures',
        LOOK_CONSTRUCTION_SITES: 'constructionSites',
        STRUCTURE_RAMPART: 'rampart',
        STRUCTURE_WALL: 'constructedWall',
        TERRAIN_MASK_WALL: 1,
        OBSTACLE_OBJECT_TYPES: ['spawn', 'extension', 'constructedWall', 'tower', 'storage', 'terminal'],
        FRIENDLIES: []
    };
    sandbox.global = sandbox;
    vm.createContext(sandbox);
    vm.runInContext(fs.readFileSync(FILE, 'utf8'), sandbox, {filename: FILE});

    return {
        lookCalls,
        check: (x, y) => new sandbox.RoomPosition(x, y, ROOM_NAME).checkForObstacleStructure()
    };
}

let failed = 0;

function test(name, fn) {
    try {
        fn();
        console.log('PASS', name);
    } catch (e) {
        failed++;
        console.log('FAIL', name, '-', e.message);
    }
}

test('room with no construction sites performs zero LOOK_CONSTRUCTION_SITES lookups', () => {
    const env = setup([]);
    for (let dx = -1; dx <= 1; dx++) {
        for (let dy = -1; dy <= 1; dy++) {
            assert.strictEqual(env.check(25 + dx, 25 + dy), false);
        }
    }
    assert.strictEqual(env.lookCalls.constructionSites, 0);
});

test('extension construction site is an obstacle; adjacent empty tile is not', () => {
    const sites = [{structureType: 'extension', pos: {x: 25, y: 25, roomName: ROOM_NAME}}];
    const env = setup(sites);
    assert.strictEqual(env.check(25, 25), true);
    assert.strictEqual(env.check(26, 25), false);
});

if (failed) {
    console.log(failed + ' test(s) failed');
    process.exit(1);
}
console.log('All tests passed');
