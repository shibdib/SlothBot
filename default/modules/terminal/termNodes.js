/*
 * Copyright for Bob "Shibdib" Sardinia - See license file for more information,(c) 2023.
 *
 * Terminal Nodes (Season 12 and live from 16 Dec 2026). Distant sends and
 * market deals need an unbroken chain of active nodes. Adjacent rooms always
 * connect. This module is the chain check, the failure backoff, a one-hop
 * bridge through an owned terminal, and a cheap guard for the nodes that sit
 * next to our terminals.
 *
 * Not gated to shardSeason. When Game.map.hasTerminalConnection is missing
 * (live before the launch) every check is a no-op so existing behaviour is
 * unchanged.
 */

'use strict';

const BACKOFF_START = 50;
const BACKOFF_CAP = 5000;
const LOG_EVERY = 100;
const NODE_TYPE = 'terminalNode';
const NODE_GUARD_OP = 'nodeGuard';
const NODE_GUARD_RANGE = 3;
const NODE_GUARD_CAP = 1;

let connTick = -1;
let connCache = Object.create(null);
const failUntil = Object.create(null);
const failCount = Object.create(null);
const logTick = Object.create(null);

let sendInstalled = false;
let dealInstalled = false;
let nativeSend = null;
let nativeDeal = null;
let guardTick = -1;
let feedTick = -1;
let feedCache = Object.create(null);

function errNoPath() {
    return typeof ERR_NO_PATH !== 'undefined' ? ERR_NO_PATH : -2;
}

function errInvalidTarget() {
    return typeof ERR_INVALID_TARGET !== 'undefined' ? ERR_INVALID_TARGET : -7;
}

function nowTick() {
    return (typeof Game !== 'undefined' && Game && typeof Game.time === 'number') ? Game.time : 0;
}

function apiPresent() {
    return !!(typeof Game !== 'undefined' && Game && Game.map && typeof Game.map.hasTerminalConnection === 'function');
}

function pairKey(a, b) {
    if (!a || !b) return '';
    return a < b ? a + ':' + b : b + ':' + a;
}

function roomsConnected(a, b) {
    if (!a || !b || a === b) return true;
    if (!apiPresent()) return true;
    const tick = nowTick();
    if (connTick !== tick) {
        connTick = tick;
        connCache = Object.create(null);
    }
    const key = pairKey(a, b);
    const cached = connCache[key];
    if (cached !== undefined) return cached;
    let ok = true;
    try {
        ok = !!Game.map.hasTerminalConnection(a, b);
    } catch (e) {
        ok = true;
    }
    connCache[key] = ok;
    return ok;
}

function pairBackedOff(a, b) {
    const key = pairKey(a, b);
    if (!key) return false;
    const until = failUntil[key];
    return until !== undefined && nowTick() < until;
}

function noteFail(a, b) {
    const key = pairKey(a, b);
    if (!key) return 0;
    const tick = nowTick();
    if (failUntil[key] !== undefined && tick < failUntil[key]) {
        return failUntil[key] - tick;
    }
    const n = (failCount[key] || 0) + 1;
    failCount[key] = n;
    const wait = Math.min(BACKOFF_CAP, BACKOFF_START * Math.pow(2, Math.min(n - 1, 7)));
    failUntil[key] = tick + wait;
    return wait;
}

function noteOk(a, b) {
    const key = pairKey(a, b);
    if (!key) return;
    if (failCount[key] !== undefined) delete failCount[key];
    if (failUntil[key] !== undefined) delete failUntil[key];
}

function canSend(a, b) {
    if (!a || !b) return true;
    if (pairBackedOff(a, b)) return false;
    if (roomsConnected(a, b)) return true;
    noteFail(a, b);
    return false;
}

function canDealFrom(from, order) {
    if (!order) return false;
    if (!order.roomName) return true;
    if (pairBackedOff(from, order.roomName)) return false;
    return roomsConnected(from, order.roomName);
}

function ownedNames() {
    if (typeof MY_ROOMS !== 'undefined' && MY_ROOMS && MY_ROOMS.length) return MY_ROOMS;
    return [];
}

