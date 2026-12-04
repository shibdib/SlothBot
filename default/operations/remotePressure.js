/*
 * Remote-pressure kit for a campaign strip and for remoteDenial.
 *
 * One enemy remote gets one mode, chosen from intel:
 *   k  claim  — attackController to strip or block a reservation
 *   d  decon  — dismantle containers, source roads, and links/extensions
 *   r  raid   — kill haulers carrying energy, then harvesters
 *   c  camp   — hold the exit the owner uses, longbow or a two-creep pair
 *
 * A stronger player defender (combatPower, the same score creeps already
 * use) sets a per-remote cooldown and the body leaves. Bodies stay small.
 *
 * CPU: the planner runs on the military queue scan. Exit terrain is one
 * edge, cached on the heap for 1500 ticks. No PathFinder. The event log
 * is read only in a room where a press creep actually shot. Plan and the
 * creep tick are wrapped by the caller.
 *
 * Memory._rpress[remote] = {m, own, t, cd, sd, ek, rs}
 *   m   mode code
 *   own enemy owned room this remote serves
 *   t   last plan tick
 *   cd  do not send again until this tick
 *   sd  structures destroyed
 *   ek  enemy creeps killed
 *   rs  reservations stripped
 * The parent op mirrors the totals on op.rp so high command can read them
 * next to the target.
 */

const OUR_POWER = 40;
const SOFT_POWER = 15;
const COOLDOWN = 500;
const ARMED_HOLD = 150;
const PLAN_GAP = 50;
const CAMP_TTL = 1500;
const MAX_JOBS = 2;
const PRESS_CAP = 16;
const STALE_TICKS = 20000;

const MODE_ROLE = {d: 'attacker', k: 'claimAttacker', r: 'longbow', c: 'longbow'};
const MODE_WORD = {d: 'DECON', k: 'STRIP', r: 'RAID', c: 'CAMP'};

function nowTick(now) {
    if (now != null) return now;
    return (typeof Game !== 'undefined' && Game.time) || 0;
}

function partCost(part, fallback) {
    if (typeof BODYPART_COST !== 'undefined' && BODYPART_COST && BODYPART_COST[part] != null) {
        return BODYPART_COST[part];
    }
    return fallback;
}

function pressWork(energy) {
    const pair = partCost(typeof WORK !== 'undefined' ? WORK : 'work', 100)
        + partCost(typeof MOVE !== 'undefined' ? MOVE : 'move', 50);
    let work = Math.floor((energy || 0) / pair);
    if (work < 1) work = 1;
    if (work > 6) work = 6;
    return work;
}

function pressRanged(energy) {
    const ra = partCost(typeof RANGED_ATTACK !== 'undefined' ? RANGED_ATTACK : 'ranged_attack', 150)
        + partCost(typeof MOVE !== 'undefined' ? MOVE : 'move', 50);
    const heal = partCost(typeof HEAL !== 'undefined' ? HEAL : 'heal', 250)
        + partCost(typeof MOVE !== 'undefined' ? MOVE : 'move', 50);
    let ranged = 2;
    let heals = 1;
    const budget = energy || 0;
    const cost = () => ranged * ra + heals * heal;
    while (cost() > budget && ranged > 1) ranged--;
    while (cost() > budget && heals > 0) heals--;
    if (ranged < 1 || cost() > budget) return {rangedAttack: 1};
    const out = {rangedAttack: ranged};
    if (heals > 0) out.heal = heals;
    return out;
}

function pressClaim(energy) {
    const pair = partCost(typeof CLAIM !== 'undefined' ? CLAIM : 'claim', 600)
        + partCost(typeof MOVE !== 'undefined' ? MOVE : 'move', 50);
    let n = Math.floor((energy || 0) / pair);
    if (n > 4) n = 4;
    return n;
}

function describe(roomName) {
    if (!roomName) return null;
    if (global.roomExits) {
        const exits = global.roomExits(roomName);
        return exits || null;
    }
    if (typeof Game !== 'undefined' && Game.map && Game.map.describeExits) {
        return Game.map.describeExits(roomName) || null;
    }
    return null;
}

function terrainGetter(roomName) {
    if (typeof Game === 'undefined' || !Game.map || !Game.map.getRoomTerrain) return null;
    try {
        const terrain = Game.map.getRoomTerrain(roomName);
        if (!terrain || !terrain.get) return null;
        return (x, y) => terrain.get(x, y);
    } catch (e) {
        return null;
    }
}

function wallAt(terrainGet, x, y) {
    if (!terrainGet) return false;
    const mask = typeof TERRAIN_MASK_WALL !== 'undefined' ? TERRAIN_MASK_WALL : 1;
    return (terrainGet(x, y) & mask) !== 0;
}

