/*
 * Shared Screeps global constants preload for Node test harnesses.
 *
 * Runners preload this (node -r ./test/screeps-globals.js, or NODE_OPTIONS=
 * --require ./test/screeps-globals.js) so every harness sees the full official
 * Screeps constants list, the same way live bot code does. Before this, each
 * harness hand-stubbed its own partial list, and valid Screeps code such as
 * hasActiveBodyparts(MOVE) failed with "ReferenceError: MOVE is not defined"
 * (bf-bug-20261227-181449850-10-fix1, path-incomplete-recovery-harness.js:455).
 *
 * Source of truth: test/screeps-constants.js, a verbatim copy of
 * @screeps/common/lib/constants (v2.17.1, ISC license).
 *
 * Rules:
 * - A constant is installed only when the target does not already have it
 *   (target[k] === undefined), with a normal writable assignment, so a harness
 *   that sets its own value keeps it and nothing becomes non-configurable.
 * - Harnesses that evaluate bot source inside a vm context (vm.createContext /
 *   vm.runInNewContext) get their own global object, which does not inherit
 *   from globalThis. Those context objects are filled the same way, only for
 *   constants they do not define themselves. The idleFor sandbox in
 *   path-incomplete-recovery-harness.js is exactly this case.
 */
'use strict';

const constants = require('./screeps-constants');
const vm = require('vm');

const KEYS = Object.keys(constants);

function fillMissing(target) {
    if (target === null || (typeof target !== 'object' && typeof target !== 'function')) return 0;
    let added = 0;
    for (let i = 0; i < KEYS.length; i++) {
        const k = KEYS[i];
        let missing;
        try {
            missing = target[k] === undefined;
        } catch (e) {
            missing = false;
        }
        if (!missing) continue;
        try {
            target[k] = constants[k];
            added++;
        } catch (e) {
            // Read-only or frozen target: leave it as the harness made it.
        }
    }
    return added;
}

fillMissing(globalThis);

if (!vm.__screepsGlobalsContextsPatched) {
    vm.__screepsGlobalsContextsPatched = true;

    const origCreateContext = vm.createContext;
    vm.createContext = function createContext(contextObject) {
        if (arguments.length === 0 || contextObject === null || contextObject === undefined) {
            const fresh = {};
            fillMissing(fresh);
            const rest = Array.prototype.slice.call(arguments, 1);
            return origCreateContext.apply(this, [fresh].concat(rest));
        }
        fillMissing(contextObject);
        return origCreateContext.apply(this, arguments);
    };

    const origRunInNewContext = vm.runInNewContext;
    vm.runInNewContext = function runInNewContext(code, contextObject) {
        let ctx = contextObject;
        if (ctx === null || ctx === undefined) ctx = {};
        fillMissing(ctx);
        const rest = Array.prototype.slice.call(arguments, 2);
        return origRunInNewContext.apply(this, [code, ctx].concat(rest));
    };

    if (vm.Script && vm.Script.prototype && typeof vm.Script.prototype.runInNewContext === 'function') {
        const origScriptRun = vm.Script.prototype.runInNewContext;
        vm.Script.prototype.runInNewContext = function runInNewContext(contextObject) {
            let ctx = contextObject;
            if (ctx === null || ctx === undefined) ctx = {};
            fillMissing(ctx);
            const rest = Array.prototype.slice.call(arguments, 1);
            return origScriptRun.apply(this, [ctx].concat(rest));
        };
    }
}

