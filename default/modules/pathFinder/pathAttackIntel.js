/*
 * Copyright for Bob "Shibdib" Sardinia - See license file for more information,(c) 2023.
 *
 * Enemy tower habits and rampart-defender heat for rooms a squad is attacking.
 * Call observeAttackRoom once per attack room from the squad leader. The event
 * log is sampled; retreat math must keep using the raw tower dump.
 */

const SAMPLE_EVERY = 4;
const ROOM_KEEP = 0.7;
const PLAYER_KEEP = 0.8;
const CONFIDENT = 0.75;
const HOLD_FIRE = 0.25;
const MIN_ROOM = 4;
const MIN_PLAYER = 6;
// Per sample (every SAMPLE_EVERY ticks). Time constant is about 200 ticks.
const GUARD_DECAY = 0.98;
const GUARD_BAND_AT = [15, 40, 100];
const GUARD_COST = [0, 30, 60, 100];
const SHARE_FLOOR = 0.15;
const HOLD_SHARE_FLOOR = 0.5;
const MEMORY_KEEP_ROOMS = 8;
const MEMORY_KEEP_PLAYERS = 6;

const stats = {eventLogs: 0, guardNotes: 0};
const rows = Object.create(null);
const players = Object.create(null);
let hydrated = false;
let dirty = false;
let slotTick = -1;
let slotRoom = '';

function ema(prev, sample, keep) {
    if (prev == null || prev !== prev) return sample;
    return keep * prev + (1 - keep) * sample;
}

function freshHabit() {
    return {closest: 0, last: 0, healers: 0, hold: 1, n: 0};
}

function attackSampleSlot(roomName) {
    let hash = 0;
    const name = roomName || '';
    for (let i = 0; i < name.length; i++) hash = (hash + name.charCodeAt(i)) % SAMPLE_EVERY;
    return hash;
}

function sampleDue(roomName) {
    if (typeof Game === 'undefined' || !(Game.time >= 0)) return false;
    return ((Game.time + attackSampleSlot(roomName)) % SAMPLE_EVERY) === 0;
}

function cpuStarved() {
    const cpu = typeof Game !== 'undefined' && Game.cpu;
    if (!cpu || typeof cpu.getUsed !== 'function') return false;
    const limit = cpu.tickLimit || cpu.limit;
    if (!(limit > 0)) return false;
    // A wide margin never runs: this bot already sits a few CPU under the limit.
    return cpu.getUsed() > limit - 1;
}

function takeEventSlot(roomName) {
    if (slotTick !== Game.time) {
        slotTick = Game.time;
        slotRoom = roomName;
        return true;
    }
    return slotRoom === roomName;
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
    const controller = room.controller;
    if (controller && controller.my) return true;
    return ownerFriendly(ownerName(controller));
}

function roomOwner(room) {
    const controller = room && room.controller;
    const fromController = ownerName(controller);
    if (fromController) return fromController;
    const towers = (room && room.towers) || [];
    for (let i = 0; i < towers.length; i++) {
        const name = ownerName(towers[i]);
        if (name && !ownerFriendly(name)) return name;
    }
    return '';
}

function structureEnergy(structure) {
    const store = structure && structure.store;
    if (!store) return 0;
    if (typeof RESOURCE_ENERGY !== 'undefined' && store[RESOURCE_ENERGY] != null) return store[RESOURCE_ENERGY];
    return store.energy || 0;
}

function towerCanShoot(tower) {
    if (!tower || !tower.pos || tower.my) return false;
    const owner = ownerName(tower);
    if (!owner || ownerFriendly(owner)) return false;
    const cost = (typeof TOWER_ENERGY_COST === 'number') ? TOWER_ENERGY_COST : 10;
    return structureEnergy(tower) >= cost;
}

function armedTowers(room) {
    const list = (room && room.towers) || [];
    const out = [];
    for (let i = 0; i < list.length; i++) {
        if (towerCanShoot(list[i])) out.push(list[i]);
    }
    return out;
}

function chebyshev(x1, y1, x2, y2) {
    const dx = x1 > x2 ? x1 - x2 : x2 - x1;
    const dy = y1 > y2 ? y1 - y2 : y2 - y1;
    return dx > dy ? dx : dy;
}

function partIs(part, type, word) {
    if (!part || !(part.hits > 0)) return false;
    if (part.type === type || part.type === word) return true;
    return false;
}

