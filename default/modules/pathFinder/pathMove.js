/*

 * Copyright for Bob "Shibdib" Sardinia - See license file for more information,(c) 2023.

 *

 * Core shibMove path execution and creep bumping.

 */


const profiler = require('tools.profiler');
const {DEFAULT_MAXOPS, MAZE_MAXOPS, STATE_REPATH, notePath, pathFlagOn} = require('pathState');

const {
    normalizePos, clearTrailerTowState,
    tryPullSwapThrough, isPullSwapBlocker, isImmobileBlocker, isParkedWorkTile,
    getShibMove, setShibMove, ensureShibMove, clearShibMove: clearShibMoveState,
    roomNeedsMazeOps, getMoveWeight, inRangeSameRoom,
} = require('pathUtils');

const {requestTow, needsTow} = require('pathTow');

const {
    findRoute,
    findSectorCenterRoute,
    greedyExitRooms,
    deleteRoute,
    estimateClaimRouteTicks,
    exitHopTarget,
    onExitToward,
    attachStagingAvoid,
    attachRemoteDenialAvoid,
    filterAvoidedRooms,
    applySameRoomDetour,
    allowSameRoomDetour,
    sameRoomDetourRooms,
    sameRoomSearchNeedsDetour,
    SAME_ROOM_DETOUR_OPS,
    considerPortalShortcut,
} = require('pathRoute');

const {isSquadCreep, wouldEnterDest, posAfterMove, stepInlandOffExit, onExitTile} = require('pathFormation');

// e0: same-room move of 6+ tiles in an owned or my-reserved room with no threat,
// by a non-combat creep. These are the moves the static network (e) should serve.
const NETWORK_MIN_RANGE = 6;
function networkEligibleMove(creep, origin, target) {
    if (!origin || !target || origin.roomName !== target.roomName) return false;
    if (Math.max(Math.abs(origin.x - target.x), Math.abs(origin.y - target.y)) < NETWORK_MIN_RANGE) return false;
    const room = Game.rooms[origin.roomName];
    const ctrl = room && room.controller;
    if (!ctrl) return false;
    const mine = ctrl.my || (ctrl.reservation && typeof MY_USERNAME !== 'undefined' && ctrl.reservation.username === MY_USERNAME);
    if (!mine) return false;
    const intel = typeof INTEL !== 'undefined' ? INTEL[origin.roomName] : undefined;
    if (intel && intel.threatLevel) return false;
    const role = creep && creep.memory && creep.memory.role;
    if (role && typeof COMBAT_ROLES !== 'undefined' && COMBAT_ROLES.includes(role)) return false;
    return true;
}

/**
 * Claim/reserver TTL gate for *mission* travel only.
 * @returns {boolean} true if the creep cannot reach its claim destination in time.
 *   Caller must stop mission pathing (role recycles). Never call recycleCreep from
 *   shibMove — recycleCreep uses shibMove and that recursion blew the stack.
 */
function applyClaimRouting(creep, options, target) {
    if (!(creep instanceof Creep) || !creep.hasActiveBodyparts(CLAIM)) return false;
    // Allow free pathing home / to spawn once recycling.
    if (creep.memory.recycling) return false;

    // Prefer shortest only when discovering a route. Precomputed mining routes already
    // encode the intended rooms (often road-optimized); forcing shortest re-finds a
    // different route and defeats options.route.
    if (!options.route && !getShibMove(creep)?.route) {
        options.shortest = true;
    }

    // Only gate travel toward the assigned claim/reserve room — never colony/home.
    const missionDest = creep.memory.destination;
    if (!missionDest) return false;
    if (missionDest === creep.memory.colony) return false;
    if (typeof MY_ROOMS !== 'undefined' && MY_ROOMS.includes(missionDest)) return false;

    const ticksRemaining = creep.ticksToLive;
    if (!ticksRemaining) return false;

    // claimRoute is [current, next, ..., dest] from applyLongDistanceHop.
    // Body gen / routeWithinClaimTTL count findRoute hops (dest included,
    // origin not). Counting list length as rooms made a 15-hop spawn abort
    // on the first shibMove (16*35+50 > 600) and recycle on the pad.
    const route = options.claimRoute || options.route || getShibMove(creep)?.route;
    if (!route || !route.length) {
        return creep.memory._claimAbort === missionDest;
    }

    const roomIdx = route.indexOf(creep.room.name);
    const remainingHops = roomIdx >= 0
        ? Math.max(0, route.length - roomIdx - 1)
        : route.length;
    if (ticksRemaining < estimateClaimRouteTicks(remainingHops)) {
        creep.memory._claimAbort = missionDest;
        const moveState = getShibMove(creep);
        if (moveState) {
            delete moveState.route;
            delete moveState.path;
            delete moveState.pathPos;
            moveState.pathPosTime = 0;
        }
        clearPlan(creep);
        // Do not deleteRoute here — that poisoned the shared route cache every tick.
        return true;
    }
    if (creep.memory._claimAbort === missionDest) delete creep.memory._claimAbort;
    return false;
}

// Hop until dest is the next room. PathFinder default maxRooms is 7, so a
// single search to a far target is incomplete even with a valid findRoute.
const HOP_WINDOW = 2;
const HOP_AFTER = 2;

function applyLongDistanceHop(creep, origin, target, options, replan) {
    if (origin.roomName === target.roomName) return null;
    if (options.noHop) return null;
    const stored = getShibMove(creep);
    // Detour allow-list is every neighbor, not an ordered hop route. Using it
    // as findRoute sent the creep to a random other neighbor instead of back.
    if (stored && stored.sameRoomDetour) {
        const rooms = stored.sameRoomDetourRooms || stored.route;
        if (rooms && rooms.length) {
            options.route = rooms.includes(origin.roomName) ? rooms : [origin.roomName].concat(rooms);
            options.maxRooms = Math.max(options.maxRooms || 0, options.route.length + 1);
        }
        return null;
    }
    // Caller already scoped a 1–2 room search (reserver hops).
    if (options.route && options.route.length <= HOP_WINDOW + 1 &&
        options.maxRooms != null && options.maxRooms <= HOP_WINDOW + 1) {
        return null;
    }

    const destRoom = target.roomName;
    // A replan (plan record exists but could not be reused: new destination,
    // stuck, room change) re-resolves the route instead of trusting the stored one.
    const keep = replan ? null : stored;
    let route = options.fullRoute || options.claimRoute || keep?.fullRoute || options.route || keep?.route;
    if (!route || !route.length || !route.includes(destRoom)) {
        route = (global.isSectorCenterRoomName && isSectorCenterRoomName(destRoom))
            ? findSectorCenterRoute(origin.roomName, destRoom, options)
            : findRoute(origin.roomName, destRoom, options);
    }
    if (!route || !route.length) return null;

    if (!route.includes(origin.roomName)) {
        const fresh = (global.isSectorCenterRoomName && isSectorCenterRoomName(destRoom))
            ? findSectorCenterRoute(origin.roomName, destRoom, options)
            : findRoute(origin.roomName, destRoom, options);
        if (fresh && fresh.length) {
            route = fresh.includes(origin.roomName) ? fresh : [origin.roomName].concat(fresh);
        } else {
            route = [origin.roomName].concat(route);
        }
    }

    const idx = route.indexOf(origin.roomName);
    if (idx < 0 || idx >= route.length - 1) return null;

    options.fullRoute = route;
    if (!options.claimRoute) options.claimRoute = route.slice(idx);

    const remaining = route.length - idx;
    const nextRoom = route[idx + 1];
    // Last hop into dest: walk this room's dest-facing exit. A 2-room search
    // to (25,25) range 23 never completes if keeper blankets seal that edge.
    if (nextRoom === destRoom || remaining <= HOP_AFTER) {
        const lastHop = exitHopTarget(origin.roomName, nextRoom, origin, destRoom, {
            alignPos: target,
        });
        if (lastHop) {
            options.route = [origin.roomName];
            options.maxRooms = 1;
            options.range = 0;
            options.hopGoals = lastHop.goals;
            options.hopExitDir = lastHop.exitDir;
            const hopCap = roomNeedsMazeOps(origin.roomName) ? MAZE_MAXOPS : 2000;
            if (options.maxOps == null || options.maxOps > hopCap) options.maxOps = hopCap;
            return lastHop.pos;
        }
        options.route = route.slice(idx);
        return null;
    }

    const lookAhead = route[idx + 2] || destRoom;
    const hop = exitHopTarget(origin.roomName, nextRoom, origin, lookAhead);
    if (!hop) {
        options.route = route.slice(idx, idx + HOP_WINDOW);
        options.maxRooms = HOP_WINDOW;
        options.range = 23;
        if (options.maxOps == null || options.maxOps > 3000) options.maxOps = 2500;
        return new RoomPosition(25, 25, nextRoom);
    }

    // Stay in this room and walk to the aligned exit. Cheaper than a 2-room
    // search to (25,25) range 23, which just takes the nearest exit.
    options.route = [origin.roomName];
    options.maxRooms = 1;
    options.range = 0;
    options.hopGoals = hop.goals;
    options.hopExitDir = hop.exitDir;
    const hopCap = roomNeedsMazeOps(origin.roomName) ? MAZE_MAXOPS : 2000;
    if (options.maxOps == null || options.maxOps > hopCap) options.maxOps = hopCap;
    return hop.pos;
}

// Optional long-haul overlay. findRoute / routeCache stay the highway walk.
// A portal is armed only when it cuts the linear room distance and the
// caller did not already pin a route. Squads never take it.
function applyPortalShortcut(creep, origin, target, options) {
    if (!creep || !origin || !target) return null;
    if (options.flee || options.noPortal || options.squad || options.portal) return null;
    if (options.route || options.fullRoute || options.claimRoute || options.hopExitDir) return null;
    const mem = creep.memory;
    if (mem && (mem.grouped || (mem.squadMembers && mem.squadMembers.length))) return null;
    if (origin.roomName === target.roomName) return null;

    const plan = considerPortalShortcut(origin.roomName, target.roomName, options);
    if (!plan) return null;

    const state = ensureShibMove(creep);
    state.portalShortcut = {
        room: plan.room,
        dest: plan.destRoom,
        final: target.roomName,
        tick: Game.time,
    };

    if (!plan.shard && origin.roomName === plan.destRoom) {
        delete state.portalShortcut;
        return null;
    }

    if (origin.roomName === plan.room) {
        // One visible room, already entered. No portal object means the
        // intel snapshot is stale — keep the highway walk.
        const portals = creep.room && creep.room.portals;
        if (!portals || !portals.length) {
            delete state.portalShortcut;
            return null;
        }
        options.portal = plan.room;
        options.portalDestination = plan.destRoom;
        options.originalDestination = target.roomName;
        if (mem) mem._portalHop = plan.room;
        options.route = [origin.roomName];
        options.maxRooms = 1;
        delete options.fullRoute;
        setShibMove(creep, {portalShortcut: state.portalShortcut});
        return {inRoom: true};
    }

    const walk = findRoute(origin.roomName, plan.room, options);
    if (!walk || !walk.length) return null;
    options.fullRoute = walk.indexOf(origin.roomName) === -1
        ? [origin.roomName].concat(walk)
        : walk.slice();
    return {target: new RoomPosition(25, 25, plan.room)};
}

