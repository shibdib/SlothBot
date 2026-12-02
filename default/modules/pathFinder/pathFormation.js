/*

 * Copyright for Bob "Shibdib" Sardinia - See license file for more information,(c) 2023.

 *

 * Squad formation geometry and squad cost matrices.

 */


const {MATRIX_CACHE, notePath} = require('pathState');
const attackIntel = require('pathAttackIntel');

const {hashStructures, applyLookObstaclesToMatrix, lookObstacleHash} = require('pathUtils');
const {skAvoidCenters, SK_BLOCK_RANGE, SK_BLOCK_COST, SK_EXIT_COST} = require('pathMatrix');

let neighborHashTick = -1;
const neighborHashCache = Object.create(null);

// Room exits never change. Read them through the lifetime roomExits cache
// (globals.Helpers) so describeExits runs once per room, not every search.
function cachedExits(roomName) {
    return typeof global.roomExits === 'function' ? global.roomExits(roomName) : Game.map.describeExits(roomName);
}

function neighborPortalHash(roomName) {
    if (neighborHashTick !== Game.time) {
        neighborHashTick = Game.time;
        for (const key in neighborHashCache) delete neighborHashCache[key];
    }
    if (neighborHashCache[roomName] !== undefined) return neighborHashCache[roomName];
    const exits = cachedExits(roomName);
    if (!exits) {
        neighborHashCache[roomName] = '';
        return '';
    }
    const dirs = [TOP, RIGHT, BOTTOM, LEFT];
    const parts = [];
    for (let i = 0; i < dirs.length; i++) {
        const n = exits[dirs[i]];
        if (!n) continue;
        const room = Game.rooms[n];
        if (!room) {
            parts.push(n);
            continue;
        }
        const lookHash = lookObstacleHash(room);
        const structHash = hashStructures(room.impassibleStructures || []);
        parts.push(lookHash ? `${n}:${structHash}|L:${lookHash}` : `${n}:${structHash}`);
    }
    const hash = parts.join(',');
    neighborHashCache[roomName] = hash;
    return hash;
}

function getSquadMatrix(roomName, orientation = 0, squadSize = 4, creep, attack) {
    const room = Game.rooms[roomName];
    const impassibleHash = room ? hashStructures(room.impassibleStructures || []) : '';
    const lookHash = room ? lookObstacleHash(room) : '';
    const roadHash = room ? hashStructures((room.structures || []).filter(s => s.structureType === STRUCTURE_ROAD)) : '';
    const structuresHash = room
        ? (lookHash ? `${impassibleHash}|L:${lookHash}|R:${roadHash}` : `${impassibleHash}|R:${roadHash}`) || 'static'
        : 'static';
    // Duos path solo. A 3-creep remnant uses the L (two cardinals), not the
    // full 2×2, so a missing corner does not block the step.
    const footprint = squadSize >= 4 ? `q${orientation}` : squadSize === 3 ? `l${orientation}` : 'd';
    const neighborHash = squadSize >= 3 ? neighborPortalHash(roomName) : '';
    const cacheType = `squad_${footprint}_${structuresHash}_${neighborHash}`;
    const matrix = getCachedMatrix(roomName, cacheType, 200, () => buildSquadMatrix(roomName, orientation, squadSize));
    // Tower and breach grids are not part of the 200-tick structure cache.
    // Paint them first so keepers and creeps can only raise the cost after.
    if (attack && (attack.towers || attack.breach)) {
        applyAttackOverlays(matrix, roomName, orientation, squadSize, creep, attack);
    }
    paintSquadKeepers(matrix, roomName, orientation, squadSize, creep);
    // A withdraw path treats hostile bodies as nearly blocked so the squad
    // skirts them. 254 stays walkable; 255 would seal the tile.
    const hostileCost = attack && attack.withdraw ? 254 : 0;
    paintSquadCreeps(matrix, roomName, orientation, squadSize, hostileCost);
    return matrix;
}

/** Same keeper disks as solo pathing, dilated so every squad tile stays outside. */
function paintSquadKeepers(matrix, roomName, orientation, squadSize, creep) {
    const avoid = skAvoidCenters(roomName, creep, null);
    if (!avoid) return;
    const vectors = getFormationVectors(orientation, squadSize);
    const origin = (creep && creep.pos && creep.pos.roomName === roomName) ? creep.pos : null;
    const raise = (x, y, cost) => {
        if (x < 0 || x > 49 || y < 0 || y > 49) return;
        if (origin && x === origin.x && y === origin.y) return;
        if (matrix.get(x, y) < cost) matrix.set(x, y, cost);
    };
    const inflate = (cx, cy, cost) => {
        for (let i = 0; i < vectors.length; i++) raise(cx + vectors[i].x, cy + vectors[i].y, cost);
    };
    const onExit = (x, y) => {
        const dir = avoid.exitDir;
        if (dir === TOP) return y === 0;
        if (dir === BOTTOM) return y === 49;
        if (dir === LEFT) return x === 0;
        if (dir === RIGHT) return x === 49;
        return false;
    };
    if (avoid.rim) {
        const terrain = Game.map.getRoomTerrain(roomName);
        for (let y = 0; y < 50; y++) {
            for (let x = 0; x < 50; x++) {
                if (terrain.get(x, y) === TERRAIN_MASK_WALL) continue;
                const edge = Math.min(x, y, 49 - x, 49 - y);
                if (edge >= 4) inflate(x, y, 40);
            }
        }
        return;
    }
    const centers = avoid.centers;
    for (let i = 0; i < centers.length; i++) {
        const c = centers[i];
        const top = Math.max(0, c.y - SK_BLOCK_RANGE);
        const left = Math.max(0, c.x - SK_BLOCK_RANGE);
        const bottom = Math.min(49, c.y + SK_BLOCK_RANGE);
        const right = Math.min(49, c.x + SK_BLOCK_RANGE);
        for (let y = top; y <= bottom; y++) {
            for (let x = left; x <= right; x++) {
                inflate(x, y, onExit(x, y) ? SK_EXIT_COST : SK_BLOCK_COST);
            }
        }
    }
}

function getCachedMatrix(roomName, type, tickTTL, computeFn) {
    const key = `${roomName}_${type}`;
    if (MATRIX_CACHE[key] && Game.time - MATRIX_CACHE[key].tick < tickTTL) {
        return MATRIX_CACHE[key].matrix.clone();
    }
    const matrix = computeFn();
    MATRIX_CACHE[key] = {matrix, tick: Game.time};
    // Always clone so paintSquadKeepers / paintSquadCreeps cannot bake live
    // disks into the 200-tick structure cache.
    return matrix.clone();
}

/** Stationary / no-MOVE / hostiles change every tick — never cache these. */
function paintSquadCreeps(matrix, roomName, orientation, squadSize, hostileCost) {
    const room = Game.rooms[roomName];
    if (!room) return;
    // Same 200 as a stationary friendly. squadMove will not step onto a
    // hostile body, so a cheap 20 routed the 2×2 through them and the
    // search was thrown away every tick. Withdraw raises that weight.
    const SOFT = 200;
    const HOSTILE = hostileCost > 0 ? hostileCost : 200;
    const vectors = getFormationVectors(orientation, squadSize);
    const raise = (x, y, cost) => {
        if (x < 0 || x > 49 || y < 0 || y > 49) return;
        if (matrix.get(x, y) < cost) matrix.set(x, y, cost);
    };
    const inflate = (cx, cy, cost) => {
        for (let i = 0; i < vectors.length; i++) raise(cx + vectors[i].x, cy + vectors[i].y, cost);
    };
    const paint = (c) => {
        if (!c || !c.pos) return;
        if ((c.my && c.memory && c.memory.other && c.memory.other.stationary)
            || (typeof c.hasActiveBodyparts === 'function' && !c.hasActiveBodyparts(MOVE))) {
            raise(c.pos.x, c.pos.y, SOFT);
            inflate(c.pos.x, c.pos.y, SOFT);
        } else if (!c.my) {
            raise(c.pos.x, c.pos.y, HOSTILE);
            inflate(c.pos.x, c.pos.y, HOSTILE);
        }
    };
    const creeps = room.creeps;
    for (let i = 0; i < creeps.length; i++) paint(creeps[i]);
    const pcs = room.powerCreeps;
    if (pcs) for (let i = 0; i < pcs.length; i++) paint(pcs[i]);
}

