/*

 * Copyright for Bob "Shibdib" Sardinia - See license file for more information,(c) 2023.

 *

 * Squad movement pathfinding and execution.

 */


const {DEFAULT_MAXOPS, MAZE_MAXOPS, FLEE_RANGE} = require('pathState');

const {
    normalizePos,
    getPosKey,
    endpointInRange,
    gatherThreats,
    isImmobileBlocker,
    roomNeedsMazeOps,
    getShibSquadMove,
    ensureShibSquadMove
} = require('pathUtils');

const {
    findRoute,
    attachStagingAvoid,
    filterAvoidedRooms,
    preferredExitAlong,
    exitDirToNeighbor,
    applySameRoomDetour
} = require('pathRoute');

const {serializePath} = require('pathPathCache');
const {skAdviseStep, skEscapeDirection, skInShot} = require('pathMatrix');

const {
    getSquadMatrix,
    posAfterMove,
    formationRange,
    tileBlocked,
    collectThroughPairs,
    inlandRoomPos,
    THROUGH_INLAND,
    onExitTile,
    exitDirectionTo
} = require('pathFormation');
const {
    tileOccupant,
    yieldOccupant,
    isBumperCandidate,
    isHomeRoomYieldingSquad,
} = require('pathTraffic');

function resolveAllowedRooms(originRoom, targetRoom, options) {
    let rooms;
    if (options.route && options.route.length) {
        rooms = options.route.includes(originRoom) ? options.route.slice() : [originRoom].concat(options.route);
    } else {
        const route = findRoute(originRoom, targetRoom, options);
        if (route?.length) {
            rooms = route.includes(originRoom) ? route.slice() : [originRoom].concat(route);
        } else {
            rooms = [originRoom].concat(Object.values(Game.map.describeExits(originRoom)));
        }
    }
    return filterAvoidedRooms(rooms, options, [originRoom, targetRoom]);
}

// Same window as shibMove: PathFinder cannot finish a 2×2 search 3+ rooms out.
const HOP_WINDOW = 2;
const HOP_AFTER = 2;
// Incomplete maze search is 12k ops. Hold so a stalled 2×2 does not bill that every tick.
const SEARCH_FAIL_HOLD = 8;
// Cached step landed on a wall or a hostile body. The matrix already avoids
// those; one retry next tick is enough if they moved. Not the 8-tick maze hold.
const STEP_BLOCK_HOLD = 2;

function applySquadHop(origin, target, options) {
    if (origin.roomName === target.roomName) return null;
    if (options.noHop) return null;

    let route = options.fullRoute || options.route;
    if (!route || !route.length || !route.includes(target.roomName)) {
        route = findRoute(origin.roomName, target.roomName, options);
    }
    if (!route || !route.length) return null;

    if (!route.includes(origin.roomName)) {
        const fresh = findRoute(origin.roomName, target.roomName, options);
        if (fresh && fresh.length) {
            route = fresh.includes(origin.roomName) ? fresh : [origin.roomName].concat(fresh);
        } else {
            route = [origin.roomName].concat(route);
        }
    }

    const idx = route.indexOf(origin.roomName);
    if (idx < 0 || idx >= route.length - 1) return null;

    options.fullRoute = route;
    const remaining = route.length - idx;
    const nextRoom = route[idx + 1];
    if (nextRoom === target.roomName || remaining <= HOP_AFTER) {
        options.route = route.slice(idx);
        return null;
    }

    const lookAhead = route[idx + 2] || target.roomName;
    options.route = route.slice(idx, idx + HOP_WINDOW);
    options.maxRooms = HOP_WINDOW;
    const through = squadHopThroughTarget(origin.roomName, nextRoom, lookAhead);
    if (through.goals && through.goals.length) options.hopGoals = through.goals;
    options.range = through.range;
    return through.pos;
}

// Goal is THROUGH_INLAND tiles into a 2-wide through-portal, not the landing
// and not 25,25. That keeps the serialized path crossing AND stepping off the
// exit so we do not repath (and walk the edge) on the entry tile.
function squadHopThroughTarget(fromRoom, nextRoom, lookAheadRoom) {
    const fallback = {pos: new RoomPosition(25, 25, nextRoom), range: 20};
    const exitDir = exitDirToNeighbor(fromRoom, nextRoom);
    if (!exitDir) return fallback;
    const pairs = collectThroughPairs(fromRoom, nextRoom, exitDir);
    if (!pairs.length) return fallback;
    const preferred = preferredExitAlong(exitDir, nextRoom, lookAheadRoom);
    pairs.sort((a, b) => {
        const da = Math.abs(a - preferred) * 10 + Math.abs(a - 25);
        const db = Math.abs(b - preferred) * 10 + Math.abs(b - 25);
        return da - db;
    });
    const goals = [];
    const seen = new Set();
    for (let i = 0; i < pairs.length && goals.length < 8; i++) {
        const pos = inlandRoomPos(nextRoom, exitDir, pairs[i], THROUGH_INLAND);
        const key = pos.x + ',' + pos.y;
        if (seen.has(key)) continue;
        seen.add(key);
        goals.push({pos, range: 1});
    }
    if (!goals.length) return fallback;
    return {pos: goals[0].pos, range: 1, goals};
}