const {getPath, cachePath, serializePath} = require('pathPathCache');

// BEGIN economySearchFail
// After a maze-ops incomplete search, economy movers wait 4/8/16/32 ticks
// before PathFinder.search on the same origin→target. Heap-only so
// clearShibMove does not wipe it. Military / squad / quad never enter.
const SEARCH_FAIL_BACKOFF = [4, 8, 16, 32];
let pfFailSweep = -1;

function pfFailBag() {
    if (!global._pfFail) global._pfFail = Object.create(null);
    const bag = global._pfFail;
    if (pfFailSweep !== Game.time && Game.time % 100 === 0) {
        pfFailSweep = Game.time;
        const live = Game.creeps;
        if (live) {
            for (const name in bag) if (!live[name]) delete bag[name];
        }
    }
    return bag;
}

function searchFailKey(origin, target) {
    if (!origin || !target) return '';
    return origin.x + ',' + origin.y + ',' + origin.roomName + '>'
        + target.x + ',' + target.y + ',' + target.roomName;
}

function pfFailRow(creep) {
    if (!creep || !creep.name) return null;
    const bag = pfFailBag();
    return bag[creep.name] || (bag[creep.name] = {key: '', n: 0, until: 0});
}

function clearEconomySearchFail(creep) {
    if (!creep || !creep.name || !global._pfFail) return;
    delete global._pfFail[creep.name];
}

function economySearchHeld(creep, origin, target) {
    if (!isEconomyPathMover(creep)) return false;
    const rec = creep && creep.name && global._pfFail && global._pfFail[creep.name];
    if (!rec || Game.time > rec.until) return false;
    return rec.key === searchFailKey(origin, target);
}

function noteEconomySearchFail(creep, origin, target, dropWork) {
    if (!isEconomyPathMover(creep)) return;
    const rec = pfFailRow(creep);
    if (!rec) return;
    const key = searchFailKey(origin, target);
    rec.n = rec.key === key ? (rec.n || 0) + 1 : 1;
    rec.key = key;
    const wait = SEARCH_FAIL_BACKOFF[Math.min(rec.n, SEARCH_FAIL_BACKOFF.length) - 1];
    rec.until = Game.time + wait;
    // Maze-ops misses drop the work id after 3 (the tile will not open this trip).
    // Forced useCache:false repaths share this ladder and hold, but do not drop:
    // a bunker jam is congestion, not an unreachable dest.
    if (dropWork !== false && rec.n >= 3) dropUnreachableWorkDest(creep);
}

function economySearchFailCount(creep) {
    const rec = creep && creep.name && global._pfFail && global._pfFail[creep.name];
    return rec && rec.n ? rec.n : 0;
}

function economySearchFailUntil(creep) {
    const rec = creep && creep.name && global._pfFail && global._pfFail[creep.name];
    return rec && rec.until ? rec.until : 0;
}

// After three maze-ops misses the tile is not going to open this trip.
// Drop the work id (not the room destination) and skip it for a bit so
// constructionWork can pick another site. Energy dest is dropped the
// same way; locateEnergy may re-pick the pile, backoff still holds.
const SKIP_WORK_TICKS = 50;

function skipWorkDest(id) {
    if (!id) return;
    if (!global._pfSkipWork) global._pfSkipWork = Object.create(null);
    global._pfSkipWork[id] = Game.time + SKIP_WORK_TICKS;
}

function workDestSkipped(id) {
    const bag = global._pfSkipWork;
    return !!(bag && id && bag[id] > Game.time);
}

function dropUnreachableWorkDest(creep) {
    const mem = creep && creep.memory;
    if (!mem) return false;
    let dropped = false;
    if (mem.constructionSite) {
        skipWorkDest(mem.constructionSite);
        mem.constructionSite = undefined;
        mem.task = undefined;
        mem.sitePos = undefined;
        mem.siteRoom = undefined;
        mem.targetHits = undefined;
        dropped = true;
    }
    if (mem.energyDestination) {
        skipWorkDest(mem.energyDestination);
        mem.energyDestination = undefined;
        dropped = true;
    }
    return dropped;
}
// END economySearchFail

const {getMatrix, skAdviseStep, skStepOut, roomIsSkName, liveMatrixKey} = require('pathMatrix');

const {
    creepWinsTraffic,
    findOccupyingCreep,
    findYieldDirection,
    yieldOccupant,
    isBumperCandidate,
    isHomeRoomYieldingSquad,
    isIdleWaiting,
    markMoveBlocked,
    tryTrafficSwap,
    tryIdleSwap,
    tryStepAround,
    occupantIsLeaving,
    occupantWantsPos,
    vacatePos,
    isVacateProtected,
    workAnchor,
} = require('pathTraffic');