// Inland tile just off the exit the owner room uses. One edge, no search.
function computeCamp(remote, owner, exits, terrainGet, now) {
    if (!remote || !exits) return null;
    let dir = 0;
    let exitCount = 0;
    let only = 0;
    for (const key in exits) {
        exitCount++;
        only = +key;
        if (exits[key] === owner) dir = +key;
    }
    if (!dir) {
        if (exitCount !== 1) return null;
        dir = only;
    }
    const tiles = [];
    const open = (edgeX, edgeY, inX, inY) => {
        if (wallAt(terrainGet, edgeX, edgeY)) return;
        if (terrainGet && wallAt(terrainGet, inX, inY)) return;
        tiles.push({x: inX, y: inY});
    };
    if (!terrainGet) {
        // No terrain yet: still know which edge, but not whether it is narrow.
        return {t: now || 0, dir: dir, walk: 0, exits: exitCount, duo: false, narrow: exitCount === 1, tiles: []};
    }
    if (dir === 1) {
        for (let x = 1; x <= 48; x++) open(x, 0, x, 1);
    } else if (dir === 5) {
        for (let x = 1; x <= 48; x++) open(x, 49, x, 48);
    } else if (dir === 3) {
        for (let y = 1; y <= 48; y++) open(49, y, 48, y);
    } else if (dir === 7) {
        for (let y = 1; y <= 48; y++) open(0, y, 1, y);
    } else {
        return null;
    }
    if (!tiles.length) return null;
    const walk = tiles.length;
    const mid = Math.floor((walk - 1) / 2);
    const held = [tiles[mid]];
    if (walk >= 2) {
        const second = tiles[mid + 1] || tiles[mid - 1];
        if (second) held.push(second);
    }
    return {
        t: now || 0,
        dir: dir,
        walk: walk,
        exits: exitCount,
        duo: walk >= 2 && walk <= 3,
        narrow: exitCount === 1 || walk <= 4,
        tiles: held,
    };
}

function cachedCamp(remote, owner, now) {
    const key = remote + '>' + owner;
    const heap = global._pressExit || (global._pressExit = {});
    const hit = heap[key];
    if (hit && hit.walk > 0 && now - hit.t < CAMP_TTL) return hit;
    const spot = computeCamp(remote, owner, describe(remote), terrainGetter(remote), now);
    if (spot && spot.walk > 0) heap[key] = spot;
    return spot;
}

function enemyReserved(intel, enemy, now) {
    if (!intel || !enemy || intel.reservation !== enemy) return false;
    if (intel.reservationExpires && intel.reservationExpires <= now) return false;
    return true;
}

function isOurMine(intel, enemy, now) {
    if (!intel) return false;
    const me = typeof MY_USERNAME !== 'undefined' ? MY_USERNAME : '';
    if (me && (intel.reservation === me || intel.user === me || intel.owner === me)) return true;
    const friends = typeof FRIENDLIES !== 'undefined' ? FRIENDLIES : null;
    if (intel.reservation && intel.reservation !== enemy && friends && friends.indexOf(intel.reservation) !== -1) {
        return true;
    }
    if (!enemyReserved(intel, enemy, now || 0) && intel.remoteRoom && intel.remoteRoom.length) return true;
    return false;
}

function skipRoom(roomName, intel) {
    if (!roomName) return true;
    const camp = typeof Memory !== 'undefined' && Memory && Memory._campaign;
    if (camp && camp.focus === roomName) return true;
    if (typeof MY_ROOM_SET !== 'undefined' && MY_ROOM_SET && MY_ROOM_SET.has && MY_ROOM_SET.has(roomName)) return true;
    if (typeof MY_ROOMS !== 'undefined' && MY_ROOMS && MY_ROOMS.indexOf && MY_ROOMS.indexOf(roomName) !== -1) return true;
    if (typeof isSourceKeeperRoomName === 'function' && isSourceKeeperRoomName(roomName)) return true;
    if (typeof isSectorCenterRoomName === 'function' && isSectorCenterRoomName(roomName)) return true;
    if (!intel) return false;
    if (intel.owner || intel.sk || intel.isHighway || intel.towers) return true;
    if (intel.sources === 0) return true;
    return false;
}

function modeAllowed(mode, hostilePower) {
    if (hostilePower == null) return true;
    if (mode === 'k' || mode === 'd') return hostilePower <= SOFT_POWER;
    return hostilePower <= OUR_POWER;
}

/**
 * Pick one mode for one remote. Pure: no Memory writes.
 * view = {now, enemy, intel, camp, hostilePower, armedAt, cd}
 * hostilePower null means the room was not visible.
 */
