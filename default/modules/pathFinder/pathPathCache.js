/*

 * Copyright for Bob "Shibdib" Sardinia - See license file for more information,(c) 2023.

 *

 * Per-creep path serialization and caching.

 */


const profiler = require('tools.profiler');
const {STATE_STUCK, notePath} = require('pathState');
const {getPathKey, hashRoomStructures, reverseDirection, getShibMove} = require('pathUtils');
const {directionBetween, exitDirectionTo, posAfterMove, onExitTile} = require('pathFormation');

// A remote haul out and back is often longer than 80 ticks. The structure
// stamp still drops the entry when this room's obstacles change.
const PATH_CACHE_TTL = 250;
const PATH_CACHE_MAX = 800;

let prunedTick = -1;

function prunePathCache() {
    const cache = CACHE.PATH_CACHE;
    if (!cache) return;
    if (prunedTick === Game.time) return;
    const remain = ((Game.cpu && Game.cpu.tickLimit) || 500) - Game.cpu.getUsed();
    if (remain < 40) return;
    prunedTick = Game.time;

    let n = 0;
    for (const _ in cache) {
        n++;
        if (n > PATH_CACHE_MAX * 2) {
            CACHE.PATH_CACHE = {};
            return;
        }
    }
    if (n <= PATH_CACHE_MAX) return;
    const keys = Object.keys(cache);
    const now = Game.time;
    for (let i = 0; i < keys.length && n > PATH_CACHE_MAX; i++) {
        const e = cache[keys[i]];
        if (!e || (e.tick || 0) + PATH_CACHE_TTL < now) {
            delete cache[keys[i]];
            n--;
        }
    }
    if (n <= PATH_CACHE_MAX) return;
    let extra = n - PATH_CACHE_MAX;
    for (let i = 0; i < keys.length && extra > 0; i++) {
        if (cache[keys[i]]) {
            delete cache[keys[i]];
            extra--;
        }
    }
}

function serializePath(startPos, path) {

    let serialized = '';

    for (const position of path) {
        if (PATHING_DEBUG && position.roomName === startPos.roomName) {
            const colors = ["orange", "blue", "green", "red", "yellow", "black", "gray", "purple"];
            const hash = (startPos.x * 50 + startPos.y) % colors.length;
            const color = colors[hash];
            new RoomVisual(position.roomName).line(position, startPos, {
                color: color,
                lineStyle: 'dashed'
            });
        }
        const dir = directionBetween(startPos, position);
        if (dir) {
            serialized += dir;
            startPos = position;
            continue;
        }
        // (48,y) → (0,y±1) is not one move. Step onto the exit, then across
        // only when that landing is one posAfterMove. A 0 from the exit tile
        // leaves start there so the next point is not measured from a tile
        // the creep never lands on.
        if (startPos.roomName !== position.roomName) {
            const exitDir = exitDirectionTo(startPos.roomName, position.roomName);
            const onto = exitDir && posAfterMove(startPos, exitDir);
            if (onto && onto.roomName === startPos.roomName && onExitTile(onto)) {
                serialized += exitDir;
                const exitPos = new RoomPosition(onto.x, onto.y, onto.roomName);
                const cross = directionBetween(exitPos, position);
                if (cross) {
                    serialized += cross;
                    startPos = position;
                } else {
                    startPos = exitPos;
                }
                continue;
            }
        }
        startPos = position;
    }
    return serialized;
}


function cachePath(creep, from, to, pathInfo) {
    if (!pathInfo.path?.length) return;
    const {pathOptions: options = {}} = pathInfo;
    const weight = options.offRoad ? 1 : options.ignoreRoads ? 2 : 3;
    const key = getPathKey(from, to, weight);
    const tick = Game.time;

    const entry = CACHE.PATH_CACHE[key] || {};
    entry.path = pathInfo.path;
    entry.key = key;
    entry.tick = tick;
    entry.structuresHash = hashRoomStructures(creep.room);
    entry.uses = (entry.uses || 0) + 1;

    if (from.roomName === to.roomName && !pathInfo.sameRoomDetour) {
        const reverseKey = getPathKey(to, from, weight);
        if (!CACHE.PATH_CACHE[reverseKey]) {
            CACHE.PATH_CACHE[reverseKey] = {
                ...entry,
                path: pathInfo.path.split('').reverse().map(reverseDirection).join(''),
                key: reverseKey
            };
        }
    }
    CACHE.PATH_CACHE[key] = entry;
    prunePathCache();
}

function getPath(creep, from, to, pathInfo) {
    const options = pathInfo?.pathOptions || {};
    const weight = options.offRoad ? 1 : options.ignoreRoads ? 2 : 3;
    const key = getPathKey(from, to, weight);
    let cached = CACHE.PATH_CACHE[key] || CACHE.PATH_CACHE[getPathKey(to, from, weight)];

    if (creep.room && cached && Game.time < cached.tick + PATH_CACHE_TTL &&
        cached.structuresHash === hashRoomStructures(creep.room) &&
        (getShibMove(creep)?.pathPosTime || 0) < STATE_STUCK) {
        cached.uses++;
        notePath('cacheHits');
        return cached.path;
    }
    notePath('cacheMisses');
    return null;
}

getPath = profiler.registerFN(getPath, 'shibMove.getPath');
cachePath = profiler.registerFN(cachePath, 'shibMove.cachePath');

module.exports = {
    serializePath,
    cachePath,
    getPath,
};