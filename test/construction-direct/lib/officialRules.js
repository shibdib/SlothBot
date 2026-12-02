'use strict';
/**
 * Official Screeps mechanics used by the construction checker.
 * Sources of truth:
 *   - github.com/screeps/engine  src/processor/intents/towers/attack.js
 *   - github.com/screeps/engine  src/utils.js  checkConstructionSite
 *   - github.com/screeps/engine  src/game/rooms.js  createConstructionSite
 *   - docs.screeps.com / wiki.screepspl.us StructureTower
 *
 * Fallback constants match the official engine when the live C object is absent.
 */

const FALLBACK = {
    TOWER_POWER_ATTACK: 600,
    TOWER_OPTIMAL_RANGE: 5,
    TOWER_FALLOFF_RANGE: 20,
    TOWER_FALLOFF: 0.75,
    TERRAIN_MASK_WALL: 1,
    TERRAIN_MASK_SWAMP: 2,
    LAB_RANGE: 2,
    CONTROLLER_STRUCTURES: {
        spawn:        {8: 3},
        extension:    {8: 60},
        road:         {8: 2500},
        constructedWall: {8: 2500},
        rampart:      {8: 2500},
        link:         {8: 6},
        storage:      {8: 1},
        tower:        {8: 6},
        observer:     {8: 1},
        powerSpawn:   {8: 1},
        extractor:    {8: 1},
        lab:          {8: 10},
        terminal:     {8: 1},
        container:    {8: 5},
        nuker:        {8: 1},
        factory:      {8: 1},
    },
    // hitsMax used when completing sites (walls/ramparts complete at 1 hit)
    HITS: {
        spawn: 5000,
        extension: 1000,
        road: 5000,
        constructedWall: 300000000,
        rampart: 300000000,
        link: 1000,
        storage: 10000,
        tower: 3000,
        observer: 500,
        powerSpawn: 5000,
        extractor: 500,
        lab: 500,
        terminal: 3000,
        container: 250000,
        nuker: 1000,
        factory: 1000,
    },
    STORE_CAPACITY: {
        spawn: 300,
        extension: 50,
        tower: 1000,
        link: 800,
        storage: 1000000,
        terminal: 300000,
        container: 2000,
        lab: 3000,
        factory: 50000,
        powerSpawn: 5000,
        nuker: 0,
    },
};

const OBSTACLE_STRUCTURE_TYPES = new Set([
    'spawn', 'extension', 'link', 'storage', 'observer', 'tower',
    'powerSpawn', 'powerBank', 'lab', 'terminal', 'factory', 'nuker',
    'constructedWall', 'invaderCore',
]);

const WALKABLE_STRUCTURE_TYPES = new Set(['road', 'rampart', 'container']);

const NATURAL_OBSTACLES = new Set(['source', 'mineral', 'deposit', 'controller']);

// Allowed same-tile pairs (order-independent). Official: rampart stacks with
// any structure; road+container may share a tile; road+rampart; container+rampart.
function overlapAllowed(a, b) {
    if (a === b) return false;
    if (a === 'rampart' || b === 'rampart') return true;
    const pair = [a, b].sort().join('+');
    return pair === 'container+road';
}

/**
 * Official tower attack damage at Chebyshev range.
 * engine/src/processor/intents/towers/attack.js
 */
function towerAttackPower(range, C) {
    const P = (C && C.TOWER_POWER_ATTACK) || FALLBACK.TOWER_POWER_ATTACK;
    const OPT = (C && C.TOWER_OPTIMAL_RANGE) || FALLBACK.TOWER_OPTIMAL_RANGE;
    const FALL_R = (C && C.TOWER_FALLOFF_RANGE) || FALLBACK.TOWER_FALLOFF_RANGE;
    const FALL = (C && C.TOWER_FALLOFF) || FALLBACK.TOWER_FALLOFF;
    let r = range;
    let amount = P;
    if (r > OPT) {
        if (r > FALL_R) r = FALL_R;
        amount -= amount * FALL * (r - OPT) / (FALL_R - OPT);
    }
    return Math.floor(amount);
}

function chebyshev(ax, ay, bx, by) {
    return Math.max(Math.abs(ax - bx), Math.abs(ay - by));
}

function terrainCodeAt(terrain, x, y) {
    if (x < 0 || y < 0 || x > 49 || y > 49 || !terrain) return 1;
    const ch = terrain[y * 50 + x];
    if (typeof ch === 'number') return ch & 3;
    if (typeof ch === 'string') {
        if (ch === '1' || ch === 'wall') return 1;
        if (ch === '2' || ch === 'swamp') return 2;
        if (ch === '0' || ch === 'plain') return 0;
        const code = ch.charCodeAt(0);
        if (code === 1 || code === 2 || code === 0) return code;
        const n = Number(ch);
        if (n === 0 || n === 1 || n === 2) return n;
    }
    return 0;
}