// getRangeTo is Infinity across rooms, so an incomplete path that reached the
// exit toward the target used to be discarded and the 2×2 stalled.
function squadEndpointUsable(end, target, range) {
    if (!end || !target) return false;
    if (end.roomName !== target.roomName) return false;
    return Math.max(Math.abs(end.x - target.x), Math.abs(end.y - target.y)) <= (range || 1);
}


// Engine skips the exit tile, so a 2×2 straddles at chebyshev 2 for one tick.
function inSquadStep(memberPos, leaderPos) {
    const r = formationRange(memberPos, leaderPos);
    if (r <= 1) return true;
    return r <= 2 && (onExitTile(memberPos) || onExitTile(leaderPos)
        || memberPos.roomName !== leaderPos.roomName);
}

function dropSquadPath(creep) {
    const cache = getShibSquadMove(creep);
    if (!cache) return;
    cache.path = undefined;
    cache.endpoint = undefined;
}

function skSquadInShot(leader) {
    if (skInShot(leader)) return true;
    const ids = leader.memory.squadMembers || [];
    for (let i = 0; i < ids.length; i++) {
        const member = Game.getObjectById(ids[i]);
        if (member && skInShot(member)) return true;
    }
    return false;
}

// One search when a cached step would walk into a keeper, then hold so the
// squad does not bounce off the disk edge.
function squadStepHitsKeeper(movers, move, leader) {
    let hits = false;
    for (let i = 0; i < movers.length; i++) {
        const next = posAfterMove(movers[i].pos, move);
        if (!next || next.roomName !== movers[i].pos.roomName) continue;
        const advice = skAdviseStep(movers[i], next, {skStepOnly: true});
        if (advice === 'repath' || advice === 'hold') {
            hits = true;
            break;
        }
    }
    if (!hits) return false;
    const cache = getShibSquadMove(leader);
    if (cache && cache.skHoldDir === move && cache.skHoldTick >= Game.time - 1) {
        cache.skHoldTick = Game.time;
        return true;
    }
    dropSquadPath(leader);
    if (cache) {
        cache.skHoldDir = move;
        cache.skHoldTick = Game.time;
    }
    return true;
}

function squadBlob(leader) {
    const members = (leader.memory.squadMembers || []).map(id => Game.getObjectById(id)).filter(Boolean);
    const packed = [];
    for (let i = 0; i < members.length; i++) {
        if (inSquadStep(members[i].pos, leader.pos)) packed.push(members[i]);
    }
    const movers = [leader];
    for (let i = 0; i < packed.length; i++) movers.push(packed[i]);
    return {members, packed, movers};
}

// One cardinal into the room the body is already in. Corners take the x axis
// so a 2×2 does not split across two neighbors.
function edgeCardinal(pos) {
    if (!pos) return 0;
    if (pos.x === 0) return RIGHT;
    if (pos.x === 49) return LEFT;
    if (pos.y === 0) return BOTTOM;
    if (pos.y === 49) return TOP;
    return 0;
}

function formationStepFits(movers, dir) {
    if (!(dir >= TOP && dir <= TOP_LEFT)) return false;
    const seen = {};
    for (let i = 0; i < movers.length; i++) {
        const body = movers[i];
        if (body.fatigue) return false;
        const next = posAfterMove(body.pos, dir);
        if (!next || tileBlocked(next, true)) return false;
        // Sliding along the border leaves them on the teleport tile.
        if (onExitTile(body.pos) && onExitTile(next)) return false;
        const key = next.x + ',' + next.y + ',' + next.roomName;
        if (seen[key]) return false;
        seen[key] = 1;
    }
    return movers.length > 0;
}

function majorityRoom(movers) {
    const counts = {};
    let room = movers[0].pos.roomName;
    let best = 0;
    for (let i = 0; i < movers.length; i++) {
        const name = movers[i].pos.roomName;
        const n = (counts[name] || 0) + 1;
        counts[name] = n;
        if (n > best) {
            best = n;
            room = name;
        }
    }
    return room;
}

function retreatCardinal(movers) {
    const room = majorityRoom(movers);
    for (let i = 0; i < movers.length; i++) {
        const pos = movers[i].pos;
        if (pos.roomName === room && onExitTile(pos)) {
            const dir = edgeCardinal(pos);
            if (dir) return dir;
        }
    }
    for (let i = 0; i < movers.length; i++) {
        const pos = movers[i].pos;
        if (!onExitTile(pos) || pos.roomName === room) continue;
        const dir = exitDirectionTo(pos.roomName, room);
        if (dir) return dir;
    }
    return 0;
}

function exitRescueDirs(leader, movers) {
    const dirs = [];
    const seen = {};
    const add = (dir) => {
        if (dir !== TOP && dir !== RIGHT && dir !== BOTTOM && dir !== LEFT) return;
        if (seen[dir]) return;
        seen[dir] = 1;
        dirs.push(dir);
    };
    if (onExitTile(leader.pos)) add(edgeCardinal(leader.pos));
    for (let i = 0; i < movers.length; i++) {
        if (movers[i].id === leader.id) continue;
        if (onExitTile(movers[i].pos)) add(edgeCardinal(movers[i].pos));
    }
    add(retreatCardinal(movers));
    return dirs;
}