function buildSquadMatrix(roomName, orientation, squadSize = 4) {
    const PLAIN = 1, SWAMP = squadSize < 3 ? 1 : 35, EDGE = 10, SOFT = 200, INFLATE = 250,
        IMPASSIBLE = 256;
    // PathFinder treats >= 255 as unwalkable. Inflating obstacles to 250 let a
    // quad path through a 1-tile wall hole; squadMove then rejected the step.
    const FOOTPRINT_BLOCK = 255;
    const matrix = new PathFinder.CostMatrix();
    const terrain = Game.map.getRoomTerrain(roomName);
    const vectors = getFormationVectors(orientation, squadSize);

    const raise = (x, y, cost) => {
        if (x < 0 || x > 49 || y < 0 || y > 49) return;
        if (matrix.get(x, y) < cost) matrix.set(x, y, cost);
    };
    const inflate = (cx, cy, cost) => {
        for (const v of vectors) raise(cx + v.x, cy + v.y, cost);
    };

    for (let y = 0; y < 50; y++) {
        for (let x = 0; x < 50; x++) {
            const tile = terrain.get(x, y);
            matrix.set(x, y, tile === TERRAIN_MASK_WALL ? IMPASSIBLE : tile === TERRAIN_MASK_SWAMP ? SWAMP : PLAIN);
        }
    }

    const room = Game.rooms[roomName];
    // Paint roads before swamp inflate so a swamp-road landing is fatigue 1
    // (raise() only increases, so inflating first would leave cost 35).
    if (room) {
        for (const structure of room.structures) {
            if (!(structure instanceof StructureRoad)) continue;
            if (structure.pos.checkForObstacleStructure()) continue;
            matrix.set(structure.pos.x, structure.pos.y, PLAIN);
        }
    }

    for (let y = 0; y < 50; y++) {
        for (let x = 0; x < 50; x++) {
            const tile = terrain.get(x, y);
            if (tile === TERRAIN_MASK_WALL) inflate(x, y, FOOTPRINT_BLOCK);
            else if (tile === TERRAIN_MASK_SWAMP) {
                inflate(x, y, matrix.get(x, y) <= PLAIN ? PLAIN : SWAMP);
            }
        }
    }

    if (room) {
        for (const structure of room.structures) {
            if (OBSTACLE_OBJECT_TYPES.includes(structure.structureType)) {
                // Duos path 1-wide. A constructed wall at 254 is last-resort
                // smash; an open tunnel stays PLAIN and wins. Quads still
                // treat walls as footprint-blocked so they don't pack a 1-hole.
                if (structure.structureType === STRUCTURE_WALL && squadSize < 3) {
                    matrix.set(structure.pos.x, structure.pos.y, 254);
                } else {
                    matrix.set(structure.pos.x, structure.pos.y, IMPASSIBLE);
                    inflate(structure.pos.x, structure.pos.y, FOOTPRINT_BLOCK);
                }
            } else if (structure instanceof StructureRampart) {
                let friendlyRampart = false;
                try {
                    friendlyRampart = structure.owner && FRIENDLIES.includes(structure.owner.username);
                } catch (e) {
                    friendlyRampart = false;
                }
                if (friendlyRampart) {
                    raise(structure.pos.x, structure.pos.y, SOFT);
                    inflate(structure.pos.x, structure.pos.y, INFLATE);
                } else if (!structure.isPublic) {
                    if (squadSize < 3) {
                        matrix.set(structure.pos.x, structure.pos.y, 254);
                    } else {
                        matrix.set(structure.pos.x, structure.pos.y, IMPASSIBLE);
                        inflate(structure.pos.x, structure.pos.y, FOOTPRINT_BLOCK);
                    }
                }
            } else if (structure instanceof StructurePortal) {
                matrix.set(structure.pos.x, structure.pos.y, IMPASSIBLE);
                inflate(structure.pos.x, structure.pos.y, FOOTPRINT_BLOCK);
            }
        }
        for (const site of room.constructionSites) {
            let friendlySite = false;
            try {
                friendlySite = site.owner && FRIENDLIES.includes(site.owner.username);
            } catch (e) {
            }
            if (friendlySite || OBSTACLE_OBJECT_TYPES.includes(site.structureType)) {
                raise(site.pos.x, site.pos.y, INFLATE);
                inflate(site.pos.x, site.pos.y, INFLATE);
            }
        }

        applyLookObstaclesToMatrix(matrix, room, IMPASSIBLE);
        for (let y = 0; y < 50; y++) {
            for (let x = 0; x < 50; x++) {
                if (matrix.get(x, y) === IMPASSIBLE) inflate(x, y, FOOTPRINT_BLOCK);
            }
        }
    }

    if (squadSize >= 3) {
        inflateNeighborEdges(roomName, inflate, FOOTPRINT_BLOCK, SWAMP, PLAIN);
        blockNonThroughExits(matrix, roomName, FOOTPRINT_BLOCK);
    } else {
        for (let y = 0; y < 50; y++) {
            for (let x = 0; x < 50; x++) {
                if (x <= 1 || x >= 48 || y <= 1 || y >= 48) raise(x, y, EDGE);
            }
        }
    }

    return matrix;
}

// Neighbor landings sit on this room's edge. Inflate that edge so a 2×2
// whose next footprint wraps will not path onto a 1-wide hole or swamp/wall
// landing. Writes 0..49 (the virtual x=50 tile is outside the cost matrix).
function inflateNeighborEdges(roomName, inflate, blockCost, swampCost, roadCost) {
    const exits = cachedExits(roomName);
    if (!exits) return;
    const edges = [
        {room: exits[RIGHT], x: 49, y: null, lx: 0, ly: null},
        {room: exits[LEFT], x: 0, y: null, lx: 49, ly: null},
        {room: exits[BOTTOM], x: null, y: 49, lx: null, ly: 0},
        {room: exits[TOP], x: null, y: 0, lx: null, ly: 49}
    ];
    for (let e = 0; e < edges.length; e++) {
        const edge = edges[e];
        if (!edge.room) continue;
        const terrain = Game.map.getRoomTerrain(edge.room);
        const vis = Game.rooms[edge.room];
        for (let i = 0; i < 50; i++) {
            const lx = edge.lx == null ? i : edge.lx;
            const ly = edge.ly == null ? i : edge.ly;
            const x = edge.x == null ? i : edge.x;
            const y = edge.y == null ? i : edge.y;
            const tile = terrain.get(lx, ly);
            const landing = vis ? new RoomPosition(lx, ly, edge.room) : null;
            if (tile === TERRAIN_MASK_WALL) inflate(x, y, blockCost);
            else if (tile === TERRAIN_MASK_SWAMP) {
                const road = landing && landing.checkForRoad() && !landing.checkForObstacleStructure();
                inflate(x, y, road ? roadCost : swampCost);
            }
            if (landing && landing.checkForImpassible(false, true)) {
                inflate(x, y, blockCost);
            }
        }
    }
}

const THROUGH_WIDTH = 2;
const THROUGH_INLAND = 2;

function tileTerrainOpen(roomName, x, y) {
    if (x < 0 || x > 49 || y < 0 || y > 49) return false;
    if (Game.map.getRoomTerrain(roomName).get(x, y) === TERRAIN_MASK_WALL) return false;
    const room = Game.rooms[roomName];
    if (room && new RoomPosition(x, y, roomName).checkForObstacleStructure()) return false;
    return true;
}

function alongExitPos(dir, along) {
    if (dir === RIGHT) return {x: 49, y: along};
    if (dir === LEFT) return {x: 0, y: along};
    if (dir === TOP) return {x: along, y: 0};
    return {x: along, y: 49};
}

function alongLanding(dir, along) {
    if (dir === RIGHT) return {x: 0, y: along};
    if (dir === LEFT) return {x: 49, y: along};
    if (dir === TOP) return {x: along, y: 49};
    return {x: along, y: 0};
}

function alongInland(dir, along, depth) {
    if (dir === RIGHT) return {x: depth, y: along};
    if (dir === LEFT) return {x: 49 - depth, y: along};
    if (dir === TOP) return {x: along, y: 49 - depth};
    return {x: along, y: depth};
}

// Fatigue is charged for the tile moved onto. A swamp exit tires the blob on
// the tile that teleports, so the next tick cannot step off and they bounce.
// Unseen swamp is closed: checkForRoad needs vision. Inland swamp is open.
function exitTileWalkable(roomName, x, y) {
    if (x < 0 || x > 49 || y < 0 || y > 49) return false;
    const terrain = Game.map.getRoomTerrain(roomName).get(x, y);
    if (terrain === TERRAIN_MASK_WALL) return false;
    const room = Game.rooms[roomName];
    const pos = new RoomPosition(x, y, roomName);
    if (room && pos.checkForObstacleStructure()) return false;
    if (terrain !== TERRAIN_MASK_SWAMP) return true;
    return !!(room && pos.checkForRoad());
}

