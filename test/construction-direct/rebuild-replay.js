'use strict';
/**
 * Replay a live-room fixture through a staged rebuild on the official engine.
 * Sites complete instantly (construction-direct rules), so this proves the
 * ordering and safety gates, not build time.
 *
 *   node --no-node-snapshot rebuild-replay.js --bot <repo> --room E43S9 \
 *        [--rcl 8] [--ticks 600] [--opts '{"minExt":40}'] [--json out.json]
 *        [--render out.txt] [--seed-specials]
 *
 * Specials are seeded by default (pass --no-seed-specials to skip). The run
 * also fails when rebuildOnPlan has no verdict (null) for a seeded special.
 * --seed-specials converts old-layout extension tiles into a factory, a power
 * spawn and labs (off plan, at the cap). The run then fails when the rebuild
 * never clears while they stand (stuck) or when a special type is destroyed
 * and never rebuilt (lost), in addition to the cleared-while-off-plan check.
 *
 * --opts '{"mode":"dynamic"}' replays a dynamic-layout rebuild (new hub).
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

/**
 * Labs/factory/powerSpawn that are not known to be on the rebuild plan.
 * A rebuild must stay active while this is non-empty (unified rule for
 * fastfill and dynamic) and may clear only once every such structure is
 * on plan. `onPlan` is rebuildOnPlan's verdict: false = off plan,
 * null = plan unknown (also blocks completion).
 */
function offPlanSpecials(room, doc) {
    const out = [];
    if (!room || typeof room.find !== 'function' || !doc || typeof doc.rebuildOnPlan !== 'function') return out;
    const structs = room.find(FIND_STRUCTURES) || [];
    for (const s of structs) {
        if (!s || !s.pos) continue;
        if (s.structureType !== 'lab' && s.structureType !== 'factory' && s.structureType !== 'powerSpawn') continue;
        const onPlan = doc.rebuildOnPlan(room, s.structureType, s.pos);
        if (onPlan !== true) out.push({type: s.structureType, x: s.pos.x, y: s.pos.y, onPlan});
    }
    return out;
}

function structType(s) {
    return s.structureType !== undefined ? s.structureType : s.type;
}

function setStructType(s, type) {
    if (s.structureType !== undefined) s.structureType = type;
    else s.type = type;
}

const SPECIAL_TYPES = ['lab', 'factory', 'powerSpawn'];

/**
 * Turn the last extension entries of the fixture into a factory, a power
 * spawn and three labs (types the fixture does not already have). Those tiles
 * belong to the old layout, so they are off plan and sit at the cap: the
 * stamp plan has nothing to place and only the rebuild retirement can free
 * them. Returns the list of seeded types.
 */
function seedOffPlanSpecials(fx) {
    const list = fx.structures || [];
    const want = [['factory', 1], ['powerSpawn', 1], ['lab', 3]];
    const exts = list.filter((s) => structType(s) === 'extension');
    let next = exts.length - 1;
    const seeded = [];
    for (const [type, n] of want) {
        if (list.some((s) => structType(s) === type)) continue;
        for (let i = 0; i < n && next >= 0; i++, next--) {
            setStructType(exts[next], type);
            seeded.push(type);
        }
    }
    return seeded;
}

function specialAllowed(type, level) {
    if (typeof CONTROLLER_STRUCTURES === 'undefined' || !CONTROLLER_STRUCTURES[type]) return true;
    return (CONTROLLER_STRUCTURES[type][level] || 0) > 0;
}