function pickBridge(from, dest) {
    if (!from || !dest || from === dest) return null;
    if (roomsConnected(from, dest) && !pairBackedOff(from, dest)) return dest;
    const names = ownedNames();
    let best = null;
    let bestScore = Infinity;
    for (let i = 0; i < names.length; i++) {
        const hop = names[i];
        if (!hop || hop === from || hop === dest) continue;
        const room = typeof Game !== 'undefined' && Game.rooms ? Game.rooms[hop] : null;
        if (!room || !room.terminal || (room.terminal.my === false)) continue;
        if (!roomsConnected(from, hop) || !roomsConnected(hop, dest)) continue;
        if (pairBackedOff(from, hop) || pairBackedOff(hop, dest)) continue;
        let dist = 1;
        try {
            dist = Game.map.getRoomLinearDistance(hop, dest);
        } catch (e) {
            dist = 1;
        }
        const core = !!(room.controller && room.controller.level >= 8);
        const score = dist - (core ? 0.1 : 0);
        if (score < bestScore) {
            bestScore = score;
            best = hop;
        }
    }
    return best;
}

function resolveDest(from, dest, opts) {
    const o = opts || {};
    if (canSend(from, dest)) return dest;
    if (o.noHop) return null;
    return pickBridge(from, dest);
}

function seasonOwnOnly() {
    return typeof global.isSeason === 'function' ? !!global.isSeason() : false;
}

function logBlocked(from, dest, reason) {
    if (global.S12_SEND_GUARD_LOG === false) return;
    const key = (from || '') + ':' + reason;
    const tick = nowTick();
    if (logTick[key] !== undefined && tick - logTick[key] < LOG_EVERY) return;
    logTick[key] = tick;
    const line = 'termNode ' + (from || '?') + ' dest=' + dest + ' reason=' + reason;
    if (typeof log !== 'undefined' && log && log.w) log.w(line, 'Market: ');
    else console.log(line);
}

function orderRoom(orderId) {
    if (!orderId) return null;
    try {
        const mine = Game.market && Game.market.orders && Game.market.orders[orderId];
        if (mine && mine.roomName) return mine.roomName;
    } catch (e) { /* no own order */
    }
    try {
        const cache = require('termState').globalOrdersCache;
        const orders = cache && cache.orders;
        if (orders) {
            for (let i = 0; i < orders.length; i++) {
                if (orders[i] && orders[i].id === orderId) return orders[i].roomName || null;
            }
        }
    } catch (e) { /* cache optional */
    }
    return null;
}

function wrapSend(terminal, resourceType, amount, destination, description, native) {
    try {
        const from = terminal && terminal.room && terminal.room.name;
        if (seasonOwnOnly()) {
            const destRoom = Game.rooms && Game.rooms[destination];
            const own = destRoom && destRoom.terminal && destRoom.terminal.my;
            if (!own) {
                logBlocked(from, destination, 'no-own-terminal');
                return errInvalidTarget();
            }
        }
        if (!canSend(from, destination)) {
            logBlocked(from, destination, 'no-terminal-connection');
            return errNoPath();
        }
    } catch (e) { /* native */
    }
    const result = native.call(terminal, resourceType, amount, destination, description);
    try {
        const from = terminal && terminal.room && terminal.room.name;
        if (result === errNoPath()) noteFail(from, destination);
        else if (result === (typeof OK !== 'undefined' ? OK : 0)) noteOk(from, destination);
    } catch (e) { /* ignore */
    }
    return result;
}

function wrapDeal(market, orderId, amount, yourRoomName, native) {
    try {
        if (yourRoomName) {
            const other = orderRoom(orderId);
            if (other && !canSend(yourRoomName, other)) {
                logBlocked(yourRoomName, other, 'deal-no-connection');
                return errNoPath();
            }
        }
    } catch (e) { /* native */
    }
    const result = yourRoomName === undefined
        ? native.call(market, orderId, amount)
        : native.call(market, orderId, amount, yourRoomName);
    try {
        if (result === errNoPath() && yourRoomName) {
            noteFail(yourRoomName, orderRoom(orderId) || orderId);
        } else if (result === (typeof OK !== 'undefined' ? OK : 0) && yourRoomName) {
            const other = orderRoom(orderId);
            if (other) noteOk(yourRoomName, other);
        }
    } catch (e) { /* ignore */
    }
    return result;
}