// 2 consecutive exit tiles whose landings and the next 2 inland tiles are open.
// Plains-then-wall is not a portal — the 2×2 can step on the landing and then
// has nowhere to go except along the exit.
function isSquadThroughPair(fromRoom, nextRoom, dir, along) {
    if (!fromRoom || !nextRoom || !dir) return false;
    for (let w = 0; w < THROUGH_WIDTH; w++) {
        const a = along + w;
        if (a < 1 || a > 48) return false;
        const exit = alongExitPos(dir, a);
        if (!exitTileWalkable(fromRoom, exit.x, exit.y)) return false;
        const land = alongLanding(dir, a);
        if (!exitTileWalkable(nextRoom, land.x, land.y)) return false;
        for (let d = 1; d <= THROUGH_INLAND; d++) {
            const t = alongInland(dir, a, d);
            if (!tileTerrainOpen(nextRoom, t.x, t.y)) return false;
        }
    }
    return true;
}

function exitOnThroughPortal(fromRoom, nextRoom, dir, along) {
    return isSquadThroughPair(fromRoom, nextRoom, dir, along)
        || isSquadThroughPair(fromRoom, nextRoom, dir, along - 1);
}

function blockNonThroughExits(matrix, roomName, blockCost) {
    const exits = cachedExits(roomName);
    if (!exits) return;
    const dirs = [TOP, RIGHT, BOTTOM, LEFT];
    for (let i = 0; i < dirs.length; i++) {
        const dir = dirs[i];
        const nextRoom = exits[dir];
        if (!nextRoom) continue;
        for (let along = 0; along < 50; along++) {
            if (exitOnThroughPortal(roomName, nextRoom, dir, along)) continue;
            const p = alongExitPos(dir, along);
            if (matrix.get(p.x, p.y) < blockCost) matrix.set(p.x, p.y, blockCost);
        }
    }
}

function collectThroughPairs(fromRoom, nextRoom, dir) {
    const pairs = [];
    if (!fromRoom || !nextRoom || !dir) return pairs;
    for (let along = 1; along <= 47; along++) {
        if (isSquadThroughPair(fromRoom, nextRoom, dir, along)) pairs.push(along);
    }
    return pairs;
}

function inlandRoomPos(nextRoom, dir, along, depth) {
    const t = alongInland(dir, along, depth);
    return new RoomPosition(t.x, t.y, nextRoom);
}


// Leader at one corner, followers filling the 2×2 toward the opposite corner.
// 0 NW leader / SE followers (legacy 0)
// 1 SE leader / NW followers (legacy 1)
// 2 NE leader / SW followers
// 3 SW leader / NE followers
const QUAD_FOLLOWER_OFFSETS = {
    0: [{dx: 0, dy: 1}, {dx: 1, dy: 0}, {dx: 1, dy: 1}],
    1: [{dx: 0, dy: -1}, {dx: -1, dy: 0}, {dx: -1, dy: -1}],
    2: [{dx: 0, dy: 1}, {dx: -1, dy: 0}, {dx: -1, dy: 1}],
    3: [{dx: 0, dy: -1}, {dx: 1, dy: 0}, {dx: 1, dy: -1}]
};

function followerOffsets(orientation, squadSize = 4) {
    const all = QUAD_FOLLOWER_OFFSETS[orientation] || QUAD_FOLLOWER_OFFSETS[0];
    if (!(squadSize >= 3)) return [];
    if (squadSize >= 4) return all;
    const out = [];
    for (let i = 0; i < all.length; i++) {
        if (!all[i].dx || !all[i].dy) out.push(all[i]);
    }
    return out;
}

function getFormationVectors(orientation, squadSize = 4) {
    if (!(squadSize >= 3)) return [{x: 0, y: 0}];
    const offsets = followerOffsets(orientation, squadSize);
    const vectors = [{x: 0, y: 0}];
    for (let i = 0; i < offsets.length; i++) {
        vectors.push({x: -offsets[i].dx, y: -offsets[i].dy});
    }
    return vectors;
}

const MOVE_DX = [0, 0, 1, 1, 1, 0, -1, -1, -1];
const MOVE_DY = [0, -1, -1, 0, 1, 1, 1, 0, -1];

// Cardinal step into an adjacent room, or 0 if they do not share an edge.
function exitDirectionTo(fromRoom, toRoom) {
    if (!fromRoom || !toRoom || fromRoom === toRoom) return 0;
    const exits = cachedExits(fromRoom);
    if (!exits) return 0;
    if (exits[TOP] === toRoom) return TOP;
    if (exits[RIGHT] === toRoom) return RIGHT;
    if (exits[BOTTOM] === toRoom) return BOTTOM;
    if (exits[LEFT] === toRoom) return LEFT;
    return 0;
}

// Cardinal OOB uses that exit. Both OOB is a corner diagonal — members of a
// 2×2 wrap into two different rooms — so refuse the step.
function wrapRoomPos(roomName, x, y) {
    if (x >= 0 && x <= 49 && y >= 0 && y <= 49) return {x, y, roomName};
    const exits = cachedExits(roomName);
    if (!exits) return undefined;
    const xOob = x < 0 || x > 49;
    const yOob = y < 0 || y > 49;
    if (xOob && yOob) return undefined;
    if (xOob) {
        const nextRoom = x < 0 ? exits[LEFT] : exits[RIGHT];
        if (!nextRoom) return undefined;
        return {x: x < 0 ? 49 : 0, y: y, roomName: nextRoom};
    }
    if (yOob) {
        const nextRoom = y < 0 ? exits[TOP] : exits[BOTTOM];
        if (!nextRoom) return undefined;
        return {x: x, y: y < 0 ? 49 : 0, roomName: nextRoom};
    }
    return undefined;
}

function offsetPos(leaderPos, dx, dy) {
    if (!leaderPos) return undefined;
    const wrapped = wrapRoomPos(leaderPos.roomName, leaderPos.x + dx, leaderPos.y + dy);
    if (!wrapped) return undefined;
    return new RoomPosition(wrapped.x, wrapped.y, wrapped.roomName);
}

// Next tile after a move, including the matching exit tile in the next room.
function posAfterMove(pos, direction) {
    if (!pos || !(direction >= TOP && direction <= TOP_LEFT)) return undefined;
    return offsetPos(pos, MOVE_DX[direction], MOVE_DY[direction]);
}

function footprintPositions(leaderPos, orientation, squadSize = 4) {
    if (!leaderPos) return null;
    const tiles = [leaderPos];
    const offsets = followerOffsets(orientation, squadSize);
    for (let i = 0; i < offsets.length; i++) {
        const tile = offsetPos(leaderPos, offsets[i].dx, offsets[i].dy);
        if (!tile) return null;
        tiles.push(tile);
    }
    return tiles;
}

function tileBlocked(pos, ignoreCreeps = true) {
    if (!pos) return true;
    const terrain = Game.map.getRoomTerrain(pos.roomName);
    if (terrain.get(pos.x, pos.y) === TERRAIN_MASK_WALL) return true;
    if (Game.rooms[pos.roomName] && pos.checkForImpassible(false, ignoreCreeps)) return true;
    return false;
}

function isFootprintWalkable(leaderPos, orientation, squadSize = 4) {
    const tiles = footprintPositions(leaderPos, orientation, squadSize);
    if (!tiles) return false;
    for (let i = 0; i < tiles.length; i++) {
        if (tileBlocked(tiles[i], true)) return false;
    }
    return true;
}

function onExitTile(pos) {
    return !!(pos && (pos.x === 0 || pos.x === 49 || pos.y === 0 || pos.y === 49));
}

// Off every exit axis at once so a corner landing does not slide along an edge
// and bounce into the wrong neighbor.
function inlandOffExit(pos) {
    if (!pos) return 0;
    const dx = pos.x === 0 ? 1 : pos.x === 49 ? -1 : 0;
    const dy = pos.y === 0 ? 1 : pos.y === 49 ? -1 : 0;
    if (!dx && !dy) return 0;
    for (let d = TOP; d <= TOP_LEFT; d++) {
        if (MOVE_DX[d] === dx && MOVE_DY[d] === dy) return d;
    }
    return 0;
}

function inlandExitDirections(pos) {
    if (!pos) return [];
    const x = pos.x, y = pos.y;
    if (x === 0 && y === 0) return [BOTTOM_RIGHT, RIGHT, BOTTOM];
    if (x === 0 && y === 49) return [TOP_RIGHT, RIGHT, TOP];
    if (x === 49 && y === 0) return [BOTTOM_LEFT, LEFT, BOTTOM];
    if (x === 49 && y === 49) return [TOP_LEFT, LEFT, TOP];
    if (x === 0) return [RIGHT, TOP_RIGHT, BOTTOM_RIGHT];
    if (x === 49) return [LEFT, TOP_LEFT, BOTTOM_LEFT];
    if (y === 0) return [BOTTOM, BOTTOM_LEFT, BOTTOM_RIGHT];
    if (y === 49) return [TOP, TOP_LEFT, TOP_RIGHT];
    return [];
}