function boostMult(type, boost, key) {
    if (!boost || typeof BOOSTS === 'undefined' || !BOOSTS[type] || !BOOSTS[type][boost]) return 1;
    return BOOSTS[type][boost][key] || 1;
}

function healParts(creep) {
    const body = creep && creep.body;
    if (!body) return 0;
    const heal = (typeof HEAL !== 'undefined') ? HEAL : 'heal';
    let count = 0;
    for (let i = 0; i < body.length; i++) {
        if (partIs(body[i], heal, 'heal')) count++;
    }
    return count;
}

function defenderProfile(creep) {
    const body = creep && creep.body;
    if (!body) return null;
    const attack = (typeof ATTACK !== 'undefined') ? ATTACK : 'attack';
    const ranged = (typeof RANGED_ATTACK !== 'undefined') ? RANGED_ATTACK : 'ranged_attack';
    const attackPower = (typeof ATTACK_POWER === 'number') ? ATTACK_POWER : 30;
    const rangedPower = (typeof RANGED_ATTACK_POWER === 'number') ? RANGED_ATTACK_POWER : 10;
    let dps = 0;
    let range = 0;
    for (let i = 0; i < body.length; i++) {
        const part = body[i];
        if (partIs(part, attack, 'attack')) {
            dps += attackPower * boostMult(attack, part.boost, 'attack');
            if (range < 1) range = 1;
        } else if (partIs(part, ranged, 'ranged_attack')) {
            dps += rangedPower * boostMult(ranged, part.boost, 'rangedAttack');
            range = 3;
        }
    }
    if (!(dps > 0) || !range) return null;
    return {dps: dps, range: range};
}

function structureIsRampart(structure) {
    if (!structure) return false;
    const rampart = (typeof STRUCTURE_RAMPART !== 'undefined') ? STRUCTURE_RAMPART : 'rampart';
    return structure.structureType === rampart;
}

function hostileRampart(structure) {
    if (!structureIsRampart(structure) || !structure.pos) return false;
    if (structure.my || structure.isPublic) return false;
    if (ownerFriendly(ownerName(structure))) return false;
    return true;
}

function rampartList(room) {
    if (room && room.ramparts) return room.ramparts;
    const all = (room && room.structures) || [];
    const out = [];
    for (let i = 0; i < all.length; i++) {
        if (structureIsRampart(all[i])) out.push(all[i]);
    }
    return out;
}

function damagedDefender(room) {
    const list = (room && room.hostileCreeps) || [];
    for (let i = 0; i < list.length; i++) {
        const creep = list[i];
        if (creep && creep.hits < creep.hitsMax) return true;
    }
    return false;
}

function touch(roomName) {
    let row = rows[roomName];
    if (!row) {
        row = rows[roomName] = {
            habit: freshHabit(),
            heat: Object.create(null),
            guardKey: '',
            habitRev: 0,
            touch: Game.time
        };
    }
    row.touch = Game.time;
    if (Game.time % 200 === 0) {
        for (const name in rows) {
            if (rows[name].touch + 5000 < Game.time) delete rows[name];
        }
    }
    return row;
}

function packHabit(habit) {
    return [
        Math.round((habit.closest || 0) * 100),
        Math.round((habit.last || 0) * 100),
        Math.round((habit.healers || 0) * 100),
        Math.round((habit.hold == null ? 1 : habit.hold) * 100),
        habit.n || 0
    ].join(',');
}

function unpackHabit(packed) {
    const parts = String(packed || '').split(',');
    if (parts.length < 5) return null;
    const habit = freshHabit();
    habit.closest = (+parts[0] || 0) / 100;
    habit.last = (+parts[1] || 0) / 100;
    habit.healers = (+parts[2] || 0) / 100;
    habit.hold = (+parts[3] || 0) / 100;
    habit.n = +parts[4] || 0;
    return habit;
}

function loadMemory() {
    if (hydrated) return;
    hydrated = true;
    const mem = (typeof Memory !== 'undefined' && Memory && Memory._twr) || null;
    if (!mem) return;
    const roomPacks = mem.r || {};
    for (const name in roomPacks) {
        const habit = unpackHabit(roomPacks[name]);
        if (!habit) continue;
        const row = touch(name);
        row.habit = habit;
    }
    const playerPacks = mem.p || {};
    for (const name in playerPacks) {
        const habit = unpackHabit(playerPacks[name]);
        if (habit) players[name] = habit;
    }
}