// The cached step cannot be taken. One shared step off the exit for every
// packed body, then drop the path so the next search starts inland.
function rescueSquadExit(leader, packed, movers) {
    if (!leader || !movers || !movers.length) return false;
    let onExit = false;
    for (let i = 0; i < movers.length; i++) {
        if (onExitTile(movers[i].pos)) onExit = true;
        if (movers[i].fatigue) return false;
    }
    if (!onExit) return false;

    const dirs = exitRescueDirs(leader, movers);
    for (let i = 0; i < dirs.length; i++) {
        const dir = dirs[i];
        if (!formationStepFits(movers, dir)) continue;
        if (nextStepBlocked(leader, movers, dir)) continue;
        if (!clearSquadFootprint(leader, packed, dir)) continue;
        for (let m = 0; m < movers.length; m++) movers[m].move(dir);
        leader.memory.squadMoveTick = Game.time;
        dropSquadPath(leader);
        return true;
    }
    return false;
}

function rescueLeaderExit(leader) {
    if (!leader || !leader.memory || !leader.memory.squadMembers) return false;
    const {packed, movers} = squadBlob(leader);
    return rescueSquadExit(leader, packed, movers);
}

// The step cannot be taken. Drop it, step off an exit if that still fits,
// and skip the next search when this was the cached transit path.
function breachStructureAt(pos) {
    if (!pos || typeof pos.lookFor !== 'function' || typeof LOOK_STRUCTURES === 'undefined') return null;
    let list;
    try {
        list = pos.lookFor(LOOK_STRUCTURES);
    } catch (e) {
        return null;
    }
    if (!list || !list.length) return null;
    let best = null;
    for (let i = 0; i < list.length; i++) {
        const structure = list[i];
        if (!structure || !(structure.hits > 0)) continue;
        const wall = (typeof STRUCTURE_WALL !== 'undefined') ? STRUCTURE_WALL : 'constructedWall';
        const rampart = (typeof STRUCTURE_RAMPART !== 'undefined') ? STRUCTURE_RAMPART : 'rampart';
        if (structure.structureType === wall) {
            if (!best || structure.hits < best.hits) best = structure;
            continue;
        }
        if (structure.structureType !== rampart || structure.my || structure.isPublic) continue;
        const owner = structure.owner && structure.owner.username;
        if (owner && typeof FRIENDLIES !== 'undefined' && FRIENDLIES.includes(owner)) continue;
        if (!best || structure.hits < best.hits) best = structure;
    }
    return best;
}

// The next step is the breach the cost matrix chose. Stay on the path and
// let the squad shoot it. Dropping the path here re-searches every tick.
function holdSquadBreach(creep, breach) {
    if (!breach) return false;
    creep.memory.squadBreach = breach.id;
    return true;
}

function rejectSquadStep(creep, path, packed, movers) {
    const cache = getShibSquadMove(creep);
    const transit = !!(cache && cache.path === path);
    dropSquadPath(creep);
    if (rescueSquadExit(creep, packed, movers)) return true;
    if (transit) cache.stepBlockedTick = Game.time;
    if (typeof Memory !== 'undefined' && Memory.dojoDebug === true && creep) {
        try {
            require('dojoDebug').dbg('move', {
                name: creep.name,
                path: 'squadMove',
                via: 'hold',
                rc: 0,
                detail: 'all-or-nothing',
                x: creep.pos && creep.pos.x,
                y: creep.pos && creep.pos.y,
                room: creep.pos && creep.pos.roomName,
            });
        } catch (e) { /* debug must not change the step */ }
    }
    return false;
}

function fightApi() {
    if (fightApi.mod !== undefined) return fightApi.mod;
    try {
        fightApi.mod = {
            siege: require('siegeTile'),
            boosts: require('bodySiegeBoosts'),
        };
    } catch (e) {
        fightApi.mod = null;
    }
    return fightApi.mod;
}

function defenderApi() {
    if (defenderApi.mod !== undefined) return defenderApi.mod;
    try {
        defenderApi.mod = require('defenderModel');
    } catch (e) {
        defenderApi.mod = null;
    }
    return defenderApi.mod;
}

function siegeModelFor(creep) {
    if (!creep || !creep.memory) return null;
    const op = creep.memory.operation;
    if (op !== 'roomDenial' && op !== 'stronghold') return null;
    const dest = creep.memory.destination;
    if (!dest) return null;
    const dm = defenderApi();
    if (!dm || !dm.ready || !dm.forRoom) return null;
    const model = dm.forRoom(dest);
    if (!dm.ready(model)) return null;
    return {dm: dm, model: model, dest: dest};
}

function healPartCount(creep) {
    const body = creep && creep.body;
    if (!body) return 0;
    const heal = typeof HEAL !== 'undefined' ? HEAL : 'heal';
    let n = 0;
    for (let i = 0; i < body.length; i++) {
        if (body[i] && body[i].hits > 0 && body[i].type === heal) n++;
    }
    return n;
}

function oldSiegeTank() {
    return typeof Memory !== 'undefined' && Memory && Memory._siegeOldTank;
}

function towerEnergy(tower) {
    if (!tower || !tower.store) return 0;
    const key = typeof RESOURCE_ENERGY !== 'undefined' ? RESOURCE_ENERGY : 'energy';
    return tower.store[key] || 0;
}

