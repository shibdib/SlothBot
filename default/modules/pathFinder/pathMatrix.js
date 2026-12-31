/*

 * Copyright for Bob "Shibdib" Sardinia - See license file for more information,(c) 2023.

 *

 * Cost matrix construction for PathFinder.

 */

const profiler = require('tools.profiler');
const {MATRIX_CACHE, ROOM_BASE_MATRIX_CACHE, notePath} = require('pathState');

const {hashStructures, applyLookObstaclesToMatrix, lookObstacleHash, creepTravelRoom} = require('pathUtils');
const {isHomeRoomYieldingSquad, getOccupancyPaint} = require('pathTraffic');
const skThreat = require('skThreat');

// Terrain never changes. Structure-hash misses used to re-walk 2500 tiles.
const TERRAIN_MATRIX = Object.create(null);

function terrainMatrixKey(roomName, plainCost, swampCost, flee) {
    return `${roomName}_${plainCost}_${swampCost}_${flee ? 1 : 0}`;
}

function cloneTerrainMatrix(roomName, plainCost, swampCost, flee) {
    const key = terrainMatrixKey(roomName, plainCost, swampCost, flee);
    const cached = TERRAIN_MATRIX[key];
    if (cached) {
        const copy = cached.clone();
        copy._terrainClone = 1;
        return copy;
    }
    const matrix = new PathFinder.CostMatrix();
    const terrain = Game.map.getRoomTerrain(roomName);
    for (let y = 0; y < 50; y++) {
        for (let x = 0; x < 50; x++) {
            const tile = terrain.get(x, y);
            if (tile === TERRAIN_MASK_WALL) {
                matrix.set(x, y, 256);
            } else if (x === 0 || x === 49 || y === 0 || y === 49) {
                matrix.set(x, y, flee ? 1 : 10);
            } else if (tile === TERRAIN_MASK_SWAMP) {
                matrix.set(x, y, swampCost);
            } else {
                matrix.set(x, y, plainCost);
            }
        }
    }
    TERRAIN_MATRIX[key] = sealSharedMatrix(matrix);
    const copy = matrix.clone();
    copy._terrainClone = 1;
    return copy;
}

// The cached base is shared. set() must not write its bits. PathFinder reads
// `_bits` off a real CostMatrix, so the guard is a CostMatrix that clones on
// the first set() instead of a plain object PathFinder would ignore.
function sealSharedMatrix(matrix) {
    if (!matrix || matrix._sealed || typeof matrix.set !== 'function') return matrix;
    // Structure bases are built from a terrain clone. _terrainClone means
    // "already private" to getMatrix, so a shared matrix must not keep it.
    delete matrix._terrainClone;
    matrix._sealed = 1;
    matrix.set = function sharedSet() {
        throw new Error('shared CostMatrix');
    };
    return matrix;
}

function cowMatrix(base) {
    if (!base || typeof base.clone !== 'function' || (base._terrainClone && !base._sealed)) return base;
    let copy = null;
    const proto = (typeof PathFinder !== 'undefined' && PathFinder.CostMatrix)
        ? PathFinder.CostMatrix.prototype : null;
    const wrapper = proto ? Object.create(proto) : {};
    wrapper.get = function (x, y) {
        return (copy || base).get(x, y);
    };
    wrapper.set = function (x, y, cost) {
        if (!copy) {
            copy = base.clone();
            notePath('matrixClones');
        }
        return copy.set(x, y, cost);
    };
    wrapper.clone = function () {
        return (copy || base).clone();
    };
    wrapper.serialize = function () {
        if (copy) return copy.serialize();
        return base.serialize();
    };
    Object.defineProperty(wrapper, '_bits', {
        get: function () { return (copy || base)._bits; },
        enumerable: true,
    });
    return wrapper;
}

function creepMoveFlags(creep) {
    if (!(creep instanceof Creep)) {
        return {hasAttack: false, hasWork: false, hasRanged: false};
    }
    if (creep._moveFlagsTick === Game.time && creep._moveFlags) return creep._moveFlags;
    const flags = {
        hasAttack: creep.hasActiveBodyparts(ATTACK),
        hasWork: creep.hasActiveBodyparts(WORK),
        hasRanged: creep.hasActiveBodyparts(RANGED_ATTACK),
    };
    creep._moveFlagsTick = Game.time;
    creep._moveFlags = flags;
    return flags;
}

// Body size changes plainCost, so several stamps share one room per tick.
// Sorting every wall/rampart again for each stamp was pure overhead.
let obstacleHashTick = -1;
const obstacleHashByRoom = Object.create(null);

function roomObstacleHash(room) {
    if (!room) return 'no-room';
    if (obstacleHashTick !== Game.time) {
        obstacleHashTick = Game.time;
        for (const key in obstacleHashByRoom) delete obstacleHashByRoom[key];
    }
    const cached = obstacleHashByRoom[room.name];
    if (cached !== undefined) return cached;
    const obstacles = room.impassibleStructures || [];
    const sites = room.constructionSites || [];
    let list = obstacles;
    if (sites.length) {
        const extra = [];
        for (let i = 0; i < sites.length; i++) {
            const site = sites[i];
            if (site && OBSTACLE_OBJECT_TYPES.includes(site.structureType)) extra.push(site);
        }
        if (extra.length) list = obstacles.concat(extra);
    }
    // impassibleStructures already includes hostile ramparts. The look hash
    // repeats that walk and only adds tiles room.structures missed, which is
    // the native-look path. Official rooms pay the obstacle stamp once.
    let structuresHash = hashStructures(list) || 'no-obstacles';
    if (global.USE_NATIVE_LOOK_OBSTACLES) {
        const lookHash = lookObstacleHash(room);
        if (lookHash) structuresHash = `${structuresHash}|L:${lookHash}`;
    }
    obstacleHashByRoom[room.name] = structuresHash;
    return structuresHash;
}

let matrixPruneAt = 0;

function pruneMatrixCache() {
    if (Game.time < matrixPruneAt) return;
    const remain = ((Game.cpu && Game.cpu.tickLimit) || 500) - Game.cpu.getUsed();
    if (remain < 50) {
        matrixPruneAt = Game.time + 1;
        return;
    }
    matrixPruneAt = Game.time + 250;
    // 500 is the longest MATRIX_CACHE TTL (safe-room base). Younger entries
    // are still live for squads (200) and threat rooms (150).
    const now = Game.time;
    for (const key in MATRIX_CACHE) {
        const entry = MATRIX_CACHE[key];
        if (!entry || now - (entry.tick || 0) >= 500) delete MATRIX_CACHE[key];
    }
}