function run(botDir, roomName, rcl, ticks, opts, seed) {
    const fx = JSON.parse(fs.readFileSync(path.resolve(process.env.RB_FIXTURE_DIR || path.resolve(__dirname, '../fixtures/live-rooms'), roomName + '.json'), 'utf8'));
    const seeded = seed ? seedOffPlanSpecials(fx) : [];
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
    const {planner, botRequire} = loadPlanner(botDir);
    const doc = botRequire('planDoc');
    Memory.constructionCheck = true;
    Memory.planner = true;
    Memory.constructionCpuLimit = 300;
    const errors = [];
    const log = [];
    let started = false;
    let spawnsAtStart = 0;
    let spawnGap = 0;
    let result = null;
    let spawnUp = 0;
    let towersMin = Infinity;
    let rampartsMin = Infinity;
    let planSummary = null;
    let planRender = null;
    const towers0 = count(world, 'tower');
    const specialTypes0 = {};
    for (const t of SPECIAL_TYPES) specialTypes0[t] = count(world, t);
    const ramparts0 = count(world, 'rampart');
    const xyOf = (o) => (o.pos ? o.pos.x + ',' + o.pos.y : o.x + ',' + o.y);
    const oldSeal = world.snapshotObjects().filter((o) => o.structureType === 'rampart'
        || o.structureType === 'constructedWall').map(xyOf);
    let sealPlanned = null;
    let sealBuiltTick = null;
    let oldSealGoneTick = null;
    let structsAtPlan = null;
    let planVerdicts = null;
    let labsMin = Infinity;
    let labs0 = count(world, 'lab');
    let labDropsBeforeSeal = 0;
    let labsPrev = labs0;
    let specialViolations = 0;
    let rebuildClearedTick = null;
    let offPlanAtClear = null;
    let ran = 0;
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
        ran++;
        const nSpawn = count(world, 'spawn');
        if (started && spawnsAtStart && nSpawn === 0) spawnGap++;
        if (nSpawn > 0) spawnUp++;
        towersMin = Math.min(towersMin, count(world, 'tower'));
        {
            const nl = count(world, 'lab');
            labsMin = Math.min(labsMin, nl);
            if (nl < labsPrev && sealBuiltTick === null) labDropsBeforeSeal++;
            labsPrev = nl;
        }
        if (started) {
            const rNow = Game.rooms[world.roomName];
            const stNow = planner.rebuildStatus(rNow);
            const offNow = offPlanSpecials(rNow, doc);
            if (stNow && !stNow.active && rebuildClearedTick === null) {
                rebuildClearedTick = i;
                offPlanAtClear = offNow;
            }
            // Unified completion: cleared while an off-plan (or unknown)
            // lab/factory/powerSpawn stands is the fastfill exemption bug.
            if (stNow && !stNow.active && offNow.length) specialViolations++;
        }
        rampartsMin = Math.min(rampartsMin, count(world, 'rampart'));
        if (!planSummary && started) {
            const r = Game.rooms[world.roomName];
            const ext = doc.getLayerPacked(r, 'extensions');
            if (ext && ext.length && doc.getTowerHubs(r).length) {
                planSummary = summarizePlan(r, doc, i);
                planRender = render(r, doc, world);
                structsAtPlan = r.find(FIND_STRUCTURES).map((o) => ({type: o.structureType, x: o.pos.x, y: o.pos.y,
                    off: KEY_TYPES.indexOf(o.structureType) !== -1 && doc.rebuildOnPlan(r, o.structureType, o.pos) === false}));
                // Every lab/factory/powerSpawn needs a real verdict: null would hold
                // the gates as 'plan-unknown' and the rebuild could never clear.
                planVerdicts = r.find(FIND_STRUCTURES)
                    .filter((o) => SPECIAL_TYPES.indexOf(o.structureType) !== -1)
                    .map((o) => ({type: o.structureType, x: o.pos.x, y: o.pos.y,
                        onPlan: doc.rebuildOnPlan(r, o.structureType, o.pos)}));
            }
        }
        if (started && planSummary) {
            const r = Game.rooms[world.roomName];
            try {
                const rs = botRequire('planGeomRamparts').rebuildSealState(r);
                if (rs && rs.spots) sealPlanned = Array.from(rs.set);
                if (rs && rs.complete && sealBuiltTick === null) sealBuiltTick = i;
            } catch (e) { /* older bots */ }
            if (oldSealGoneTick === null && sealPlanned) {
                const now = new Set(r.find(FIND_STRUCTURES).filter((o) => o.structureType === 'rampart'
                    || o.structureType === 'constructedWall').map(xyOf));
                const seal = new Set(sealPlanned);
                const stray = oldSeal.filter((k) => !seal.has(k));
                if (stray.length && stray.every((k) => !now.has(k))) oldSealGoneTick = i;
            }
        }
        if (i % 50 === 0 || i === ticks - 1) {
            const st = planner.rebuildStatus(Game.rooms[world.roomName]);
            log.push({tick: i, spawn: count(world, 'spawn'), storage: count(world, 'storage'),
                tower: count(world, 'tower'), extension: count(world, 'extension'),
                rampart: count(world, 'rampart'), extPlan: (doc.getLayerPacked(Game.rooms[world.roomName], 'extensions') || []).length,
                lab: count(world, 'lab'), offPlan: st && st.offPlan, blocked: st && st.blocked,
                active: st && st.active});
        }
    }
    const endRoom = Game.rooms[world.roomName];
    // A rebuild that started with off-plan labs/factory/powerSpawn must clear
    // (stuck = deadlock), and every special type the room had must be rebuilt
    // on plan afterwards (lost = destroyed and never replaced).
    const offAtPlan = (structsAtPlan || []).filter((o) => SPECIAL_TYPES.indexOf(o.type) !== -1 && o.off);
    const specialsStuck = started && offAtPlan.length > 0 && rebuildClearedTick === null;
    const specialTypesEnd = {};
    const specialsLost = [];
    for (const t of SPECIAL_TYPES) {
        specialTypesEnd[t] = count(world, t);
        if (started && specialTypes0[t] > 0 && specialTypesEnd[t] === 0 && specialAllowed(t, level)) specialsLost.push(t);
    }
    return {room: roomName, rcl: level, opts: opts || {}, result, spawnsAtStart, spawnGapTicks: spawnGap,
        spawnUptime: ran ? +(spawnUp / ran).toFixed(4) : 0,
        defenses: {towers0, towersMin: towersMin === Infinity ? null : towersMin, towersEnd: count(world, 'tower'),
            ramparts0, rampartsMin: rampartsMin === Infinity ? null : rampartsMin, rampartsEnd: count(world, 'rampart')},
        planSummary, finalSummary: started ? summarizePlan(endRoom, doc, ran) : null,
        labs: {labs0, labsMin: labsMin === Infinity ? null : labsMin, labsEnd: count(world, 'lab'), dropsBeforeSeal: labDropsBeforeSeal},
        specials: {violations: specialViolations, clearedTick: rebuildClearedTick, offPlanAtClear,
            offPlanEnd: started ? offPlanSpecials(endRoom, doc) : null,
            seeded, stuck: specialsStuck, lost: specialsLost,
            planVerdicts, nullVerdicts: (planVerdicts || []).filter((v) => v.onPlan === null),
            types0: specialTypes0, typesEnd: specialTypesEnd},
        oldSeal, sealPlanned, sealBuiltTick, oldSealGoneTick, structsAtPlan,
        finalStructs: endRoom.find(FIND_STRUCTURES).map((o) => ({type: o.structureType, x: o.pos.x, y: o.pos.y})),
        crosses: countCrosses(endRoom.find(FIND_STRUCTURES).filter((o) => o.structureType === 'extension')),
        planRender, finalRender: started ? render(endRoom, doc, world) : null,
        log, errors: errors.slice(0, 5).concat(world.errors.slice(0, 5))};
}