function installSendGuard() {
    if (typeof StructureTerminal === 'undefined' || !StructureTerminal.prototype) return false;
    if (StructureTerminal.prototype._nodeSendGuard) {
        sendInstalled = true;
        return true;
    }
    nativeSend = StructureTerminal.prototype.send;
    if (typeof nativeSend !== 'function') return false;
    StructureTerminal.prototype.send = function (resourceType, amount, destination, description) {
        return wrapSend(this, resourceType, amount, destination, description, nativeSend);
    };
    StructureTerminal.prototype._nodeSendGuard = true;
    StructureTerminal.prototype._s12SendGuard = true;
    sendInstalled = true;
    return true;
}

function installDealGuard() {
    if (typeof Game === 'undefined' || !Game || !Game.market || typeof Game.market.deal !== 'function') return false;
    if (Game.market._nodeDealGuard) {
        dealInstalled = true;
        return true;
    }
    nativeDeal = Game.market.deal.bind(Game.market);
    Game.market.deal = function (orderId, amount, yourRoomName) {
        return wrapDeal(this, orderId, amount, yourRoomName, nativeDeal);
    };
    Game.market._nodeDealGuard = true;
    dealInstalled = true;
    return true;
}

function install() {
    const send = installSendGuard();
    const deal = installDealGuard();
    return send || deal;
}

function nodeType() {
    return typeof STRUCTURE_TERMINAL_NODE !== 'undefined' ? STRUCTURE_TERMINAL_NODE : NODE_TYPE;
}

function findNode(room) {
    if (!room) return null;
    if (room.terminalNode) return room.terminalNode;
    const type = nodeType();
    const list = room.structures;
    if (list && list.length) {
        for (let i = 0; i < list.length; i++) {
            if (list[i] && list[i].structureType === type) return list[i];
        }
    }
    if (typeof room.find !== 'function' || typeof FIND_STRUCTURES === 'undefined') return null;
    const found = room.find(FIND_STRUCTURES, {filter: {structureType: type}});
    return (found && found[0]) || null;
}

function hostilesOnNode(room, node) {
    if (!room || !node || !node.pos) return false;
    const hostiles = room.hostileCreeps || [];
    for (let i = 0; i < hostiles.length; i++) {
        const h = hostiles[i];
        if (!h || !h.pos) continue;
        const range = typeof h.pos.getRangeTo === 'function' ? h.pos.getRangeTo(node.pos) : 99;
        if (range > NODE_GUARD_RANGE) continue;
        if (h.hasActiveBodyparts) {
            if (h.hasActiveBodyparts(ATTACK) || h.hasActiveBodyparts(RANGED_ATTACK) || h.hasActiveBodyparts(WORK)) {
                return true;
            }
        } else {
            return true;
        }
    }
    return false;
}

function countNodeGuards() {
    let n = 0;
    if (typeof Game === 'undefined' || !Game.creeps) return 0;
    for (const name in Game.creeps) {
        const c = Game.creeps[name];
        if (c && c.memory && c.memory.operation === NODE_GUARD_OP) n++;
    }
    return n;
}

function cpuHot() {
    if (typeof Game === 'undefined' || !Game.cpu || typeof Game.cpu.getUsed !== 'function') return false;
    const used = Game.cpu.getUsed();
    const limit = Game.cpu.tickLimit || 500;
    const bucket = Game.cpu.bucket == null ? 10000 : Game.cpu.bucket;
    return used > limit * 0.7 || limit - used < 80 || bucket < 2000;
}

function exitsOf(roomName) {
    if (typeof global.roomExits === 'function') return global.roomExits(roomName);
    if (Game.map && typeof Game.map.describeExits === 'function') return Game.map.describeExits(roomName);
    return null;
}