// Shuttles waiting at a pad walk there through shibMove (range 1) and then idle
// in role code. No path-layer change is needed for that.
function shibMove(creep, heading, options = {}, pathOnly = false) {
    // Same-tick yield/bump: last move() wins in Screeps — do not let role pathing overwrite it.
    // A stamp from an earlier tick is not a hold.
    if (!pathOnly && creep.memory && creep.memory.moveBlocked != null && creep.memory.moveBlocked !== Game.time) {
        delete creep.memory.moveBlocked;
    }
    if (!pathOnly && creep.memory?.moveBlocked === Game.time) {
        return true;
    }

    // A second non-path shibMove in the same tick would issue another move
    // intent (Screeps keeps only the last one) and waste a full path pass.
    // The first move of the tick already set the intent; reuse it.
    if (!pathOnly && creep._shibMovedTick === Game.time) {
        notePath('shibDoubleCalls');
        return true;
    }

    // Handle multi-heading (find shared position)
    if (Array.isArray(heading)) {
        let multiHeading = findMultiHeadingPos(heading, options.range);
        if (!multiHeading) {
            options.range = 1;
            heading = heading[0];
        } else {
            options.range = 0;
            heading = multiHeading;
        }
    }

    // Cross-room creep target â†’ head to room center first
    if (heading instanceof Creep && heading.room.name !== creep.room.name &&
        Game.map.getRoomLinearDistance(creep.room.name, heading.room.name) > 1) {
        heading = new RoomPosition(25, 25, heading.room.name);
        options.range = 23;
    }

    let origin = normalizePos(creep);
    let target = normalizePos(heading);
    if (!origin || !target) return;

    attachStagingAvoid(creep, target, options);
    attachRemoteDenialAvoid(creep, target, options);

    if (options.maxOps == null) options.maxOps = DEFAULT_MAXOPS;
    if (options.range == null) options.range = 1;
    if (options.maxRooms == null) options.maxRooms = 7;
    if (options.useCache == null) options.useCache = true;
    if (options.ignoreCreeps == null) options.ignoreCreeps = true;

    // Already there: skip body-weight, route hops, and a search. Exit tiles
    // still step inland below — arriving on 0/49 and sitting is the bug.
    if (!pathOnly && !options.flee && !options.portal
        && !(creep.memory && creep.memory.repathing)
        && origin.roomName === target.roomName
        && !onExitTile(origin)
        && inRangeSameRoom(origin, target, options.range)) {
        if (getShibMove(creep)) {
            clearShibMove(creep);
            clearTrailerTowState(creep);
        }
        clearPlan(creep);
        if (creep.memory && creep.memory._shibMove !== undefined) delete creep.memory._shibMove;
        notePath('arrived');
        return false;
    }

    // A tired creep cannot step. Return before the fast path and before
    // plan/weight/route work so fatigued creeps idle cleanly without bumping
    // pathPosTime on ERR_TIRED.
    if (!pathOnly && !creep.spawning && !creep.className && creep.fatigue > 0
        && typeof creep.hasActiveBodyparts === 'function' && creep.hasActiveBodyparts(MOVE)) {
        if (creep.memory && !creep.memory.military) creep.idleFor(1);
        return true;
    }

    // Fast path: unchanged same-room target with a live heap path. Replay
    // executePath directly instead of recomputing plan/hop/portal/weight
    // state every tick. Target/range changes, stale paths
    // (pathPosTime >= 2), exit tiles, portal/detour state, and special
    // routing fall through to the full path below. Squad, grouped and combat
    // creeps keep the full path (formation and wall checks live there).
    if (!pathOnly && !options.flee && !options.portal && !options.tunnel && !options.getPath
        && !options.showMatrix && !options.avoidHostiles
        && !options.hopExitDir && !creep.spawning
        && !(creep.memory && (creep.memory.repathing || creep.memory.grouped || creep.memory.military
            || (creep.memory.squadMembers && creep.memory.squadMembers.length)
            || (typeof COMBAT_ROLES !== 'undefined' && COMBAT_ROLES.includes(creep.memory.role))))
        && origin.roomName === target.roomName && !onExitTile(origin)) {
        const fastPathState = getShibMove(creep);
        if (fastPathState && fastPathState.path && fastPathState.path.length
            && fastPathState.target
            && fastPathState.target.x === target.x
            && fastPathState.target.y === target.y
            && fastPathState.target.roomName === target.roomName
            && (fastPathState.pathOptions?.range ?? 1) === (options.range ?? 1)
            && !(fastPathState.pathOptions && fastPathState.pathOptions.avoidHostiles)
            && (fastPathState.pathPosTime || 0) < 2
            && !fastPathState.portalShortcut && !fastPathState.sameRoomDetour) {
            return executePath(creep, fastPathState, options, origin, heading, target, true);
        }
    }

    // C3: same-room owned-room fields. Flag off never loads pathField.js.
    // Military, squads, grouped, flee, tunnel, portal, and pathOnly keep today's path.
    if (!pathOnly && !options.flee && !options.tunnel && !options.portal
        && pathFlagOn('PATH_FIELDS_ECON')) {
        const mem = creep.memory;
        if (mem && !mem.military && !mem.grouped
            && !(typeof COMBAT_ROLES !== 'undefined' && COMBAT_ROLES.includes(mem.role))
            && !isSquadCreep(creep)) {
            const {tryFieldEcon} = require('pathField');
            if (tryFieldEcon(creep, origin, target, options)) return true;
        }
    }

    // Plan record key uses the caller's target and range, taken before any rewrite below.
    // Only moves that can use a plan build the key, so same-room and pathOnly
    // callers skip the string building.
    const planTarget = target;
    const planKey = planEligible(creep, origin, planTarget, pathOnly, options)
        ? planRecordKey(creep, planTarget, options)
        : null;

    // A live path walked on its next tick replays the stored plan instead of
    // recomputing hop, portal and weight state.
    let planHit = planReusable(creep, planKey, origin, planTarget, pathOnly, options);
    let planRecord = planHit;
    // A record exists but cannot be replayed: recompute hop state from scratch.
    let replan = !planHit && planEligible(creep, origin, planTarget, pathOnly, options)
        && !!planBag()[creep.name];
    if (planHit) {
        try {
            const ph = planHit.heading, pt = planHit.target;
            if (!isValidPlanPos(ph) || !isValidPlanPos(pt)) {
                throw new Error('invalid plan pos');
            }
            // Construct positions before mutating options so a throwing
            // RoomPosition never leaves stale plan.opts on the caller options.
            const nextHeading = new RoomPosition(ph.x, ph.y, ph.roomName);
            const nextTarget = new RoomPosition(pt.x, pt.y, pt.roomName);
            restorePlanRecord(planHit, options);
            heading = nextHeading;
            target = nextTarget;
        } catch (e) {
            // Never let a stale/malformed plan throw out of shibMove (PR791
            // rollback): drop it and recompute hop/portal/weight below.
            clearPlan(creep);
            planHit = null;
            planRecord = null;
            replan = true;
            if (typeof creep.getActiveBodyparts === 'function') getMoveWeight(creep, options);
        }
    } else if (typeof creep.getActiveBodyparts === 'function') {
        getMoveWeight(creep, options);
    }

    if (creep.memory && creep.memory._shibMove !== undefined) delete creep.memory._shibMove;

    // Long-distance: walk the findRoute room list one hop at a time so
    // PathFinder is never asked to search more rooms than it is allowed.
    // A cached portal shortcut can replace that walk when it is shorter.
    if (!planHit && !pathOnly && !options.flee && !options.portal) {
        const via = applyPortalShortcut(creep, origin, target, options);
        if (via && via.target) {
            heading = via.target;
            target = via.target;
        }
        if (!options.portal) {
            const hopped = applyLongDistanceHop(creep, origin, target, options, replan);
            if (hopped) {
                heading = hopped;
                target = hopped;
            }
        }
    }

    // Record what this tick computed (post-hop) for the next tick to replay.
    // A pending portal shortcut is never replayed, so it is never recorded.
    const pendingShortcut = getShibMove(creep) && getShibMove(creep).portalShortcut;
    if (!planRecord && !pendingShortcut && planEligible(creep, origin, planTarget, pathOnly, options)) {
        planRecord = buildPlanRecord(planKey, heading, target, options);
    }

    // On the correct edge: step through. Must run before the range check or
    // we "arrive" on the exit tile and sit there.
    if (!pathOnly && !options.flee && options.hopExitDir && onExitToward(origin, options.hopExitDir)) {
        if (!creep.className && creep.fatigue > 0) {
            if (creep.memory && !creep.memory.military) creep.idleFor(1);
            return true;
        }
        const hopPos = posAfterMove(origin, options.hopExitDir);
        const avoid = options.avoid && (Array.isArray(options.avoid) ? options.avoid : [options.avoid]);
        if (hopPos && avoid && avoid.includes(hopPos.roomName)) {
            clearShibMove(creep);
            return false;
        }
        const dest = creep.memory && creep.memory.destination;
        // Grouped duos/quads only enter dest via squadMove so the formation
        // slides in together. Solo shibMove hops are 1-at-a-time entry.
        if (dest && isSquadCreep(creep) && wouldEnterDest(origin, options.hopExitDir, dest)) {
            clearShibMove(creep);
            return false;
        }
        clearShibMove(creep);
        clearPlan(creep);
        creep._shibMovedTick = Game.time;
        creep.move(options.hopExitDir);
        return true;
    }

    // Same-room work from a portal tile: PathFinder from 0/49 is incomplete
    // or re-exits. Step inland before arriving or searching.
    if (!pathOnly && !options.flee && !options.portal && !options.hopExitDir
        && !options.sameRoomDetour && origin.roomName === target.roomName
        && onExitTile(origin)) {
        if (stepInlandOffExit(creep)) {
            markMoveBlocked(creep);
            clearShibMove(creep);
            return true;
        }
    }

    if (!pathOnly && !options.flee && !options.portal && !(creep.memory && creep.memory.repathing)
        && inRangeSameRoom(origin, target, options.range)) {
        if (getShibMove(creep)) {
            clearShibMove(creep);
            clearTrailerTowState(creep);
        }
        clearPlan(creep);
        return false;
    }

    // Mission unreachable in CLAIM TTL — role handles recycle. Do not call
    // recycleCreep here (it pathfinds via shibMove → stack overflow).
    if (applyClaimRouting(creep, options, target)) {
        return false;
    }

    if (pathOnly) {
        let allowedRooms = options.route;
        // Scoring / remote distance must not pay Game.map.findRoute on every call.
        // Callers that need a route should pass options.route (mining route) or omit noLiveRoute.
        if (!allowedRooms && origin.roomName !== target.roomName && !options.noLiveRoute) {
            const route = findRoute(origin.roomName, target.roomName, options);
            if (route && route.length) {
                allowedRooms = route.includes(origin.roomName) ? route : [origin.roomName].concat(route);
            }
        }
        if (!allowedRooms || !allowedRooms.length) {
            if (options.noLiveRoute && origin.roomName !== target.roomName) {
                // Incomplete multi-room without a known route — cheap fail for scorers.
                return {path: [], incomplete: true, ops: 0, cost: 0};
            }
            allowedRooms = [origin.roomName];
        }
        allowedRooms = filterAvoidedRooms(allowedRooms, options, [origin.roomName, target.roomName]);
        const pathOnlyGoals = {pos: target, range: options.range || 1};
        const pathOnlySearch = (rooms, maxOps, maxRooms) => {
            const result = pfSearch(origin, pathOnlyGoals, {
                maxOps,
                maxRooms,
                heuristicWeight: searchHeuristic(creep, origin, target, options),
                roomCallback: roomAllowCallback(rooms, (roomName) => getMatrix(roomName, creep, options)),
            });
            noteUnhookedSearch(result);
            return result;
        };
        let result = pathOnlySearch(
            allowedRooms,
            options.maxOps || DEFAULT_MAXOPS,
            origin.roomName === target.roomName
                ? 1
                : (allowedRooms.length ? allowedRooms.length + 2 : (options.maxRooms || 16)),
        );
        // Path options pass through unchanged. An idle hauler's walk is decided
        // by the role, not by this search.
        return applySameRoomDetour(origin, target, result, options, (rooms, maxOps) =>
            pathOnlySearch(rooms, maxOps, rooms.length));
    }

    if (creep.spawning) return false;

    if (creep.memory.keeper) options.ignoreKeeper = creep.memory.keeper;

    if (needsTow(creep) && requestTow(creep, heading, options)) return true;

    // Repathing override
    if (creep.memory.repathing) {
        if (creep.memory.repathing !== creep.room.name) {
            heading = new RoomPosition(25, 25, creep.memory.repathing);
            options.range = 23;
        } else {
            creep.memory.repathing = undefined;
            clearShibMove(creep);
        }
    }

    // Recreate pathInfo if target changed
    let pathState = getShibMove(creep);
    const prevRange = pathState?.pathOptions?.range ?? 1;
    const targetChanged = !pathState?.target ||
        pathState.targetRoom !== target.roomName ||
        pathState.target.x !== target.x ||
        pathState.target.y !== target.y ||
        prevRange !== (options.range ?? 1);
    if (!pathState || targetChanged) {
        if (creep.memory) {
            delete creep.memory._mazeOpsRetry;
            delete creep.memory._pathRangeBump;
        }
        // recoverIncompletePath clears pathState. That is not a dest change —
        // treating it as one wiped the backoff and maze-searched every tick.
        const destMoved = !!(pathState && pathState.target
            && (pathState.targetRoom !== target.roomName
                || pathState.target.x !== target.x
                || pathState.target.y !== target.y));
        if (destMoved) clearEconomySearchFail(creep);
        if (pathState && pathHeadsToward(creep, pathState, target, options.range ?? 1)) {
            pathState.target = {x: target.x, y: target.y, roomName: target.roomName};
            pathState.targetRoom = target.roomName;
            if (!pathState.pathOptions) pathState.pathOptions = {};
            pathState.pathOptions.range = options.range ?? 1;
        } else {
            const keptRoute = pathState && pathState.route;
            const keptFull = pathState && pathState.fullRoute;
            const keptPortal = pathState && pathState.portalShortcut;
            pathState = setShibMove(creep, {});
            if (keptRoute) pathState.route = keptRoute;
            if (keptFull) pathState.fullRoute = keptFull;
            if (keptPortal) pathState.portalShortcut = keptPortal;
        }
    } else {
        const prevOff = pathState.pathOptions && pathState.pathOptions.offRoad;
        const prevIgnore = pathState.pathOptions && pathState.pathOptions.ignoreRoads;
        const prevAvoid = pathState.pathOptions && pathState.pathOptions.avoidHostiles;
        if (prevOff !== (options.offRoad || undefined) || prevIgnore !== (options.ignoreRoads || undefined)
            || prevAvoid !== (options.avoidHostiles || undefined)) {
            delete pathState.path;
            delete pathState.pathPos;
            pathState.pathPosTime = 0;
        }
    }

    // Keep the record in step with the path state. Null clears it (repathing, flee, etc.).
    storePlan(creep, planRecord);

    // Traveler: after 2 ticks on the same tile, repath half the time, and
    // always on the third. Squads and tunnels keep the slower around-creeps
    // path so a blocked quad step is not thrown away.
    // Economy movers in search-fail backoff keep the last path: deleting it
    // here is how a stuck hauler/builder paid maze-ops PathFinder every 2–3
    // ticks (E48S22 rb@79 / pf:78, E31S16 ha.pk:63, E49S24 rh.pk:33).
    // A failed or identical forced repath uses the same backoff (one
    // mechanism), so traveler does not PathFinder every 2–3 ticks in a jam.
    if (pathState && pathState.path && pathState.path.length
        && shouldTravelerRepath(pathState.pathPosTime || 0, Math.random(), creep, options)
        && economySearchHeld(creep, origin, target)) {
        notePath('repathBackoffSkips');
    } else if (pathState && pathState.path && pathState.path.length
        && shouldTravelerRepath(pathState.pathPosTime || 0, Math.random(), creep, options)
        && !economySearchHeld(creep, origin, target)) {
        notePath('stuckRepaths');
        options._prevPath = pathState.path;
        delete pathState.path;
        delete pathState.pathPos;
        pathState.pathPosTime = 0;
        options.ignoreCreeps = false;
        options.useCache = false;
        options._forcedRepath = true;
        notePath('forcedRepaths');
    }

    // PathFinder around creeps only after local bump/swap/step-around has failed.
    if (pathState.pathPosTime >= STATE_REPATH) {
        if (creepBumping(creep, pathState, options)) {
            if (pathState) pathState.pathPosTime--;
            return;
        }
        const blocked = nextPosFromPath(pathState, creep);
        if (blocked && tryStepAround(creep, blocked, heading)) return;
        const rerouted = repathAroundCreeps(creep, heading, pathState, origin, target, options);
        if (rerouted) return rerouted;
        if (!pathState.path || !pathState.path.length) return rerouted;
    }

    // A threatened walk keeps its path, but not a step that has moved into
    // armed range. One search every 8 ticks, not one per tick.
    if (options.avoidHostiles && pathState && pathState.path && pathState.path.length
        && (!pathState.avoidTick || Game.time - pathState.avoidTick >= 8)
        && avoidHostileStep(creep, pathState)) {
        pathState.avoidTick = Game.time;
        delete pathState.path;
        delete pathState.pathPos;
        pathState.pathPosTime = 0;
    }

    // Execute existing path
    if (pathState.path && pathState.path.length && !options.getPath) {
        return executePath(creep, pathState, options, origin, heading, target);
    }

    if (options.tunnel) options.maxOps = 15000;
    if (options.showMatrix) return getMatrix(creep.room.name, creep, options);

    // Portal handling. _portalHop is the room we are walking into; memory.portal
    // stays the explorer's portal id.
    if (options.portal) {
        const hopRoom = creep.memory && (creep.memory._portalHop || creep.memory.portal);
        if (creep.room.name === options.portalDestination) {
            heading = new RoomPosition(25, 25, options.originalDestination);
            target = heading;
            options.portal = undefined;
            options.range = 23;
            const state = getShibMove(creep);
            if (state) delete state.portalShortcut;
            if (creep.memory) delete creep.memory._portalHop;
        } else if (creep.room.name !== hopRoom) {
            heading = new RoomPosition(25, 25, options.portal);
            target = heading;
            options.range = 23;
        } else {
            const portals = creep.room && creep.room.portals;
            if (portals && portals.length) {
                heading = portals[0];
                target = portals[0].pos || heading;
                options.range = 0;
            } else {
                options.portal = undefined;
                const state = getShibMove(creep);
                if (state) delete state.portalShortcut;
                if (creep.memory) delete creep.memory._portalHop;
            }
        }
    }

    const pathInfo = ensureShibMove(creep);
    pathInfo.targetRoom = target.roomName;

    if (pathInfo.path && pathInfo.path.length && !options.getPath) {
        return executePath(creep, pathInfo, options, origin, heading, target);
    }
    return shibPath(creep, heading, pathInfo, origin, target, options);
}

