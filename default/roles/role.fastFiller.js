/*
 * Copyright for Bob "Shibdib" Sardinia - See license file for more information,(c) 2023.
 *
 * Stationary extension filler for fastfill rooms.
 *
 * One creep per reserved seat. The body is 1 MOVE + 2 CARRY so it can walk
 * onto the seat once; after that it does not leave. It withdraws from the
 * adjacent square-center link, then container, then storage, and transfers
 * into adjacent spawns, extensions and towers. Idle energy refills the
 * container from the link. Walking haulers do not tour those tiles.
 */

const FILLER_ADJ_TTL = 50;
const FILLER_CARRY_CAP = 2;

function fastFillerBody(energy) {
    const budget = energy > 0 ? energy : 300;
    let carry = Math.floor((budget - 50) / 50);
    if (!(carry >= 1)) carry = 1;
    if (carry > FILLER_CARRY_CAP) carry = FILLER_CARRY_CAP;
    return {carry, move: 1};
}

/**
 * What a seated filler does this tick. Pure: no Game lookups.
 * `adjacent` entries are {id, type, energy, freeEnergy}.
 * type is 'spawn' | 'extension' | 'tower' | 'container' | 'link' | 'storage'.
 * @returns {{act: string, id?: string, x?: number, y?: number, resource?: string}}
 */
function planFastFillerAction(state) {
    const s = state || {};
    const seatX = s.seatX;
    const seatY = s.seatY;
    if (seatX == null || seatY == null) return {act: 'idle'};
    if (s.x !== seatX || s.y !== seatY) return {act: 'move', x: seatX, y: seatY};

    const adjacent = s.adjacent || [];
    const energy = s.energy || 0;
    const free = s.free || 0;
    if (energy > 0) {
        const spawn = pickSink(adjacent, 'spawn');
        if (spawn) return {act: 'transfer', id: spawn.id, resource: 'energy'};
        const ext = pickSink(adjacent, 'extension');
        if (ext) return {act: 'transfer', id: ext.id, resource: 'energy'};
        const tower = pickSink(adjacent, 'tower');
        if (tower) return {act: 'transfer', id: tower.id, resource: 'energy'};
        if (pickSource(adjacent, 'link')) {
            const box = pickSink(adjacent, 'container');
            if (box) return {act: 'transfer', id: box.id, resource: 'energy'};
        }
    }
    if (free > 0) {
        const order = ['link', 'container', 'storage'];
        for (let i = 0; i < order.length; i++) {
            const src = pickSource(adjacent, order[i]);
            if (src) return {act: 'withdraw', id: src.id, resource: 'energy'};
        }
    }
    return {act: 'idle'};
}

function pickSink(adjacent, type) {
    for (let i = 0; i < adjacent.length; i++) {
        const s = adjacent[i];
        if (!s || s.type !== type || !s.id) continue;
        if ((s.freeEnergy || 0) > 0) return s;
    }
    return null;
}

function pickSource(adjacent, type) {
    for (let i = 0; i < adjacent.length; i++) {
        const s = adjacent[i];
        if (!s || s.type !== type || !s.id) continue;
        if ((s.energy || 0) > 0) return s;
    }
    return null;
}

function structureKind(structureType) {
    if (structureType === STRUCTURE_SPAWN) return 'spawn';
    if (structureType === STRUCTURE_EXTENSION) return 'extension';
    if (structureType === STRUCTURE_TOWER) return 'tower';
    if (structureType === STRUCTURE_CONTAINER) return 'container';
    if (structureType === STRUCTURE_LINK) return 'link';
    if (structureType === STRUCTURE_STORAGE) return 'storage';
    return null;
}

function rememberSeat(creep) {
    const mem = creep.memory;
    if (mem.seat && mem.seat.x != null) return mem.seat;
    const other = mem.other;
    if (other && other.seatX != null && other.seatY != null) {
        mem.seat = {x: other.seatX, y: other.seatY};
        return mem.seat;
    }
    return null;
}