function getBaseMatrix(roomName, creep, options) {
    const room = Game.rooms[roomName];
    const flags = creepMoveFlags(creep);
    const noWallWrecker = !(creep instanceof Creep)
        || !!(INTEL[roomName]?.owner && FRIENDLIES.includes(INTEL[roomName].owner))
        || (!flags.hasAttack && !flags.hasWork);
    // Terrain type follows move weight. Wall wrecking only changes wall/rampart
    // costs so fatigued combat still prefers roads.
    const type = options.offRoad || options.tunnel ? 3 : options.ignoreRoads ? 2 : options.squad ? 4 : 1;

    let plainCost, swampCost, roadCost;
    switch (type) {
        case 2:
            plainCost = 1;
            swampCost = 25;
            roadCost = 1;
            break;
        case 3:
            plainCost = 1;
            swampCost = 1;
            roadCost = 1;
            break;
        default:
            plainCost = Math.ceil(2 + (creep instanceof Creep ? (creep.store.getCapacity() / 50) * 0.1 : 0));
            swampCost = plainCost * 5;
            roadCost = 1;
    }

    // Keeper disks are painted per search (they move). Keep them out of this stamp
    // so the structure matrix stays shared.
    const cacheStamp = `${type}_${noWallWrecker}_${plainCost}_${swampCost}_${roadCost}_${!!options.tunnel}`;

    // Same-tick reuse before hashing structures. One stamp per room per tick;
    // the hash itself is cached for the tick in roomObstacleHash.
    if (ROOM_BASE_MATRIX_CACHE[roomName] &&
        ROOM_BASE_MATRIX_CACHE[roomName].tick === Game.time &&
        ROOM_BASE_MATRIX_CACHE[roomName].stamp === cacheStamp) {
        return sealSharedMatrix(ROOM_BASE_MATRIX_CACHE[roomName].matrix);
    }

    pruneMatrixCache();

    const remain = ((Game.cpu && Game.cpu.tickLimit) || 500) - Game.cpu.getUsed();
    if (remain < 40) {
        return cloneTerrainMatrix(roomName, plainCost, swampCost, !!options.flee);
    }

    const structuresHash = roomObstacleHash(room);
    const baseKey = `${roomName}_base_${cacheStamp}_${structuresHash}`;

    // MATRIX_CACHE fallback with smarter TTL
    const ttl = INTEL[roomName]?.threatLevel ? 150 : 500;   // 500 ticks in safe rooms
    if (MATRIX_CACHE[baseKey] && Game.time - MATRIX_CACHE[baseKey].tick < ttl) {
        ROOM_BASE_MATRIX_CACHE[roomName] = {
            matrix: MATRIX_CACHE[baseKey].matrix,
            tick: Game.time,
            hash: structuresHash,
            stamp: cacheStamp
        };
        return sealSharedMatrix(MATRIX_CACHE[baseKey].matrix);
    }

    // Build once — terrain clone + structure overlay.
    const matrix = cloneTerrainMatrix(roomName, plainCost, swampCost, !!options.flee);

    if (room) {
        const structs = room.structures || [];
        const blocked = Object.create(null);
        const walkRampart = Object.create(null);
        const roads = [];
        const containers = [];
        const hostiles = !!(room.hostileCreeps && room.hostileCreeps.length);

        for (let i = 0; i < structs.length; i++) {
            const structure = structs[i];
            const pos = structure.pos;
            const type = structure.structureType;
            const key = pos.x + ',' + pos.y;

            if (OBSTACLE_OBJECT_TYPES.includes(type)) {
                if (type === STRUCTURE_WALL && !noWallWrecker) matrix.set(pos.x, pos.y, 254);
                else matrix.set(pos.x, pos.y, 256);
                blocked[key] = 1;
                continue;
            }
            if (type === STRUCTURE_RAMPART) {
                let myRampart = false;
                let friendlyRampart = false;
                try {
                    myRampart = structure.my || structure.isPublic;
                    friendlyRampart = structure.owner && FRIENDLIES.includes(structure.owner.username);
                } catch (e) { /* treat as blocked */
                }
                if (myRampart) walkRampart[key] = hostiles ? roadCost : 1;
                else if (friendlyRampart) walkRampart[key] = 150;
                else {
                    matrix.set(pos.x, pos.y, noWallWrecker ? 256 : 254);
                    blocked[key] = 1;
                }
                continue;
            }
            if (type === STRUCTURE_ROAD) {
                roads.push(pos);
                continue;
            }
            if (type === STRUCTURE_PORTAL) {
                matrix.set(pos.x, pos.y, 200);
                continue;
            }
            if (type === STRUCTURE_CONTAINER) {
                containers.push(pos);
                continue;
            }
            matrix.set(pos.x, pos.y, 255);
            blocked[key] = 1;
        }

        for (let i = 0; i < roads.length; i++) {
            const pos = roads[i];
            const key = pos.x + ',' + pos.y;
            if (blocked[key]) continue;
            let cost = roadCost;
            if (hostiles && walkRampart[key] != null) cost = Math.max(1, Math.round(roadCost * 0.5));
            matrix.set(pos.x, pos.y, cost);
        }
        for (const key in walkRampart) {
            if (blocked[key]) continue;
            const parts = key.split(',');
            const x = parts[0] | 0;
            const y = parts[1] | 0;
            const current = matrix.get(x, y);
            if (current >= 254) continue;
            if (current === roadCost) continue;
            matrix.set(x, y, walkRampart[key]);
        }
        for (let i = 0; i < containers.length; i++) {
            const pos = containers[i];
            if (blocked[pos.x + ',' + pos.y]) continue;
            if (matrix.get(pos.x, pos.y) === roadCost) continue;
            matrix.set(pos.x, pos.y, 75);
        }

        for (const site of room.constructionSites) {
            let friendlySite = false;
            try {
                friendlySite = site.my || (site.owner && FRIENDLIES.includes(site.owner.username));
            } catch (e) {
            }
            if (OBSTACLE_OBJECT_TYPES.includes(site.structureType) && friendlySite) {
                matrix.set(site.pos.x, site.pos.y, 256);
            }
        }

        for (const source of room.sources) matrix.set(source.pos.x, source.pos.y, 256);
        if (room.mineral) matrix.set(room.mineral.pos.x, room.mineral.pos.y, 256);
        if (room.thorium && (!room.mineral || room.thorium.id !== room.mineral.id)) {
            matrix.set(room.thorium.pos.x, room.thorium.pos.y, 256);
        }

        // Engine lookFor is authoritative for constructed walls/containers/etc.
        applyLookObstaclesToMatrix(matrix, room);
    }

    sealSharedMatrix(matrix);
    MATRIX_CACHE[baseKey] = {matrix, tick: Game.time};
    ROOM_BASE_MATRIX_CACHE[roomName] = {matrix, tick: Game.time, hash: structuresHash, stamp: cacheStamp};

    return matrix;
}

// Creep-aware live matrices are built at most once per key per room per tick
// and shared across every mover that hits that key. Tick rollover drops the
// bag. invalidateLiveMatrix marks it dirty sooner (whole bag, or one room).
let liveMatrixTick = -1;
let LIVE_MATRIX = Object.create(null);

function invalidateLiveMatrix(roomName) {
    if (liveMatrixTick !== Game.time) {
        liveMatrixTick = Game.time;
        LIVE_MATRIX = Object.create(null);
        return;
    }
    if (!roomName) {
        LIVE_MATRIX = Object.create(null);
        return;
    }
    const prefix = roomName + '_';
    for (const k in LIVE_MATRIX) {
        if (k.indexOf(prefix) === 0) delete LIVE_MATRIX[k];
    }
}

// Painted matrices survive across ticks while nothing painted on them changed.
// Never reset per tick. Entries are only ever handed out behind cowMatrix.
const PAINTED = Object.create(null);
let paintedPruneAt = 0;
let paintStampTick = -1;
const paintStampByRoom = Object.create(null);