// Plan record: the hop/portal/weight result of a cross-room shibMove, kept
// beside the heap path (heap only, keyed by creep name). Heap-only so hop goals
// holding RoomPositions never reach Memory.
const PLAN_OPTION_KEYS = ['range', 'route', 'fullRoute', 'claimRoute', 'maxRooms', 'maxOps',
    'hopGoals', 'hopExitDir', 'offRoad', 'ignoreRoads', 'avoidHostiles', 'shortest',
    'weight', 'moveWeight', '_moveWeight', 'ignoreCreeps', 'useCache'];
const TRANSIENT_PLAN_KEYS = new Set(['_forcedRepath', '_prevPath', '_sameRoomDetourPending']);
const PLAN_SWEEP_EVERY = 100;
let planSweepTick = -1;

function isValidPlanPos(pos) {
    return !!(pos
        && Number.isInteger(pos.x) && pos.x >= 0 && pos.x <= 49
        && Number.isInteger(pos.y) && pos.y >= 0 && pos.y <= 49
        && typeof pos.roomName === 'string' && pos.roomName.length > 0);
}

function planBag() {
    if (!global._shibPlan) global._shibPlan = Object.create(null);
    const bag = global._shibPlan;
    if (typeof Game.time === 'number' && planSweepTick !== Game.time && Game.time % PLAN_SWEEP_EVERY === 0) {
        planSweepTick = Game.time;
        const live = Game.creeps || {};
        for (const name in bag) if (!live[name]) delete bag[name];
    }
    return bag;
}

function planRecordKey(creep, target, options) {
    if (!target || !options) return '';
    const avoid = options.avoid ? [].concat(options.avoid).join('|') : '';
    const routeKey = (list) => list ? [].concat(list).join('|') : '';
    const roomName = (creep && creep.room && creep.room.name) || target.roomName || '';
    return [
        target.roomName, target.x, target.y, options.range ?? 1, roomName, avoid,
        options.offRoad ? 1 : 0, options.ignoreRoads ? 1 : 0, options.avoidHostiles ? 1 : 0,
        options.ignoreCreeps ? 1 : 0, options.useCache ? 1 : 0,
        options.noHop ? 1 : 0, options.noPortal ? 1 : 0,
        routeKey(options.route), routeKey(options.fullRoute), routeKey(options.claimRoute),
    ].join(',');
}

function planEligible(creep, origin, planTarget, pathOnly, options) {
    if (!creep || !origin || !planTarget || !options) return false;
    if (origin.roomName === planTarget.roomName) return false;
    if (pathOnly || options.flee || options.portal || options.getPath || options.tunnel || options.squad) return false;
    if (creep.memory && creep.memory.repathing) return false;
    let squad = false;
    try { squad = !!isSquadCreep(creep); } catch (e) { squad = false; }
    if (squad) return false;
    return true;
}

function planReusable(creep, key, origin, planTarget, pathOnly, options) {
    try {
        if (!planEligible(creep, origin, planTarget, pathOnly, options)) return null;
        if (!key) return null;
        const plan = planBag()[creep.name];
        if (!plan || plan.key !== key) return null;
        // A malformed or partial record is dropped, never replayed. Heading or
        // target without a room name made RoomPosition throw in live (the
        // PR791 console-error rollback); validate before replaying.
        if (!plan.opts || typeof plan.opts !== 'object' || Array.isArray(plan.opts)
            || !isValidPlanPos(plan.heading) || !isValidPlanPos(plan.target)) {
            clearPlan(creep);
            return null;
        }
        const state = getShibMove(creep);
        if (!state || !state.path || !state.path.length || (state.pathPosTime || 0) >= 2) return null;
        if (state.portalShortcut) return null;
        return plan;
    } catch (e) {
        return null;
    }
}

function buildPlanRecord(key, heading, target, options) {
    if (!isValidPlanPos(target)) return null;
    const rawH = heading && heading.pos ? heading.pos : heading;
    const h = rawH && typeof rawH.x === 'number' && typeof rawH.y === 'number'
        ? {x: rawH.x, y: rawH.y, roomName: rawH.roomName || target.roomName}
        : {x: target.x, y: target.y, roomName: target.roomName};
    if (!isValidPlanPos(h)) return null;
    const opts = {};
    const capture = (k) => {
        if (!options || TRANSIENT_PLAN_KEYS.has(k) || !Object.prototype.hasOwnProperty.call(options, k)) return;
        const v = options[k];
        opts[k] = Array.isArray(v) ? v.slice() : v;
    };
    for (const k of PLAN_OPTION_KEYS) capture(k);
    // Capture every other option getMoveWeight / hop logic set on this tick's
    // options object (weight, claimRoute, ...). The old whitelist dropped
    // those, so a replayed tick ran downstream with them undefined.
    if (options) for (const k in options) capture(k);
    return {
        key,
        heading: h,
        target: {x: target.x, y: target.y, roomName: target.roomName},
        opts,
    };
}

function restorePlanRecord(plan, options) {
    if (!plan || !plan.opts || typeof plan.opts !== 'object' || Array.isArray(plan.opts) || !options) return;
    for (const k in plan.opts) {
        if (TRANSIENT_PLAN_KEYS.has(k) || !Object.prototype.hasOwnProperty.call(plan.opts, k)) continue;
        const v = plan.opts[k];
        options[k] = Array.isArray(v) ? v.slice() : v;
    }
}

function storePlan(creep, plan) {
    if (!creep || !creep.name) return;
    const bag = planBag();
    if (plan) bag[creep.name] = plan;
    else delete bag[creep.name];
}

function clearPlan(creep) {
    if (!creep || !creep.name || !global._shibPlan) return;
    delete global._shibPlan[creep.name];
}

// Every path clear also drops the plan record, so a record never outlives its path.
function clearShibMove(creep) {
    clearShibMoveState(creep);
    clearPlan(creep);
}

function applySkAdvice(creep, pathInfo, advice) {
    if (advice === 'out') {
        skStepOut(creep);
        delete pathInfo.path;
        delete pathInfo.pathPos;
        pathInfo.pathPosTime = 0;
        return 'done';
    }
    pathInfo.pathPosTime = 0;
    if (advice === 'hold') return 'done';
    if (creep._skRepath === Game.time || (pathInfo.skHoldTick && pathInfo.skHoldTick >= Game.time - 1)) {
        pathInfo.skHoldTick = Game.time;
        return 'done';
    }
    creep._skRepath = Game.time;
    delete pathInfo.path;
    delete pathInfo.pathPos;
    return 'repath';
}

const DIR_DX = [0, 0, 1, 1, 1, 0, -1, -1, -1];
const DIR_DY = [0, -1, -1, 0, 1, 1, 1, 0, -1];

function avoidHostileStep(creep, pathState) {
    if (!creep || !creep.pos || !creep.room || !pathState || !pathState.path) return false;
    const dir = parseInt(pathState.path[0], 10);
    const next = stepXY(creep.pos, dir);
    if (!next) return false;
    const list = creep.room.hostileCreeps;
    if (!list || !list.length) return false;
    for (let i = 0; i < list.length; i++) {
        const hostile = list[i];
        if (!hostile || !hostile.pos) continue;
        let armed = false;
        try {
            armed = !!(hostile.hasActiveBodyparts
                && (hostile.hasActiveBodyparts(ATTACK) || hostile.hasActiveBodyparts(RANGED_ATTACK)));
        } catch (e) {
            armed = true;
        }
        if (!armed) continue;
        const dx = next.x > hostile.pos.x ? next.x - hostile.pos.x : hostile.pos.x - next.x;
        const dy = next.y > hostile.pos.y ? next.y - hostile.pos.y : hostile.pos.y - next.y;
        if ((dx > dy ? dx : dy) <= 3) return true;
    }
    return false;
}