function selectMode(view) {
    const v = view || {};
    const now = v.now || 0;
    const intel = v.intel || null;
    if (v.cd && v.cd > now) return {mode: null, score: 0, count: 0, cd: v.cd};
    if (intel && intel.owner) return {mode: null, score: 0, count: 0};
    if (intel && intel.towers) return {mode: null, score: 0, count: 0};
    if (intel && intel.safemode && intel.safemode > now) return {mode: null, score: 0, count: 0};

    const power = v.hostilePower;
    const armedAt = v.armedAt || (intel && intel.armedHostile) || 0;
    if (power != null && power > OUR_POWER) {
        return {mode: null, score: 0, count: 0, cd: now + COOLDOWN};
    }
    if (power == null && armedAt && now - armedAt >= 0 && now - armedAt < ARMED_HOLD) {
        return {mode: null, score: 0, count: 0, cd: armedAt + ARMED_HOLD};
    }

    const ps = intel && intel._ps;
    const containers = ps && ps.c || 0;
    const roads = ps && ps.rd || 0;
    const links = ps && ps.l || 0;
    const exts = ps && ps.x || 0;
    const structures = containers + roads + links + exts;
    const haulers = ps && ps.hl || 0;
    const harvesters = ps && ps.hv || 0;
    const sources = intel && intel.sources || 0;
    const camp = v.camp;
    const choke = !!(camp && camp.narrow && camp.walk > 0);
    const reserved = enemyReserved(intel, v.enemy, now);
    const left = reserved
        ? (intel.reservationExpires ? Math.max(0, intel.reservationExpires - now) : 1000)
        : 0;

    const candidates = [];
    if (reserved && (left > 200 || structures === 0)) {
        candidates.push({
            mode: 'k',
            score: 100 + Math.min(30, Math.floor(left / 200)),
            count: 1,
        });
    }
    if (structures > 0) {
        candidates.push({mode: 'd', score: 80 + Math.min(containers, 5), count: 1});
    }
    if (haulers || harvesters) {
        candidates.push({mode: 'r', score: 70 + haulers * 5 + harvesters, count: 1});
    }
    if (choke) {
        candidates.push({
            mode: 'c',
            score: 45 + (camp.exits === 1 ? 8 : 0),
            count: camp.duo ? 2 : 1,
        });
    }
    if (sources > 0 || !intel) {
        candidates.push({mode: 'r', score: intel ? 20 : 10, count: 1});
    }

    for (let i = 0; i < candidates.length; i++) {
        const choice = candidates[i];
        if (!modeAllowed(choice.mode, power)) continue;
        return choice;
    }
    if (power != null && power > SOFT_POWER) {
        return {mode: null, score: 0, count: 0, cd: now + COOLDOWN};
    }
    return {mode: null, score: 0, count: 0};
}

function pressBag() {
    if (typeof Memory === 'undefined' || !Memory) return null;
    if (!Memory._rpress) Memory._rpress = {};
    return Memory._rpress;
}

function prunePress(now) {
    const all = typeof Memory !== 'undefined' && Memory && Memory._rpress;
    if (!all) return;
    const keys = Object.keys(all);
    for (let i = 0; i < keys.length; i++) {
        const e = all[keys[i]];
        if (!e) {
            delete all[keys[i]];
            continue;
        }
        if (e.t && now - e.t > STALE_TICKS && !(e.cd && e.cd > now)) delete all[keys[i]];
    }
    const left = Object.keys(all);
    if (left.length <= PRESS_CAP) return;
    left.sort((a, b) => ((all[a] && all[a].t) || 0) - ((all[b] && all[b].t) || 0));
    for (let i = 0; i < left.length - PRESS_CAP; i++) delete all[left[i]];
}

function dropPlan(own) {
    if (own && global._pressPlan) delete global._pressPlan[own];
}

function remember(remote, own, patch, now) {
    const all = pressBag();
    if (!all || !remote) return;
    let e = all[remote];
    if (!e) e = all[remote] = {};
    if (patch.m && e.m !== patch.m) {
        e.m = patch.m;
        if (typeof log !== 'undefined' && log.a) {
            const word = {k: 'claim', d: 'decon', r: 'raid', c: 'camp'}[patch.m] || patch.m;
            log.a('Remote pressure ' + word + ' on ' + remote + ' for ' + (own || '?') + '.', 'PRESS: ');
        }
    }
    if (own) e.own = own;
    if (patch.cd) e.cd = patch.cd;
    else if (e.cd && e.cd <= now) delete e.cd;
    e.t = now;
}

function note(remote, own, field) {
    if (!remote || (field !== 'sd' && field !== 'ek' && field !== 'rs')) return;
    const all = pressBag();
    if (!all) return;
    let e = all[remote];
    if (!e) e = all[remote] = {};
    e[field] = (e[field] || 0) + 1;
    e.t = nowTick();
    if (own) e.own = own;
    const ops = typeof Memory !== 'undefined' && Memory && Memory.targetRooms;
    const op = ops && own && ops[own];
    if (op) {
        if (!op.rp) op.rp = {};
        op.rp[field] = (op.rp[field] || 0) + 1;
    }
}

function noteOnce(creep, field, id) {
    if (!creep || !id) return;
    const tick = nowTick();
    if (!global._pressSeen || global._pressSeen.t !== tick) global._pressSeen = {t: tick, ids: {}};
    const key = field + ':' + id;
    if (global._pressSeen.ids[key]) return;
    global._pressSeen.ids[key] = 1;
    const parent = creep.memory && creep.memory.other && creep.memory.other.opRoom;
    note(creep.memory.destination, parent, field);
}

function noteStrip(creep) {
    if (!creep || !creep.memory || creep.memory._rs) return;
    creep.memory._rs = 1;
    const parent = creep.memory.other && creep.memory.other.opRoom;
    note(creep.memory.destination, parent, 'rs');
}