function operateMult(tower) {
    const effects = tower && tower.effects;
    if (!effects || !effects.length) return 1;
    const flag = typeof PWR_OPERATE_TOWER !== 'undefined' ? PWR_OPERATE_TOWER : 0;
    for (let i = 0; i < effects.length; i++) {
        const effect = effects[i];
        if (!effect || effect.effect !== flag || !effect.level) continue;
        const info = typeof POWER_INFO !== 'undefined' && POWER_INFO[flag];
        if (!info || !info.effect) return 1;
        return 1 + (info.effect[effect.level - 1] / 100);
    }
    return 1;
}

function attackTowers(room) {
    if (!room) return [];
    if (room._stepTowerTick === Game.time && room._stepTowers) return room._stepTowers;
    const out = [];
    const towers = room.towers || [];
    const cost = typeof TOWER_ENERGY_COST !== 'undefined' ? TOWER_ENERGY_COST : 10;
    for (let i = 0; i < towers.length; i++) {
        const tower = towers[i];
        if (!tower || !tower.pos || tower.my) continue;
        const owner = tower.owner && tower.owner.username;
        if (owner && typeof FRIENDLIES !== 'undefined' && FRIENDLIES.includes(owner)) continue;
        if (towerEnergy(tower) < cost) continue;
        out.push({x: tower.pos.x, y: tower.pos.y, mult: operateMult(tower)});
    }
    room._stepTowerTick = Game.time;
    room._stepTowers = out;
    return out;
}

function attackHostiles(room) {
    const api = fightApi();
    if (api && api.boosts && api.boosts.hostileThreats) return api.boosts.hostileThreats(room);
    if (!room) return [];
    if (room._stepHostileTick === Game.time && room._stepHostiles) return room._stepHostiles;
    const out = [];
    const list = room.hostileCreeps || [];
    for (let i = 0; i < list.length; i++) {
        const hostile = list[i];
        if (!hostile || !hostile.pos || !hostile.body || typeof abilityPower !== 'function') continue;
        const power = abilityPower(hostile.body);
        const melee = power.meleeAttack || 0;
        const ranged = power.rangedAttack || 0;
        if (!(melee > 0) && !(ranged > 0)) continue;
        out.push({
            x: hostile.pos.x,
            y: hostile.pos.y,
            roomName: hostile.pos.roomName,
            fatigue: hostile.fatigue || 0,
            melee: melee,
            ranged: ranged,
            onRampart: true,
        });
    }
    room._stepHostileTick = Game.time;
    room._stepHostiles = out;
    return out;
}

function roomContested(roomName, dest) {
    if (!roomName) return false;
    if (dest && roomName === dest) return true;
    const room = typeof Game !== 'undefined' && Game.rooms && Game.rooms[roomName];
    if (!room) return false;
    if (room.hostileCreeps && room.hostileCreeps.length) return true;
    return attackTowers(room).length > 0;
}

function rampartHits(pos) {
    if (!pos || typeof pos.checkForRampart !== 'function') return 0;
    let rampart = null;
    try {
        rampart = pos.checkForRampart();
    } catch (e) {
        return 0;
    }
    if (!rampart || !(rampart.hits > 0)) return 0;
    if (rampart.my) return rampart.hits;
    const owner = rampart.owner && rampart.owner.username;
    if (owner && typeof MY_USERNAME !== 'undefined' && owner === MY_USERNAME) return rampart.hits;
    if (owner && typeof FRIENDLIES !== 'undefined' && FRIENDLIES.includes(owner)) return rampart.hits;
    return 0;
}

function bodyFight(creep) {
    if (!creep || !creep.body || typeof abilityPower !== 'function') {
        return {heal: 0, rangedHeal: 0};
    }
    if (creep._apTick === Game.time && creep._ap) return creep._ap;
    const power = abilityPower(creep.body);
    creep._ap = power;
    creep._apTick = Game.time;
    return power;
}

function healMargin(creep) {
    const dest = creep.memory && creep.memory.destination;
    const op = dest && typeof Memory !== 'undefined' && Memory.targetRooms && Memory.targetRooms[dest];
    const margin = op && op.workTile && op.workTile.margin;
    return margin > 0 ? margin : 0.8;
}