function refuseSquadWall(creep, dir) {
    if (!dir || !creep || !creep.pos || !isSquadCreep(creep)) return false;
    const next = stepXY(creep.pos, dir);
    if (!next || next.roomName !== creep.pos.roomName) return false;
    let terrain = null;
    try {
        terrain = Game.map && Game.map.getRoomTerrain && Game.map.getRoomTerrain(creep.pos.roomName);
    } catch (e) { terrain = null; }
    if (!terrain) return false;
    const wall = typeof TERRAIN_MASK_WALL !== 'undefined' ? TERRAIN_MASK_WALL : 1;
    if (!(terrain.get(next.x, next.y) & wall)) return false;
    clearShibMove(creep);
    return true;
}

function stepXY(pos, dir) {
    if (!pos || !dir) return null;
    const x = pos.x + DIR_DX[dir];
    const y = pos.y + DIR_DY[dir];
    if (x < 0 || x > 49 || y < 0 || y > 49) return null;
    return {x, y, roomName: pos.roomName};
}

/** Next cached step still closes on `target` — keep the path, skip a search. */
function pathHeadsToward(creep, pathState, target, range) {
    if (!creep || !creep.pos || !target || !pathState || !pathState.path) return false;
    const dir = parseInt(pathState.path[0], 10);
    if (!dir) return false;
    const next = stepXY(creep.pos, dir);
    if (!next) {
        return !!(pathState.target && pathState.target.roomName === target.roomName
            && target.roomName !== creep.pos.roomName);
    }
    if (target.roomName !== creep.pos.roomName) {
        return !!(pathState.target && pathState.target.roomName === target.roomName);
    }
    const cur = Math.max(Math.abs(creep.pos.x - target.x), Math.abs(creep.pos.y - target.y));
    if (cur <= range) return false;
    const nxt = Math.max(Math.abs(next.x - target.x), Math.abs(next.y - target.y));
    return nxt < cur;
}

function skipBarrierLook(room, options) {
    if (options && options.tunnel) return false;
    if (room && room.controller && room.controller.my) return true;
    const intel = typeof INTEL !== 'undefined' ? INTEL[room && room.name] : undefined;
    if (!intel || !intel.owner) return false;
    if (typeof FRIENDLIES_SET !== 'undefined' && FRIENDLIES_SET) return FRIENDLIES_SET.has(intel.owner);
    return typeof FRIENDLIES !== 'undefined' && FRIENDLIES.includes(intel.owner);
}

/** Parked miners, hubs, committed squads, hostiles: engine no-ops the step. */
function occupantSkipBump(occupant) {
    if (!occupant || !occupant.my) return true;
    if (isParkedWorkTile(occupant)) return true;
    if (occupant.memory && occupant.memory.grouped && !isHomeRoomYieldingSquad(occupant)) return true;
    return false;
}

// replay: called from the shibMove fast path, which already excludes squad,
// grouped and combat creeps, so the squad wall refusal is not needed there.
function executePath(creep, pathInfo, options, origin, heading, target, replay) {
    if (!options.flee && heading && inRangeSameRoom(creep.pos, heading, options.range ?? 1)) {
        clearShibMove(creep);
        clearTrailerTowState(creep);
        return false;
    }

    if (!pathInfo.path?.length) {
        return false;
    }

    const posKey = `${creep.pos.x}.${creep.pos.y}.${creep.pos.roomName}`;

    if (pathInfo.pathPos) {
        if (pathInfo.pathPos !== posKey) {
            // One PF tile per serialized dir. slice(2) on 0/49 skipped the
            // hop itself on same-room neighbor detours and left creeps stuck
            // on the portal.
            pathInfo.path = pathInfo.path.slice(1);
            if (!pathInfo.path.length) {
                if (!options.flee && inRangeSameRoom(creep.pos, heading, options.range)) {
                    clearShibMove(creep);
                    clearTrailerTowState(creep);
                }
                return false;
            }
            pathInfo.pathPosTime = 0;
            pathInfo.pathPosTick = Game.time;
        } else if (pathInfo.pathPosTick !== Game.time) {
            // Bump stuck time once per game tick. A second call on the same
            // tile in the same tick must not count as another stuck tick.
            pathInfo.pathPosTime = (pathInfo.pathPosTime || 0) + 1;
            pathInfo.pathPosTick = Game.time;
        }
    }
    pathInfo.pathPos = posKey;

    const nextDirection = parseInt(pathInfo.path[0], 10);
    if (!nextDirection) return false;

    const nextXY = stepXY(creep.pos, nextDirection);
    const intel = typeof INTEL !== 'undefined' ? INTEL[creep.room.name] : undefined;
    if (nextXY && roomIsSkName(creep.room.name, intel)) {
        const advice = skAdviseStep(creep, nextXY, options);
        if (advice) {
            const acted = applySkAdvice(creep, pathInfo, advice);
            if (acted === 'repath') return shibPath(creep, heading, pathInfo, origin, target || heading, options);
            // A step-out or hold issued this tick's intent; a second call must not add another.
            creep._shibMovedTick = Game.time;
            return true;
        }
    }

    const mem = creep.memory;
    const dest = mem && mem.destination;
    if (!nextXY) {
        const leavePos = posAfterMove(creep.pos, nextDirection);
        const avoid = options.avoid && (Array.isArray(options.avoid) ? options.avoid : [options.avoid]);
        if (leavePos && avoid && avoid.includes(leavePos.roomName)) {
            clearShibMove(creep);
            return false;
        }
        if (dest && isSquadCreep(creep) && wouldEnterDest(creep.pos, nextDirection, dest)) {
            clearShibMove(creep);
            return false;
        }
        if (dest && mem.operation === 'remoteDenial' && wouldEnterDest(creep.pos, nextDirection, dest)) {
            clearShibMove(creep);
            return false;
        }
        const pathTargetRoom = pathInfo.target && pathInfo.target.roomName;
        // In-room target: leftover last-hop (maxRooms 2) paths can re-exit
        // through the previous room. Remote haulers store colony in
        // memory.destination, so a dest-only gate misses them.
        // A route deliberately crossing into the destination is not a re-exit.
        if (pathTargetRoom && creep.pos.roomName === pathTargetRoom && !pathInfo.sameRoomDetour
            && !routeCrossingDestExit(creep)) {
            if (leavePos && leavePos.roomName !== pathTargetRoom) {
                clearShibMove(creep);
                if (stepInlandOffExit(creep)) return true;
                return false;
            }
        }
        if (refuseSquadWall(creep, nextDirection)) return false;
        // Stamp the tick so a second shibMove this tick returns early (see shibMove).
        creep._shibMovedTick = Game.time;
        const exitMove = creep.move(nextDirection);
        if (exitMove === OK || exitMove === ERR_TIRED || exitMove === ERR_BUSY) return true;
        return false;
    }

    if (pathInfo.pathPosTime >= 2 && !skipBarrierLook(creep.room, options)) {
        const nextPos = new RoomPosition(nextXY.x, nextXY.y, nextXY.roomName);
        if (handleBarrier(creep, nextPos, options)) return true;
    }

    // Standing occupant, not tileOccupant: an idle park intent marks the tile
    // as leaving and would skip the shove.
    const occupant = findOccupyingCreep(creep.room, nextXY, creep.id);
    if (occupant && (!mem || mem.trailer !== occupant.id)) {
        if (!occupantSkipBump(occupant)
            && creepBumping(creep, pathInfo, options, nextDirection, nextXY, occupant)) {
            creep._shibMovedTick = Game.time;
            return true;
        }
        // Bump/swap failed or unbumpable: still issue the path step. Engine
        // follow/swap/no-op is how a hub ring keeps moving.
    }

    if (!replay && refuseSquadWall(creep, nextDirection)) return false;
    // Stamp the tick so a second shibMove this tick returns early (see shibMove).
    creep._shibMovedTick = Game.time;
    const moveResult = creep.move(nextDirection);
    if (moveResult === OK || moveResult === ERR_TIRED) {
        return true;
    }
    if (moveResult === ERR_BUSY) return true;
    return false;
}

function handleBarrier(creep, nextPos, options) {
    if (!nextPos || typeof nextPos.checkForBarrierStructure !== 'function') return false;
    const barrier = nextPos.checkForBarrierStructure();
    const owner = INTEL[nextPos.roomName] && INTEL[nextPos.roomName].owner;
    if (!barrier || (owner && ((typeof FRIENDLIES_SET !== 'undefined' && FRIENDLIES_SET && FRIENDLIES_SET.has(owner))
        || (typeof FRIENDLIES !== 'undefined' && FRIENDLIES.includes(owner))))) return false;

    if (options.tunnel || creep.hasActiveBodyparts(ATTACK) || creep.hasActiveBodyparts(WORK) || creep.hasActiveBodyparts(RANGED_ATTACK)) {
        creep.memory.barrierClearing = barrier.id;
        if (creep.attack(barrier) === OK || creep.dismantle(barrier) === OK || creep.rangedAttack(barrier) === OK) {
            const moveState = getShibMove(creep);
            if (moveState) moveState.pathPosTime = 0;
            return true;
        }
    }
    clearShibMove(creep);
    return false;
}

// Maze raise is for hostile/obstacle tunnels. dumpTo/haulerDelivery pass
// honorMaxOps with maxOps 800. Raising those to MAZE_MAXOPS (12000) made
// every dumper in a maze-flagged owned room pay a 12k-op search. Incomplete
// still maze-retries next tick via _mazeOpsRetry. Other economy movers keep
// the maze raise so a cheap miss does not detour out of the room.
function shouldRaiseMazeOps(creep, origin, target, options) {
    if (creep.memory && creep.memory._mazeOpsRetry) return true;
    if (!(roomNeedsMazeOps(origin.roomName) || roomNeedsMazeOps(target.roomName))) return false;
    if (options && (options.flee || options.squad || options.hopGoals)) return true;
    if (options && options.honorMaxOps && origin.roomName === target.roomName) return false;
    return true;
}

function destSearchMemoKey(creep, origin, target, options) {
    const range = options.range == null ? 1 : options.range;
    const matrixKey = typeof liveMatrixKey === 'function'
        ? liveMatrixKey(origin.roomName, creep, options)
        : '';
    return target.roomName + ':' + target.x + ':' + target.y + ':' + range + ':' + matrixKey;
}

function destSearchMemo() {
    if (!global._econDestSearch || global._econDestSearchTick !== Game.time) {
        global._econDestSearchTick = Game.time;
        global._econDestSearch = Object.create(null);
    }
    return global._econDestSearch;
}