// Everything the shared paint passes read, as one string. null means the
// room cannot be reused (armed hostiles move every tick).
function paintStamp(room) {
    if (!room) return null;
    if (paintStampTick !== Game.time) {
        paintStampTick = Game.time;
        for (const key in paintStampByRoom) delete paintStampByRoom[key];
    }
    const cached = paintStampByRoom[room.name];
    if (cached !== undefined) return cached;
    let stamp = null;
    if (!armedHostileCreeps(room).length) {
        const walls = getOccupancyPaint(room).walls;
        let text = '';
        for (let i = 0; i < walls.length; i++) text += walls[i].x + ',' + walls[i].y + ';';
        text += '|';
        const mine = room.myCreeps || [];
        for (let i = 0; i < mine.length; i++) {
            const c = mine[i];
            const mem = c && c.memory;
            if (!mem || !c.pos) continue;
            if (mem.trailer || (mem.towCreep && mem.towDestination) || isImmobileCreep(c)) text += c.pos.x + ',' + c.pos.y + ';';
        }
        text += '|';
        const plan = room.memory && room.memory.plan;
        const seats = plan && plan.mode === 'fastfill' && plan.anchors && plan.anchors.seats;
        text += seats && seats.length ? seats.length : 0;
        stamp = text;
    }
    paintStampByRoom[room.name] = stamp;
    return stamp;
}

function prunePainted() {
    if (Game.time < paintedPruneAt) return;
    paintedPruneAt = Game.time + 500;
    for (const key in PAINTED) {
        const entry = PAINTED[key];
        if (!entry || Game.time - (entry.tick || 0) >= 1500) delete PAINTED[key];
    }
}

// The cached object is never returned: callers get a copy-on-write wrapper, so
// a later set() clones instead of mutating the cache. A private terrain clone
// is sealed first so cowMatrix wraps it rather than passing it through.
function paintedMatrix(key, base, stamp, build) {
    const prev = PAINTED[key];
    if (prev && prev.base === base && prev.stamp === stamp) {
        prev.tick = Game.time;
        return cowMatrix(prev.matrix);
    }
    prunePainted();
    const built = build();
    if (built && built._terrainClone && !built._sealed) sealSharedMatrix(built);
    PAINTED[key] = {base: base, stamp: stamp, matrix: built, tick: Game.time};
    return cowMatrix(built);
}

function liveMatrixKey(roomName, creep, options) {
    const flags = creepMoveFlags(creep);
    const type = options.offRoad || options.tunnel ? 3 : options.ignoreRoads ? 2 : options.squad ? 4 : 1;
    // Only a truthy ignoreCreeps skips creep paint. Falsy (including undefined)
    // paints creeps, so it must not share a key with true.
    const ignore = options.ignoreCreeps ? 1 : 0;
    const flee = options.flee ? 1 : 0;
    const skSelf = (creep && creep.memory && creep.memory.role === 'SKAttacker') ? 1 : 0;
    const keeper = options.ignoreKeeper || '';
    // who is omitted when the paint does not depend on the requester
    // (sharesCreepPaint). The requester's own tile is opened by
    // clearSharedSelfTile, not by keying on its id, so one LIVE matrix per
    // room/tick serves every ordinary hauler.
    const who = (ignore || sharesCreepPaint(roomName, creep, options)) ? '' : (creep && creep.id || '');
    let cap = 0;
    if (type === 1 && creep && creep.store && typeof creep.store.getCapacity === 'function') {
        cap = creep.store.getCapacity() || 0;
        // plainCost/swampCost collapse every carry size in a bucket onto one
        // base matrix. Reuse that bucket here so those creeps share the clone.
        // Power creeps and keeper rooms keep the raw capacity: keeper disks are
        // per creep, and non-creeps do not use the carry formula.
        if (creep instanceof Creep) {
            const intel = typeof INTEL !== 'undefined' ? INTEL[roomName] : undefined;
            if (!roomIsSkName(roomName, intel)) cap = Math.ceil(2 + (cap / 50) * 0.1);
        }
    }
    const avoidH = options.avoidHostiles ? 1 : 0;
    return `${roomName}_${type}_${ignore}_${flee}_${skSelf}_${keeper}_${who}_${cap}_${flags.hasAttack ? 1 : 0}_${flags.hasRanged ? 1 : 0}_${options.tunnel ? 1 : 0}_${avoidH}`;
}

function paintLiveMatrix(roomName, creep, options, base) {
    const room = Game.rooms[roomName];
    let matrix;
    // A terrain fallback is already a private clone. A sealed base is
    // shared even if it still carries _terrainClone: paint through a
    // wrapper that copies on the first write.
    if (base && base._terrainClone && !base._sealed) {
        notePath('matrixClones');
        matrix = base;
    } else {
        matrix = cowMatrix(base);
    }
    if (room) {
        // Ordinary creep paint is shared per room/tick (see sharesCreepPaint).
        matrix = addCreepsToMatrix(room, matrix, creep, options, sharesCreepPaint(roomName, creep, options));
        matrix = paintFastfillSeats(room, matrix, creep);
        const flags = creepMoveFlags(creep);
        const armedEnemies = armedHostileCreeps(room);
        if (armedEnemies.length) {
            const unarmedCreep = creep instanceof Creep && !flags.hasAttack && !flags.hasRanged;
            // Power creeps are not Creeps, so a threatened renew or
            // rampart walk opts in. Armed creeps still path through.
            if (unarmedCreep || options.flee || options.avoidHostiles) {
                matrix = addHostilesToMatrix(room, matrix);
            }
        }
    }
    return addSksToMatrix(roomName, matrix, options, creep);
}

function getMatrix(roomName, creep, options) {
    if (liveMatrixTick !== Game.time) {
        liveMatrixTick = Game.time;
        LIVE_MATRIX = Object.create(null);
    }
    const key = liveMatrixKey(roomName, creep, options);
    let matrix = LIVE_MATRIX[key];
    if (matrix) {
        notePath('matrixReuses');
    } else {
        const room = Game.rooms[roomName];
        const base = getBaseMatrix(roomName, creep, options);
        const build = () => paintLiveMatrix(roomName, creep, options, base);
        // Reusable across ticks only when the paint depends on nothing live:
        // creeps ignored (truthy, because addCreepsToMatrix paints all creeps
        // on a falsy value), not a fast filler, not a keeper room, no armed
        // hostiles. ignoreCreeps:false stays on the per-tick LIVE bag.
        let stamp = null;
        if (room && options.ignoreCreeps
            && !(creep && creep.memory && creep.memory.role === 'fastFiller')
            && !roomIsSkName(roomName, typeof INTEL !== 'undefined' ? INTEL[roomName] : undefined)) {
            stamp = paintStamp(room);
        }
        if (stamp !== null) {
            const prev = PAINTED[key];
            const hit = !!(prev && prev.base === base && prev.stamp === stamp);
            matrix = paintedMatrix(key, base, stamp, build);
            notePath(hit ? 'matrixReuses' : 'matrixBuilds');
        } else {
            matrix = build();
            notePath('matrixBuilds');
        }
        LIVE_MATRIX[key] = matrix;
    }
    // Runs for cache hits and misses. The shared matrix is never written.
    matrix = clearSharedSelfTile(roomName, matrix, creep, options);
    const room = Game.rooms[roomName];
    if (room) matrix = applyTowPairRelief(room, matrix, creep);
    return matrix;
}