function clearQueued(remote) {
    if (!remote || typeof CREEP_QUEUES === 'undefined' || !CREEP_QUEUES) return;
    const assignment = 'press:' + remote;
    const drop = (cache) => {
        if (!cache) return;
        for (const id in cache) {
            const entry = cache[id];
            if (!entry || entry.assignment !== assignment) continue;
            if (!entry.misc || !entry.misc.press) continue;
            delete cache[id];
        }
    };
    drop(CREEP_QUEUES.global);
    for (const roomName in CREEP_QUEUES) {
        if (roomName === 'global') continue;
        drop(CREEP_QUEUES[roomName]);
    }
}

function noteCooldown(remote, own, until) {
    const now = nowTick();
    if (!until || until <= now) return;
    const all = typeof Memory !== 'undefined' && Memory && Memory._rpress;
    const existing = all && all[remote] && all[remote].cd;
    if (!(existing && existing >= until)) {
        remember(remote, own, {cd: until}, now);
        dropPlan(own);
    }
    clearQueued(remote);
}

function summaryFor(rooms) {
    const all = typeof Memory !== 'undefined' && Memory && Memory._rpress;
    if (!all) return '';
    const set = Object.create(null);
    if (rooms && rooms.length) {
        for (let i = 0; i < rooms.length; i++) set[rooms[i]] = true;
    }
    const parts = [];
    for (const remote in all) {
        const e = all[remote];
        if (!e) continue;
        if (rooms && rooms.length && e.own && !set[e.own]) continue;
        let line = remote + ' ' + (e.m || '?');
        const tail = [];
        if (e.sd) tail.push('sd' + e.sd);
        if (e.ek) tail.push('ek' + e.ek);
        if (e.rs) tail.push('rs' + e.rs);
        if (e.cd && nowTick() < e.cd) tail.push('cd');
        if (tail.length) line += ' ' + tail.join(' ');
        parts.push(line);
    }
    return parts.join(', ');
}

function ownerName(creep) {
    return creep && creep.owner && creep.owner.username;
}

function hasPart(creep, part) {
    if (!creep) return false;
    if (typeof creep.hasActiveBodyparts === 'function') return !!creep.hasActiveBodyparts(part);
    if (typeof creep.getActiveBodyparts === 'function') return creep.getActiveBodyparts(part) > 0;
    return false;
}

function isPlayerArmed(creep) {
    const name = ownerName(creep);
    if (!name || name === 'Invader' || name === 'Source Keeper') return false;
    const attack = typeof ATTACK !== 'undefined' ? ATTACK : 'attack';
    const ranged = typeof RANGED_ATTACK !== 'undefined' ? RANGED_ATTACK : 'ranged_attack';
    const heal = typeof HEAL !== 'undefined' ? HEAL : 'heal';
    return hasPart(creep, attack) || hasPart(creep, ranged) || hasPart(creep, heal);
}

function learnedThreat(roomName) {
    if (!roomName) return 0;
    try {
        const modelApi = global._defenderModel || require('defenderModel');
        const model = modelApi.forRoom(roomName);
        if (!modelApi.ready(model)) return 0;
        return modelApi.addDefenders(model, 0) || 0;
    } catch (e) {
        return 0;
    }
}

function playerPower(room) {
    if (!room || !room.hostileCreeps || !room.hostileCreeps.length) return 0;
    let power = 0;
    const list = room.hostileCreeps;
    for (let i = 0; i < list.length; i++) {
        const creep = list[i];
        if (!isPlayerArmed(creep)) continue;
        if (typeof creep.combatPower === 'number') power += creep.combatPower;
        else power += OUR_POWER + 1;
    }
    return power;
}

function countCreeps(room) {
    let hv = 0;
    let hl = 0;
    const list = room && room.hostileCreeps;
    if (!list) return {hv: 0, hl: 0};
    const work = typeof WORK !== 'undefined' ? WORK : 'work';
    const carry = typeof CARRY !== 'undefined' ? CARRY : 'carry';
    const attack = typeof ATTACK !== 'undefined' ? ATTACK : 'attack';
    const ranged = typeof RANGED_ATTACK !== 'undefined' ? RANGED_ATTACK : 'ranged_attack';
    for (let i = 0; i < list.length; i++) {
        const creep = list[i];
        const name = ownerName(creep);
        if (!name || name === 'Invader' || name === 'Source Keeper') continue;
        const armed = hasPart(creep, attack) || hasPart(creep, ranged);
        if (!armed && hasPart(creep, work)) hv++;
        if (hasPart(creep, carry)) hl++;
    }
    return {hv: hv, hl: hl};
}

function nearSource(pos, sources) {
    if (!pos || !sources) return false;
    for (let i = 0; i < sources.length; i++) {
        const source = sources[i];
        if (!source || !source.pos) continue;
        if (Math.max(Math.abs(source.pos.x - pos.x), Math.abs(source.pos.y - pos.y)) <= 2) return true;
    }
    return false;
}

function listProp(room, prop) {
    if (!room) return [];
    try {
        const list = room[prop];
        if (list && list.length != null) return list;
    } catch (e) { /* getter can miss on a stub room */
    }
    return [];
}