// Tiles the formation would occupy. A fatigued body does not get a moved
// tile: the squad step is refused earlier, and a hostile's fatigue is
// handled in creepDamageAt. Rampart hits are friendly soak only.
function stepBodies(movers, move, useNext, creep) {
    const api = fightApi();
    if (!api) return null;
    const siege = siegeModelFor(creep);
    const byRoom = Object.create(null);
    const members = [];
    for (let i = 0; i < movers.length; i++) {
        const body = movers[i];
        if (!body || !body.pos) continue;
        let pos = body.pos;
        if (useNext && !(body.fatigue > 0)) {
            const next = posAfterMove(body.pos, move);
            if (next) pos = next;
        }
        let towers = byRoom[pos.roomName];
        if (!towers) {
            const room = Game.rooms[pos.roomName];
            towers = attackTowers(room);
            byRoom[pos.roomName] = towers;
            byRoom['h:' + pos.roomName] = attackHostiles(room);
            byRoom['b:' + pos.roomName] = api.boosts.closeBlocked ? api.boosts.closeBlocked(room) : null;
        }
        const hostiles = byRoom['h:' + pos.roomName] || [];
        const blocked = byRoom['b:' + pos.roomName];
        const tower = api.siege.tileDamage ? api.siege.tileDamage(pos.x, pos.y, towers) : 0;
        const creepDmg = api.boosts.creepDamageAt(pos.x, pos.y, pos.roomName, hostiles, true, blocked);
        const soak = rampartHits(pos);
        const power = bodyFight(body);
        members.push({
            pos: pos,
            body: body.body,
            heal: power.heal || 0,
            rangedHeal: power.rangedHeal || 0,
            raw: api.boosts.afterRampart(tower + creepDmg, soak, soak > 0),
            soak: soak,
            id: body.id,
            hits: body.hits,
            hitsMax: body.hitsMax,
            healParts: (siege && pos.roomName === siege.dest) ? healPartCount(body) : 0,
        });
    }
    if (siege && members.length) {
        let inDest = 0;
        const rows = [];
        for (let i = 0; i < members.length; i++) {
            const pos = members[i].pos;
            if (!pos || pos.roomName !== siege.dest) continue;
            inDest++;
            rows.push({
                id: members[i].id,
                x: pos.x,
                y: pos.y,
                hits: members[i].hits,
                hitsMax: members[i].hitsMax,
                heal: members[i].healParts,
            });
        }
        if (inDest === members.length && rows.length) {
            try {
                const towers = byRoom[siege.dest] || [];
                const assigned = siege.dm.assignDamage(siege.model, rows, towers);
                const threats = siege.dm.scaleThreats(siege.model, byRoom['h:' + siege.dest] || []);
                const blocked = byRoom['b:' + siege.dest];
                if (assigned) {
                    let row = 0;
                    for (let i = 0; i < members.length; i++) {
                        const pos = members[i].pos;
                        const creepDmg = api.boosts.creepDamageAt(pos.x, pos.y, pos.roomName, threats, true, blocked);
                        const soak = members[i].soak;
                        members[i].raw = api.boosts.afterRampart((assigned[row] || 0) + creepDmg, soak, soak > 0);
                        row++;
                    }
                }
            } catch (e) { /* the raw dump already on each body stays */
            }
        }
    }
    return members;
}

function stepRange(a, b) {
    if (!a || !b || !a.pos || !b.pos) return Infinity;
    return formationRange(a.pos, b.pos);
}

// Block a step into a contested or destination room when the hottest body
// would take more than reachable heal times the work-tile margin. A step
// that lowers that damage (the retreat) is still taken. Memory._siegeOldTank
// skips the gate.
function nextStepBlocked(creep, movers, move) {
    if (!creep || !movers || !movers.length || oldSiegeTank()) return false;
    const dest = creep.memory && creep.memory.destination;
    let contested = false;
    for (let i = 0; i < movers.length && !contested; i++) {
        const body = movers[i];
        if (!body || !body.pos) continue;
        const next = body.fatigue > 0 ? body.pos : posAfterMove(body.pos, move);
        if (!next) continue;
        if (roomContested(next.roomName, dest) || roomContested(body.pos.roomName, dest)) contested = true;
    }
    if (!contested) return false;
    const api = fightApi();
    if (!api || !api.boosts.stepExceedsHeal) return false;
    const nextBodies = stepBodies(movers, move, true, creep);
    if (!nextBodies || !nextBodies.length) return false;
    const margin = healMargin(creep);
    if (!api.boosts.stepExceedsHeal(nextBodies, stepRange, margin)) return false;
    const stayBodies = stepBodies(movers, move, false, creep);
    if (stayBodies && api.boosts.worstLanded(nextBodies) < api.boosts.worstLanded(stayBodies)) return false;
    return true;
}

let shapeMod;
function squadShape() {
    if (shapeMod !== undefined) return shapeMod;
    try {
        shapeMod = require('siegeSquad');
    } catch (e) {
        shapeMod = null;
    }
    return shapeMod;
}

function waveTiersOf(creep) {
    if (!creep) return null;
    if (creep._tierTick === Game.time) return creep._tiers;
    const shape = squadShape();
    const bodies = [];
    if (creep.body) bodies.push(creep.body);
    const ids = (creep.memory && creep.memory.squadMembers) || [];
    if (typeof Game !== 'undefined' && Game.getObjectById) {
        for (let i = 0; i < ids.length; i++) {
            const member = Game.getObjectById(ids[i]);
            if (member && member.body) bodies.push(member.body);
        }
    }
    const tiers = shape ? shape.bodyTiers(bodies) : null;
    creep._tiers = tiers;
    creep._tierTick = Game.time;
    return tiers;
}

function structuresAt(pos) {
    if (!pos || typeof pos.lookFor !== 'function') return null;
    const look = typeof LOOK_STRUCTURES !== 'undefined' ? LOOK_STRUCTURES : 'structure';
    try {
        return pos.lookFor(look);
    } catch (e) {
        return null;
    }
}

// Walls stay breachable. A rampart over a hostile spawn does not, unless
// this wave is a matched T3 breach.
function breachAllowed(creep, barrier) {
    const shape = squadShape();
    if (!shape || !shape.mayBreachTile || !barrier) return true;
    const list = structuresAt(barrier.pos) || [barrier];
    const poke = !!(creep.memory && creep.memory.misc && creep.memory.misc.poke);
    return shape.mayBreachTile(list, waveTiersOf(creep), poke);
}