// Ordinary creep paint does not depend on who asks, so every requester in the
// room/tick can share it. Fast fillers (own seat), SK rooms (per-creep lead and
// hole) and truthy ignoreCreeps keys keep the per-requester path.
function sharesCreepPaint(roomName, creep, options) {
    if (options.ignoreCreeps) return false;
    if (creep && creep.memory && creep.memory.role === 'fastFiller') return false;
    return !roomIsSkName(roomName, typeof INTEL !== 'undefined' ? INTEL[roomName] : undefined);
}

// The shared paint includes the requester's own tile so other requesters still
// see it as a creep. PathFinder needs the start tile walkable, so this requester
// gets a private copy with only its own tile opened, the same idea as
// applyTowPairRelief. The cached shared matrix is never written.
function clearSharedSelfTile(roomName, matrix, creep, options) {
    if (!creep || !creep.pos || creep.pos.roomName !== roomName) return matrix;
    if (!sharesCreepPaint(roomName, creep, options)) return matrix;
    const x = creep.pos.x;
    const y = creep.pos.y;
    if (matrix.get(x, y) <= 1) return matrix;
    const personal = matrix.clone();
    personal.set(x, y, 1);
    notePath('matrixClones');
    return personal;
}

function fastfillSeatCost(seat, creep) {
    if (!seat || seat.x == null || seat.y == null) return null;
    const mem = creep && creep.memory;
    if (mem && mem.role === 'fastFiller') {
        const own = (mem.seat && mem.seat.x != null) ? mem.seat
            : (mem.other && mem.other.seatX != null ? {x: mem.other.seatX, y: mem.other.seatY} : null);
        if (own && own.x === seat.x && own.y === seat.y) {
            const pos = creep.pos;
            if (!pos || pos.x !== seat.x || pos.y !== seat.y) return null;
        }
    }
    return 255;
}

function paintFastfillSeats(room, matrix, creep) {
    const plan = room && room.memory && room.memory.plan;
    const seats = plan && plan.mode === 'fastfill' && plan.anchors && plan.anchors.seats;
    if (!seats || !seats.length || !matrix || typeof matrix.set !== 'function') return matrix;
    for (let i = 0; i < seats.length; i++) {
        const seat = seats[i];
        const cost = fastfillSeatCost(seat, creep);
        if (cost == null) continue;
        if (seat.x < 0 || seat.x > 49 || seat.y < 0 || seat.y > 49) continue;
        if (matrix.get(seat.x, seat.y) < cost) matrix.set(seat.x, seat.y, cost);
    }
    return matrix;
}

// Immobile creeps are obstacles for everyone else. Painted per live matrix,
// never baked into the cached base matrix.
function isImmobileCreep(sCreep) {
    return !!(sCreep.memory?.other?.stationary
        || (sCreep.memory?.grouped && !isHomeRoomYieldingSquad(sCreep))
        || (typeof sCreep.hasActiveBodyparts === 'function' ? !sCreep.hasActiveBodyparts(MOVE) : false));
}

// sharedPaint: the matrix is reused by other requesters, so it paints the
// requester's own tile too. clearSharedSelfTile opens that tile per requester.
// Every other caller keeps skipping `me`, the old per-creep behavior.
function addCreepsToMatrix(room, matrix, creep, options, sharedPaint) {
    const paint = getOccupancyPaint(room);
    const skSelf = !!(creep instanceof Creep && creep.memory && creep.memory.role === 'SKAttacker');
    const me = sharedPaint ? null : (creep && creep.id);

    const walls = paint.walls;
    for (let i = 0; i < walls.length; i++) {
        matrix.set(walls[i].x, walls[i].y, 255);
    }

    const mine = room.myCreeps || [];
    for (let i = 0; i < mine.length; i++) {
        const sCreep = mine[i];
        if (sCreep && sCreep.pos && isImmobileCreep(sCreep)) matrix.set(sCreep.pos.x, sCreep.pos.y, 200);
    }

    if (!options.ignoreCreeps) {
        const cost = skSelf ? 8 : 255;
        const all = paint.all;
        for (let i = 0; i < all.length; i++) {
            const p = all[i];
            if (me && p.id === me) continue;
            if (matrix.get(p.x, p.y) < cost) matrix.set(p.x, p.y, cost);
        }
    }

    applyTowPairMatrix(room, matrix);
    return matrix;
}

/** Trailer + truck tiles are walls on the shared matrix. Pair members get relief after cache. */
function applyTowPairMatrix(room, matrix) {
    const creeps = room.myCreeps;
    if (!creeps || !creeps.length) return;
    for (let i = 0; i < creeps.length; i++) {
        const c = creeps[i];
        if (!c || !c.memory || !c.pos) continue;
        const mem = c.memory;
        if (!(mem.trailer || (mem.towCreep && mem.towDestination))) continue;
        matrix.set(c.pos.x, c.pos.y, 255);
    }
}

function applyTowPairRelief(room, matrix, creep) {
    if (!creep || !creep.memory || !creep.pos || creep.pos.roomName !== room.name) return matrix;
    const mem = creep.memory;
    if (!(mem.trailer || (mem.towCreep && mem.towDestination))) return matrix;
    const personal = matrix.clone();
    personal.set(creep.pos.x, creep.pos.y, 1);
    const partnerId = mem.trailer || mem.towCreep;
    const partner = partnerId && Game.getObjectById(partnerId);
    if (partner && partner.pos && partner.pos.roomName === room.name) {
        personal.set(partner.pos.x, partner.pos.y, 1);
    }
    return personal;
}

function armedHostileCreeps(room) {
    if (!room || !room.hostileCreeps || !room.hostileCreeps.length) return [];
    if (room._armedHostileTick === Game.time && room._armedHostileCreeps) return room._armedHostileCreeps;
    const found = [];
    const creeps = room.hostileCreeps;
    for (let i = 0; i < creeps.length; i++) {
        const c = creeps[i];
        if (c && !c.className && (c.hasActiveBodyparts(ATTACK) || c.hasActiveBodyparts(RANGED_ATTACK))) found.push(c);
    }
    room._armedHostileTick = Game.time;
    room._armedHostileCreeps = found;
    return found;
}

// One 6-tile disk per armed hostile per room per tick. Each live matrix used
// to rescan bodies and terrain. Values match the old painter: the creep tile
// is forced to 250, other open tiles only rise. Negative values are the force.
function hostileCostSpots(room) {
    if (room._hostileSpotTick === Game.time && room._hostileSpots) return room._hostileSpots;
    const spots = [];
    room._hostileSpotTick = Game.time;
    room._hostileSpots = spots;
    if (room.controller && room.controller.owner && room.controller.owner.username === MY_USERNAME && room.controller.safeMode) {
        return spots;
    }
    const enemies = armedHostileCreeps(room);
    if (!enemies.length) return spots;
    const terrain = Game.map.getRoomTerrain(room.name);
    for (let i = 0; i < enemies.length; i++) {
        const enemy = enemies[i];
        const ex = enemy.pos.x;
        const ey = enemy.pos.y;
        spots.push(ex, ey, -250);
        const top = ey > 6 ? ey - 6 : 0;
        const left = ex > 6 ? ex - 6 : 0;
        const bottom = ey < 43 ? ey + 6 : 49;
        const right = ex < 43 ? ex + 6 : 49;
        for (let y = top; y <= bottom; y++) {
            const dy = y > ey ? y - ey : ey - y;
            for (let x = left; x <= right; x++) {
                if (terrain.get(x, y) === TERRAIN_MASK_WALL) continue;
                const dx = x > ex ? x - ex : ex - x;
                const range = dx > dy ? dx : dy;
                if (range > 0) spots.push(x, y, 200 / range);
            }
        }
    }
    return spots;
}