// Per-tick lookup caches. Creeps do not move until the tick resolves, so one
// lookFor per tile answers every creep that asks about it this tick.
let tileTick = -1;
let tileCache = Object.create(null);
let powerCache = Object.create(null);

function freshTileCache() {
    if (typeof Game === 'undefined' || typeof Game.time !== 'number') return false;
    if (tileTick !== Game.time) {
        tileTick = Game.time;
        tileCache = Object.create(null);
        powerCache = Object.create(null);
    }
    return true;
}

// A room whose powerCreeps list is known and empty cannot hold one on a tile.
function roomMayHavePowerCreeps(roomName) {
    const room = Game.rooms[roomName];
    const list = room && room.powerCreeps;
    return !(list && typeof list.length === 'number' && list.length === 0);
}

// Creep (ours, hostile, ally or power creep) standing on an in-room tile, or null.
function creepOnTile(pos) {
    if (!pos || typeof pos.lookFor !== 'function') return null;
    if (!(typeof Game !== 'undefined' && Game.rooms && Game.rooms[pos.roomName])) return null;
    const cacheable = freshTileCache();
    const key = cacheable ? pos.roomName + ':' + pos.x + ',' + pos.y : '';
    if (cacheable && key in tileCache) return tileCache[key];
    let found = null;
    const creeps = pos.lookFor(LOOK_CREEPS);
    if (creeps && creeps.length) found = creeps[0];
    else if (typeof LOOK_POWER_CREEPS !== 'undefined') {
        let may = cacheable ? powerCache[pos.roomName] : undefined;
        if (may === undefined) {
            may = roomMayHavePowerCreeps(pos.roomName);
            if (cacheable) powerCache[pos.roomName] = may;
        }
        if (may) {
            const power = pos.lookFor(LOOK_POWER_CREEPS);
            if (power && power.length) found = power[0];
        }
    }
    if (cacheable) tileCache[key] = found;
    return found;
}

function trafficApi() {
    try {
        return require('pathTraffic');
    } catch (e) {
        return null;
    }
}

// Friendly creep that may be asked to leave a tile this tick. `polite` is the
// regular traffic rule (idle waiters and movers yield). The forced pass also
// takes parked / stationary creeps, but never a squad member, a creep in a
// tow, one that cannot move, or one that already acted on a move this tick.
function canBeAskedToStep(occupant, creep, traffic, forced) {
    if (!occupant || occupant === creep || !occupant.my || occupant.spawning) return false;
    if ((occupant.fatigue || 0) > 0) return false;
    if (typeof occupant.hasActiveBodyparts === 'function' && !occupant.hasActiveBodyparts(MOVE)) return false;
    if (typeof occupant.move !== 'function') return false;
    const mem = occupant.memory || {};
    if (mem.trailer || mem.towCreep || mem.towDestination) return false;
    if (traffic && typeof traffic.isBumperCandidate === 'function' && traffic.isBumperCandidate(occupant)) return true;
    if (!forced) return false;
    if (mem.grouped) return false;
    return true;
}

// Ask `occupant` to step off `tilePos`. True when a move was issued.
function shoveOffTile(occupant, tilePos, traffic) {
    if (!traffic || typeof traffic.findYieldDirection !== 'function') return false;
    let dir = null;
    try {
        dir = traffic.findYieldDirection(occupant, tilePos);
    } catch (e) {
        dir = null;
    }
    if (!dir) return false;
    if (occupant.move(dir) !== OK) return false;
    if (typeof traffic.markMoveBlocked === 'function') traffic.markMoveBlocked(occupant);
    return true;
}

/**
 * One rule for every "leave the border" step. Walk `dirs` in preference order and
 * only issue a move that can actually happen:
 *   1. the first tile that is in-room, not an exit, passable and holds no creep;
 *   2. otherwise ask a friendly creep standing on one of those tiles to step off
 *      (polite traffic yield first, then a parked / stationary one), then step in;
 *   3. otherwise issue nothing. A move into an occupied tile fails silently and
 *      the engine carries a creep left on a border tile back across it.
 * Returns true only when this creep's move was issued.
 */
function stepInlandVia(creep, dirs) {
    if (!creep || creep.fatigue || !dirs || !dirs.length) return false;
    // A repeat call this tick with the same candidates already failed: nothing changed.
    const blockedKey = dirs.join(',');
    if (creep._inlandStepBlocked === Game.time && creep._inlandBlockedKey === blockedKey) return false;
    const blocked = [];
    for (let i = 0; i < dirs.length; i++) {
        const next = posAfterMove(creep.pos, dirs[i]);
        if (!next || next.roomName !== creep.pos.roomName || onExitTile(next)) continue;
        if (next.checkForImpassible && next.checkForImpassible(false, true)) continue;
        const occupant = creepOnTile(next);
        if (!occupant) {
            if (creep.move(dirs[i]) === OK) return true;
            continue;
        }
        blocked.push({dir: dirs[i], next, occupant});
    }
    if (!blocked.length) return false;
    const traffic = trafficApi();
    for (let pass = 0; pass < 2; pass++) {
        for (let i = 0; i < blocked.length; i++) {
            const b = blocked[i];
            if (b.shoveFailed) continue;
            if (!canBeAskedToStep(b.occupant, creep, traffic, pass === 1)) continue;
            if (!shoveOffTile(b.occupant, b.next, traffic)) {
                b.shoveFailed = true;
                continue;
            }
            if (creep.move(b.dir) === OK) return true;
        }
    }
    creep._inlandStepBlocked = Game.time;
    creep._inlandBlockedKey = blockedKey;
    return false;
}

// Step off an exit into this room. Last move() wins — call after combat fire.
function stepInlandOffExit(creep) {
    if (!creep) return false;
    return stepInlandVia(creep, inlandExitDirections(creep.pos));
}

// Directions that keep `dir` and lean either side of it. A creep a tile or two
// inside the border steps this way when its first choice is held.
function inlandStepDirections(dir) {
    if (!(dir >= TOP && dir <= TOP_LEFT)) return [];
    const left = dir === TOP ? TOP_LEFT : dir - 1;
    const right = dir === TOP_LEFT ? TOP : dir + 1;
    return [dir, left, right];
}

// Step one tile inland (or along `dir`) with the same occupancy rule.
function stepInland(creep, dir) {
    return stepInlandVia(creep, inlandStepDirections(dir));
}

// One engine step, including a diagonal exit ((49,25) → (0,24)). A cross that
// is not one posAfterMove returns 0. serializePath steps onto the exit tile
// first; a cardinal fallback here spends that waypoint a tile early.
function directionBetween(from, to) {
    if (!from || !to) return 0;
    if (from.roomName === to.roomName) return from.getDirectionTo(to) || 0;
    for (let d = TOP; d <= TOP_LEFT; d++) {
        const n = posAfterMove(from, d);
        if (n && n.x === to.x && n.y === to.y && n.roomName === to.roomName) return d;
    }
    return 0;
}

// Chebyshev range that treats matching exit tiles in neighboring rooms as adjacent.
// A packed 2×2 straddling dest (0,y) / staging (49,y) is range 1, not Infinity.
function formationRange(a, b) {
    if (!a || !b) return Infinity;
    if (a.roomName === b.roomName) {
        return Math.max(Math.abs(a.x - b.x), Math.abs(a.y - b.y));
    }
    const exits = cachedExits(a.roomName);
    if (!exits) return Infinity;
    if (exits[RIGHT] === b.roomName && a.x >= 48 && b.x <= 1) {
        return Math.max(Math.abs((b.x + 50) - a.x), Math.abs(a.y - b.y));
    }
    if (exits[LEFT] === b.roomName && a.x <= 1 && b.x >= 48) {
        return Math.max(Math.abs(a.x - (b.x - 50)), Math.abs(a.y - b.y));
    }
    if (exits[BOTTOM] === b.roomName && a.y >= 48 && b.y <= 1) {
        return Math.max(Math.abs(a.x - b.x), Math.abs((b.y + 50) - a.y));
    }
    if (exits[TOP] === b.roomName && a.y <= 1 && b.y >= 48) {
        return Math.max(Math.abs(a.x - b.x), Math.abs(a.y - (b.y - 50)));
    }
    return Infinity;
}

function isQuadCreep(creep) {
    if (!creep || !creep.memory) return false;
    if ((creep.memory.squadMembers || []).length >= 2) return true;
    if (!creep.memory.groupLeader) return false;
    const leader = Game.getObjectById(creep.memory.groupLeader);
    return !!(leader && (leader.memory.squadMembers || []).length >= 2);
}