function squadMove(creep, path) {
    if (!creep.memory.squadMembers || !path?.length) return false;

    const {members, packed, movers} = squadBlob(creep);
    // A fatigued body stays on its current tile. The forecast below is only
    // for a step the formation can actually take.
    if (creep.fatigue) return false;

    let move = parseInt(path[0], 10);
    if (!(move >= TOP && move <= TOP_LEFT)) {
        return rejectSquadStep(creep, path, packed, movers);
    }

    if (packed.some(m => m.fatigue)) return false;

    const dest = creep.memory.destination;
    const hostiles = !!creep.room.hostileCreeps.length;
    let anyoneLeaving = false;
    let breach = null;
    for (let i = 0; i < movers.length; i++) {
        const next = posAfterMove(movers[i].pos, move);
        if (!next || (hostiles && isOccupiedByEnemy(creep, next))) {
            if (creep.memory.squadBreach) creep.memory.squadBreach = undefined;
            return rejectSquadStep(creep, path, packed, movers);
        }
        if (tileBlocked(next, true)) {
            const barrier = dest && next.roomName === dest ? breachStructureAt(next) : null;
            if (!barrier) {
                if (creep.memory.squadBreach) creep.memory.squadBreach = undefined;
                return rejectSquadStep(creep, path, packed, movers);
            }
            if (!breach || barrier.hits < breach.hits) breach = barrier;
            continue;
        }
        if (next.roomName !== movers[i].pos.roomName) anyoneLeaving = true;
    }
    if (breach) {
        // A poke, or any wave that is not a matched T3 breach, does not
        // open a spawn rampart. That shot spends a safe-mode charge early.
        if (!breachAllowed(creep, breach)) {
            if (creep.memory.squadBreach) creep.memory.squadBreach = undefined;
            return rejectSquadStep(creep, path, packed, movers);
        }
        holdSquadBreach(creep, breach);
        return false;
    }

    // Walk only when the whole live squad is in the blob. A 3-of-4 in-room
    // step unpacks the 2×2; a partial room hop is a snake into dest.
    if (packed.length !== members.length) {
        if (anyoneLeaving) dropSquadPath(creep);
        return rescueSquadExit(creep, packed, movers);
    }

    if (squadStepHitsKeeper(movers, move, creep)) return false;

    if (nextStepBlocked(creep, movers, move)) {
        creep._squadStepHot = Game.time;
        const cache = getShibSquadMove(creep);
        if (cache && cache.path === path) {
            dropSquadPath(creep);
            cache.stepBlockedTick = Game.time;
        }
        return false;
    }

    const newLeaderPos = posAfterMove(creep.pos, move);
    // A blocked north exit used to detour the quad out the west side into
    // a room that is farther from the target. Never step away from dest.
    if (dest && newLeaderPos && Game.map) {
        const leaving = newLeaderPos.roomName !== creep.pos.roomName;
        if (leaving) {
            const now = Game.map.getRoomLinearDistance(creep.pos.roomName, dest);
            const then = Game.map.getRoomLinearDistance(newLeaderPos.roomName, dest);
            if (then >= now) {
                dropSquadPath(creep);
                return false;
            }
        }
    }
    const leaderEnteringDest = !!(dest && newLeaderPos && newLeaderPos.roomName === dest
        && creep.pos.roomName !== dest);
    const misc = creep.memory.misc;
    const stagingBypass = !!(dest && misc && misc.stagingRoom && misc.stagingRoom !== dest
        && !misc.staged && creep.pos.roomName !== dest
        && creep.pos.roomName !== misc.stagingRoom);
    if (leaderEnteringDest && stagingBypass) {
        dropSquadPath(creep);
        return rescueSquadExit(creep, packed, movers);
    }

    if (!clearSquadFootprint(creep, packed, move)) return rescueSquadExit(creep, packed, movers);

    if (creep.memory.squadBreach) creep.memory.squadBreach = undefined;
    let pending = false;
    for (let i = 0; i < movers.length; i++) {
        if (movers[i]._movedThisTick !== Game.time) pending = true;
    }
    if (!pending) return false;
    for (let i = 0; i < movers.length; i++) {
        if (movers[i]._movedThisTick === Game.time) continue;
        movers[i].move(move);
        movers[i]._movedThisTick = Game.time;
    }

    // Followers run in undefined order; this tick's intent wins over getInPosition.
    creep.memory.squadMoveTick = Game.time;

    // Only advance the cached transit path. shibSquadStep / kite pass a one-off
    // string and must not clobber a multi-room route.
    const cache = getShibSquadMove(creep);
    if (cache && cache.path === path) {
        cache.path = path.slice(1);
        cache.stepBlockedTick = undefined;
    }
    return true;
}

function squadIdSet(leader, members) {
    const ids = new Set([leader.id]);
    for (let i = 0; i < members.length; i++) ids.add(members[i].id);
    return ids;
}

function occupantOn(pos, squadIds, leaderId) {
    if (!pos) return null;
    const room = Game.rooms[pos.roomName];
    if (!room) return null;
    const creep = tileOccupant(room, pos, leaderId);
    return creep && !squadIds.has(creep.id) ? creep : null;
}