function stampSignature(room) {
    if (!room || !room.name || typeof INTEL === 'undefined' || !INTEL) return null;
    const intel = INTEL[room.name];
    if (!intel) return null;
    const prev = intel._ps;
    const now = nowTick();
    if (prev && prev.t && now - prev.t < 100) return prev;
    const sources = listProp(room, 'sources');
    let roads = 0;
    const roadList = listProp(room, 'roads');
    for (let i = 0; i < roadList.length; i++) {
        const road = roadList[i];
        if (road && road.pos && nearSource(road.pos, sources)) roads++;
    }
    const creeps = countCreeps(room);
    const sig = {
        c: listProp(room, 'containers').length,
        rd: roads,
        l: listProp(room, 'links').length,
        x: listProp(room, 'extensions').length,
        hv: creeps.hv,
        hl: creeps.hl,
        t: now,
    };
    if (prev && prev.c === sig.c && prev.rd === sig.rd && prev.l === sig.l
        && prev.x === sig.x && prev.hv === sig.hv && prev.hl === sig.hl) {
        prev.t = now;
        return prev;
    }
    intel._ps = sig;
    return sig;
}

function neighborsOf(ownerRoom) {
    const exits = describe(ownerRoom);
    const names = [];
    if (!exits) return names;
    for (const dir in exits) {
        const name = exits[dir];
        if (name && names.indexOf(name) === -1) names.push(name);
    }
    return names;
}

function liveByRemote() {
    const out = Object.create(null);
    const scan = (creep) => {
        if (!creep || !creep.memory) return;
        const assign = creep.memory.assignment;
        if (!assign || assign.indexOf('press:') !== 0) return;
        const mode = creep.memory.press || (creep.memory.misc && creep.memory.misc.press);
        if (!mode) return;
        const remote = assign.slice(6);
        const row = out[remote] || (out[remote] = {mode: mode, n: 0});
        row.mode = mode;
        row.n++;
    };
    const pool = global.world && global.world.militaryCreeps;
    if (pool && pool.length) {
        for (let i = 0; i < pool.length; i++) scan(pool[i]);
        return out;
    }
    if (typeof Game !== 'undefined' && Game.creeps) {
        for (const name in Game.creeps) scan(Game.creeps[name]);
    }
    return out;
}

function plan(ownerRoom, now) {
    const tick = nowTick(now);
    if (!ownerRoom) return {jobs: []};
    const heap = global._pressPlan || (global._pressPlan = {});
    const cached = heap[ownerRoom];
    if (cached && tick - cached.t < PLAN_GAP) return cached.plan;

    const intelOwner = typeof INTEL !== 'undefined' && INTEL ? INTEL[ownerRoom] : null;
    const enemy = intelOwner && (intelOwner.owner || intelOwner.user);
    const me = typeof MY_USERNAME !== 'undefined' ? MY_USERNAME : '';
    if (!enemy || (me && enemy === me)) {
        const empty = {jobs: []};
        heap[ownerRoom] = {t: tick, plan: empty};
        return empty;
    }

    prunePress(tick);
    const names = neighborsOf(ownerRoom);
    const liveMap = liveByRemote();
    const ranked = [];
    for (let i = 0; i < names.length; i++) {
        const remote = names[i];
        const intel = typeof INTEL !== 'undefined' && INTEL ? INTEL[remote] : null;
        if (skipRoom(remote, intel) || isOurMine(intel, enemy, tick)) continue;
        let hostilePower = null;
        if (typeof Game !== 'undefined' && Game.rooms && Game.rooms[remote]) {
            try {
                stampSignature(Game.rooms[remote]);
                hostilePower = playerPower(Game.rooms[remote]);
            } catch (e) {
                hostilePower = null;
            }
        }
        const learned = learnedThreat(remote);
        if (learned > 0) hostilePower = hostilePower == null ? learned : Math.max(hostilePower, learned);
        const camp = cachedCamp(remote, ownerRoom, tick);
        const entry = typeof Memory !== 'undefined' && Memory && Memory._rpress && Memory._rpress[remote];
        const choice = selectMode({
            now: tick,
            enemy: enemy,
            intel: intel,
            camp: camp,
            hostilePower: hostilePower,
            armedAt: intel && intel.armedHostile || 0,
            cd: entry && entry.cd || 0,
        });
        if (choice.cd && choice.cd > tick) {
            const prior = typeof Memory !== 'undefined' && Memory._rpress && Memory._rpress[remote];
            if (!(prior && prior.cd >= choice.cd)) remember(remote, ownerRoom, {cd: choice.cd}, tick);
            clearQueued(remote);
        }
        if (!choice.mode) {
            // Nothing wanted here now; do not leave a stale intended count.
            const idle = typeof Memory !== 'undefined' && Memory._rpress && Memory._rpress[remote];
            if (idle && idle.n) idle.n = 0;
            continue;
        }
        // A body already walking keeps its mode. The next life picks again.
        const live = liveMap[remote];
        const mode = live ? live.mode : choice.mode;
        let count = choice.count || 1;
        if (live && mode === 'c' && camp && camp.duo) count = 2;
        else if (live) count = 1;
        remember(remote, ownerRoom, {m: mode}, tick);
        // Intended body count, so spawn intent can be compared to live creeps.
        const planned = typeof Memory !== 'undefined' && Memory._rpress && Memory._rpress[remote];
        if (planned) planned.n = count;
        ranked.push({
            remote: remote,
            mode: mode,
            count: count,
            score: choice.score || 0,
            assignment: 'press:' + remote,
            role: MODE_ROLE[mode] || 'longbow',
        });
    }
    ranked.sort((a, b) => (b.score - a.score) || (a.remote < b.remote ? -1 : 1));
    const jobs = ranked.slice(0, MAX_JOBS);
    const out = {jobs: jobs};
    heap[ownerRoom] = {t: tick, plan: out};
    return out;
}