function reuseDestSearch(creep, origin, target, options) {
    if (!isEconomyPathMover(creep) || origin.roomName !== target.roomName) return null;
    if (options && (options.flee || options.squad || options.hopGoals)) return null;
    if (options && (options._forcedRepath || options.useCache === false)) return null;
    if (needsTow(creep)) return null;
    const hit = destSearchMemo()[destSearchMemoKey(creep, origin, target, options)];
    if (!hit || !hit.path || !hit.path.length) return null;
    if (hit.origin.x === origin.x && hit.origin.y === origin.y && hit.origin.roomName === origin.roomName) {
        return {path: hit.path, incomplete: false, ops: 0};
    }
    for (let i = 0; i < hit.path.length; i++) {
        const p = hit.path[i];
        if (p.x === origin.x && p.y === origin.y && (p.roomName || origin.roomName) === origin.roomName) {
            const suffix = hit.path.slice(i + 1);
            if (!suffix.length) return null;
            return {path: suffix, incomplete: false, ops: 0};
        }
    }
    return null;
}

function rememberDestSearch(creep, origin, target, options, result) {
    if (!isEconomyPathMover(creep) || origin.roomName !== target.roomName) return;
    if (options && (options.flee || options.squad || options.hopGoals)) return;
    if (options && (options._forcedRepath || options.useCache === false)) return;
    if (needsTow(creep)) return;
    if (!result || result.incomplete || !result.path || !result.path.length) return;
    const bag = destSearchMemo();
    const key = destSearchMemoKey(creep, origin, target, options);
    if (bag[key]) return;
    bag[key] = {
        origin: {x: origin.x, y: origin.y, roomName: origin.roomName},
        path: result.path,
    };
}

function shibPath(creep, heading, pathInfo, origin, target, options) {
    pathInfo.pathOptions = {
        range: options.range,
        offRoad: options.offRoad || undefined,
        ignoreRoads: options.ignoreRoads || undefined,
        avoidHostiles: options.avoidHostiles || undefined,
    };
    if (applyClaimRouting(creep, options, target)) {
        return false;
    }
    const pathKey = `${origin.roomName}_${origin.x}_${origin.y}_${target.roomName}_${target.x}_${target.y}`;

    // Early exit for adjacent same-room targets
    if (origin.roomName === target.roomName && creep.pos.isNearTo(heading)) {
        const adjIntel = typeof INTEL !== 'undefined' ? INTEL[creep.room.name] : undefined;
        if (roomIsSkName(creep.room.name, adjIntel)) {
            const advice = skAdviseStep(creep, target, options);
            if (advice === 'out') {
                skStepOut(creep);
                clearShibMove(creep);
                return true;
            }
            if (advice === 'hold' || advice === 'repath') return true;
        }
        const dir = creep.pos.getDirectionTo(heading);
        const nextXY = dir ? stepXY(creep.pos, dir) : null;
        if (nextXY) {
            const occupant = findOccupyingCreep(creep.room, nextXY, creep.id);
            if (occupant && (!creep.memory || creep.memory.trailer !== occupant.id)
                && !occupantSkipBump(occupant)
                && creepBumping(creep, {path: String(dir)}, options, dir, nextXY, occupant)) {
                creep._shibMovedTick = Game.time;
                return true;
            }
        }
        clearShibMove(creep);
        if (refuseSquadWall(creep, dir)) return false;
        creep._shibMovedTick = Game.time;
        return creep.move(dir);
    }

    const netMove = networkEligibleMove(creep, origin, target);
    if (netMove) notePath('inRoomLong');

    // Cached path?
    let cached;
    if (options.useCache && (!INTEL[creep.room.name] || !INTEL[creep.room.name].threatLevel) && !options.tunnel) {
        if (options.ignoreCreeps) cached = getPath(creep, origin, target, pathInfo);
        else notePath('cacheLookupSkipped');
    }
    if (cached && options.ignoreCreeps) {
        if (netMove) notePath('inRoomCache');
        pathInfo.target = {x: target.x, y: target.y, roomName: target.roomName};
        pathInfo.path = cached;
        pathInfo.usingCached = true;
        pathInfo.pathPos = undefined;
        pathInfo.pathPosTime = 0;
        if (options.fullRoute && options.fullRoute.length) pathInfo.fullRoute = options.fullRoute;
        if (options.route && options.route.length) pathInfo.route = options.route;
        setShibMove(creep, pathInfo);
        delete creep.memory.repathAttempt;
        delete creep.memory.badPathing;
        return executePath(creep, pathInfo, options, origin, heading, target);
    }

    let roomDistance = origin.roomName !== target.roomName
        ? Game.map.getRoomLinearDistance(origin.roomName, target.roomName)
        : 0;

    // Single scale by distance. Previous code did (distance+4)*distance which pushed
    // multi-room CLAIM searches into 40k–60k maxOps and multi-CPU repaths.
    if (roomDistance) {
        const scaled = Math.min(12000, DEFAULT_MAXOPS * (roomDistance + 2));
        options.maxOps = Math.max(options.maxOps || 0, scaled);
    } else {
        options.maxOps = options.maxOps || DEFAULT_MAXOPS;
    }
    if (creep.memory && creep.memory._pathRangeBump) {
        options.range = Math.max(options.range ?? 1, creep.memory._pathRangeBump);
    }
    if (shouldRaiseMazeOps(creep, origin, target, options)) {
        options.maxOps = Math.max(options.maxOps, MAZE_MAXOPS);
    }

    // Prefer precomputed / in-progress route. Always re-calling findRoute ignored
    // reserver mining routes and paid Game.map.findRoute on every repath.
    let allowedRooms = pathInfo.sameRoomDetourRooms || pathInfo.route || options.route;
    if (pathInfo.sameRoomDetour && pathInfo.sameRoomDetourRooms && pathInfo.sameRoomDetourRooms.length) {
        allowedRooms = pathInfo.sameRoomDetourRooms;
        if (!allowedRooms.includes(origin.roomName)) {
            allowedRooms = [origin.roomName].concat(allowedRooms);
        }
    } else if (roomDistance) {
        if (allowedRooms && allowedRooms.length) {
            if (!allowedRooms.includes(creep.room.name)) {
                allowedRooms = [creep.room.name].concat(allowedRooms);
            }
            pathInfo.route = allowedRooms;
        } else {
            let route = (global.isSectorCenterRoomName && isSectorCenterRoomName(target.roomName))
                ? findSectorCenterRoute(origin.roomName, target.roomName, options)
                : findRoute(origin.roomName, target.roomName, options);
            if (route && route.length) {
                if (!route.includes(creep.room.name)) route = [creep.room.name].concat(route);
                allowedRooms = route;
                pathInfo.route = route;
            }
        }
    }
    if (options.fullRoute && options.fullRoute.length) pathInfo.fullRoute = options.fullRoute;
    if (!allowedRooms || !allowedRooms.length) {
        allowedRooms = roomDistance
            ? greedyExitRooms(origin.roomName, target.roomName)
            : [origin.roomName];
    }
    allowedRooms = filterAvoidedRooms(allowedRooms, options, [origin.roomName, target.roomName]);

    const detourPending = !!(creep.memory && creep.memory._sameRoomDetourPending
        && creep.memory._sameRoomDetourPending >= Game.time - 2
        && origin.roomName === target.roomName);
    if (detourPending) {
        const detourRooms = sameRoomDetourRooms(origin.roomName, options);
        if (detourRooms.length >= 2) {
            allowedRooms = detourRooms;
            options.sameRoomDetour = true;
            options.sameRoomDetourRooms = detourRooms;
        }
        delete creep.memory._sameRoomDetourPending;
    }

    const goals = options.hopGoals && options.hopGoals.length
        ? options.hopGoals
        : {pos: target, range: options.range};
    const runSearch = (rooms, maxOps, maxRooms) => {
        if (netMove) notePath('inRoomPf');
        const result = pfSearch(origin, goals, {
            maxOps,
            maxRooms,
            heuristicWeight: searchHeuristic(creep, origin, target, options),
            roomCallback: roomAllowCallback(rooms, (roomName) => getMatrix(roomName, creep, options)),
        });
        noteUnhookedSearch(result);
        return result;
    };
    // Economy maze-ops miss: do not PathFinder.search again this origin→target
    // until the backoff expires. Follow a cached incomplete tail if we have one.
    // The creep still runs (bump / execute / recover) — this is not idleFor.
    if (economySearchHeld(creep, origin, target)) {
        notePath('searchBackoff');
        const cachedIncomplete = getPath(creep, origin, target, pathInfo);
        if (cachedIncomplete) {
            pathInfo.target = {x: target.x, y: target.y, roomName: target.roomName};
            pathInfo.path = cachedIncomplete;
            pathInfo.usingCached = true;
            pathInfo.pathPos = undefined;
            pathInfo.pathPosTime = 0;
            setShibMove(creep, pathInfo);
            return executePath(creep, pathInfo, options, origin, heading, target);
        }
        return recoverIncompletePath(creep, pathInfo);
    }
    // Same-room: stay in-room first. Neighbor corridors retry next tick
    // (applySameRoomDetour used to chain a second search this tick).
    // Multi-room: never cap below the allowed list (Math.min with maxRooms=7
    // used to abort 8+ room trips).
    const reused = !detourPending ? reuseDestSearch(creep, origin, target, options) : null;
    let result = reused || runSearch(
        allowedRooms,
        detourPending ? Math.max(options.maxOps || 0, SAME_ROOM_DETOUR_OPS) : options.maxOps,
        origin.roomName === target.roomName && !detourPending
            ? 1
            : (allowedRooms.length ? allowedRooms.length + 2 : (options.maxRooms || 1)),
    );
    if (!reused) rememberDestSearch(creep, origin, target, options, result);
    // Economy partial result: keep it for recoverIncompletePath (never complete).
    if (result.incomplete && result.path && result.path.length && isEconomyPathMover(creep)) {
        pathInfo._incPartial = result.path;
    } else if (pathInfo._incPartial) {
        delete pathInfo._incPartial;
    }
    if (typeof Memory !== 'undefined' && Memory.dojoDebug === true && result) {
        pathInfo._dbg = {
            incomplete: !!result.incomplete,
            len: result.path ? result.path.length : 0,
            cost: result.cost,
            ops: result.ops,
        };
    }
    if (!detourPending
        && allowSameRoomDetour(options, origin, target)
        && sameRoomSearchNeedsDetour(origin, target, result)) {
        const rooms = sameRoomDetourRooms(origin.roomName, options);
        if (rooms.length >= 2) {
            creep.memory._sameRoomDetourPending = Game.time;
            pathInfo.target = {x: target.x, y: target.y, roomName: target.roomName};
            pathInfo.targetRoom = target.roomName;
            setShibMove(creep, pathInfo);
            return false;
        }
    }

    if (result.incomplete) notePath('missIncompleteNotCached');
    if (!result.incomplete) {
        pathInfo.target = {x: target.x, y: target.y, roomName: target.roomName};
        pathInfo.path = serializePath(creep.pos, result.path);
        if (options.sameRoomDetour) {
            pathInfo.sameRoomDetour = true;
            if (options.sameRoomDetourRooms && options.sameRoomDetourRooms.length) {
                pathInfo.sameRoomDetourRooms = options.sameRoomDetourRooms;
            }
        } else if (origin.roomName === target.roomName) {
            pathInfo.sameRoomDetour = undefined;
            pathInfo.sameRoomDetourRooms = undefined;
        }
        pathInfo.pathKey = pathKey;
        pathInfo.pathAge = 0;
        pathInfo.pathPos = undefined;
        pathInfo.pathPosTime = 0;
        setShibMove(creep, pathInfo);

        if (options.ignoreCreeps) cachePath(creep, origin, target, pathInfo);
        if (options.getPath) return pathInfo.path;

        // Success - clear failure state. An identical forced repath is not
        // success: it shares #236's search-fail hold so traveler does not
        // PathFinder again every 2–3 ticks. A new path clears the hold.
        delete creep.memory.repathAttempt;
        delete creep.memory.badPathing;
        delete creep.memory._mazeOpsRetry;
        delete creep.memory._pathRangeBump;
        if (options._forcedRepath && options._prevPath && pathInfo.path === options._prevPath) {
            noteEconomySearchFail(creep, origin, target, false);
        } else {
            clearEconomySearchFail(creep);
        }

        return executePath(creep, pathInfo, options, origin, heading, target);
    }

    // Stamp the dest so next tick is not treated as a target change (that
    // wipe would reset maze/range retries and loop 1500-op searches).
    pathInfo.target = {x: target.x, y: target.y, roomName: target.roomName};
    pathInfo.targetRoom = target.roomName;
    setShibMove(creep, pathInfo);

    // Incomplete often means the tunnel was not explored. Retry with maze ops
    // next tick — chaining PathFinder.search here (1500 + 4000 detour + 12000
    // maze + another detour) is how one stuck creep burns several CPU.
    // After the maze search itself is still incomplete, stop leaving
    // _mazeOpsRetry set: that used 12000 ops on every later tick for the
    // same dest (spike pf:E48S22:78). Economy movers back off instead.
    const usedMaze = (options.maxOps || 0) >= MAZE_MAXOPS;
    if (isEconomyPathMover(creep) && usedMaze) {
        noteEconomySearchFail(creep, origin, target);
        if (creep.memory) delete creep.memory._mazeOpsRetry;
    } else if (options._forcedRepath && isEconomyPathMover(creep)) {
        // Incomplete forced repath (not maze-ops): same hold, no dest drop.
        noteEconomySearchFail(creep, origin, target, false);
    }
    if (!creep.memory._mazeOpsRetry && (options.maxOps || 0) < MAZE_MAXOPS) {
        creep.memory._mazeOpsRetry = Game.time;
        stepOffArrivalExit(creep, options);
        return false;
    }

    // Economy: a bump cannot change hop goals or a cross-room search, and a
    // same-room bump is one-shot and capped at 10. Military keeps the old bump.
    const econMover = isEconomyPathMover(creep);
    const baseRange = options.range ?? 1;
    const canBump = !econMover || (!(options.hopGoals && options.hopGoals.length)
        && origin.roomName === target.roomName
        && creep.memory._pathRangeBump === undefined
        && baseRange < 10);
    if (!creep.memory.repathAttempt || creep.memory.repathAttempt + 10 < Game.time) {
        creep.memory.repathAttempt = Game.time;
        if (canBump) {
            creep.memory._pathRangeBump = econMover ? Math.min(baseRange + 1, 10) : baseRange + 1;
            stepOffArrivalExit(creep, options);
            return false;
        }
    }
    // Economy never reaches the badPathing / idle ladder below.
    if (econMover) return recoverIncompletePath(creep, pathInfo);

    // Permanent failure path
    if (!creep.memory.badPathing && roomDistance) {
        creep.memory.badPathing = 1;
        deleteRoute(origin.roomName, target.roomName);
        deleteRoute(creep.room.name, target.roomName);
    } else {
        creep.memory.badPathing = (creep.memory.badPathing || 0) + 1;
        if (creep.memory.badPathing > 10) {
            if (!roomDistance) {
                const dest = creep.memory.destination;
                const hasTargetOp = dest && Memory.targetRooms && Memory.targetRooms[dest];
                const hasAuxOp = dest && Memory.auxiliaryTargets && Memory.auxiliaryTargets[dest];
                const squadOp = creep.memory.role === 'longbowSquad'
                    || creep.memory.operation === 'roomDenial'
                    || creep.memory.operation === 'stronghold';
                // A 2×2 that cannot step used to suicide one body at home and
                // delete the operation. Drop the path and keep the target.
                if (squadOp && (hasTargetOp || hasAuxOp)) {
                    if (typeof log !== 'undefined' && log.a) {
                        log.a(`${creep.name} stuck pathing in ${roomLink(creep.room.name)}. Keeping ${roomLink(dest)}.`, 'HIGH COMMAND: ');
                    }
                    if (typeof Memory !== 'undefined' && Memory.dojoDebug === true) {
                        require('dojoDebug').dbg('move', {
                            name: creep.name,
                            path: 'pathFail',
                            guard: 'keep-op',
                            bad: creep.memory.badPathing,
                            room: creep.room && creep.room.name,
                            incomplete: pathInfo._dbg && pathInfo._dbg.incomplete,
                            len: pathInfo._dbg && pathInfo._dbg.len,
                            cost: pathInfo._dbg && pathInfo._dbg.cost,
                        });
                    }
                    creep.memory.badPathing = 0;
                    clearShibMove(creep);
                    return false;
                }
                if (hasTargetOp || hasAuxOp) {
                    if (typeof Memory !== 'undefined' && Memory.dojoDebug === true) {
                        require('dojoDebug').dbg('move', {
                            name: creep.name,
                            path: 'pathFail',
                            guard: 'suicide',
                            bad: creep.memory.badPathing,
                            room: creep.room && creep.room.name,
                            incomplete: pathInfo._dbg && pathInfo._dbg.incomplete,
                            len: pathInfo._dbg && pathInfo._dbg.len,
                            cost: pathInfo._dbg && pathInfo._dbg.cost,
                        });
                        require('dojoDebug').dbg('squad', {
                            phase: 'op cancel',
                            reason: 'suicide',
                            squad: creep.id,
                            dest: dest,
                        });
                    }
                    log.d(`${creep.name} is stuck in ${creep.room.name} and is unable to path from ${creep.pos} to ${target}. Suiciding for the good of the CPU.`);
                    log.d('Ret - ' + JSON.stringify(result));
                    if (allowedRooms) log.d('Path - ' + allowedRooms);
                    if (Memory.targetRooms) delete Memory.targetRooms[dest];
                    if (Memory.auxiliaryTargets) delete Memory.auxiliaryTargets[dest];
                    if (INTEL) delete INTEL[dest];
                    log.d('Canceling operation in ' + roomLink(dest) + ' as we cannot find a path.', 'HIGH COMMAND: ');
                    return creep.suicide();
                }
                // Non-operation destination (e.g. explorer signing/exploring): just give up this target.
                log.d(`${creep.name} is stuck in ${creep.room.name} and is unable to path from ${creep.pos} to ${target}. Clearing destination.`);
                clearShibMove(creep);
                if (dest) creep.memory.destination = undefined;
                return false;
            }
            // Multi-room path failure: idle and repath later. Do not clear destination
            // for active ops — operation handlers (e.g. strongholdAttack) still need it
            // and RoomPosition throws on undefined roomName.
            log.d(`${creep.name} is stuck in ${creep.room.name} and is unable to path from ${creep.pos} to ${target}. Clearing path state.`);
            clearShibMove(creep);
            creep.memory.badPathing = undefined;
            const dest = creep.memory.destination;
            const hasOp = dest && (
                (Memory.targetRooms && Memory.targetRooms[dest]) ||
                (Memory.auxiliaryTargets && Memory.auxiliaryTargets[dest])
            );
            if (dest && !hasOp && !creep.memory.operation) {
                creep.memory.destination = undefined;
            }
            creep.idleFor(5);
            return false;
        }
    }

    creep.idleFor(3);
    return false;
}