function isPermanentSquadBlocker(blocker) {
    if (!blocker || !blocker.my) return true;
    if (blocker.memory && blocker.memory.other && blocker.memory.other.stationary) return true;
    if (isImmobileBlocker(blocker)) return true;
    return !!(blocker.memory && blocker.memory.grouped && !isHomeRoomYieldingSquad(blocker));
}

// Shove civilians off the next 2×2. Squad-mates on those tiles are moving
// the same direction (vacate). Permanent blockers (stationary, other squads,
// enemies) abort and drop the path so we repath around. Fatigue / no yield
// tile keeps the path and retries next tick.
function clearSquadFootprint(leader, packed, direction) {
    const allMembers = (leader.memory.squadMembers || []).map(id => Game.getObjectById(id)).filter(Boolean);
    const squadIds = squadIdSet(leader, allMembers);
    const consider = [leader];
    for (let i = 0; i < packed.length; i++) consider.push(packed[i]);

    const footprint = new Set();
    const occupied = [];
    for (let i = 0; i < consider.length; i++) {
        const c = consider[i];
        if (c.id !== leader.id && !inSquadStep(c.pos, leader.pos)) continue;
        const next = posAfterMove(c.pos, direction);
        if (!next) continue;
        footprint.add(`${next.x},${next.y},${next.roomName}`);
        const occupant = occupantOn(next, squadIds, leader.id);
        if (occupant) occupied.push({occupant, pos: next});
    }
    if (!occupied.length) return true;

    const seen = new Set();
    const claimed = new Set();
    const ignoreIds = new Set(squadIds);
    for (let i = 0; i < occupied.length; i++) {
        const blocker = occupied[i].occupant;
        if (seen.has(blocker.id)) continue;
        seen.add(blocker.id);
        if (isPermanentSquadBlocker(blocker)) {
            dropSquadPath(leader);
            return false;
        }
        if (blocker.pos.x !== occupied[i].pos.x || blocker.pos.y !== occupied[i].pos.y
            || blocker.pos.roomName !== occupied[i].pos.roomName) {
            return false;
        }
        if (!isBumperCandidate(blocker)) return false;
        if (!yieldOccupant(blocker, occupied[i].pos, {ignoreIds, forbidden: footprint, claimed})) {
            return false;
        }
    }
    return true;
}

// Tower-damage and breach costs only in the room this squad is attacking.
// Transit rooms keep the plain formation matrix. Kite still avoids towers
// and does not open walls to flee.
function paintSideEdges(matrix, roomName, dest) {
    if (!matrix || !matrix.get || !dest || !Game.map) return;
    let forward = exitDirectionTo(roomName, dest);
    if (!forward && Game.map.describeExits) {
        const exits = Game.map.describeExits(roomName) || {};
        let best = Game.map.getRoomLinearDistance(roomName, dest);
        for (const key in exits) {
            const d = Game.map.getRoomLinearDistance(exits[key], dest);
            if (d < best) {
                best = d;
                forward = exitDirectionTo(roomName, exits[key]);
            }
        }
    }
    const cost = 30;
    const raise = (x, y) => {
        if (x < 0 || y < 0 || x > 49 || y > 49) return;
        if (matrix.get(x, y) < cost) matrix.set(x, y, cost);
    };
    for (let i = 0; i < 50; i++) {
        if (forward !== LEFT) { raise(0, i); raise(1, i); }
        if (forward !== RIGHT) { raise(49, i); raise(48, i); }
        if (forward !== TOP) { raise(i, 0); raise(i, 1); }
        if (forward !== BOTTOM) { raise(i, 49); raise(i, 48); }
    }
}

function matrixForRoom(creep, roomName, orientation, squadSize, flee) {
    const dest = creep.memory && creep.memory.destination;
    if (dest && dest === roomName) {
        // Withdraw (flee) keeps the tower tax and raises hostile weights.
        // Breaching a wall is the wrong way out.
        return getSquadMatrix(roomName, orientation, squadSize, creep, {
            towers: true,
            breach: !flee,
            withdraw: !!flee
        });
    }
    const matrix = getSquadMatrix(roomName, orientation, squadSize, creep);
    if (dest && dest !== roomName) paintSideEdges(matrix, roomName, dest);
    return matrix;
}

function isOccupiedByEnemy(leader, pos) {
    if (!pos || !Game.rooms[pos.roomName]) return false;
    const occupant = tileOccupant(Game.rooms[pos.roomName], pos, leader.id);
    leader.memory.blockingCreep = occupant && !occupant.my ? occupant.id : undefined;
    return !!(occupant && !occupant.my);
}