// Duo or quad. Solo longbows still hop dest via shibMove.
function isSquadCreep(creep) {
    if (!creep || !creep.memory) return false;
    if ((creep.memory.squadMembers || []).length >= 1) return true;
    // Paired siege duos hop dest via role move(), not shibMove — same 1-at-a-time leak.
    if (creep.memory.role === 'siegeDuo' && creep.memory.partner) return true;
    // waitFor waves (including a remnant whose partners died) never shibMove dest.
    if (creep.memory.misc && creep.memory.misc.waitFor > 1) return true;
    if (!creep.memory.groupLeader) return false;
    const leader = Game.getObjectById(creep.memory.groupLeader);
    return !!(leader && (leader.memory.squadMembers || []).length >= 1);
}

function wouldEnterDest(pos, direction, destRoom) {
    if (!pos || !destRoom || pos.roomName === destRoom) return false;
    const next = posAfterMove(pos, direction);
    return !!(next && next.roomName === destRoom);
}

// Attack-room overlays. A full open-tile tower grid used to cost 130+ CPU
// because it allocated a RoomPosition per sample. This one is integer math,
// cached per room, and built only when a squad is pathing that room.
// Tower energy below the shot cost drops the tower out. A 10-energy shot
// does not: live towers still hit for full falloff damage, so the grid is
// not scaled down while they can fire. Breach ticks are banded so chipping
// a wall does not rebuild the matrix every hit.
const TOWER_COST_DIVISOR = 50;
const TOWER_COST_CAP = 50;
// Heal a stocked T3 quad can spend (two boosted healers). Costs scale by
// TOWER_HEAL_REF / this squad's banded HPS, so that quad still walks the
// short path and a remnant pays enough to go around the dump.
const TOWER_HEAL_REF = 2400;
const HPS_BAND_SIZE = 400;
const BREACH_COST_CAP = 200;
const ATTACK_CACHE_TTL = 500;
const BARRIER_HARD = 65535;

const attackCache = Object.create(null);
const attackStats = {towerBuilds: 0, breachBuilds: 0};

function attackFootprint(orientation, squadSize) {
    return (squadSize >= 4 ? 'q' : squadSize === 3 ? 'l' : 'd') + (orientation || 0);
}

function chebyshev(x1, y1, x2, y2) {
    const dx = x1 > x2 ? x1 - x2 : x2 - x1;
    const dy = y1 > y2 ? y1 - y2 : y2 - y1;
    return dx > dy ? dx : dy;
}

function towerShotPower(range) {
    const power = (typeof TOWER_POWER_ATTACK === 'number') ? TOWER_POWER_ATTACK : 600;
    if (typeof TOWER_POWER_FROM_RANGE === 'function') return TOWER_POWER_FROM_RANGE(range, power);
    const optimal = (typeof TOWER_OPTIMAL_RANGE === 'number') ? TOWER_OPTIMAL_RANGE : 5;
    const falloffRange = (typeof TOWER_FALLOFF_RANGE === 'number') ? TOWER_FALLOFF_RANGE : 20;
    const falloff = (typeof TOWER_FALLOFF === 'number') ? TOWER_FALLOFF : 0.75;
    if (range <= optimal) return power;
    if (range >= falloffRange) return Math.round(power * (1 - falloff));
    const per = falloff / (falloffRange - optimal);
    return Math.round(power * (1 - (range - optimal) * per));
}

function structureEnergy(structure) {
    const store = structure && structure.store;
    if (!store) return 0;
    if (typeof RESOURCE_ENERGY !== 'undefined' && store[RESOURCE_ENERGY] != null) return store[RESOURCE_ENERGY];
    return store.energy || 0;
}

// 0 = cannot shoot. Any higher band can, and those bands share one grid.
function towerEnergyBand(energy) {
    const cost = (typeof TOWER_ENERGY_COST === 'number') ? TOWER_ENERGY_COST : 10;
    return energy >= cost ? 1 : 0;
}

function towerOperateLevel(tower) {
    const effects = tower && tower.effects;
    if (!effects || !effects.length) return 0;
    if (typeof PWR_OPERATE_TOWER === 'undefined') return 0;
    for (let i = 0; i < effects.length; i++) {
        if (effects[i] && effects[i].effect === PWR_OPERATE_TOWER && effects[i].level) return effects[i].level;
    }
    return 0;
}

function towerOperateFactor(level) {
    if (!level || typeof POWER_INFO === 'undefined' || !POWER_INFO[PWR_OPERATE_TOWER]) return 1;
    const table = POWER_INFO[PWR_OPERATE_TOWER].effect;
    if (!table || !table[level - 1]) return 1;
    return 1 + (table[level - 1] / 100);
}

function ownerName(obj) {
    if (!obj) return '';
    if (typeof obj.safeOwnerName === 'function') return obj.safeOwnerName() || '';
    return (obj.owner && obj.owner.username) || '';
}

function ownerFriendly(name) {
    if (!name) return false;
    if (typeof FRIENDLIES !== 'undefined' && FRIENDLIES.includes(name)) return true;
    return false;
}

function roomIsFriendly(room) {
    if (!room) return true;
    if (room.controller && room.controller.my) return true;
    return ownerFriendly(ownerName(room.controller));
}

function cpuTooHotToBuild() {
    if (!Game.cpu || typeof Game.cpu.getUsed !== 'function') return false;
    const limit = Game.cpu.tickLimit || Game.cpu.limit;
    if (!(limit > 0)) return false;
    return Game.cpu.getUsed() > limit - 15;
}

function touchAttackCache() {
    const now = Game.time;
    for (const name in attackCache) {
        const row = attackCache[name];
        if (!row || row.touch + ATTACK_CACHE_TTL < now) delete attackCache[name];
    }
}

function attackRow(roomName) {
    let row = attackCache[roomName];
    if (!row) {
        row = attackCache[roomName] = {touch: Game.time};
        if (Game.time % 50 === 0) touchAttackCache();
    }
    row.touch = Game.time;
    return row;
}

function armedHostileTowers(room) {
    const list = (room && room.towers) || [];
    const out = [];
    for (let i = 0; i < list.length; i++) {
        const tower = list[i];
        if (!tower || !tower.pos) continue;
        const owner = ownerName(tower);
        if (!owner || tower.my || ownerFriendly(owner)) continue;
        out.push(tower);
    }
    return out;
}

function towerGridKey(towers) {
    const parts = [];
    for (let i = 0; i < towers.length; i++) {
        const tower = towers[i];
        parts.push(tower.pos.x + ',' + tower.pos.y + ',' + towerEnergyBand(structureEnergy(tower)) + ',' + towerOperateLevel(tower));
    }
    parts.sort();
    return parts.join('|');
}

function combinedTowerDamage(x, y, towers) {
    let damage = 0;
    for (let i = 0; i < towers.length; i++) {
        const tower = towers[i];
        const band = towerEnergyBand(structureEnergy(tower));
        if (!band) continue;
        const range = chebyshev(x, y, tower.pos.x, tower.pos.y);
        damage += towerShotPower(range) * towerOperateFactor(towerOperateLevel(tower));
    }
    return Math.round(damage);
}

function ensureTowerDamage(room, towers) {
    const row = attackRow(room.name);
    const key = towerGridKey(towers);
    if (row.towerKey === key && row.damage) return row;
    if (cpuTooHotToBuild() && row.damage) return row;
    if (cpuTooHotToBuild()) return null;
    const damage = new Uint16Array(2500);
    let any = false;
    for (let i = 0; i < towers.length; i++) {
        if (towerEnergyBand(structureEnergy(towers[i]))) any = true;
    }
    if (any) {
        for (let y = 0; y < 50; y++) {
            for (let x = 0; x < 50; x++) damage[x + y * 50] = combinedTowerDamage(x, y, towers);
        }
    }
    row.towerKey = key;
    row.damage = damage;
    row.towerByFoot = Object.create(null);
    attackStats.towerBuilds++;
    if (typeof notePath === 'function') notePath('towerMatrix');
    return row;
}

// 0 keeps the unscaled grid (no heal on the body, or a caller that only
// wants the coldest raw tile). 1..8 is this squad's heal, one step per 400.
function hpsBand(hps) {
    if (!(hps > 0)) return 0;
    let band = Math.floor(hps / HPS_BAND_SIZE) + 1;
    if (band > 8) band = 8;
    return band;
}

function bandHeal(band) {
    if (!(band > 0)) return 0;
    return band * HPS_BAND_SIZE;
}

function towerAvoidCost(excess, band) {
    if (!(excess > 0)) return 0;
    let cost;
    const heal = bandHeal(band);
    if (!(heal > 0)) cost = Math.ceil(excess / TOWER_COST_DIVISOR);
    else cost = Math.ceil(excess * TOWER_HEAL_REF / (TOWER_COST_DIVISOR * heal));
    if (cost > TOWER_COST_CAP) cost = TOWER_COST_CAP;
    return cost;
}