function queueNodeGuard(origin, dest) {
    if (!origin || !dest) return false;
    try {
        require('spawnQueue').queueCreepIfNeeded({
            room: origin,
            role: 'defender',
            priority: (typeof PRIORITIES !== 'undefined' && PRIORITIES.borderPatrol) || 3.5,
            numberNeeded: 1,
            destination: dest,
            operation: NODE_GUARD_OP,
            misc: {},
        });
        return true;
    } catch (e) {
        return false;
    }
}

/**
 * One pass per tick. Only looks at orthogonal neighbours of owned terminal
 * rooms we already have vision of, and only queues a defender when a hostile
 * is on the node. Cap one live guard so this cannot flood the spawn queue.
 */
function guardKeyNodes() {
    const tick = nowTick();
    if (guardTick === tick) return 0;
    guardTick = tick;
    if (!apiPresent()) return 0;
    if (cpuHot()) return 0;
    if (countNodeGuards() >= NODE_GUARD_CAP) return 0;
    const names = ownedNames();
    let queued = 0;
    for (let i = 0; i < names.length; i++) {
        if (cpuHot()) break;
        const home = Game.rooms[names[i]];
        if (!home || !home.terminal || !home.controller || !home.controller.my) continue;
        if (home.memory && home.memory.dangerousAttack) continue;
        const exits = exitsOf(home.name);
        if (!exits) continue;
        for (const dir in exits) {
            const neighbor = Game.rooms[exits[dir]];
            if (!neighbor) continue;
            if (neighbor.controller && neighbor.controller.my) continue;
            const node = findNode(neighbor);
            if (!node || !hostilesOnNode(neighbor, node)) continue;
            if (queueNodeGuard(home, neighbor.name)) {
                queued++;
                return queued;
            }
        }
    }
    return queued;
}

function nodeRoomCandidates(targetRoom) {
    const out = [];
    const intelNames = typeof INTEL !== 'undefined' && INTEL ? Object.keys(INTEL) : [];
    const owned = ownedNames();
    for (let i = 0; i < intelNames.length; i++) {
        const name = intelNames[i];
        if (!name || name === targetRoom) continue;
        const intel = INTEL[name];
        const room = typeof Game !== 'undefined' && Game.rooms ? Game.rooms[name] : null;
        const node = room ? findNode(room) : null;
        const hasNode = node ? true : !!(intel && intel.terminalNode);
        if (!hasNode) continue;
        if (!roomsConnected(name, targetRoom)) continue;
        let fed = false;
        for (let j = 0; j < owned.length && !fed; j++) {
            fed = roomsConnected(owned[j], name);
        }
        if (!fed) continue;
        const guarded = node ? hostilesOnNode(room, node) : false;
        const towers = intel && intel.towers ? intel.towers : 0;
        out.push({name, guarded, towers});
    }
    // Unguarded first, then fewest towers (outside tower range preferred).
    out.sort((a, b) => (a.guarded - b.guarded) || (a.towers - b.towers));
    return out.map(o => o.name);
}

/**
 * Node rooms that relay traffic into targetRoom from one of our owned rooms.
 * Cached per tick because the candidate scan walks all of INTEL.
 */
function nodesFeeding(targetRoom) {
    if (!targetRoom) return [];
    const tick = nowTick();
    if (feedTick !== tick) {
        feedTick = tick;
        feedCache = Object.create(null);
    }
    if (feedCache[targetRoom]) return feedCache[targetRoom];
    const list = nodeRoomCandidates(targetRoom);
    feedCache[targetRoom] = list;
    return list;
}

function resetForTest() {
    connTick = -1;
    connCache = Object.create(null);
    for (const k in failUntil) delete failUntil[k];
    for (const k in failCount) delete failCount[k];
    for (const k in logTick) delete logTick[k];
    guardTick = -1;
    sendInstalled = false;
    dealInstalled = false;
}

module.exports = {
    BACKOFF_START,
    BACKOFF_CAP,
    NODE_GUARD_OP,
    apiPresent,
    roomsConnected,
    pairBackedOff,
    noteFail,
    noteOk,
    canSend,
    canDealFrom,
    pickBridge,
    resolveDest,
    wrapSend,
    wrapDeal,
    install,
    guardKeyNodes,
    nodesFeeding,
    resetForTest,
};