/** Disjoint plus shapes (centre + four arms) among built extensions. */
function countCrosses(exts) {
    const set = new Set(exts.map((o) => o.pos.x + ',' + o.pos.y));
    const used = new Set();
    const order = exts.map((o) => o.pos).sort((a, b) => a.y - b.y || a.x - b.x);
    let n = 0;
    for (const p of order) {
        const arm = [[0, 0], [1, 0], [-1, 0], [0, 1], [0, -1]].map(([dx, dy]) => (p.x + dx) + ',' + (p.y + dy));
        if (arm.every((k) => set.has(k) && !used.has(k))) {
            arm.forEach((k) => used.add(k));
            n++;
        }
    }
    return {crosses: n, inCross: used.size, extensions: set.size};
}

const KEY_TYPES = ['spawn', 'storage', 'terminal', 'tower', 'extension', 'lab', 'factory', 'powerSpawn',
    'nuker', 'observer', 'link'];

function summarizePlan(room, doc, tick) {
    const plan = doc.getPlan(room) || {};
    const layers = {};
    for (const k of Object.keys(plan.layers || {})) {
        const p = doc.getLayerPacked(room, k);
        layers[k] = p ? p.length : 0;
    }
    const offPlan = {};
    const onPlan = {};
    for (const s of room.find(FIND_STRUCTURES)) {
        if (KEY_TYPES.indexOf(s.structureType) === -1) continue;
        const v = doc.rebuildOnPlan(room, s.structureType, s.pos);
        const bucket = v === false ? offPlan : (v === true ? onPlan : null);
        if (!bucket) continue;
        (bucket[s.structureType] = bucket[s.structureType] || []).push(s.pos.x + ',' + s.pos.y);
    }
    return {tick, hub: doc.getHub(room), mode: doc.getPlanMode(room), layers,
        towers: doc.getTowerHubs(room), lab: plan.anchors && plan.anchors.lab,
        extPlanned: layers.extensions || 0, offPlan, onPlanCount: Object.fromEntries(Object.entries(onPlan).map(([k, v]) => [k, v.length])),
        status: doc.rebuildStatus(room)};
}