function partHealPower(part) {
    if (!part) return 0;
    const type = typeof part === 'string' ? part : part.type;
    const healName = (typeof HEAL !== 'undefined') ? HEAL : 'heal';
    if (type !== healName && type !== 'heal') return 0;
    if (typeof part !== 'string' && !(part.hits > 0)) return 0;
    const power = (typeof HEAL_POWER === 'number') ? HEAL_POWER : 12;
    const boost = typeof part === 'string' ? null : part.boost;
    let mult = 1;
    if (boost && typeof BOOSTS !== 'undefined') {
        const table = (BOOSTS[healName] && BOOSTS[healName][boost]) || (BOOSTS.heal && BOOSTS.heal[boost]);
        if (table && table.heal) mult = table.heal;
    }
    return power * mult;
}

function creepHealPower(creep) {
    const body = creep && creep.body;
    if (!body) return 0;
    let hps = 0;
    for (let i = 0; i < body.length; i++) hps += partHealPower(body[i]);
    return hps;
}

function squadHealPower(creep) {
    if (!creep) return 0;
    if (creep._squadHpsTick === Game.time && creep._squadHps != null) return creep._squadHps;
    let hps = creepHealPower(creep);
    const ids = creep.memory && creep.memory.squadMembers;
    if (ids && typeof Game.getObjectById === 'function') {
        for (let i = 0; i < ids.length; i++) hps += creepHealPower(Game.getObjectById(ids[i]));
    }
    creep._squadHpsTick = Game.time;
    creep._squadHps = hps;
    return hps;
}

// Leader-tile cost is the hottest footprint tile above the coldest anchor,
// scaled by this squad's HPS band. Band 0 is the old unscaled tax.
function dilateTowerCosts(damage, vectors, band) {
    const worst = new Uint16Array(2500);
    let min = 65535;
    let anchors = 0;
    for (let y = 0; y < 50; y++) {
        for (let x = 0; x < 50; x++) {
            let hot = 0;
            let blocked = false;
            for (let v = 0; v < vectors.length; v++) {
                const nx = x + vectors[v].x;
                const ny = y + vectors[v].y;
                if (nx < 0 || nx > 49 || ny < 0 || ny > 49) {
                    blocked = true;
                    break;
                }
                const sample = damage[nx + ny * 50];
                if (sample > hot) hot = sample;
            }
            if (blocked) continue;
            const idx = x + y * 50;
            worst[idx] = hot;
            if (hot < min) min = hot;
            anchors++;
        }
    }
    if (!anchors) min = 0;
    const costs = new Uint8Array(2500);
    for (let i = 0; i < 2500; i++) {
        if (!worst[i] && min > 0) continue;
        const excess = worst[i] - min;
        if (excess <= 0) continue;
        costs[i] = towerAvoidCost(excess, band);
    }
    return {costs, min};
}

function towerCostsFor(room, towers, orientation, squadSize, hps) {
    if (!towers.length) return null;
    const row = ensureTowerDamage(room, towers);
    if (!row || !row.damage) return null;
    const band = hpsBand(hps || 0);
    const foot = attackFootprint(orientation, squadSize) + '|h' + band;
    if (row.towerByFoot[foot]) return row.towerByFoot[foot];
    const dilated = dilateTowerCosts(row.damage, getFormationVectors(orientation, squadSize), band);
    row.towerByFoot[foot] = dilated;
    return dilated;
}

function minAttackTowerDamage(roomName, orientation, squadSize) {
    const room = Game.rooms[roomName];
    if (!room || roomIsFriendly(room)) return 0;
    const towers = armedHostileTowers(room);
    const dilated = towerCostsFor(room, towers, orientation || 0, squadSize || 1);
    // null means the grid was skipped (CPU). Callers must not treat that as
    // a cold room. 0 means every armed tower is empty, or there are none.
    if (!dilated) return -1;
    return dilated.min;
}

function creepPartDps(part) {
    if (!part || !part.hits) return 0;
    const type = part.type;
    const boost = part.boost;
    if (type === ATTACK || type === 'attack') {
        const mult = (boost && typeof BOOSTS !== 'undefined' && BOOSTS[ATTACK] && BOOSTS[ATTACK][boost] && BOOSTS[ATTACK][boost].attack) || 1;
        return ((typeof ATTACK_POWER === 'number') ? ATTACK_POWER : 30) * mult;
    }
    if (type === RANGED_ATTACK || type === 'ranged_attack') {
        const mult = (boost && typeof BOOSTS !== 'undefined' && BOOSTS[RANGED_ATTACK] && BOOSTS[RANGED_ATTACK][boost] && BOOSTS[RANGED_ATTACK][boost].rangedAttack) || 1;
        return ((typeof RANGED_ATTACK_POWER === 'number') ? RANGED_ATTACK_POWER : 10) * mult;
    }
    if (type === WORK || type === 'work') {
        const table = boost && typeof BOOSTS !== 'undefined' && BOOSTS[WORK] && BOOSTS[WORK][boost];
        const mult = (table && (table.dismantle || table.attack)) || 1;
        return ((typeof DISMANTLE_POWER === 'number') ? DISMANTLE_POWER : 50) * mult;
    }
    return 0;
}

function creepAttackDps(creep) {
    const body = creep && creep.body;
    if (!body) return 0;
    let dps = 0;
    for (let i = 0; i < body.length; i++) dps += creepPartDps(body[i]);
    return dps;
}

function squadAttackDps(creep) {
    if (!creep) return 0;
    if (creep._squadDpsTick === Game.time) return creep._squadDps;
    let dps = creepAttackDps(creep);
    const ids = creep.memory && creep.memory.squadMembers;
    if (ids && typeof Game.getObjectById === 'function') {
        for (let i = 0; i < ids.length; i++) dps += creepAttackDps(Game.getObjectById(ids[i]));
    }
    creep._squadDpsTick = Game.time;
    creep._squadDps = dps;
    return dps;
}

function ticksBand(ticks) {
    if (ticks >= 100) return 100 + Math.floor(ticks / 25);
    return Math.floor(ticks / 4);
}

function dpsBand(dps) {
    return Math.floor((dps || 0) / 100);
}

function structureIsRampart(structure) {
    const rampart = (typeof STRUCTURE_RAMPART !== 'undefined') ? STRUCTURE_RAMPART : 'rampart';
    return structure.structureType === rampart || (typeof StructureRampart !== 'undefined' && structure instanceof StructureRampart);
}

function structureIsWall(structure) {
    const wall = (typeof STRUCTURE_WALL !== 'undefined') ? STRUCTURE_WALL : 'constructedWall';
    return structure.structureType === wall;
}

function hostileBarrier(structure) {
    if (!structure || !structure.pos || !(structure.hits > 0)) return false;
    if (structureIsWall(structure)) return true;
    if (!structureIsRampart(structure)) return false;
    if (structure.my || structure.isPublic) return false;
    if (ownerFriendly(ownerName(structure))) return false;
    return true;
}

function hardObstacle(structure) {
    if (!structure || structureIsWall(structure) || structureIsRampart(structure)) return false;
    const type = structure.structureType;
    if (typeof OBSTACLE_OBJECT_TYPES !== 'undefined' && OBSTACLE_OBJECT_TYPES.includes(type)) return true;
    return false;
}

function breachGridKey(structures, dps) {
    const parts = [dpsBand(dps)];
    for (let i = 0; i < structures.length; i++) {
        const structure = structures[i];
        if (!structure || !structure.pos) continue;
        if (hostileBarrier(structure)) {
            const ticks = dps > 0 ? Math.ceil(structure.hits / dps) : 9999;
            parts.push(structure.pos.x + ',' + structure.pos.y + ',b,' + ticksBand(ticks));
        } else if (hardObstacle(structure)) {
            parts.push(structure.pos.x + ',' + structure.pos.y + ',h');
        }
    }
    parts.sort();
    return parts.join('|');
}

function terrainWallAt(terrain, x, y) {
    if (!terrain || x < 0 || x > 49 || y < 0 || y > 49) return false;
    const mask = (typeof TERRAIN_MASK_WALL === 'number') ? TERRAIN_MASK_WALL : 1;
    return terrain.get(x, y) === mask;
}