function parentOf(creep) {
    return creep && creep.memory && creep.memory.other && creep.memory.other.opRoom;
}

function parentOp(creep) {
    const parent = parentOf(creep);
    if (!parent || typeof Memory === 'undefined' || !Memory || !Memory.targetRooms) return null;
    return Memory.targetRooms[parent] || null;
}

function avoidList(creep) {
    const parent = parentOf(creep);
    if (!parent || !creep.room || creep.room.name === parent) return undefined;
    return [parent];
}

function travel(creep, remote, tile, range) {
    if (!creep || typeof creep.shibMove !== 'function' || typeof RoomPosition !== 'function') return;
    const opts = {range: range};
    const avoid = avoidList(creep);
    if (avoid) opts.avoid = avoid;
    const x = tile ? tile.x : 25;
    const y = tile ? tile.y : 25;
    creep.shibMove(new RoomPosition(x, y, remote), opts);
}

function chebyshev(a, b) {
    if (!a || !b) return 99;
    return Math.max(Math.abs(a.x - b.x), Math.abs(a.y - b.y));
}

function rangeTo(creep, target) {
    if (!creep || !target) return 99;
    if (typeof creep.pos.getRangeTo === 'function') return creep.pos.getRangeTo(target);
    return chebyshev(creep.pos, target.pos || target);
}

function closestOf(creep, list) {
    let best = null;
    let bestD = 99;
    if (!list) return null;
    const me = typeof MY_USERNAME !== 'undefined' ? MY_USERNAME : '';
    for (let i = 0; i < list.length; i++) {
        const s = list[i];
        if (!s || s.my) continue;
        if (me && s.owner && s.owner.username === me) continue;
        const d = rangeTo(creep, s);
        if (d < bestD) {
            bestD = d;
            best = s;
        }
    }
    return best;
}

function pickDecon(room, creep) {
    const box = closestOf(creep, listProp(room, 'containers'));
    if (box) return box;
    const link = closestOf(creep, listProp(room, 'links'));
    if (link) return link;
    const ext = closestOf(creep, listProp(room, 'extensions'));
    if (ext) return ext;
    const sources = listProp(room, 'sources');
    const roads = listProp(room, 'roads');
    const near = [];
    for (let i = 0; i < roads.length; i++) {
        if (roads[i] && nearSource(roads[i].pos, sources)) near.push(roads[i]);
    }
    return closestOf(creep, near);
}

function energyCarried(creep) {
    if (!creep || !creep.store) return 0;
    if (typeof RESOURCE_ENERGY !== 'undefined' && creep.store[RESOURCE_ENERGY] != null) {
        return creep.store[RESOURCE_ENERGY] || 0;
    }
    return creep.store.energy || 0;
}

function raidScore(creep) {
    const name = ownerName(creep);
    if (!name || name === 'Invader' || name === 'Source Keeper') return -1;
    const carry = typeof CARRY !== 'undefined' ? CARRY : 'carry';
    const work = typeof WORK !== 'undefined' ? WORK : 'work';
    const attack = typeof ATTACK !== 'undefined' ? ATTACK : 'attack';
    const ranged = typeof RANGED_ATTACK !== 'undefined' ? RANGED_ATTACK : 'ranged_attack';
    const carryN = typeof creep.getActiveBodyparts === 'function' ? creep.getActiveBodyparts(carry) : 0;
    const energy = energyCarried(creep);
    let score = 1;
    if (carryN && energy > 0) score += 100 + Math.min(energy, 500);
    else if (carryN) score += 40;
    const workN = typeof creep.getActiveBodyparts === 'function' ? creep.getActiveBodyparts(work) : 0;
    const armed = (typeof creep.getActiveBodyparts === 'function'
        && (creep.getActiveBodyparts(attack) || creep.getActiveBodyparts(ranged)));
    if (workN && !armed) score += 30;
    if (armed) score -= 40;
    return score;
}

function bestRaid(creep, maxRange) {
    const list = creep.room && creep.room.hostileCreeps;
    if (!list || !list.length) return null;
    let best = null;
    let bestScore = 0;
    for (let i = 0; i < list.length; i++) {
        const foe = list[i];
        if (maxRange != null && rangeTo(creep, foe) > maxRange) continue;
        const score = raidScore(foe);
        if (score > bestScore) {
            bestScore = score;
            best = foe;
        }
    }
    return best;
}

function markDry(creep, limit) {
    const now = nowTick();
    if (!creep.memory._dry) creep.memory._dry = now;
    else if (now - creep.memory._dry >= limit && typeof creep.recycleCreep === 'function') creep.recycleCreep();
}