function isTerrainWall(terrain, x, y) {
    return (terrainCodeAt(terrain, x, y) & 1) !== 0;
}

/**
 * Official checkConstructionSite against a terrain buffer/string.
 * engine/src/utils.js — terrain branch.
 * Roads may sit on walls; extractors may sit on walls (mineral).
 * Non-road, non-container structures on the inner ring (x/y = 1 or 48) are
 * illegal if any of the three adjacent outer-ring tiles is not a wall
 * (i.e. the tile is adjacent to an exit).
 * The objects branch also rejects every structure on the outer ring
 * (x/y <= 0 or >= 49), including roads.
 */
function officialTerrainPlacementOk(terrain, structureType, x, y) {
    if (x <= 0 || y <= 0 || x >= 49 || y >= 49) return false;
    if (structureType !== 'road' && structureType !== 'container' &&
        (x === 1 || x === 48 || y === 1 || y === 48)) {
        let borderTiles;
        if (x === 1) borderTiles = [[0, y - 1], [0, y], [0, y + 1]];
        if (x === 48) borderTiles = [[49, y - 1], [49, y], [49, y + 1]];
        if (y === 1) borderTiles = [[x - 1, 0], [x, 0], [x + 1, 0]];
        if (y === 48) borderTiles = [[x - 1, 49], [x, 49], [x + 1, 49]];
        for (const [bx, by] of borderTiles) {
            if (bx < 0 || by < 0 || bx > 49 || by > 49) continue;
            if (!isTerrainWall(terrain, bx, by)) return false;
        }
    }
    if (structureType === 'extractor') return true;
    if (structureType !== 'road' && isTerrainWall(terrain, x, y)) return false;
    return true;
}

function rcl8Count(type, C) {
    const table = (C && C.CONTROLLER_STRUCTURES && C.CONTROLLER_STRUCTURES[type])
        || FALLBACK.CONTROLLER_STRUCTURES[type];
    if (!table) return 0;
    return table[8] || 0;
}

/**
 * Hub + controller + two economy slots + one dump per source.
 * 1-source rooms therefore want 5; 2-source rooms want the RCL8 cap of 6.
 * Do not pad a dummy 6th link on a 1-source room.
 */
function expectedLinkCount(sourceCount, C) {
    const cap = rcl8Count('link', C) || 6;
    const n = sourceCount > 0 ? sourceCount : 0;
    return Math.min(cap, 4 + n);
}

function hitsFor(type, C) {
    if (C) {
        const map = {
            spawn: C.SPAWN_HITS,
            extension: C.EXTENSION_HITS,
            road: C.ROAD_HITS,
            constructedWall: C.WALL_HITS,
            rampart: C.RAMPART_HITS,
            link: C.LINK_HITS,
            storage: C.STORAGE_HITS,
            tower: C.TOWER_HITS,
            observer: C.OBSERVER_HITS,
            powerSpawn: C.POWER_SPAWN_HITS,
            extractor: C.EXTRACTOR_HITS,
            lab: C.LAB_HITS,
            terminal: C.TERMINAL_HITS,
            container: C.CONTAINER_HITS,
            nuker: C.NUKER_HITS,
            factory: C.FACTORY_HITS,
        };
        if (map[type]) return map[type];
    }
    return FALLBACK.HITS[type] || 1000;
}

function storeCapacity(type, C) {
    if (C) {
        const map = {
            spawn: C.SPAWN_ENERGY_CAPACITY,
            extension: C.EXTENSION_ENERGY_CAPACITY,
            tower: C.TOWER_CAPACITY,
            link: C.LINK_CAPACITY,
            storage: C.STORAGE_CAPACITY,
            terminal: C.TERMINAL_CAPACITY,
            container: C.CONTAINER_CAPACITY,
            lab: C.LAB_MINERAL_CAPACITY,
            factory: C.FACTORY_CAPACITY,
            powerSpawn: C.POWER_SPAWN_ENERGY_CAPACITY,
        };
        if (map[type] != null) return map[type];
    }
    return FALLBACK.STORE_CAPACITY[type] || 0;
}

module.exports = {
    FALLBACK,
    OBSTACLE_STRUCTURE_TYPES,
    WALKABLE_STRUCTURE_TYPES,
    NATURAL_OBSTACLES,
    overlapAllowed,
    towerAttackPower,
    chebyshev,
    terrainCodeAt,
    isTerrainWall,
    officialTerrainPlacementOk,
    rcl8Count,
    expectedLinkCount,
    hitsFor,
    storeCapacity,
};