function addHostilesToMatrix(room, matrix) {
    if (!room) return matrix;
    const spots = hostileCostSpots(room);
    for (let i = 0; i < spots.length; i += 3) {
        const value = spots[i + 2];
        if (value < 0) matrix.set(spots[i], spots[i + 1], -value);
        else if (matrix.get(spots[i], spots[i + 1]) < value) matrix.set(spots[i], spots[i + 1], value);
    }
    return matrix;
}

// Keepers shoot ranged at 3 and sit within 1 of their source. They do not chase.
// Block 4 around a latched tile: the 1-tile fidget stays inside the same wall,
// so a path along the rim does not flip when the keeper wiggles.
const SK_SHOT_RANGE = 3;
const SK_BLOCK_RANGE = 4;
const SK_BLOCK_COST = 255;
const SK_EXIT_COST = 30;
const SK_LAIR_LINK = 5;
const SK_ROUTE_LEAD = 40;
const SK_DIRS = [
    [TOP, 0, -1], [TOP_RIGHT, 1, -1], [RIGHT, 1, 0], [BOTTOM_RIGHT, 1, 1],
    [BOTTOM, 0, 1], [BOTTOM_LEFT, -1, 1], [LEFT, -1, 0], [TOP_LEFT, -1, -1],
];

// Room exits never change. Read them through the lifetime roomExits cache
// (globals.Helpers) so describeExits runs once per room, not every search.
function cachedExits(roomName) {
    return typeof global.roomExits === 'function' ? global.roomExits(roomName) : Game.map.describeExits(roomName);
}

function cheb(x1, y1, x2, y2) {
    return Math.max(Math.abs(x1 - x2), Math.abs(y1 - y2));
}

function roomIsSkName(roomName, intel) {
    return !!(intel && intel.sk)
        || !!(global.isSourceKeeperRoomName && global.isSourceKeeperRoomName(roomName));
}

function sourceKeepers(room) {
    if (room._skCreepsTick !== Game.time) {
        const found = [];
        const creeps = room.creeps || [];
        for (let i = 0; i < creeps.length; i++) {
            const c = creeps[i];
            if (c.owner && c.owner.username === 'Source Keeper') found.push(c);
        }
        room._skCreeps = found;
        room._skCreepsTick = Game.time;
    }
    return room._skCreeps;
}

function latchedXY(room, sk) {
    let latch = room._skLatch;
    if (!latch) latch = room._skLatch = Object.create(null);
    const prev = latch[sk.id];
    const x = sk.pos.x;
    const y = sk.pos.y;
    if (!prev || cheb(prev.x, prev.y, x, y) > 1) {
        latch[sk.id] = {x, y};
        return latch[sk.id];
    }
    return prev;
}

function plainTicks(creep) {
    if (!(creep instanceof Creep) || !creep.body) return 1;
    if (creep._skTptTick === Game.time) return creep._skTpt;
    let move = 0;
    let parts = 0;
    const body = creep.body;
    for (let i = 0; i < body.length; i++) {
        const part = body[i];
        if (!part.hits) continue;
        parts++;
        if (part.type === MOVE) move++;
    }
    let tpt = 1;
    if (!move) tpt = 8;
    else if (move * 2 < parts) tpt = Math.ceil(parts / (move * 2));
    creep._skTptTick = Game.time;
    creep._skTpt = tpt;
    return tpt;
}

// Ticks this creep still needs inside the room. Lairs that spawn later stay open.
function leadTicks(creep, roomName) {
    if (!(creep instanceof Creep) || creep.pos.roomName !== roomName) return SK_ROUTE_LEAD;
    const tpt = plainTicks(creep);
    const dest = creepTravelRoom(creep) || (creep.memory && creep.memory.destination);
    const x = creep.pos.x;
    const y = creep.pos.y;
    let tiles;
    const exits = cachedExits(roomName);
    if (dest && dest !== roomName && exits) {
        if (exits[TOP] === dest) tiles = y;
        else if (exits[BOTTOM] === dest) tiles = 49 - y;
        else if (exits[LEFT] === dest) tiles = x;
        else if (exits[RIGHT] === dest) tiles = 49 - x;
        else tiles = Math.min(x, y, 49 - x, 49 - y);
    } else {
        tiles = Math.max(x, y, 49 - x, 49 - y);
    }
    if (tiles < 6) tiles = 6;
    return tiles * tpt + 8;
}

function exitDirToward(roomName, dest) {
    if (!dest || dest === roomName) return 0;
    const exits = cachedExits(roomName);
    if (!exits) return 0;
    if (exits[TOP] === dest) return TOP;
    if (exits[RIGHT] === dest) return RIGHT;
    if (exits[BOTTOM] === dest) return BOTTOM;
    if (exits[LEFT] === dest) return LEFT;
    return 0;
}

function onExitEdge(dir, x, y) {
    if (dir === TOP) return y === 0;
    if (dir === BOTTOM) return y === 49;
    if (dir === LEFT) return x === 0;
    if (dir === RIGHT) return x === 49;
    return false;
}

function harvestHole(creep, room) {
    if (!(creep instanceof Creep) || !creep.memory || !room) return null;
    const role = creep.memory.role;
    const other = creep.memory.other;
    const assignedHere = (role === 'remoteHarvester' && creep.memory.destination === room.name)
        || (role === 'remoteHauler' && other && other.remoteRoom === room.name);
    if (!assignedHere) return null;
    const id = other && other.source;
    if (!id) return null;
    const src = Game.getObjectById(id);
    if (!src || !src.pos || src.pos.roomName !== room.name) return null;
    return {x: src.pos.x, y: src.pos.y};
}

function nearestGuarded(room, x, y) {
    let best = null;
    let bestR = SK_LAIR_LINK + 1;
    const sources = room.sources || [];
    for (let i = 0; i < sources.length; i++) {
        const p = sources[i].pos;
        const r = cheb(x, y, p.x, p.y);
        if (r < bestR) {
            bestR = r;
            best = p;
        }
    }
    if (room.mineral) {
        const p = room.mineral.pos;
        const r = cheb(x, y, p.x, p.y);
        if (r < bestR) {
            bestR = r;
            best = p;
        }
    }
    if (!best || bestR > SK_LAIR_LINK) return null;
    return {x: best.x, y: best.y};
}

function pushCenter(out, seen, x, y, id, lairId, liveX, liveY) {
    const key = x + ',' + y;
    if (seen[key]) return;
    seen[key] = 1;
    const center = {x: x, y: y, id: id || '', lairId: lairId || ''};
    if (liveX != null) {
        center.lx = liveX;
        center.ly = liveY;
    }
    out.push(center);
}