function persistMemory() {
    if (!dirty || typeof Memory === 'undefined' || !Memory) return;
    if (Game.time % 100 !== 0) return;
    const roomNames = Object.keys(rows);
    roomNames.sort(function (a, b) {
        return (rows[b].touch || 0) - (rows[a].touch || 0);
    });
    const roomPacks = {};
    for (let i = 0; i < roomNames.length && i < MEMORY_KEEP_ROOMS; i++) {
        roomPacks[roomNames[i]] = packHabit(rows[roomNames[i]].habit);
    }
    const playerNames = Object.keys(players);
    playerNames.sort(function (a, b) {
        return (players[b].touch || 0) - (players[a].touch || 0);
    });
    const playerPacks = {};
    for (let i = 0; i < playerNames.length && i < MEMORY_KEEP_PLAYERS; i++) {
        playerPacks[playerNames[i]] = packHabit(players[playerNames[i]]);
    }
    Memory._twr = {p: playerPacks, r: roomPacks};
    dirty = false;
}

function playerRow(owner) {
    let row = players[owner];
    if (!row) row = players[owner] = freshHabit();
    row.touch = Game.time;
    return row;
}

function blendPlayer(owner, signals) {
    if (!owner) return;
    const habit = playerRow(owner);
    if (signals.closest != null) habit.closest = ema(habit.closest, signals.closest, PLAYER_KEEP);
    if (signals.last != null) habit.last = ema(habit.last, signals.last, PLAYER_KEEP);
    if (signals.healers != null) habit.healers = ema(habit.healers, signals.healers, PLAYER_KEEP);
    if (signals.hold != null) habit.hold = ema(habit.hold, signals.hold, PLAYER_KEEP);
    habit.n = Math.min(99, (habit.n || 0) + 1);
    dirty = true;
}

function resolveCreep(id, friendlies) {
    if (!id) return null;
    if (typeof Game !== 'undefined' && typeof Game.getObjectById === 'function') {
        const found = Game.getObjectById(id);
        if (found) return found;
    }
    if (!friendlies) return null;
    for (let i = 0; i < friendlies.length; i++) {
        if (friendlies[i] && friendlies[i].id === id) return friendlies[i];
    }
    return null;
}

function closestByTower(towers, friendlies) {
    const out = Object.create(null);
    for (let t = 0; t < towers.length; t++) {
        const tower = towers[t];
        let best = null;
        let bestRange = 999;
        for (let i = 0; i < friendlies.length; i++) {
            const creep = friendlies[i];
            if (!creep || !creep.pos || creep.pos.roomName !== tower.pos.roomName) continue;
            const range = chebyshev(tower.pos.x, tower.pos.y, creep.pos.x, creep.pos.y);
            if (range < bestRange) {
                bestRange = range;
                best = creep;
            }
        }
        if (best) out[tower.id] = best.id;
    }
    return out;
}