function ensureBreachTicks(room, dps) {
    const structures = room.structures || [];
    const row = attackRow(room.name);
    const key = breachGridKey(structures, dps);
    if (row.breachKey === key && row.barrier) return row;
    if (cpuTooHotToBuild() && row.barrier) return row;
    if (cpuTooHotToBuild()) return null;
    const barrier = new Uint16Array(2500);
    for (let i = 0; i < structures.length; i++) {
        const structure = structures[i];
        if (!structure || !structure.pos) continue;
        const idx = structure.pos.x + structure.pos.y * 50;
        if (hardObstacle(structure)) {
            barrier[idx] = BARRIER_HARD;
            continue;
        }
        if (!hostileBarrier(structure)) continue;
        const ticks = dps > 0 ? Math.ceil(structure.hits / dps) : BREACH_COST_CAP;
        const sum = barrier[idx] + ticks;
        barrier[idx] = sum > 65000 ? 65000 : sum;
    }
    row.breachKey = key;
    row.barrier = barrier;
    row.breachByFoot = Object.create(null);
    attackStats.breachBuilds++;
    if (typeof notePath === 'function') notePath('breachMatrix');
    return row;
}

function dilateBreachCosts(barrier, vectors, terrain) {
    const costs = new Uint16Array(2500);
    for (let y = 0; y < 50; y++) {
        for (let x = 0; x < 50; x++) {
            let sum = 0;
            let blocked = false;
            for (let v = 0; v < vectors.length; v++) {
                const nx = x + vectors[v].x;
                const ny = y + vectors[v].y;
                if (nx < 0 || nx > 49 || ny < 0 || ny > 49 || terrainWallAt(terrain, nx, ny)) {
                    blocked = true;
                    break;
                }
                const ticks = barrier[nx + ny * 50];
                if (ticks === BARRIER_HARD) {
                    blocked = true;
                    break;
                }
                sum += ticks;
            }
            if (blocked || !(sum > 0)) continue;
            costs[x + y * 50] = sum > BREACH_COST_CAP ? BREACH_COST_CAP : sum;
        }
    }
    return costs;
}

// Defender heat is banded, so a creep shifting on the same rampart does not
// rebuild the hit grid or redilate. Only barrier tiles pick up the extra.
function barrierWithGuard(barrier, room) {
    const extra = attackIntel.guardCoverageCosts(room);
    if (!extra) return barrier;
    const out = new Uint16Array(barrier);
    for (let i = 0; i < 2500; i++) {
        const add = extra[i];
        if (!add || !out[i] || out[i] >= BARRIER_HARD) continue;
        const sum = out[i] + add;
        out[i] = sum > 65000 ? 65000 : sum;
    }
    return out;
}

function breachCostsFor(room, creep, orientation, squadSize) {
    const dps = squadAttackDps(creep);
    if (!(dps > 0)) return null;
    const row = ensureBreachTicks(room, dps);
    if (!row || !row.barrier) return null;
    const guardKey = attackIntel.guardBandKey(room);
    const foot = attackFootprint(orientation, squadSize) + (guardKey ? '|' + guardKey : '');
    if (row.breachByFoot[foot]) return row.breachByFoot[foot];
    let terrain = null;
    if (typeof room.getTerrain === 'function') terrain = room.getTerrain();
    else if (Game.map && typeof Game.map.getRoomTerrain === 'function') terrain = Game.map.getRoomTerrain(room.name);
    const barrier = guardKey ? barrierWithGuard(row.barrier, room) : row.barrier;
    const costs = dilateBreachCosts(barrier, getFormationVectors(orientation, squadSize), terrain);
    row.breachByFoot[foot] = costs;
    return costs;
}

function paintAddedCosts(matrix, costs) {
    if (!costs) return;
    for (let i = 0; i < 2500; i++) {
        const add = costs[i];
        if (!add) continue;
        const x = i % 50;
        const y = (i / 50) | 0;
        const current = matrix.get(x, y);
        if (current >= 255) continue;
        let next = current + add;
        if (next > 254) next = 254;
        if (next !== current) matrix.set(x, y, next);
    }
}

function paintBreachCosts(matrix, costs) {
    if (!costs) return;
    for (let i = 0; i < 2500; i++) {
        const cost = costs[i];
        if (!cost) continue;
        const x = i % 50;
        const y = (i / 50) | 0;
        if (cost < matrix.get(x, y)) matrix.set(x, y, cost);
    }
}

function applyAttackOverlays(matrix, roomName, orientation, squadSize, creep, attack) {
    const room = Game.rooms[roomName];
    if (!room || roomIsFriendly(room)) return;
    if (attack.breach) paintBreachCosts(matrix, breachCostsFor(room, creep, orientation, squadSize));
    if (attack.towers) {
        const dilated = towerCostsFor(room, armedHostileTowers(room), orientation, squadSize, squadHealPower(creep));
        if (dilated) paintAddedCosts(matrix, dilated.costs);
    }
}

function spotRoom(spot) {
    return spot && (spot.roomName || spot.room);
}

function dirFromDelta(dx, dy) {
    for (let d = 1; d <= 8; d++) {
        if (MOVE_DX[d] === dx && MOVE_DY[d] === dy) return d;
    }
    return 0;
}

// One engine step from `from` onto `to`, or 0 when they are not neighbors.
function oneStepDir(from, to) {
    if (!from || !to) return 0;
    const fromRoom = spotRoom(from);
    const toRoom = spotRoom(to);
    if (!fromRoom || !toRoom) return 0;
    if (fromRoom === toRoom) {
        const dx = to.x - from.x;
        const dy = to.y - from.y;
        if (!dx && !dy) return 0;
        if (Math.abs(dx) > 1 || Math.abs(dy) > 1) return 0;
        return dirFromDelta(dx, dy);
    }
    for (let d = 1; d <= 8; d++) {
        const next = posAfterMove({x: from.x, y: from.y, roomName: fromRoom}, d);
        if (next && next.x === to.x && next.y === to.y && next.roomName === toRoom) return d;
    }
    return 0;
}

// Four distinct tiles, one room, one step off every exit. A 2×2 on the
// border rotates somebody into the next room, so it is not a square here.
function quadSquare(spots) {
    if (!spots || spots.length !== 4) return null;
    const room = spotRoom(spots[0]);
    if (!room) return null;
    let minX = 49;
    let minY = 49;
    let maxX = 0;
    let maxY = 0;
    const seen = Object.create(null);
    for (let i = 0; i < 4; i++) {
        const spot = spots[i];
        if (!spot || spotRoom(spot) !== room) return null;
        if (spot.x <= 0 || spot.x >= 49 || spot.y <= 0 || spot.y >= 49) return null;
        const key = spot.x + ',' + spot.y;
        if (seen[key]) return null;
        seen[key] = 1;
        if (spot.x < minX) minX = spot.x;
        if (spot.y < minY) minY = spot.y;
        if (spot.x > maxX) maxX = spot.x;
        if (spot.y > maxY) maxY = spot.y;
    }
    if (maxX !== minX + 1 || maxY !== minY + 1) return null;
    return {x: minX, y: minY, roomName: room};
}

function squareIndex(box, spot) {
    return (spot.x === box.x + 1 ? 1 : 0) + (spot.y === box.y + 1 ? 2 : 0);
}

function squareTile(box, index) {
    return {
        x: box.x + (index === 1 || index === 3 ? 1 : 0),
        y: box.y + (index === 2 || index === 3 ? 1 : 0)
    };
}

// Sum of weapon ranges to the aim. Lower means the dismantle/attack bodies
// sit on the near side of the square. -1 when the square has no weapon.
function weaponRangeSum(at, perm, box, aim) {
    let sum = 0;
    let weapons = 0;
    for (let i = 0; i < 4; i++) {
        if (!at[i] || !at[i].weapon) continue;
        weapons++;
        const tile = squareTile(box, perm[i]);
        const dx = tile.x > aim.x ? tile.x - aim.x : aim.x - tile.x;
        const dy = tile.y > aim.y ? tile.y - aim.y : aim.y - tile.y;
        sum += dx > dy ? dx : dy;
    }
    return weapons ? sum : -1;
}

// Index 0 NW, 1 NE, 2 SW, 3 SE. Each entry is where that corner moves.
const ROTATE_CW = [1, 3, 0, 2];
const ROTATE_CCW = [2, 0, 3, 1];
const ROTATE_FLIP = [3, 2, 1, 0];

function leaderOrientation(box, tile) {
    const east = tile.x === box.x + 1;
    const south = tile.y === box.y + 1;
    if (!east && !south) return 0;
    if (east && south) return 1;
    if (east) return 2;
    return 3;
}