// Latch for the wall, live tile for the shot. A 1-tile fidget must still count.
function centerRange(x, y, center) {
    let range = cheb(x, y, center.x, center.y);
    if (center.lx != null) {
        const live = cheb(x, y, center.lx, center.ly);
        if (live < range) range = live;
    }
    return range;
}

const SK_AVOID_CACHE = Object.create(null);
let skAvoidPruneAt = 0;

function pruneSkAvoidCache() {
    if (typeof Game === 'undefined' || Game.time < skAvoidPruneAt) return;
    skAvoidPruneAt = Game.time + 50;
    for (const key in SK_AVOID_CACHE) delete SK_AVOID_CACHE[key];
}

// Ids of the lairs that pass the inclusion gate (ticks <= lead). The avoid
// result depends only on this set, so it is the cache key, not a clock bucket.
// Lairs that feed the avoid set. Live threat data wins over the room scan.
function lairSource(room, threat) {
    if (threat && threat.lairs && threat.lairs.length) return threat.lairs;
    return room.keeperLairs || [];
}

// One gate for both the cache key and the disk build, so they cannot drift.
function lairInGate(lair, lead, ignoreLair) {
    const ticks = lair.ticksToSpawn;
    if (ticks == null || ticks > lead) return false;
    if (ignoreLair && lair.id === ignoreLair) return false;
    return true;
}

function lairGateKey(room, threat, lead, ignoreLair) {
    if (!room) return '';
    const lairs = lairSource(room, threat);
    let key = '';
    for (let i = 0; i < lairs.length; i++) {
        const lair = lairs[i];
        if (!lairInGate(lair, lead, ignoreLair)) continue;
        key += (lair.id || ('#' + i)) + ',';
    }
    return key;
}

function computeSkAvoid(roomName, creep, options) {
    pruneSkAvoidCache();
    const intel = typeof INTEL !== 'undefined' ? INTEL[roomName] : undefined;
    const nameIsSk = roomIsSkName(roomName, intel);
    // Keeper lairs exist only in SK rooms. Touching keeperLairs here used to
    // FIND_STRUCTURES on the first move in every owned room.
    if (!nameIsSk) return null;
    const room = Game.rooms[roomName];
    const mem = creep && creep.memory;
    const threat = room ? skThreat.skRoomThreat(room) : null;
    let sks = (threat && threat.isSk) ? threat.keepers : [];
    if (room && !threat) sks = sourceKeepers(room);

    const onSiteAttacker = !!(mem && mem.role === 'SKAttacker' && mem.destination === roomName);
    const ignoreKeeper = (options && options.ignoreKeeper)
        || (mem && mem.role === 'SKAttacker' && mem.keeper)
        || '';
    const ignoreLair = (mem && mem.role === 'SKAttacker' && mem.lair) || '';
    const exitDir = exitDirToward(roomName, creepTravelRoom(creep) || (mem && mem.destination));
    const hole = room ? harvestHole(creep, room) : null;
    const holeKey = hole ? hole.x + ',' + hole.y : '';
    const lead = onSiteAttacker ? 0 : leadTicks(creep, roomName);
    const skKeepersOnly = !!(options && options.skKeepersOnly);
    // The lair gate is ticks <= lead. Key on the lairs that pass it, so a lair
    // crossing the gate always changes the key, even when the stamp is stable.
    const gate = (onSiteAttacker || skKeepersOnly) ? '' : lairGateKey(room, threat, lead, ignoreLair);
    const stamp = (threat && threat.stamp) || '';
    const cacheKey = roomName + '|' + stamp + '|' + ignoreKeeper + '|' + ignoreLair
        + '|' + (onSiteAttacker ? 1 : 0) + '|' + holeKey + '|' + gate + '|' + exitDir
        + '|' + (skKeepersOnly ? 1 : 0);
    const cached = SK_AVOID_CACHE[cacheKey];
    if (cached) return cached;

    if (!room) {
        const points = intel && intel.skDangerPoints;
        const miss = points && points.length
            ? {centers: points, exitDir: exitDir, hole: null, rim: false}
            : {centers: [], exitDir: exitDir, hole: null, rim: true};
        SK_AVOID_CACHE[cacheKey] = miss;
        return miss;
    }

    const centers = [];
    const seen = Object.create(null);
    for (let i = 0; i < sks.length; i++) {
        const sk = sks[i];
        const skId = sk.id;
        if (ignoreKeeper && skId === ignoreKeeper) continue;
        const creepObj = sk.creep || sk;
        if (!creepObj.pos) continue;
        const at = latchedXY(room, creepObj);
        pushCenter(centers, seen, at.x, at.y, skId, '', creepObj.pos.x, creepObj.pos.y);
    }
    // On-site SKAttacker walks into spawns. Everyone else treats a lair as a
    // keeper once it will pop before they are out of the room, and blocks the
    // source that keeper will stand on.
    // Route checks stay on live keepers. A lair 40 ticks out must not seal the
    // cached route for its whole TTL; the in-room matrix handles the spawn.
    // Rebuilt when the keeper stamp changes (spawn/death / latch move), not
    // on every ticksToSpawn decrement.
    if (!onSiteAttacker && !(options && options.skKeepersOnly)) {
        const lairs = lairSource(room, threat);
        for (let i = 0; i < lairs.length; i++) {
            const lair = lairs[i];
            if (!lairInGate(lair, lead, ignoreLair)) continue;
            const lx = lair.x != null ? lair.x : lair.pos.x;
            const ly = lair.y != null ? lair.y : lair.pos.y;
            pushCenter(centers, seen, lx, ly, '', lair.id);
            const guarded = nearestGuarded(room, lx, ly);
            if (guarded) pushCenter(centers, seen, guarded.x, guarded.y, '', lair.id);
        }
    }
    const result = {centers: centers, exitDir: exitDir, hole: hole, rim: false};
    SK_AVOID_CACHE[cacheKey] = result;
    return result;
}

function skAvoidCenters(roomName, creep, options) {
    const ignore = ((options && options.ignoreKeeper) || '') + '|'
        + ((creep && creep.memory && creep.memory.role === 'SKAttacker' && creep.memory.keeper) || '');
    if (creep && creep._skAvoidTick === Game.time && creep._skAvoidRoom === roomName && creep._skAvoidIgn === ignore) {
        return creep._skAvoid;
    }
    const result = computeSkAvoid(roomName, creep, options);
    if (creep) {
        creep._skAvoidTick = Game.time;
        creep._skAvoidRoom = roomName;
        creep._skAvoidIgn = ignore;
        creep._skAvoid = result;
    }
    return result;
}

function skRoutePoints(roomName) {
    // Lair and source tiles. Live keeper coordinates change every few ticks and
    // forced a fresh 50×50 grid plus exit BFS inside every findRoute callback.
    // The in-room matrix still steps around the live keeper.
    const intel = typeof INTEL !== 'undefined' ? INTEL[roomName] : undefined;
    if (intel && intel.skDangerPoints && intel.skDangerPoints.length) return intel.skDangerPoints;
    const avoid = computeSkAvoid(roomName, null, {skKeepersOnly: true});
    if (!avoid || avoid.rim) return avoid ? [] : null;
    return avoid.centers;
}