function scoreEvents(room, row, friendlies) {
    if (typeof room.getEventLog !== 'function' && room._evtTick !== Game.time) return;
    let events;
    if (room._evtTick === Game.time) events = room._evtLog || [];
    else {
        try {
            events = room.getEventLog() || [];
        } catch (e) {
            return;
        }
        room._evtTick = Game.time;
        room._evtLog = events;
    }
    stats.eventLogs++;
    const towers = armedTowers(room);
    const towerIds = Object.create(null);
    for (let i = 0; i < towers.length; i++) towerIds[towers[i].id] = 1;
    const ranged = (typeof EVENT_ATTACK_TYPE_RANGED === 'number') ? EVENT_ATTACK_TYPE_RANGED : 2;
    const attackEvent = (typeof EVENT_ATTACK === 'number') ? EVENT_ATTACK : 1;
    const shots = [];
    for (let i = 0; i < events.length; i++) {
        const event = events[i];
        if (!event || event.event !== attackEvent || !event.data) continue;
        if (event.data.attackType != null && event.data.attackType !== ranged) continue;
        if (!towerIds[event.objectId]) continue;
        shots.push({towerId: event.objectId, targetId: event.data.targetId});
    }

    const habit = row.habit;
    const snap = row.snap;
    const signals = {};
    let learned = false;
    if (snap.damaged) {
        signals.hold = shots.length ? 1 : 0;
        habit.hold = ema(habit.hold, signals.hold, ROOM_KEEP);
        learned = true;
    }
    if (shots.length) {
        let closestHits = 0;
        let closestKnown = 0;
        let healSum = 0;
        let healN = 0;
        let focus = shots[0].targetId;
        let focused = true;
        for (let i = 0; i < shots.length; i++) {
            const shot = shots[i];
            if (shot.targetId !== focus) focused = false;
            const predicted = snap.closest && snap.closest[shot.towerId];
            if (predicted) {
                closestKnown++;
                if (predicted === shot.targetId) closestHits++;
            }
            const target = resolveCreep(shot.targetId, friendlies);
            if (target && (target.body || target.hits)) {
                healN++;
                if (healParts(target) > 0) healSum++;
            }
        }
        if (closestKnown) {
            signals.closest = closestHits === closestKnown ? 1 : 0;
            habit.closest = ema(habit.closest, signals.closest, ROOM_KEEP);
            learned = true;
        }
        if (healN) {
            signals.healers = healSum / healN;
            habit.healers = ema(habit.healers, signals.healers, ROOM_KEEP);
            learned = true;
        }
        signals.last = focused && row.lastTarget && focus === row.lastTarget ? 1 : 0;
        habit.last = ema(habit.last, signals.last, ROOM_KEEP);
        learned = true;
        row.lastTarget = focused && focus ? focus : null;
    }
    if (!learned) return;
    habit.n = Math.min(99, (habit.n || 0) + 1);
    row.habitRev = (row.habitRev || 0) + 1;
    dirty = true;
    blendPlayer(roomOwner(room), signals);
}

function bandOf(heat) {
    if (!(heat >= GUARD_BAND_AT[0])) return 0;
    if (heat >= GUARD_BAND_AT[2]) return 3;
    if (heat >= GUARD_BAND_AT[1]) return 2;
    return 1;
}

function rebuildGuardKey(row) {
    const parts = [];
    const heat = row.heat || {};
    for (const key in heat) {
        const band = bandOf(heat[key].h);
        if (!band) continue;
        parts.push(key + ':' + band + ':' + (heat[key].r || 1));
    }
    parts.sort();
    const next = parts.join('|');
    if (next !== row.guardKey) row.costs = null;
    row.guardKey = next;
}

function noteGuards(room, row) {
    stats.guardNotes++;
    const heat = row.heat || (row.heat = Object.create(null));
    for (const key in heat) {
        heat[key].h *= GUARD_DECAY;
        if (heat[key].h < 1) delete heat[key];
    }
    const ramparts = rampartList(room);
    const onRampart = Object.create(null);
    for (let i = 0; i < ramparts.length; i++) {
        const rampart = ramparts[i];
        if (!hostileRampart(rampart)) continue;
        onRampart[rampart.pos.x + rampart.pos.y * 50] = 1;
    }
    const hostiles = room.hostileCreeps || [];
    for (let i = 0; i < hostiles.length; i++) {
        const creep = hostiles[i];
        if (!creep || !creep.pos || creep.my) continue;
        if (ownerFriendly(ownerName(creep))) continue;
        const idx = creep.pos.x + creep.pos.y * 50;
        if (!onRampart[idx]) continue;
        const profile = defenderProfile(creep);
        if (!profile) continue;
        const cell = heat[idx] || (heat[idx] = {h: 0, r: 0});
        cell.h += profile.dps * (1 - GUARD_DECAY);
        if (profile.range > cell.r) cell.r = profile.range;
    }
    rebuildGuardKey(row);
}

function writeSnap(row, room, friendlies) {
    row.snap = {
        tick: Game.time,
        closest: closestByTower(armedTowers(room), friendlies),
        damaged: damagedDefender(room)
    };
    row.snapN = friendlies.length;
}