/**
 * A "retry next tick" return issues no move. On 0/49 the engine carries the
 * creep back to the room it just left, so the retry runs there instead and
 * the creep ping-pongs: ptH8724/ptH8962 crossed E43S9 (0,28) <-> E42S9
 * (49,28) every 3 ticks until they died, because the first 2000-op hop search
 * out of E42S9's east strip is incomplete and the maze retry never got a tick
 * in E42S9. Step inland unless this exit is the hop we are crossing.
 */
function stepOffArrivalExit(creep, options) {
    if (!creep || !creep.pos || !onExitTile(creep.pos)) return false;
    if (options && options.hopExitDir && onExitToward(creep.pos, options.hopExitDir)) return false;
    // A reserver/remote mover whose route is deliberately entering its
    // destination through this exit keeps the step; yanking inland here
    // bounced it back off the south border.
    if (routeCrossingDestExit(creep)) return false;
    const mem = creep.memory;
    if (mem && (mem.military || mem.holdPortal)) return false;
    if (isSquadCreep(creep)) return false;
    return stepInlandOffExit(creep);
}

// Economy movers only: haulers, remote haulers, pre-haulers and other non-military
// walkers. Military, squad and quad movement keeps the existing incomplete tail.
function routeCrossingDestExit(creep) {
    const mem = creep && creep.memory;
    const dest = mem && mem.destination;
    if (!dest || !creep.pos || creep.pos.roomName === dest) return false;
    const state = getShibMove(creep);
    if (!state || !state.path || !state.path.length) return false;
    const dir = parseInt(state.path[0], 10);
    if (!dir) return false;
    const landing = exitStepRoom(creep.pos, dir);
    return !!(landing && landing !== creep.pos.roomName && landing === dest);
}

function isEconomyPathMover(creep) {
    const mem = creep && creep.memory;
    if (!mem) return false;
    if (mem.military || mem.grouped) return false;
    if (mem.squadMembers && mem.squadMembers.length) return false;
    if (typeof COMBAT_ROLES !== 'undefined' && COMBAT_ROLES.includes(mem.role)) return false;
    return !isSquadCreep(creep);
}