// In-place turn. Stay when the weapons are already on the near side, when
// anyone is fatigued, or when the 2×2 is not a clean inland square.
function planPackedRotation(spots, aim) {
    if (!aim || aim.x == null || aim.y == null || !spots) return null;
    for (let i = 0; i < spots.length; i++) {
        if (spots[i] && spots[i].fatigue) return null;
    }
    const box = quadSquare(spots);
    if (!box) return null;
    const at = [null, null, null, null];
    for (let i = 0; i < spots.length; i++) {
        const idx = squareIndex(box, spots[i]);
        if (at[idx]) return null;
        at[idx] = spots[i];
    }
    const base = weaponRangeSum(at, [0, 1, 2, 3], box, aim);
    if (!(base >= 0)) return null;
    const options = [
        {kind: 'cw', perm: ROTATE_CW},
        {kind: 'ccw', perm: ROTATE_CCW},
        {kind: 'flip', perm: ROTATE_FLIP}
    ];
    let best = null;
    let bestScore = base;
    for (let i = 0; i < options.length; i++) {
        const score = weaponRangeSum(at, options[i].perm, box, aim);
        if (score < bestScore) {
            bestScore = score;
            best = options[i];
        }
    }
    if (!best) return null;
    const moves = [];
    let orientation = 0;
    for (let i = 0; i < 4; i++) {
        const tile = squareTile(box, best.perm[i]);
        moves.push({
            id: at[i].id,
            dir: dirFromDelta(tile.x - at[i].x, tile.y - at[i].y)
        });
        if (at[i].leader) orientation = leaderOrientation(box, tile);
    }
    return {kind: best.kind, moves: moves, orientation: orientation};
}

// Heading with the most ranged-mass weight inside range 3 of the square.
// The aim sits a few tiles outside the center so the near edge is obvious.
function massAttackAim(cx, cy, members, hostiles) {
    const bodies = members || [];
    const list = hostiles || [];
    let dx = 0;
    let dy = 0;
    let total = 0;
    for (let i = 0; i < list.length; i++) {
        const hostile = list[i];
        if (!hostile) continue;
        let weight = 0;
        for (let m = 0; m < bodies.length; m++) {
            const body = bodies[m];
            if (!body) continue;
            const rx = body.x > hostile.x ? body.x - hostile.x : hostile.x - body.x;
            const ry = body.y > hostile.y ? body.y - hostile.y : hostile.y - body.y;
            const range = rx > ry ? rx : ry;
            const add = range <= 1 ? 10 : range === 2 ? 4 : range === 3 ? 1 : 0;
            if (add > weight) weight = add;
        }
        if (!weight) continue;
        dx += (hostile.x - cx) * weight;
        dy += (hostile.y - cy) * weight;
        total += weight;
    }
    if (!total || (!dx && !dy)) return null;
    const sx = dx > 0 ? 1 : dx < 0 ? -1 : 0;
    const sy = dy > 0 ? 1 : dy < 0 ? -1 : 0;
    return {x: Math.round(cx) + sx * 4, y: Math.round(cy) + sy * 4};
}

// One step back onto the previous square. The anchor tile has to be in
// `dest`. A step that leaves dest, or that is not a single neighbor, is
// dropped — on an exit that is what keeps the split from growing. Null when
// nobody has a safe one-tile revert.
function planRevertSteps(members, anchor, dest) {
    if (!dest || !members || !members.length || !anchor || !anchor.length) return null;
    const byId = Object.create(null);
    for (let i = 0; i < anchor.length; i++) {
        if (anchor[i] && anchor[i].id) byId[anchor[i].id] = anchor[i];
    }
    const moves = [];
    let any = false;
    for (let i = 0; i < members.length; i++) {
        const member = members[i];
        if (!member) continue;
        const spot = byId[member.id];
        if (!spot || spotRoom(spot) !== dest
            || (member.x === spot.x && member.y === spot.y && spotRoom(member) === dest)) {
            moves.push({id: member.id, dir: 0});
            continue;
        }
        const dir = oneStepDir(member, spot);
        const next = dir ? posAfterMove({x: member.x, y: member.y, roomName: spotRoom(member)}, dir) : null;
        // Landing outside dest is a hop off the edge. Refuse it.
        if (!dir || !next || next.roomName !== dest) {
            moves.push({id: member.id, dir: 0});
            continue;
        }
        moves.push({id: member.id, dir: dir});
        any = true;
    }
    return any ? moves : null;
}

// One step that lands in `dest` and gets closer to `to`. Claimed tiles and
// the exit (when it would leave dest) are not used.
function closerDirInDest(from, to, dest, claimed) {
    if (!from || !to || !dest) return 0;
    const fromRoom = spotRoom(from);
    let best = 0;
    let bestDist = fromRoom === dest ? chebyshev(from.x, from.y, to.x, to.y) : 99;
    for (let d = 1; d <= 8; d++) {
        const next = posAfterMove({x: from.x, y: from.y, roomName: fromRoom}, d);
        if (!next || next.roomName !== dest) continue;
        const key = next.x + ',' + next.y + ',' + next.roomName;
        if (claimed && claimed[key]) continue;
        const dist = chebyshev(next.x, next.y, to.x, to.y);
        if (dist < bestDist) {
            bestDist = dist;
            best = d;
        }
    }
    return best;
}

// Greedy steps onto an inland 2×2. `pad` is the NW corner, in `dest`.
function planPadSteps(members, pad, dest) {
    if (!dest || !pad || !members || !members.length) return null;
    const slots = [
        {x: pad.x, y: pad.y, roomName: dest},
        {x: pad.x + 1, y: pad.y, roomName: dest},
        {x: pad.x, y: pad.y + 1, roomName: dest},
        {x: pad.x + 1, y: pad.y + 1, roomName: dest}
    ];
    const pairs = [];
    for (let m = 0; m < members.length; m++) {
        const member = members[m];
        if (!member) continue;
        for (let s = 0; s < slots.length; s++) {
            const slot = slots[s];
            const same = spotRoom(member) === dest;
            const dist = same ? chebyshev(member.x, member.y, slot.x, slot.y) : 50 + s;
            pairs.push({m: m, s: s, dist: dist});
        }
    }
    pairs.sort(function (a, b) { return a.dist - b.dist; });
    const usedM = Object.create(null);
    const usedS = Object.create(null);
    const assign = [];
    for (let i = 0; i < pairs.length; i++) {
        const pair = pairs[i];
        if (usedM[pair.m] || usedS[pair.s]) continue;
        usedM[pair.m] = 1;
        usedS[pair.s] = 1;
        assign.push(pair);
    }
    assign.sort(function (a, b) { return a.dist - b.dist; });
    const claimed = Object.create(null);
    for (let i = 0; i < members.length; i++) {
        const member = members[i];
        if (member && spotRoom(member) === dest) claimed[member.x + ',' + member.y + ',' + dest] = 1;
    }
    const moves = [];
    let any = false;
    for (let i = 0; i < assign.length; i++) {
        const pair = assign[i];
        const member = members[pair.m];
        const slot = slots[pair.s];
        if (spotRoom(member) === dest && member.x === slot.x && member.y === slot.y) {
            moves.push({id: member.id, dir: 0});
            continue;
        }
        delete claimed[member.x + ',' + member.y + ',' + spotRoom(member)];
        const dir = closerDirInDest(member, slot, dest, claimed);
        const next = dir ? posAfterMove({x: member.x, y: member.y, roomName: spotRoom(member)}, dir) : null;
        // Same rule as the revert: never take a step whose landing is outside dest.
        if (!dir || !next || next.roomName !== dest) {
            if (spotRoom(member) === dest) claimed[member.x + ',' + member.y + ',' + dest] = 1;
            moves.push({id: member.id, dir: 0});
            continue;
        }
        claimed[next.x + ',' + next.y + ',' + next.roomName] = 1;
        moves.push({id: member.id, dir: dir});
        any = true;
    }
    return any ? moves : null;
}

function clearAttackOverlayCache() {
    for (const name in attackCache) delete attackCache[name];
    attackStats.towerBuilds = 0;
    attackStats.breachBuilds = 0;
}

function attackOverlayStats() {
    return {towerBuilds: attackStats.towerBuilds, breachBuilds: attackStats.breachBuilds};
}

module.exports = {

    QUAD_FOLLOWER_OFFSETS,

    followerOffsets,

    getFormationVectors,

    getSquadMatrix,

    getCachedMatrix,

    buildSquadMatrix,

    exitDirectionTo,

    posAfterMove,

    wrapRoomPos,

    offsetPos,

    footprintPositions,

    tileBlocked,

    isFootprintWalkable,

    isSquadThroughPair,

    collectThroughPairs,

    THROUGH_INLAND,

    inlandRoomPos,

    directionBetween,

    onExitTile,

    inlandOffExit,

    stepInlandOffExit,
    stepInland,
    stepInlandVia,

    formationRange,

    isQuadCreep,

    isSquadCreep,

    wouldEnterDest,

    towerEnergyBand,

    combinedTowerDamage,

    minAttackTowerDamage,

    hpsBand,

    squadHealPower,

    quadSquare,

    planPackedRotation,

    massAttackAim,

    planRevertSteps,

    planPadSteps,

    applyAttackOverlays,

    clearAttackOverlayCache,

    attackOverlayStats,

    squadAttackDps,

};
