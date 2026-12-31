'use strict';

// An out-healed hostile near a perimeter barrier or a remote owned structure
// must not draw tower fire (tower drain). The same hostile near a core anchor
// inside the base still must.

const assert = require('assert');
const path = require('path');
const Module = require('module');

const C = {
    STRUCTURE_SPAWN: 'spawn', STRUCTURE_TOWER: 'tower', STRUCTURE_STORAGE: 'storage',
    STRUCTURE_TERMINAL: 'terminal', STRUCTURE_LAB: 'lab', STRUCTURE_NUKER: 'nuker',
    STRUCTURE_FACTORY: 'factory', STRUCTURE_POWER_SPAWN: 'powerSpawn',
    ATTACK: 'attack', RANGED_ATTACK: 'ranged_attack', WORK: 'work', CLAIM: 'claim', HEAL: 'heal',
    TOUGH: 'tough', MOVE: 'move',
    ATTACK_POWER: 30, RANGED_ATTACK_POWER: 10, HEAL_POWER: 12, RANGED_HEAL_POWER: 4,
    TOWER_ENERGY_COST: 10, TOWER_POWER_ATTACK: 600, TOWER_POWER_HEAL: 400,
    RESOURCE_ENERGY: 'energy', CREEP_LIFE_TIME: 1500, BOOSTS: {},
    EVENT_HEAL: 6, EVENT_HEAL_TYPE_MELEE: 1,
};
Object.assign(global, C);
global.TOWER_POWER_FROM_RANGE = (range, base) => {
    if (range <= 5) return base;
    if (range >= 20) return base * 0.25;
    return base - base * 0.75 * (range - 5) / 15;
};
global.Game = {time: 100};

const stubs = {
    spawnFlow: {ENERGY_ACCRUAL_FLOOR: 0, markTowersEngaged() {}},
    'module.threatDecay': {readThreat: () => 0},
};
const origLoad = Module._load;
Module._load = function (request, parent, isMain) {
    if (stubs[request]) return stubs[request];
    return origLoad.call(this, request, parent, isMain);
};
const towerController = require(path.join(__dirname, '..', 'default', 'modules', 'module.towerController.js'));
Module._load = origLoad;

function pos(x, y) {
    return {
        x, y,
        getRangeTo(target) {
            const t = target.pos || target;
            return Math.max(Math.abs(t.x - x), Math.abs(t.y - y));
        },
    };
}

function structure(type, x, y, extra) {
    return Object.assign({structureType: type, pos: pos(x, y), my: true, hits: 1000, hitsMax: 1000}, extra);
}

// 1 ATTACK + 13 HEAL: offensive, and out-heals a single far-away tower (150).
function healerTank(x, y) {
    const body = [{type: ATTACK, hits: 100}];
    for (let i = 0; i < 13; i++) body.push({type: HEAL, hits: 100});
    return {id: 'h' + x + 'x' + y, pos: pos(x, y), body, hits: 1400, hitsMax: 1400, owner: {username: 'Enemy'}};
}

function makeRoom(extra) {
    const tower = structure(STRUCTURE_TOWER, 5, 25, {store: {energy: 1000}});
    return Object.assign({
        name: 'W0N1',
        energyState: 3,
        towers: [tower],
        spawns: [],
        labs: [],
        extensions: [],
        structures: [],
        barriers: [],
        controller: null,
    }, extra);
}

function pick(room, hostile) {
    Game.time++;
    return towerController.findBestTarget(room, room.towers, [hostile], {}, []);
}

// Out-healed hostile 3 tiles outside a perimeter rampart: within
// STRUCTURE_THREAT_RANGE of the barrier, outside contact range. Ignored.
{
    const hostile = healerTank(40, 25);
    const rampart = structure('rampart', 37, 25);
    const room = makeRoom({
        spawns: [structure(STRUCTURE_SPAWN, 10, 25)],
        structures: [rampart],
        barriers: [rampart],
    });
    assert.strictEqual(pick(room, hostile), null, 'out-healed hostile outside the perimeter must not be shot');
}

// Out-healed hostile beside a remote owned structure (source link). Ignored.
{
    const hostile = healerTank(40, 25);
    const link = structure('link', 42, 25);
    const room = makeRoom({
        spawns: [structure(STRUCTURE_SPAWN, 10, 25)],
        structures: [link],
    });
    assert.strictEqual(pick(room, hostile), null, 'out-healed hostile near a remote link must not be shot');
}

// Same hostile two tiles from the spawn, inside the base: towers engage.
{
    const hostile = healerTank(40, 25);
    const room = makeRoom({spawns: [structure(STRUCTURE_SPAWN, 38, 25)]});
    const result = pick(room, hostile);
    assert.ok(result && result.target === hostile, 'out-healed hostile inside the base must be shot');
}

console.log('tower-structure-threat-drain.regression: ok');