function paintDisk(matrix, terrain, cx, cy, exitDir, origin) {
    const top = Math.max(0, cy - SK_BLOCK_RANGE);
    const left = Math.max(0, cx - SK_BLOCK_RANGE);
    const bottom = Math.min(49, cy + SK_BLOCK_RANGE);
    const right = Math.min(49, cx + SK_BLOCK_RANGE);
    for (let y = top; y <= bottom; y++) {
        for (let x = left; x <= right; x++) {
            if (terrain.get(x, y) === TERRAIN_MASK_WALL) continue;
            if (origin && x === origin.x && y === origin.y) continue;
            if (exitDir && onExitEdge(exitDir, x, y)) {
                if (matrix.get(x, y) < SK_EXIT_COST) matrix.set(x, y, SK_EXIT_COST);
                continue;
            }
            if (matrix.get(x, y) < SK_BLOCK_COST) matrix.set(x, y, SK_BLOCK_COST);
        }
    }
}

function addSksToMatrix(roomName, matrix, options, creep) {
    if (options && options.ignoreSk) return matrix;
    const avoid = skAvoidCenters(roomName, creep, options);
    if (!avoid) return matrix;
    const terrain = Game.map.getRoomTerrain(roomName);
    if (avoid.rim) {
        for (let y = 0; y < 50; y++) {
            for (let x = 0; x < 50; x++) {
                if (terrain.get(x, y) === TERRAIN_MASK_WALL) continue;
                const edge = Math.min(x, y, 49 - x, 49 - y);
                if (edge >= 4 && matrix.get(x, y) < 40) matrix.set(x, y, 40);
            }
        }
        return matrix;
    }
    const origin = (creep instanceof Creep && creep.pos.roomName === roomName) ? creep.pos : null;
    const hole = avoid.hole;
    const centers = avoid.centers;
    for (let i = 0; i < centers.length; i++) {
        const c = centers[i];
        if (hole && cheb(c.x, c.y, hole.x, hole.y) <= SK_LAIR_LINK) continue;
        paintDisk(matrix, terrain, c.x, c.y, avoid.exitDir, origin);
    }
    return matrix;
}

function skInShot(creep, maxRange) {
    if (!creep || !creep.pos || !creep.room) return false;
    if (creep.memory && creep.memory.role === 'SKAttacker') return false;
    const threat = skThreat.skRoomThreat(creep.room);
    if (threat && threat.isSk) {
        const mem = creep.memory;
        const dest = (mem && (mem.destination || (mem.other && mem.other.remoteRoom))) || null;
        const exitDir = exitDirToward(creep.room.name, dest);
        if (exitDir && onExitEdge(exitDir, creep.pos.x, creep.pos.y)) return false;
        const limit = maxRange == null ? SK_SHOT_RANGE : Math.min(SK_SHOT_RANGE, maxRange);
        return skThreat.inShot(creep.pos, threat, limit);
    }
    const avoid = skAvoidCenters(creep.room.name, creep, null);
    if (!avoid || !avoid.centers || !avoid.centers.length) return false;
    if (avoid.exitDir && onExitEdge(avoid.exitDir, creep.pos.x, creep.pos.y)) return false;
    const limit = maxRange == null ? SK_SHOT_RANGE : Math.min(SK_SHOT_RANGE, maxRange);
    if (!(limit > 0)) return false;
    const x = creep.pos.x;
    const y = creep.pos.y;
    for (let i = 0; i < avoid.centers.length; i++) {
        if (centerRange(x, y, avoid.centers[i]) <= limit) return true;
    }
    return false;
}

// null | 'out' (already inside the shot) | 'repath' (stale path enters a blocked
// disk) | 'hold' (miner waits outside their own pocket).
function skAdviseStep(creep, nextPos, options) {
    if (!creep || !creep.pos || !creep.room) return null;
    if (options && (options.flee || options.ignoreSk)) return null;
    const avoid = skAvoidCenters(creep.room.name, creep, options);
    if (!avoid || avoid.rim || !avoid.centers.length) return null;
    const x = creep.pos.x;
    const y = creep.pos.y;
    const leaving = !nextPos || nextPos.roomName !== creep.pos.roomName
        || (avoid.exitDir && nextPos && onExitEdge(avoid.exitDir, nextPos.x, nextPos.y));
    // The dest edge stays walkable so a hop can finish. Any step back inland
    // is a normal keeper tile — allowing it here is the two-tile bounce.
    if (leaving) return null;

    if (!(options && options.skStepOnly)) {
        for (let i = 0; i < avoid.centers.length; i++) {
            if (centerRange(x, y, avoid.centers[i]) <= SK_SHOT_RANGE) return 'out';
        }
    }

    let entersHole = false;
    let entersOther = false;
    const hole = avoid.hole;
    for (let i = 0; i < avoid.centers.length; i++) {
        const c = avoid.centers[i];
        const nextR = cheb(nextPos.x, nextPos.y, c.x, c.y);
        const curR = cheb(x, y, c.x, c.y);
        const deeper = nextR <= SK_BLOCK_RANGE && nextR < curR;
        const staysInShot = nextR <= SK_SHOT_RANGE && nextR <= curR;
        if (!deeper && !staysInShot) continue;
        if (hole && cheb(c.x, c.y, hole.x, hole.y) <= SK_LAIR_LINK) entersHole = true;
        else entersOther = true;
    }
    if (entersOther) return 'repath';
    if (entersHole) return 'hold';
    return null;
}

function skEscapeDirection(creep) {
    if (!creep || !creep.room || !creep.pos) return 0;
    if (creep.hasActiveBodyparts && !creep.hasActiveBodyparts(MOVE)) return 0;
    const avoid = skAvoidCenters(creep.room.name, creep, null);
    if (!avoid || !avoid.centers.length) return 0;
    const terrain = Game.map.getRoomTerrain(creep.room.name);
    const centers = avoid.centers;
    const cx = creep.pos.x;
    const cy = creep.pos.y;
    let curMin = 99;
    for (let i = 0; i < centers.length; i++) {
        const r = centerRange(cx, cy, centers[i]);
        if (r < curMin) curMin = r;
    }
    let bestDir = 0;
    let bestScore = curMin * 10 - 1;
    for (let d = 0; d < SK_DIRS.length; d++) {
        const nx = cx + SK_DIRS[d][1];
        const ny = cy + SK_DIRS[d][2];
        if (nx < 0 || nx > 49 || ny < 0 || ny > 49) continue;
        const tile = terrain.get(nx, ny);
        if (tile === TERRAIN_MASK_WALL) continue;
        if (new RoomPosition(nx, ny, creep.room.name).checkForObstacleStructure()) continue;
        let minR = 99;
        for (let i = 0; i < centers.length; i++) {
            const r = centerRange(nx, ny, centers[i]);
            if (r < minR) minR = r;
        }
        if (minR <= curMin) continue;
        let score = minR * 10 + (tile === TERRAIN_MASK_SWAMP ? 0 : 1);
        const onExit = cx === 0 || cx === 49 || cy === 0 || cy === 49;
        const nextExit = nx === 0 || nx === 49 || ny === 0 || ny === 49;
        if (onExit && !nextExit) score += 20;
        else if (nextExit) score -= 8;
        if (score > bestScore) {
            bestScore = score;
            bestDir = SK_DIRS[d][0];
        }
    }
    return bestDir;
}