const GLYPH = {spawn: 'S', storage: 'O', terminal: 'T', tower: 'W', extension: 'e', lab: 'L', factory: 'F',
    powerSpawn: 'P', nuker: 'N', observer: 'V', link: 'k', road: '.', rampart: 'r', container: 'c', extractor: 'x'};

/** Built structures (upper case = off plan) plus planned-but-missing extensions (+), towers (w), hub (H). */
function render(room, doc, world) {
    const terrain = Game.map.getRoomTerrain(room.name);
    const grid = [];
    for (let y = 0; y < 50; y++) {
        const row = [];
        for (let x = 0; x < 50; x++) row.push(terrain.get(x, y) & 1 ? '#' : ' ');
        grid.push(row);
    }
    const ext = doc.getLayerPacked(room, 'extensions') || [];
    for (const n of ext) grid[Math.floor(n / 50)][n % 50] = '+';
    for (const t of doc.getTowerHubs(room)) grid[t.y][t.x] = 'w';
    const prio = (t) => (t === 'road' ? 0 : t === 'rampart' ? 1 : 2);
    const objs = room.find(FIND_STRUCTURES).filter((s) => GLYPH[s.structureType])
        .sort((a, b) => prio(a.structureType) - prio(b.structureType));
    for (const s of objs) {
        let g = GLYPH[s.structureType];
        if (KEY_TYPES.indexOf(s.structureType) !== -1 && doc.rebuildOnPlan(room, s.structureType, s.pos) === false) {
            g = g === 'e' ? 'X' : '!';
        }
        grid[s.pos.y][s.pos.x] = g;
    }
    const hub = doc.getHub(room);
    if (hub) grid[hub.y][hub.x] = 'H';
    return grid.map((r, y) => String(y).padStart(2, '0') + ' ' + r.join('')).join('\n');
}

if (require.main === module) {
    const bot = path.resolve(arg('bot', path.resolve(__dirname, '../..')));
    const res = run(bot, arg('room', 'E43S9'), Number(arg('rcl', 0)) || 0, Number(arg('ticks', 600)),
        JSON.parse(arg('opts', '{}')), process.argv.indexOf('--no-seed-specials') < 0);
    console.log(JSON.stringify(res, null, 1));
    const rnd = arg('render', null);
    if (rnd) {
        fs.writeFileSync(rnd, ['LEGEND S spawn O storage T terminal W tower e ext L lab F factory P powerSpawn k link'
            + ' . road r rampart c container | X off-plan ext, ! off-plan other | + planned ext, w planned tower, H hub',
        '', 'PLAN @ tick ' + (res.planSummary ? res.planSummary.tick : '?'), res.planRender || '(none)', '',
        'FINAL', res.finalRender || '(none)'].join('\n'));
    }
    const out = arg('json', null);
    if (out) fs.writeFileSync(out, JSON.stringify(res, null, 1));
    const sp = res.specials || {};
    process.exit(res.errors.length || res.spawnGapTicks || sp.violations || sp.stuck
        || (sp.lost && sp.lost.length) || (sp.nullVerdicts && sp.nullVerdicts.length) ? 1 : 0);
}

module.exports = {run, offPlanSpecials};