// Incomplete search with no bump left. Never idle here: step off the exit edge
// first, then drop the stale route and hop state so the next tick re-resolves.
function recoverIncompletePath(creep, pathInfo) {
    // Economy partial route from this tick's search: cache it for a short TTL
    // (economy-only reads), then step along it now. Never marked complete.
    if (pathInfo && pathInfo._incPartial && pathInfo.target) {
        const partial = pathInfo._incPartial;
        delete pathInfo._incPartial;
        const serialized = serializePath(creep.pos, partial);
        if (serialized) {
            cachePath(creep, creep.pos, pathInfo.target, {
                path: serialized,
                pathOptions: pathInfo.pathOptions,
                incomplete: true,
            });
            notePath('incompleteCached');
            pathInfo.path = serialized;
            pathInfo.pathPos = undefined;
            pathInfo.pathPosTime = 0;
            setShibMove(creep, pathInfo);
            const t = pathInfo.target;
            const range = pathInfo.pathOptions ? pathInfo.pathOptions.range : 1;
            return executePath(creep, pathInfo, {range: range ?? 1}, creep.pos,
                new RoomPosition(t.x, t.y, t.roomName), new RoomPosition(t.x, t.y, t.roomName));
        }
    }
    if (pathInfo) delete pathInfo._incPartial;
    // The route is deliberately crossing this exit into the destination room.
    // Stepping inland and dropping the route sends the creep back out of the
    // room it just entered (reserver bounce on the south border).
    if (creep.pos && onExitTile(creep.pos) && routeCrossingDestExit(creep)) {
        const state = getShibMove(creep);
        const dir = parseInt(state.path[0], 10);
        if (dir && !(creep.fatigue > 0)) {
            creep._shibMovedTick = Game.time;
            creep.move(dir);
        }
        return true;
    }
    if (creep.pos && onExitTile(creep.pos) && stepInlandOffExit(creep)) {
        markMoveBlocked(creep);
        clearShibMove(creep);
        return true;
    }
    if (pathInfo && pathInfo.targetRoom && pathInfo.targetRoom !== creep.room.name) {
        deleteRoute(creep.room.name, pathInfo.targetRoom);
    }
    clearShibMove(creep);
    return false;
}

// Room a single step lands in. stepXY returns null for an exit step, so the
// neighbor room is read from the map (cardinal directions only).
function exitStepRoom(pos, dir) {
    if (!pos || !dir) return null;
    const next = stepXY(pos, dir);
    if (next) return next.roomName;
    if (typeof Game === 'undefined' || !Game.map || !Game.map.describeExits) return null;
    const exits = Game.map.describeExits(pos.roomName);
    return (exits && exits[dir]) || null;
}

function nextPosFromPath(pathInfo, creep) {
    if (!pathInfo || !pathInfo.path || !pathInfo.path.length || !creep || !creep.pos) return null;
    const dir = parseInt(pathInfo.path[0], 10);
    return dir ? stepXY(creep.pos, dir) : null;
}

function repathAroundCreeps(creep, heading, pathInfo, origin, target, options) {
    if (creep.memory._shibStuckRepath === Game.time) return false;
    if (creep.memory._shibStuckRepath && creep.memory._shibStuckRepath + 10 >= Game.time) {
        return false;
    }
    if (economySearchHeld(creep, origin, target || heading)) {
        notePath('repathBackoffSkips');
        return false;
    }

    // Packed bunkers: several haulers/drones stalling on a movable friendly
    // used to each fire ignoreCreeps:false PathFinder (10–40 CPU, billed as
    // the role). Traffic bump/swap already ran; wait a tick for them to move.
    // Parked / 0-MOVE / squad blockers still get a real around-creeps search.
    const blocked = nextPosFromPath(pathInfo, creep);
    const occ = blocked && creep.room && findOccupyingCreep(creep.room, blocked, creep.id);
    if (occ && occ.my && !creep.memory.military
        && !isImmobileBlocker(occ) && !isParkedWorkTile(occ)
        && !(occ.memory && occ.memory.grouped)) {
        // Stamp the cooldown so a still-blocked creep maze-searches ~10 ticks later.
        creep.memory._shibStuckRepath = Game.time;
        pathInfo.pathPosTime = 0;
        return true;
    }

    creep.memory._shibStuckRepath = Game.time;
    pathInfo.pathPosTime = 0;
    const prevPath = pathInfo.path;
    delete pathInfo.path;
    delete pathInfo.pathPos;
    notePath('stuckRepaths');
    const around = Object.assign({}, options, {
        ignoreCreeps: false, useCache: false, _forcedRepath: true, _prevPath: prevPath,
    });
    notePath('forcedRepaths');
    return shibPath(creep, heading, pathInfo, origin, target || heading, around);
}

// Engine default is 1.2. Forcing 1 expands more nodes for a shorter path.
// Combat, flee, tunnels, squads, and source-keeper rooms stay optimal.
function searchHeuristic(creep, origin, target, options) {
    if (options && options.heuristicWeight) return options.heuristicWeight;
    if (options && (options.flee || options.tunnel || options.squad)) return 1;
    const mem = creep && creep.memory;
    if (mem && (mem.military || mem.operation || mem.squadMembers)) return 1;
    if (mem && typeof COMBAT_ROLES !== 'undefined' && COMBAT_ROLES.includes(mem.role)) return 1;
    const intel = typeof INTEL !== 'undefined' ? INTEL : null;
    if (origin && roomIsSkName(origin.roomName, intel && intel[origin.roomName])) return 1;
    if (target && roomIsSkName(target.roomName, intel && intel[target.roomName])) return 1;
    return 1.2;
}

function roomAllowCallback(rooms, matrixFor) {
    const allow = Object.create(null);
    for (let i = 0; i < rooms.length; i++) allow[rooms[i]] = 1;
    const limited = rooms.length > 0;
    return (roomName) => {
        if (limited && !allow[roomName]) return false;
        return matrixFor(roomName);
    };
}

function noteUnhookedSearch(result) {
    if (global._cpuWatchHooks) return;
    if (typeof notePathFinderSearch === 'function') notePathFinderSearch(result, 0);
}

/**
 * Stuck recovery when the next path tile is blocked.
 * Returns true only if this tick issued a move that can free progress.
 * Returns false so the caller can repath — never "succeed" while standing still.
 */
function creepBumping(creep, pathInfo, options, nextDirection, nextPosition, bumpCreep) {
    if (!pathInfo?.path?.length) return false;

    if (!nextDirection) {
        nextDirection = parseInt(pathInfo.path[0], 10);
        if (!nextDirection) return false;
    }

    if (!nextPosition) {
        nextPosition = stepXY(creep.pos, nextDirection);
        if (!nextPosition) return false;
    }

    if (!bumpCreep) {
        bumpCreep = findOccupyingCreep(creep.room, nextPosition, creep.id);
    }

    // No friendly on the next tile (structure, edge case, enemy): repath — do not random thrash.
    if (!bumpCreep || !bumpCreep.my) {
        return false;
    }

    const idleBlocker = isIdleWaiting(bumpCreep);
    // Same-direction leader: do not shove them off the road. Caller follows.
    // Idle park/idle-step is not traffic — still shove them off our tile.
    if (!idleBlocker && occupantIsLeaving(bumpCreep, nextPosition, creep) && !occupantWantsPos(bumpCreep, creep.pos)) {
        return false;
    }

    // 1) Pull-swap through immobile / tow-waiting blockers when weight allows.
    if (tryPullSwapThrough(creep, bumpCreep, nextDirection)) {
        if (ICONS?.traffic) bumpCreep.say(ICONS.traffic, true);
        markMoveBlocked(bumpCreep);
        return true;
    }

    // 1b) Head-on MOVE swap when the blocker wants our tile.
    if (tryTrafficSwap(creep, bumpCreep, nextDirection)) {
        if (ICONS?.traffic) bumpCreep.say(ICONS.traffic, true);
        return true;
    }

    // Seats and packed quads are never a bump target.
    if (isVacateProtected(bumpCreep)) return false;

    if (isImmobileBlocker(bumpCreep) || isPullSwapBlocker(bumpCreep)) return false;

    const groupedMover = !!creep.memory?.grouped;
    const worker = !!workAnchor(bumpCreep);
    // Packed/packing squads always shove civilians. longbowSquad is not in
    // PRIORITIES so they default to 10 and would lose to haulers.
    // Idle waiters and lower-priority workers yield. A worker keeps a tile
    // inside its work range instead of stepping off the job.
    const canPush = idleBlocker || groupedMover || creepWinsTraffic(creep, bumpCreep);
    if (canPush && (isBumperCandidate(bumpCreep) || worker || idleBlocker)) {
        const shoved = vacatePos(nextPosition, {
            reason: 'want',
            requester: creep,
            ignoreIds: new Set([creep.id]),
            room: creep.room,
        }) || tryIdleSwap(creep, bumpCreep, nextDirection);
        if (!shoved) return false;
        const bumpMove = getShibMove(bumpCreep);
        if (bumpMove) bumpMove.pathPosTime = 0;
        creep.move(nextDirection);
        return true;
    }

    // 4) We lose priority: step aside only when the winner is coming onto our tile.
    // Reversing because someone is idle/ahead in a 1-wide corridor is the bounce.
    if (!occupantWantsPos(bumpCreep, creep.pos)) return false;
    const selfYield = findYieldDirection(creep, nextPosition);
    if (selfYield) {
        creep.move(selfYield);
        markMoveBlocked(creep);
        clearShibMove(creep);
        return true;
    }

    return false;
}

executePath = profiler.registerFN(executePath, 'shibMove.executePath');
shibPath = profiler.registerFN(shibPath, 'shibMove.shibPath');
creepBumping = profiler.registerFN(creepBumping, 'shibMove.creepBumping');

// roll is Math.random() in the mover. Stuck 2 repaths when roll < 0.5.
// Stuck 3+ always repaths. Squads and tunnel digs do not.
function shouldTravelerRepath(stuck, roll, creep, options) {
    if (options && (options.tunnel || options.squad)) return false;
    const mem = creep && creep.memory;
    if (mem && (mem.grouped || (mem.squadMembers && mem.squadMembers.length))) return false;
    if (creep && isSquadCreep(creep)) return false;
    if (!(stuck >= 2)) return false;
    if (stuck >= 3) return true;
    return roll < 0.5;
}

/**
 * A creep that has reached its waiting spot and will idle on purpose should not
 * keep a leftover path or stuck counter. Same cleanup as the "arrived" branch
 * of shibMove, callable by roles that stop calling shibMove while they wait.
 * @returns {boolean} true if there was state to clear
 */
function settleWaiter(creep) {
    if (!creep) return false;
    if (!getShibMove(creep)) return false;
    clearShibMove(creep);
    clearTrailerTowState(creep);
    return true;
}

module.exports = {
    shibMove,
    settleWaiter,
    executePath,
    handleBarrier,
    shibPath,
    creepBumping,
    searchHeuristic,
    shouldTravelerRepath,
    networkEligibleMove,
    SEARCH_FAIL_BACKOFF,
    economySearchHeld,
    noteEconomySearchFail,
    economySearchFailCount,
    economySearchFailUntil,
    clearEconomySearchFail,
    isEconomyPathMover,
    shouldRaiseMazeOps,
    reuseDestSearch,
    rememberDestSearch,
    dropUnreachableWorkDest,
    workDestSkipped,
    skipWorkDest,
    routeCrossingDestExit,
    recoverIncompletePath,
};