function sourceSafeTile(room, origin, sourceId) {
    const threat = skThreat.skRoomThreat(room);
    const stamp = threat.stamp || '';
    const cache = room._skSafeTile;
    if (cache && cache.tick > Game.time - 15 && cache.sourceId === (sourceId || '')
        && cache.stamp === stamp && cache.ox === origin.x && cache.oy === origin.y) {
        return cache;
    }
    const terrain = Game.map.getRoomTerrain(room.name);
    const ox = origin.x;
    const oy = origin.y;
    let best = null;
    let bestScore = Infinity;
    for (let dy = -6; dy <= 6; dy++) {
        for (let dx = -6; dx <= 6; dx++) {
            const x = ox + dx;
            const y = oy + dy;
            if (x < 1 || x > 48 || y < 1 || y > 48) continue;
            if (terrain.get(x, y) === TERRAIN_MASK_WALL) continue;
            if (!skThreat.tileIsSafe(x, y, threat, SK_SHOT_RANGE)) continue;
            const dist = dx * dx + dy * dy;
            if (dist < bestScore) {
                bestScore = dist;
                best = {x: x, y: y};
            }
        }
    }
    if (!best) {
        // Do not leave a stale tile cached when none is safe now.
        room._skSafeTile = null;
        return null;
    }
    room._skSafeTile = {
        tick: Game.time, sourceId: sourceId || '', stamp: stamp,
        ox: origin.x, oy: origin.y, x: best.x, y: best.y,
    };
    return room._skSafeTile;
}

function dirToward(from, to) {
    const dx = Math.sign(to.x - from.x);
    const dy = Math.sign(to.y - from.y);
    for (let i = 0; i < SK_DIRS.length; i++) {
        if (SK_DIRS[i][1] === dx && SK_DIRS[i][2] === dy) return SK_DIRS[i][0];
    }
    return 0;
}

function skStepOut(creep) {
    if (!creep || creep.fatigue > 0) return false;
    const sourceId = creep.memory && creep.memory.other && creep.memory.other.source;
    const src = sourceId && Game.getObjectById && Game.getObjectById(sourceId);
    const origin = (src && src.pos) || creep.pos;
    const tile = creep.room ? sourceSafeTile(creep.room, origin, sourceId) : null;
    if (tile && (creep.pos.x !== tile.x || creep.pos.y !== tile.y)) {
        const dir = dirToward(creep.pos, tile);
        if (dir) {
            creep.move(dir);
            return true;
        }
    }
    const dir = skEscapeDirection(creep);
    if (!dir) return false;
    creep.move(dir);
    return true;
}

// Roads, ramparts, and walls along a saved haul. Same stamp as the matrix
// obstacle hash, plus the road/rampart tiles that hash does not carry.
// The stamp is cached across ticks and rebuilt only when the room's obstacle
// version changes (structure count, obstacle sites, or a destroyed structure)
// or the road/rampart/wall counts change. A haul follow calls this every tick
// per hauler; re-hashing every road each tick was the per-hit rescan.
const ROUTE_HASH_CACHE = Object.create(null);
const ROUTE_HASH_RECHECK = 500;

let cachedRoomObstacleVersion = null;

function routeObstacleVersion(room) {
    if (!cachedRoomObstacleVersion) {
        try {
            const cache = require('pathPathCache');
            if (cache && typeof cache.roomObstacleVersion === 'function') cachedRoomObstacleVersion = cache.roomObstacleVersion;
        } catch (e) { /* fall through to a rebuild */ }
    }
    return cachedRoomObstacleVersion ? cachedRoomObstacleVersion(room) : -1;
}

function routeStructureHash(room) {
    if (!room) return '0';
    const structs = room.structures || [];
    const sites = room.constructionSites || [];
    const structCount = structs.length;
    const totalSites = sites.length;
    const version = routeObstacleVersion(room);
    const now = (typeof Game !== 'undefined' && Game && typeof Game.time === 'number') ? Game.time : 0;
    const prev = ROUTE_HASH_CACHE[room.name];
    // Fast path: roomObstacleVersion is memoized per tick in pathPathCache
    // and bumps on structure-count, obstacle-site, or destroyed-structure
    // changes, so an unchanged version with unchanged raw counts means the
    // road/rampart/wall composition is unchanged too. Structures do not
    // change mid-tick. Skip the per-structure recount and re-hash that
    // every haul hit used to pay; the slow path below still runs on the
    // long recheck interval as a safety net.
    if (prev && version >= 0 && prev.version === version && prev.structCount === structCount
        && prev.totalSites === totalSites && now - prev.tick < ROUTE_HASH_RECHECK) {
        return prev.stamp;
    }
    const road = typeof STRUCTURE_ROAD !== 'undefined' ? STRUCTURE_ROAD : 'road';
    const rampart = typeof STRUCTURE_RAMPART !== 'undefined' ? STRUCTURE_RAMPART : 'rampart';
    const wall = typeof STRUCTURE_WALL !== 'undefined' ? STRUCTURE_WALL : 'constructedWall';
    let roadCount = 0;
    let rampartCount = 0;
    let wallCount = 0;
    for (let i = 0; i < structs.length; i++) {
        const s = structs[i];
        if (!s) continue;
        const type = s.structureType;
        if (type === road) roadCount++;
        else if (type === rampart) rampartCount++;
        else if (type === wall) wallCount++;
    }
    let siteCount = 0;
    for (let i = 0; i < sites.length; i++) {
        const site = sites[i];
        if (site && site.structureType === wall) siteCount++;
    }
    if (prev && prev.version === version && prev.roadCount === roadCount
        && prev.rampartCount === rampartCount && prev.wallCount === wallCount
        && prev.siteCount === siteCount && now - prev.tick < ROUTE_HASH_RECHECK) {
        return prev.stamp;
    }
    const list = [];
    for (let i = 0; i < structs.length; i++) {
        const s = structs[i];
        if (!s) continue;
        const type = s.structureType;
        if (type === road || type === rampart || type === wall) list.push(s);
    }
    for (let i = 0; i < sites.length; i++) {
        const site = sites[i];
        if (site && site.structureType === wall) list.push(site);
    }
    const stamp = (hashStructures(list) || '0') + '/' + roomObstacleHash(room);
    ROUTE_HASH_CACHE[room.name] = {
        version, structCount, totalSites, roadCount, rampartCount, wallCount, siteCount, stamp, tick: now,
    };
    return stamp;
}

getMatrix = profiler.registerFN(getMatrix, 'shibMove.getMatrix');
getBaseMatrix = profiler.registerFN(getBaseMatrix, 'shibMove.getBaseMatrix');

module.exports = {
    getBaseMatrix,
    getMatrix,
    cowMatrix,
    sealSharedMatrix,
    routeStructureHash,
    addCreepsToMatrix,
    addHostilesToMatrix,
    addSksToMatrix,
    skAvoidCenters,
    skRoutePoints,
    skAdviseStep,
    roomIsSkName,
    skInShot,
    skStepOut,
    skEscapeDirection,
    sourceSafeTile,
    SK_BLOCK_RANGE,
    SK_SHOT_RANGE,
    SK_BLOCK_COST,
    SK_EXIT_COST,
    PAINTED,
    paintStamp,
    paintedMatrix,
    prunePainted,
    invalidateLiveMatrix,
    liveMatrixKey,
};