function clearDry(creep) {
    if (creep.memory && creep.memory._dry) delete creep.memory._dry;
}

function backOff(creep, remote, parent, long) {
    noteCooldown(remote, parent, nowTick() + (long ? COOLDOWN : 100));
    if (typeof creep.fleeHome === 'function') creep.fleeHome(true);
    else travel(creep, parent || remote, null, 22);
}

function shouldBackOff(creep) {
    const room = creep.room;
    if (!room) return false;
    const ctrl = room.controller;
    const me = typeof MY_USERNAME !== 'undefined' ? MY_USERNAME : '';
    if (ctrl && ctrl.safeMode && ctrl.owner && ctrl.owner.username && ctrl.owner.username !== me) return 'safe';
    const power = Math.max(playerPower(room), learnedThreat(room.name));
    const ours = (typeof creep.combatPower === 'number' && creep.combatPower) || OUR_POWER;
    if (power > ours) return 'power';
    if (power > 0 && typeof creep.canIWin === 'function' && !creep.canIWin(50)) return 'power';
    return false;
}

function campSlot(creep) {
    if (creep.memory.pressSlot != null) return creep.memory.pressSlot;
    const assign = creep.memory.assignment;
    let used = false;
    const scan = (other) => {
        if (!other || other === creep || !other.memory) return;
        if (other.memory.assignment === assign && other.memory.pressSlot === 0) used = true;
    };
    const pool = global.world && global.world.militaryCreeps;
    if (pool && pool.length) {
        for (let i = 0; i < pool.length; i++) scan(pool[i]);
    } else if (typeof Game !== 'undefined' && Game.creeps) {
        for (const name in Game.creeps) scan(Game.creeps[name]);
    }
    const slot = used ? 1 : 0;
    creep.memory.pressSlot = slot;
    return slot;
}

function campTile(creep, remote, parent) {
    const spot = cachedCamp(remote, parent, nowTick());
    if (!spot || !spot.tiles || !spot.tiles.length) return null;
    const slot = campSlot(creep);
    return spot.tiles[Math.min(slot, spot.tiles.length - 1)];
}

function shoot(creep, foe) {
    if (!foe) return;
    let code = -1;
    if (typeof creep.rangedAttack === 'function' && hasPart(creep, typeof RANGED_ATTACK !== 'undefined' ? RANGED_ATTACK : 'ranged_attack')) {
        code = creep.rangedAttack(foe);
    } else if (typeof creep.attack === 'function') {
        code = creep.attack(foe);
    }
    const ok = typeof OK !== 'undefined' ? OK : 0;
    if (code === ok) creep._pressAct = foe.id;
}

function actDecon(creep) {
    const target = pickDecon(creep.room, creep);
    if (!target) {
        markDry(creep, 80);
        return;
    }
    clearDry(creep);
    const code = typeof creep.dismantle === 'function' ? creep.dismantle(target) : -1;
    const ok = typeof OK !== 'undefined' ? OK : 0;
    const needRange = typeof ERR_NOT_IN_RANGE !== 'undefined' ? ERR_NOT_IN_RANGE : -9;
    if (code === ok) {
        creep._pressAct = target.id;
        const work = typeof WORK !== 'undefined' ? WORK : 'work';
        const power = (typeof DISMANTLE_POWER !== 'undefined' ? DISMANTLE_POWER : 50)
            * (typeof creep.getActiveBodyparts === 'function' ? creep.getActiveBodyparts(work) : 1);
        if (target.hits != null && target.hits <= power) noteOnce(creep, 'sd', target.id);
    } else if (code === needRange) {
        travel(creep, creep.room.name, target.pos, 1);
    }
}

function actRaid(creep) {
    const foe = bestRaid(creep, null);
    if (!foe) {
        const sources = listProp(creep.room, 'sources');
        if (sources.length && sources[0] && sources[0].pos) travel(creep, creep.room.name, sources[0].pos, 2);
        markDry(creep, 80);
        return;
    }
    clearDry(creep);
    if (rangeTo(creep, foe) <= 3) shoot(creep, foe);
    else travel(creep, creep.room.name, foe.pos, 3);
}

function actCamp(creep, remote, parent) {
    const tile = campTile(creep, remote, parent);
    if (tile && (creep.pos.x !== tile.x || creep.pos.y !== tile.y)) {
        travel(creep, remote, tile, 0);
    }
    const foe = bestRaid(creep, 3);
    if (foe) shoot(creep, foe);
}