// Packed longbowSquad does not call this. squadEngine issues its one
// move. Nothing in default/ calls shibSquadMovement by name. testSquad
// walks with forceSolo shibMove; stronghold and denyRoom skip packed
// movement via squadMove: true.
Creep.prototype.shibSquadMovement = function (target, options = {}) {
    target = normalizePos(target);
    if (!target) return false;

    const cache = ensureShibSquadMove(this);
    options.squad = true;
    _.defaults(options, {range: 1});
    attachStagingAvoid(this, target, options);

    const orientation = this.memory.squadOrientation || 0;
    const squadSize = (this.memory.squadMembers || []).length + 1;
    const targetKey = getPosKey(target);

    if (skSquadInShot(this)) {
        dropSquadPath(this);
        const dir = skEscapeDirection(this);
        if (!dir) return false;
        return squadMove(this, String(dir));
    }

    if (cache.path?.length && cache.orientation === orientation && cache.squadSize === squadSize && cache.endpoint) {
        if (cache.target === targetKey || endpointInRange(cache.endpoint, target, options.range)) {
            return squadMove(this, cache.path);
        }
    }

    if (cache.stepBlockedTick && Game.time - cache.stepBlockedTick < STEP_BLOCK_HOLD) {
        return rescueLeaderExit(this);
    }

    if (cache.searchFailedTick && Game.time - cache.searchFailedTick < SEARCH_FAIL_HOLD) {
        return rescueLeaderExit(this);
    }

    const origin = this.pos;
    options.squadSize = squadSize;
    const searchTarget = applySquadHop(origin, target, options) || target;

    const allowedRooms = resolveAllowedRooms(origin.roomName, searchTarget.roomName, options);

    const maze = roomNeedsMazeOps(origin.roomName) || roomNeedsMazeOps(searchTarget.roomName);
    let maxOps = Math.max(DEFAULT_MAXOPS * Math.max(1, allowedRooms.length), maze ? MAZE_MAXOPS : DEFAULT_MAXOPS);
    const searchOpts = {
        maxRooms: options.maxRooms || Math.max(1, Math.ceil(allowedRooms.length * 1.5)),
        heuristicWeight: 1,
        roomCallback: roomName => allowedRooms.includes(roomName) ? matrixForRoom(this, roomName, orientation, squadSize, false) : false,
    };
    const goals = options.hopGoals && options.hopGoals.length
        ? options.hopGoals
        : {pos: searchTarget, range: options.range};
    let result = pfSearch(origin, goals, Object.assign({maxOps}, searchOpts));
    const detourSearch = (rooms, detourOps) => pfSearch(origin, goals, {
        maxOps: detourOps,
        maxRooms: rooms.length,
        heuristicWeight: 1,
        roomCallback: roomName => rooms.includes(roomName)
            ? matrixForRoom(this, roomName, orientation, squadSize, false) : false,
    });
    options.maxOps = Math.max(options.maxOps || 0, maxOps);
    result = applySameRoomDetour(origin, searchTarget, result, options, detourSearch);
    if (result.incomplete && maxOps < MAZE_MAXOPS) {
        maxOps = MAZE_MAXOPS;
        result = pfSearch(origin, goals, Object.assign({maxOps}, searchOpts));
        options.maxOps = maxOps;
        result = applySameRoomDetour(origin, searchTarget, result, options, detourSearch);
    }

    if (!result.path.length) {
        cache.path = undefined;
        cache.endpoint = undefined;
        cache.searchFailed = true;
        cache.searchFailedTick = Game.time;
        return rescueLeaderExit(this);
    }
    // Incomplete walks into the nearest wall and never explores the tunnel.
    if (result.incomplete && !squadEndpointUsable(result.path[result.path.length - 1], searchTarget, options.range)) {
        cache.path = undefined;
        cache.endpoint = undefined;
        cache.searchFailed = true;
        cache.searchFailedTick = Game.time;
        return rescueLeaderExit(this);
    }

    cache.target = targetKey;
    cache.orientation = orientation;
    cache.squadSize = squadSize;
    cache.endpoint = getPosKey(result.path[result.path.length - 1]);
    cache.path = serializePath(origin, result.path);
    cache.sameRoomDetour = options.sameRoomDetour || undefined;
    cache.searchFailed = undefined;
    cache.searchFailedTick = undefined;
    cache.stepBlockedTick = undefined;
    return squadMove(this, cache.path);
};


Creep.prototype.shibSquadKite = function () {
    const fleeRange = FLEE_RANGE;
    const threats = gatherThreats(this, fleeRange);
    if (!threats.length) return false;

    const fleeGoals = threats.map(t => ({pos: t.pos, range: fleeRange + 2}));
    const currentRoom = this.pos.roomName;
    const orientation = this.memory.squadOrientation || 0;
    const squadSize = (this.memory.squadMembers || []).length + 1;
    const dest = this.memory && this.memory.destination;
    const allowedRooms = (dest && dest === currentRoom)
        ? [currentRoom]
        : [currentRoom].concat(Object.values(Game.map.describeExits(currentRoom)));

    const result = pfSearch(this.pos, fleeGoals, {
        flee: true,
        maxRooms: allowedRooms.length * 1.5,
        roomCallback: roomName => {
            if (!allowedRooms.includes(roomName)) return false;
            if (roomName !== currentRoom && INTEL[roomName]?.owner && !FRIENDLIES.includes(INTEL[roomName].owner)) return false;
            return matrixForRoom(this, roomName, orientation, squadSize, true);
        },
    });

    if (!result.path.length) return false;
    return !!squadMove(this, serializePath(this.pos, result.path));
};


Creep.prototype.shibSquadStep = function () {
    return false;
};


module.exports = {

    resolveAllowedRooms,

    squadMove,

    isOccupiedByEnemy,

};