function observeAttackRoom(room, friendlies) {
    if (!room || !room.name || roomIsFriendly(room)) return;
    if (typeof Game === 'undefined') return;
    loadMemory();
    friendlies = friendlies || [];
    const row = touch(room.name);
    if (row.seenTick === Game.time) {
        if (friendlies.length > (row.snapN || 0)) writeSnap(row, room, friendlies);
        return;
    }
    row.seenTick = Game.time;

    const due = row.wantSample || sampleDue(room.name);
    const canScore = !!(row.snap && row.snap.tick === Game.time - 1 && armedTowers(room).length
        && (friendlies.length || row.snap.damaged));
    if (due && canScore) {
        if (cpuStarved() || !takeEventSlot(room.name)) row.wantSample = true;
        else {
            scoreEvents(room, row, friendlies);
            row.wantSample = false;
        }
    }

    const guardDue = row.wantGuard || sampleDue(room.name);
    if (guardDue) {
        if (cpuStarved()) row.wantGuard = true;
        else {
            noteGuards(room, row);
            row.wantGuard = false;
        }
    }
    writeSnap(row, room, friendlies);
    persistMemory();
}

function listKey(friendlies) {
    let key = '';
    for (let i = 0; i < friendlies.length; i++) {
        const creep = friendlies[i];
        if (!creep) continue;
        const pos = creep.pos;
        key += creep.id + (pos ? '@' + pos.x + ',' + pos.y : '') + ';';
    }
    return key;
}

function findFriendly(id, friendlies) {
    if (!id || !friendlies) return null;
    for (let i = 0; i < friendlies.length; i++) {
        if (friendlies[i] && friendlies[i].id === id) return friendlies[i];
    }
    return null;
}

function pickHealer(friendlies, towers) {
    let best = null;
    let bestParts = 0;
    let bestRange = 999;
    let anyOther = false;
    for (let i = 0; i < friendlies.length; i++) {
        const creep = friendlies[i];
        if (!creep || !creep.pos) continue;
        const parts = healParts(creep);
        if (!(parts > 0)) {
            anyOther = true;
            continue;
        }
        let range = 50;
        for (let t = 0; t < towers.length; t++) {
            const tower = towers[t];
            if (!tower.pos || tower.pos.roomName !== creep.pos.roomName) continue;
            const dist = chebyshev(tower.pos.x, tower.pos.y, creep.pos.x, creep.pos.y);
            if (dist < range) range = dist;
        }
        if (parts > bestParts || (parts === bestParts && range < bestRange)) {
            best = creep;
            bestParts = parts;
            bestRange = range;
        }
    }
    if (!anyOther) return null;
    return best;
}

function voteClosest(towers, friendlies) {
    const counts = Object.create(null);
    let best = null;
    let bestN = 0;
    let voting = 0;
    const chosen = closestByTower(towers, friendlies);
    for (let i = 0; i < towers.length; i++) {
        const id = chosen[towers[i].id];
        if (!id) continue;
        voting++;
        counts[id] = (counts[id] || 0) + 1;
        if (counts[id] > bestN) {
            bestN = counts[id];
            best = findFriendly(id, friendlies);
        }
    }
    return {target: best, counts: counts, towers: voting};
}

function habitConfident(habit) {
    if (!habit) return false;
    return habit.closest >= CONFIDENT || habit.last >= CONFIDENT
        || habit.healers >= CONFIDENT || habit.hold <= HOLD_FIRE;
}

// Local samples win once they are actually confident. A handful of noisy
// shots does not throw away a player prior that already is.
function habitFor(row, owner) {
    const roomHabit = row && row.habit;
    if (roomHabit && roomHabit.n >= MIN_ROOM && habitConfident(roomHabit)) return roomHabit;
    const player = owner && players[owner];
    if (player && player.n >= MIN_PLAYER && habitConfident(player)) return player;
    return null;
}

function focusFromHabit(habit, row, room, friendlies, damaged) {
    if (!habit) return null;
    const towers = armedTowers(room);
    if (damaged && habit.hold <= HOLD_FIRE) {
        return {mode: 'hold', target: null, confidence: 1 - habit.hold, hold: habit.hold};
    }
    // Closest is a live position rule. Last-target also looks true while the
    // squad holds still, and would keep pre-healing the old creep after a move.
    if (habit.closest >= CONFIDENT && towers.length && friendlies.length) {
        const vote = voteClosest(towers, friendlies);
        if (vote.target) {
            return {
                mode: 'closest',
                target: vote.target,
                confidence: habit.closest,
                votes: vote.counts,
                towers: vote.towers
            };
        }
    }
    if (habit.healers >= CONFIDENT) {
        const creep = pickHealer(friendlies, towers);
        if (creep) return {mode: 'healers', target: creep, confidence: habit.healers};
    }
    if (habit.last >= CONFIDENT && row && row.lastTarget) {
        const creep = findFriendly(row.lastTarget, friendlies);
        if (creep) return {mode: 'last', target: creep, confidence: habit.last};
    }
    return null;
}