function consumeDestroys(creep) {
    if (!creep._pressAct || !creep.room || typeof creep.room.getEventLog !== 'function') return;
    if (creep.room._pressEv === nowTick()) return;
    creep.room._pressEv = nowTick();
    let rows;
    try {
        rows = creep.room.getEventLog();
    } catch (e) {
        return;
    }
    if (!rows || !rows.length) return;
    const destroyed = typeof EVENT_OBJECT_DESTROYED !== 'undefined' ? EVENT_OBJECT_DESTROYED : 2;
    const types = {
        container: 1,
        road: 1,
        link: 1,
        extension: 1,
    };
    if (typeof STRUCTURE_CONTAINER !== 'undefined') {
        types[STRUCTURE_CONTAINER] = 1;
        types[STRUCTURE_ROAD] = 1;
        types[STRUCTURE_LINK] = 1;
        types[STRUCTURE_EXTENSION] = 1;
    }
    for (let i = 0; i < rows.length; i++) {
        const row = rows[i];
        if (!row || row.event !== destroyed || !row.data) continue;
        if (row.objectId !== creep._pressAct) continue;
        if (row.data.type === 'creep') noteOnce(creep, 'ek', row.objectId);
        else if (types[row.data.type]) noteOnce(creep, 'sd', row.objectId);
    }
}

function run(creep) {
    if (!creep || !creep.memory) return;
    const mode = creep.memory.press || (creep.memory.misc && creep.memory.misc.press);
    if (!mode) return;
    if (creep.memory.press !== mode) creep.memory.press = mode;
    const remote = creep.memory.destination;
    const parent = parentOf(creep);
    if (!remote) {
        if (typeof creep.recycleCreep === 'function') creep.recycleCreep();
        return;
    }
    const op = parentOp(creep);
    if (!op || (op.type !== 'remoteDenial' && op.type !== 'roomDenial')) {
        if (typeof creep.recycleCreep === 'function') creep.recycleCreep();
        return;
    }
    const parentIntel = typeof INTEL !== 'undefined' && parent ? INTEL[parent] : null;
    const friends = typeof FRIENDLIES !== 'undefined' ? FRIENDLIES : [];
    if (parentIntel && (!parentIntel.owner || friends.indexOf(parentIntel.owner) !== -1)) {
        if (typeof creep.recycleCreep === 'function') creep.recycleCreep();
        return;
    }
    const entry = typeof Memory !== 'undefined' && Memory && Memory._rpress && Memory._rpress[remote];
    if (entry && entry.cd && nowTick() < entry.cd) {
        if (typeof creep.fleeHome === 'function') creep.fleeHome(true);
        else travel(creep, parent || remote, null, 22);
        return;
    }

    if (typeof creep.heal === 'function' && creep.hits < creep.hitsMax
        && hasPart(creep, typeof HEAL !== 'undefined' ? HEAL : 'heal')) {
        creep.heal(creep);
    }

    if (!creep.room || creep.room.name !== remote) {
        const tile = mode === 'c' ? campTile(creep, remote, parent) : null;
        travel(creep, remote, tile, tile ? 0 : 22);
        return;
    }

    const ctrl = creep.room.controller;
    const me = typeof MY_USERNAME !== 'undefined' ? MY_USERNAME : '';
    const who = (user) => {
        if (!user) return '';
        if (me && user === me) return 'mine';
        if (friends.indexOf(user) !== -1) return 'friend';
        return 'enemy';
    };
    if (ctrl && (ctrl.my || who(ctrl.owner && ctrl.owner.username) === 'mine'
        || who(ctrl.reservation && ctrl.reservation.username) === 'mine'
        || who(ctrl.owner && ctrl.owner.username) === 'friend'
        || who(ctrl.reservation && ctrl.reservation.username) === 'friend')) {
        if (typeof creep.recycleCreep === 'function') creep.recycleCreep();
        return;
    }
    if (ctrl && ctrl.owner && who(ctrl.owner.username) === 'enemy') {
        backOff(creep, remote, parent, true);
        return;
    }
    const why = shouldBackOff(creep);
    if (why) {
        backOff(creep, remote, parent, why === 'power');
        return;
    }

    if (typeof creep.say === 'function') creep.say(MODE_WORD[mode] || 'PRESS', true);
    try {
        stampSignature(creep.room);
    } catch (e) { /* vision stamp is optional */
    }
    try {
        require('module.highCommand').generateThreat(creep);
    } catch (e) { /* threat list is optional */
    }
    try {
        require('module.highCommand').operationSustainability(creep.room, parent);
    } catch (e) { /* casualty pass is optional */
    }

    if (mode === 'd') actDecon(creep);
    else if (mode === 'c') actCamp(creep, remote, parent);
    else actRaid(creep);
    consumeDestroys(creep);
}

function claimThreatened(creep) {
    if (!creep || !creep.room) return false;
    if (playerPower(creep.room) <= 0) return false;
    const remote = creep.memory && creep.memory.destination;
    backOff(creep, remote, parentOf(creep), true);
    return true;
}

function resetCaches() {
    global._pressPlan = {};
    global._pressExit = {};
    global._pressSeen = null;
}

module.exports = {
    OUR_POWER: OUR_POWER,
    SOFT_POWER: SOFT_POWER,
    COOLDOWN: COOLDOWN,
    pressWork: pressWork,
    pressRanged: pressRanged,
    pressClaim: pressClaim,
    computeCamp: computeCamp,
    selectMode: selectMode,
    plan: plan,
    run: run,
    note: note,
    noteStrip: noteStrip,
    claimThreatened: claimThreatened,
    summaryFor: summaryFor,
    isOurMine: isOurMine,
    resetCaches: resetCaches,
};