// Core Screeps prototype the constants list does not include. Harnesses that
// load bot code constructing positions (for example role.drone.js:
// "new RoomPosition(...)") failed with "ReferenceError: RoomPosition is not
// defined" (bf-bug-20261217-152039978-68-fix1, rebuild-escort-fresh-harness.js)
// unless they hand-stubbed it. Installed only when missing, so a harness with
// its own RoomPosition keeps it. Methods match the Screeps API for same-room
// positions; a target in another room is Infinity away.
let sharedRoomPosition = null;
if (typeof globalThis.RoomPosition === 'undefined') {
    const DIRS = [
        [0, -1], [1, -1], [1, 0], [1, 1], [0, 1], [-1, 1], [-1, 0], [-1, -1],
    ];
    const unwrap = (t) => (t && t.pos ? t.pos : t);
    class RoomPosition {
        constructor(x, y, roomName) {
            this.x = x;
            this.y = y;
            this.roomName = roomName;
        }
        getRangeTo(x, y) {
            let tx, ty, troom;
            if (typeof x === 'object') {
                const p = unwrap(x);
                if (!p) return Infinity;
                tx = p.x; ty = p.y; troom = p.roomName;
            } else {
                tx = x; ty = y; troom = this.roomName;
            }
            if (troom !== undefined && troom !== this.roomName) return Infinity;
            return Math.max(Math.abs(this.x - tx), Math.abs(this.y - ty));
        }
        inRangeTo(x, y, range) {
            if (typeof x === 'object') return this.getRangeTo(x) <= y;
            return this.getRangeTo(x, y) <= range;
        }
        isNearTo(x, y) {
            return this.getRangeTo(x, y) <= 1;
        }
        isEqualTo(x, y) {
            if (typeof x === 'object') {
                const p = unwrap(x);
                return !!p && p.x === this.x && p.y === this.y && p.roomName === this.roomName;
            }
            return x === this.x && y === this.y;
        }
        getDirectionTo(x, y) {
            let tx, ty;
            if (typeof x === 'object') {
                const p = unwrap(x);
                tx = p.x; ty = p.y;
            } else {
                tx = x; ty = y;
            }
            const dx = Math.sign(tx - this.x);
            const dy = Math.sign(ty - this.y);
            const i = DIRS.findIndex((d) => d[0] === dx && d[1] === dy);
            return i < 0 ? 0 : i + 1;
        }
        lookFor(type) {
            const room = (typeof Game !== 'undefined' && Game.rooms && Game.rooms[this.roomName]) || null;
            if (!room) return [];
            const at = (list) => (list || []).filter((o) => o && o.pos && o.pos.x === this.x && o.pos.y === this.y);
            if (type === constants.LOOK_STRUCTURES) {
                const structs = at(room.structures);
                if (structs.length) return structs;
                const extra = [];
                const lists = [room.extensions, room.spawns, room.towers, room.labs,
                    room.storage ? [room.storage] : null, room.terminal ? [room.terminal] : null, room.containers];
                for (const list of lists) extra.push.apply(extra, at(list));
                return extra;
            }
            if (type === constants.LOOK_CONSTRUCTION_SITES) return at(room.constructionSites);
            if (type === constants.LOOK_CREEPS) return at(room.creeps);
            if (type === constants.LOOK_TERRAIN) {
                if (typeof Game === 'undefined' || !Game.map || !Game.map.getRoomTerrain) return [];
                return [Game.map.getRoomTerrain(this.roomName).get(this.x, this.y)];
            }
            if (type === constants.LOOK_SOURCES) return at(room.sources);
            if (type === constants.LOOK_MINERALS) return at(room.minerals);
            return [];
        }
        findClosestByRange(targets) {
            const list = typeof targets === 'number'
                ? (Game.rooms[this.roomName] ? Game.rooms[this.roomName].find(targets) : [])
                : targets;
            if (!Array.isArray(list) || !list.length) return null;
            let best = null, bestD = Infinity;
            for (let i = 0; i < list.length; i++) {
                const d = this.getRangeTo(list[i]);
                if (d < bestD) { bestD = d; best = list[i]; }
            }
            return best;
        }
        terrainMask(mask) {
            return (Game.map.getRoomTerrain(this.roomName).get(this.x, this.y) & mask) !== 0;
        }
        checkForWall() {
            return this.terrainMask(constants.TERRAIN_MASK_WALL);
        }
        checkForSwamp() {
            return !this.checkForWall() && this.terrainMask(constants.TERRAIN_MASK_SWAMP);
        }
        checkForPlain() {
            return !this.checkForWall() && !this.checkForSwamp();
        }
        checkForConstructionSites() {
            const sites = this.lookFor(constants.LOOK_CONSTRUCTION_SITES);
            return sites && sites.length ? sites[0] : null;
        }
        checkForAllStructure() {
            const structs = this.lookFor(constants.LOOK_STRUCTURES);
            return structs && structs.length ? structs[0] : null;
        }
        checkForContainer() {
            const structs = this.lookFor(constants.LOOK_STRUCTURES);
            return structs.some((s) => s.structureType === constants.STRUCTURE_CONTAINER);
        }
        checkForCreep() {
            const creeps = this.lookFor(constants.LOOK_CREEPS);
            return creeps && creeps.length ? creeps[0] : null;
        }
        checkForImpassible(ignoreCreep, ignoreConstructionSites) {
            if (this.checkForWall()) return true;
            const obstacles = constants.OBSTACLE_OBJECT_TYPES || [];
            const structs = this.lookFor(constants.LOOK_STRUCTURES) || [];
            for (let i = 0; i < structs.length; i++) {
                const t = structs[i].structureType || structs[i].type;
                if (t === 'creep' || t === 'powerCreep') {
                    if (!ignoreCreep) return true;
                    continue;
                }
                if (t === constants.STRUCTURE_ROAD || t === constants.STRUCTURE_RAMPART) continue;
                if (obstacles.indexOf(t) !== -1) return true;
                return true;
            }
            if (!ignoreConstructionSites) {
                const sites = this.lookFor(constants.LOOK_CONSTRUCTION_SITES) || [];
                for (let i = 0; i < sites.length; i++) {
                    if (obstacles.indexOf(sites[i].structureType) !== -1) return true;
                }
            }
            return false;
        }
        findInRange(targets, range) {
            const list = typeof targets === 'number'
                ? (Game.rooms[this.roomName] ? Game.rooms[this.roomName].find(targets) : [])
                : targets;
            if (!Array.isArray(list)) return [];
            return list.filter((t) => this.getRangeTo(t) <= range);
        }
        findClosestByPath(targets) {
            return this.findClosestByRange(targets);
        }
        createConstructionSite(structureType) {
            const room = (typeof Game !== 'undefined' && Game.rooms && Game.rooms[this.roomName]) || null;
            if (!room || !Array.isArray(room.constructionSites)) return constants.ERR_INVALID_TARGET;
            if (this.checkForWall()) return constants.ERR_INVALID_TARGET;
            const existing = this.lookFor(constants.LOOK_CONSTRUCTION_SITES);
            if (existing && existing.length) return constants.ERR_INVALID_TARGET;
            room.constructionSites.push({
                structureType: structureType,
                pos: {x: this.x, y: this.y, roomName: this.roomName},
                progress: 0,
                progressTotal: 1,
                my: true,
            });
            return constants.OK;
        }
        toString() {
            return '[' + this.roomName + ' pos ' + this.x + ',' + this.y + ']';
        }
    }
    globalThis.RoomPosition = RoomPosition;
    sharedRoomPosition = RoomPosition;
}
module.exports = {
    constants: constants,
    fillMissing: fillMissing,
    RoomPosition: sharedRoomPosition,
};
