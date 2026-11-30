'use strict';
/**
 * Replay a live room (terrain, built structures, room memory, persisted plan
 * doc, built-structure snapshots) through the planner and report the owned
 * road net it leaves behind. Fixtures: test/fixtures/live-rooms/<ROOM>.json,
 * captured read-only from shardX (room-objects, Memory.rooms, segments 40-46).
 *
 *   node live-room-replay.js --bot <repo> --room E43S22 [--ticks 400] [--json out.json]
 *
 * Reports: road count, 8-way components, roads that do not reach the hub,
 * extensions with no cardinal road that reaches the hub, and for a room whose
 * fixture snapshot holds pre-claim roads, how many of those are still standing.
 * Ticks run at the room's live RCL and live Game.time, so tick-gated code
 * paths behave as on the shard.
 */
const fs = require('fs');
const path = require('path');
const {load} = require('./officialEngine');
const {createWorld} = require('./gameRuntime');
const {loadPlanner} = require('./loadPlanner');

function arg(name, dflt) {
    const i = process.argv.indexOf('--' + name);
    return i >= 0 ? process.argv[i + 1] : dflt;
}

function fixture(room) {
    const file = path.resolve(__dirname, '../fixtures/live-rooms', room + '.json');
    return JSON.parse(fs.readFileSync(file, 'utf8'));
}

function roadStats(objects, hub, inherited) {
    const roads = new Set();
    const blocked = new Set();
    const exts = [];
    for (const o of objects) {
        if (o.type === 'road') roads.add(o.x + ',' + o.y);
        else if (o.type === 'extension') exts.push(o);
        if (o.type !== 'road' && o.type !== 'rampart' && o.type !== 'container'
            && o.type !== 'source' && o.type !== 'mineral' && o.type !== 'controller') {
            blocked.add(o.x + ',' + o.y);
        }
    }
    const comp = new Map();
    let n = 0;
    const sizes = [];
    for (const k of roads) {
        if (comp.has(k)) continue;
        n++;
        let size = 0;
        const stack = [k];
        comp.set(k, n);
        while (stack.length) {
            const c = stack.pop();
            size++;
            const [x, y] = c.split(',').map(Number);
            for (let dx = -1; dx <= 1; dx++) {
                for (let dy = -1; dy <= 1; dy++) {
                    const nk = (x + dx) + ',' + (y + dy);
                    if (roads.has(nk) && !comp.has(nk)) {
                        comp.set(nk, n);
                        stack.push(nk);
                    }
                }
            }
        }
        sizes.push(size);
    }
    // Core = hub ring (range 2): a dynamic core puts its roads on ring 2.
    const hubComps = new Set();
    if (hub) {
        for (let dx = -2; dx <= 2; dx++) {
            for (let dy = -2; dy <= 2; dy++) {
                const c = comp.get((hub.x + dx) + ',' + (hub.y + dy));
                if (c) hubComps.add(c);
            }
        }
    }
    let unlinked = 0;
    for (const [, c] of comp) if (!hubComps.has(c)) unlinked++;
    let extNoLinkedRoad = 0;
    for (const e of exts) {
        const card = [[0, 1], [0, -1], [1, 0], [-1, 0]];
        let ok = false;
        for (const [dx, dy] of card) {
            const c = comp.get((e.x + dx) + ',' + (e.y + dy));
            if (c && hubComps.has(c)) ok = true;
        }
        if (!ok) extNoLinkedRoad++;
    }
    let inheritedLeft = null;
    if (inherited) {
        inheritedLeft = 0;
        for (const k of inherited) if (roads.has(k)) inheritedLeft++;
    }
    sizes.sort((a, b) => b - a);
    return {roads: roads.size, components: sizes.length, sizes: sizes.slice(0, 12), unlinked,
        extensions: exts.length, extNoLinkedRoad, inheritedLeft};
}

function run(botDir, room, ticks) {
    const fx = fixture(room);
    const engine = load();
    const layout = {
        id: fx.id, room: fx.room, terrain: fx.terrain,
        controller: fx.controller, sources: fx.sources, mineral: fx.mineral,
        seedStructures: fx.structures,
    };
    const world = createWorld(layout, engine, {rcl: fx.controllerLevel});
    world.installGlobals();
    world.setRcl(fx.controllerLevel);
    world.jumpTime(fx.capturedTick);
    const mem = Memory.rooms[world.roomName] || (Memory.rooms[world.roomName] = {});
    const live = JSON.parse(JSON.stringify(fx.memory));
    Object.assign(mem, live);
    mem.plan = JSON.parse(JSON.stringify(fx.plan));
    for (const f of ['liveStructSnapshot', 'liveExtSnapshot', 'liveRoadSnapshot']) {
        if (fx.snapshots && fx.snapshots[f]) mem[f] = fx.snapshots[f].slice();
    }
    const {planner} = loadPlanner(botDir);
    Memory.constructionCheck = true;
    Memory.planner = true;
    Memory.constructionCpuLimit = 300;
    const hub = (fx.plan && fx.plan.anchors && fx.plan.anchors.hub) || fx.memory.bunkerHub || null;
    const before = roadStats(world.snapshotObjects(), hub, fx.inheritedRoads);
    const errors = [];
    for (let i = 0; i < ticks; i++) {
        world.beginTick();
        try {
            planner.buildRoom();
        } catch (e) {
            errors.push(String((e && e.stack) || e).split('\n').slice(0, 3).join(' | '));
        }
        world.completeSites();
    }
    const after = roadStats(world.snapshotObjects(), hub, fx.inheritedRoads);
    return {room, ticks, hub, before, after, errors: errors.slice(0, 5).concat(world.errors.slice(0, 5))};
}

if (require.main === module) {
    const bot = path.resolve(arg('bot', path.resolve(__dirname, '../..')));
    const room = arg('room', 'E43S22');
    const ticks = Number(arg('ticks', 400));
    const res = run(bot, room, ticks);
    console.log(JSON.stringify(res));
    const out = arg('json', null);
    if (out) fs.writeFileSync(out, JSON.stringify(res, null, 1));
}

module.exports = {run, roadStats};
