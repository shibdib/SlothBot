'use strict';
/**
 * Replay a live-room fixture through a staged rebuild on the official engine.
 * Sites complete instantly (construction-direct rules), so this proves the
 * ordering and safety gates, not build time.
 *
 *   node --no-node-snapshot rebuild-replay.js --bot <repo> --room E43S9 \
 *        [--rcl 8] [--ticks 600] [--opts '{"minExt":40}'] [--json out.json]
 *
 * Reports every 50 ticks: built spawn/storage/tower/extension counts, how many
 * are off plan, and rebuildStatus blockers. Fails the run when the room ever
 * has no built spawn after a rebuild started with one.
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

function count(world, type) {
    return world.snapshotObjects().filter((o) => o.structureType === type).length;
}

function run(botDir, roomName, rcl, ticks, opts) {
    const fx = JSON.parse(fs.readFileSync(path.resolve(__dirname, '../fixtures/live-rooms', roomName + '.json'), 'utf8'));
    const engine = load();
    const layout = {
        id: fx.id, room: fx.room, terrain: fx.terrain, controller: fx.controller, sources: fx.sources,
        mineral: fx.mineral, seedStructures: fx.structures,
    };
    const level = rcl || fx.controllerLevel;
    const world = createWorld(layout, engine, {rcl: level});
    world.installGlobals();
    world.setRcl(level);
    world.jumpTime(fx.capturedTick);
    const mem = Memory.rooms[world.roomName] || (Memory.rooms[world.roomName] = {});
    Object.assign(mem, JSON.parse(JSON.stringify(fx.memory)));
    if (fx.plan) mem.plan = JSON.parse(JSON.stringify(fx.plan));
    for (const f of ['liveStructSnapshot', 'liveExtSnapshot', 'liveRoadSnapshot']) {
        if (fx.snapshots && fx.snapshots[f]) mem[f] = fx.snapshots[f].slice();
    }
    const {planner} = loadPlanner(botDir);
    Memory.constructionCheck = true;
    Memory.planner = true;
    Memory.constructionCpuLimit = 300;
    const errors = [];
    const log = [];
    let started = false;
    let spawnsAtStart = 0;
    let spawnGap = 0;
    let result = null;
    for (let i = 0; i < ticks; i++) {
        world.beginTick();
        const room = Game.rooms[world.roomName];
        if (i === 0) {
            spawnsAtStart = count(world, 'spawn');
            try {
                result = planner.rebuildRoom(room, Object.assign({mode: 'fastfill'}, opts || {}));
            } catch (e) {
                errors.push('rebuildRoom threw ' + String((e && e.stack) || e).split('\n').slice(0, 3).join(' | '));
            }
            started = !!(result && result.ok);
            if (!started) break;
        }
        try {
            planner.buildRoom();
        } catch (e) {
            errors.push(String((e && e.stack) || e).split('\n').slice(0, 3).join(' | '));
        }
        world.completeSites();
        if (started && spawnsAtStart && count(world, 'spawn') === 0) spawnGap++;
        if (i % 50 === 0 || i === ticks - 1) {
            const st = planner.rebuildStatus(Game.rooms[world.roomName]);
            log.push({tick: i, spawn: count(world, 'spawn'), storage: count(world, 'storage'),
                tower: count(world, 'tower'), extension: count(world, 'extension'),
                rampart: count(world, 'rampart'), offPlan: st && st.offPlan, blocked: st && st.blocked,
                active: st && st.active});
        }
    }
    return {room: roomName, rcl: level, opts: opts || {}, result, spawnsAtStart, spawnGapTicks: spawnGap,
        log, errors: errors.slice(0, 5).concat(world.errors.slice(0, 5))};
}

if (require.main === module) {
    const bot = path.resolve(arg('bot', path.resolve(__dirname, '../..')));
    const res = run(bot, arg('room', 'E43S9'), Number(arg('rcl', 0)) || 0, Number(arg('ticks', 600)),
        JSON.parse(arg('opts', '{}')));
    console.log(JSON.stringify(res, null, 1));
    const out = arg('json', null);
    if (out) fs.writeFileSync(out, JSON.stringify(res, null, 1));
    process.exit(res.errors.length || res.spawnGapTicks ? 1 : 0);
}

module.exports = {run};