function scanSeat(creep) {
    const other = creep.memory.other || (creep.memory.other = {});
    const pos = creep.pos;
    if (other.ffAdj && other.ffX === pos.x && other.ffY === pos.y && other.ffAdj + FILLER_ADJ_TTL > Game.time) {
        return other;
    }
    const sinks = [];
    const sources = [];
    for (let dx = -1; dx <= 1; dx++) {
        for (let dy = -1; dy <= 1; dy++) {
            if (!dx && !dy) continue;
            const x = pos.x + dx;
            const y = pos.y + dy;
            if (x < 0 || x > 49 || y < 0 || y > 49) continue;
            const structs = creep.room.lookForAt(LOOK_STRUCTURES, x, y) || [];
            for (let i = 0; i < structs.length; i++) {
                const s = structs[i];
                const kind = s && structureKind(s.structureType);
                if (!kind || !s.id) continue;
                if (kind === 'spawn' || kind === 'extension' || kind === 'tower') sinks.push(s.id);
                else sources.push(s.id);
            }
        }
    }
    other.ffAdj = Game.time;
    other.ffX = pos.x;
    other.ffY = pos.y;
    other.ffSinks = sinks;
    other.ffSources = sources;
    return other;
}

function liveList(creep, ids, want) {
    const out = [];
    if (!ids) return out;
    let missing = false;
    for (let i = 0; i < ids.length; i++) {
        const s = Game.getObjectById(ids[i]);
        if (!s || !s.store) {
            missing = true;
            continue;
        }
        const kind = structureKind(s.structureType);
        if (!kind) continue;
        const freeEnergy = s.store.getFreeCapacity ? (s.store.getFreeCapacity(RESOURCE_ENERGY) || 0) : 0;
        const energy = s.store[RESOURCE_ENERGY] || 0;
        if (want === 'sink' && freeEnergy <= 0) continue;
        if (want === 'source' && energy <= 0 && !(kind === 'container' && freeEnergy > 0)) continue;
        out.push({id: s.id, type: kind, energy, freeEnergy, obj: s});
    }
    if (missing && creep.memory.other) creep.memory.other.ffAdj = 0;
    return out;
}

class RoleFastFiller {
    constructor(creep) {
        this.creep = creep;
        this.room = creep.room;
        this.performRoleActions();
    }

    performRoleActions() {
        const creep = this.creep;
        if (!creep.memory.other) creep.memory.other = {};
        const seat = rememberSeat(creep);
        if (!seat) return;
        const onSeat = creep.pos.x === seat.x && creep.pos.y === seat.y
            && creep.pos.roomName === (creep.memory.colony || creep.room.name);
        if (onSeat) {
            creep.memory.inPlace = 1;
            creep.memory.other.stationary = true;
        } else {
            delete creep.memory.inPlace;
            delete creep.memory.other.stationary;
        }

        const adjacent = [];
        if (onSeat) {
            const cached = scanSeat(creep);
            const sinks = liveList(creep, cached.ffSinks, 'sink');
            const sources = liveList(creep, cached.ffSources, 'source');
            for (let i = 0; i < sinks.length; i++) adjacent.push(sinks[i]);
            for (let i = 0; i < sources.length; i++) adjacent.push(sources[i]);
        }
        const action = planFastFillerAction({
            x: creep.pos.x,
            y: creep.pos.y,
            seatX: seat.x,
            seatY: seat.y,
            energy: creep.store[RESOURCE_ENERGY] || 0,
            free: creep.store.getFreeCapacity(RESOURCE_ENERGY) || 0,
            adjacent,
        });
        if (action.act === 'move') {
            const roomName = creep.memory.colony || creep.room.name;
            const dest = new RoomPosition(action.x, action.y, roomName);
            if (creep.shibMove) creep.shibMove(dest, {range: 0});
            else creep.moveTo(dest);
            return;
        }
        if (action.act === 'transfer' || action.act === 'withdraw') {
            let target = null;
            for (let i = 0; i < adjacent.length; i++) {
                if (adjacent[i] && adjacent[i].id === action.id) {
                    target = adjacent[i].obj || null;
                    break;
                }
            }
            if (!target) target = Game.getObjectById(action.id);
            if (!target) {
                creep.memory.other.ffAdj = 0;
                return;
            }
            const result = action.act === 'transfer'
                ? creep.transfer(target, RESOURCE_ENERGY)
                : creep.withdraw(target, RESOURCE_ENERGY);
            if (result !== OK && result !== ERR_FULL && result !== ERR_NOT_ENOUGH_RESOURCES) {
                creep.memory.other.ffAdj = 0;
            }
        }
    }
}

module.exports = RoleFastFiller;
module.exports.planFastFillerAction = planFastFillerAction;
module.exports.fastFillerBody = fastFillerBody;