function predictTowerFocus(room, friendlies) {
    if (!room || !room.name || roomIsFriendly(room)) return null;
    loadMemory();
    friendlies = friendlies || [];
    const row = rows[room.name];
    const damaged = damagedDefender(room) ? 1 : 0;
    const key = (row ? row.habitRev : 0) + '|' + damaged + '|' + listKey(friendlies);
    if (row && row.predKey === key) return row.pred;
    const pred = focusFromHabit(habitFor(row, roomOwner(room)), row, room, friendlies, damaged);
    if (row) {
        row.predKey = key;
        row.pred = pred;
    }
    return pred;
}

function predictTowerTarget(room, friendlies) {
    const pred = predictTowerFocus(room, friendlies);
    return pred && pred.target ? pred.target : null;
}

// Fraction of the worst-case tower dump this creep should expect.
// Unknown habits return 1. Retreat decisions must not call this.
function towerDamageShare(room, creep, friendlies) {
    if (!creep) return 1;
    const pred = predictTowerFocus(room, friendlies);
    if (!pred) return 1;
    if (pred.mode === 'hold') return Math.max(HOLD_SHARE_FLOOR, pred.hold);
    if (pred.mode === 'closest' && pred.votes && pred.towers) {
        const fraction = (pred.votes[creep.id] || 0) / pred.towers;
        return Math.max(fraction, 1 - pred.confidence, SHARE_FLOOR);
    }
    if (pred.target && pred.target.id === creep.id) return 1;
    return Math.max(SHARE_FLOOR, 1 - pred.confidence);
}

function guardCoverageCosts(room) {
    if (!room || !room.name) return null;
    const row = rows[room.name];
    if (!row || !row.guardKey) return null;
    if (row.costKey === row.guardKey && row.costs) return row.costs;
    const costs = new Uint16Array(2500);
    const heat = row.heat || {};
    let any = false;
    for (const key in heat) {
        const band = bandOf(heat[key].h);
        if (!band) continue;
        const add = GUARD_COST[band];
        const idx = +key;
        const x0 = idx % 50;
        const y0 = (idx / 50) | 0;
        const range = heat[key].r || 1;
        for (let dy = -range; dy <= range; dy++) {
            const y = y0 + dy;
            if (y < 0 || y > 49) continue;
            for (let dx = -range; dx <= range; dx++) {
                const x = x0 + dx;
                if (x < 0 || x > 49) continue;
                const at = x + y * 50;
                if (costs[at] < add) costs[at] = add;
                any = true;
            }
        }
    }
    row.costKey = row.guardKey;
    row.costs = any ? costs : null;
    return row.costs;
}

function guardBandKey(room) {
    const row = room && rows[room.name];
    return (row && row.guardKey) || '';
}

function guardHeatAt(roomName, x, y) {
    const row = rows[roomName];
    if (!row || !row.heat) return 0;
    const cell = row.heat[x + y * 50];
    return cell ? cell.h : 0;
}

function habitSnapshot(roomName) {
    const row = rows[roomName];
    if (!row || !row.habit) return null;
    const habit = row.habit;
    return {
        closest: habit.closest,
        last: habit.last,
        healers: habit.healers,
        hold: habit.hold,
        n: habit.n,
        lastTarget: row.lastTarget || null
    };
}

function intelStats() {
    return {eventLogs: stats.eventLogs, guardNotes: stats.guardNotes};
}

function clearAttackIntel(options) {
    for (const name in rows) delete rows[name];
    for (const name in players) delete players[name];
    hydrated = false;
    dirty = false;
    slotTick = -1;
    slotRoom = '';
    stats.eventLogs = 0;
    stats.guardNotes = 0;
    if (!options || !options.keepMemory) {
        if (typeof Memory !== 'undefined' && Memory && Memory._twr) delete Memory._twr;
    }
}

module.exports = {
    attackSampleSlot,
    observeAttackRoom,
    predictTowerFocus,
    predictTowerTarget,
    towerDamageShare,
    guardCoverageCosts,
    guardBandKey,
    guardHeatAt,
    habitSnapshot,
    intelStats,
    clearAttackIntel
};
