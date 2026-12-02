
'use strict';
/**
 * Direct-planner: set controller.level to 8 (same as official plannerHarness),
 * call buildRoom(), instantly complete legal construction sites. No dojo server, no engine ticks.
 * Determinism = two independent runs. Nuke/replan uses official NUKE_DAMAGE.
 * CPU (cpuMs) is process.cpuUsage around each planner.buildRoom() call, summed.
 * maxTickCpu is the heaviest single invocation. Game.cpu.getUsed uses the same
 * clock, reset at planner entry. beginTick reindex, completeSites, fingerprints,
 * checks, and JSON writes are not included. loopCpuMs is the old whole-loop figure.
 */
const {load} = require('./officialEngine');
const {createWorld} = require('./gameRuntime');
const {loadPlanner} = require('./loadPlanner');

function fingerprint(objects) {
    return (objects || [])
        .filter((o) => o && o.x != null && o.type && o.type !== 'constructionSite' && o.type !== 'source' && o.type !== 'mineral' && o.type !== 'controller')
        .map((o) => `${o.type}@${o.x},${o.y}`)
        .sort()
        .join('|');
}

function hubOf(memory, roomName) {
    const plan = memory && memory.rooms && memory.rooms[roomName] && memory.rooms[roomName].plan;
    const h = plan && plan.anchors && plan.anchors.hub;
    if (h && h.x != null) return {x: h.x, y: h.y, mode: plan.mode || null};
    return null;
}


function plannerReportsDone(report) {
    if (!report || report.error) return false;
    if (report.done === true) return true;
    if (report.complete === true && report.layoutPending === false) return true;
    return false;
}

function planOnce(layout, engine, botDir, opts) {
    // Official construction harness sets the controller to RCL 8 from the
    // first tick (plannerHarness.js). Stepping 1..8 here let the planner
    // pave roads on tiles it later wanted for extensions, so generated
    // rooms finished 5-31 extensions against 55-60 in the official run.
    const maxTicks = opts.maxTicks != null ? opts.maxTicks : 300;
    const world = createWorld(layout, engine, opts);
    world.installGlobals();
    if (layout.seedMemory && Memory.rooms && Memory.rooms[world.roomName]) {
        Object.assign(Memory.rooms[world.roomName], layout.seedMemory);
    }
    const {planner} = loadPlanner(botDir);
    if (typeof Memory !== 'undefined') {
        Memory.constructionCheck = true;
        Memory.planner = true;
        Memory.constructionCpuLimit = opts.cpuLimit || 300;
    }

    const hubTimeline = [];
    const byRcl = {};
    const reports = [];
    let lastReport = null;
    let lastFp = '';
    let maxTickCpu = 0;
    let maxTickWall = 0;
    let maxTickAt = null;
    let plannerCpuMs = 0;
    let plannerWallMs = 0;
    const tickCpuSamples = [];
    let jumpedLabCooldown = false;
    let phaseSums = null;
    const topTicks = [];
    const cpuSkips = [];
    const loopHr0 = process.hrtime.bigint();
    const loopCpu0 = process.cpuUsage();

    const rcl = 8;
    world.setRcl(rcl);
    let stable = 0;
    let lastLocal = '';
    let stop = 'max-ticks';
    for (let i = 0; i < maxTicks; i++) {
        world.beginTick();
        if (typeof world.resetPlannerCpu === 'function') world.resetPlannerCpu();
        let report = null;
        try {
            report = planner.buildRoom();
        } catch (e) {
            world.errors.push('buildRoom: ' + ((e && e.stack) || e));
            report = {error: String(e && e.message || e)};
        }
        const tickCpu = typeof world.cpuUsed === 'function' ? world.cpuUsed() : (world.Game && world.Game.cpu.getUsed()) || 0;
        const tickWall = typeof world.wallUsed === 'function' ? world.wallUsed() : 0;
        plannerCpuMs += tickCpu;
        plannerWallMs += tickWall;
        if (tickCpu > maxTickCpu) { maxTickCpu = tickCpu; maxTickAt = world.time; }
        if (report && Array.isArray(report.phases)) {
            const heavy = [];
            for (let p = 0; p < report.phases.length; p++) {
                const ph = report.phases[p];
                if (!ph) continue;
                if (ph.skipped === 'cpu') cpuSkips.push({tick: world.time, phase: ph.phase});
                if (ph.cpu) heavy.push(ph.phase + ':' + ph.cpu);
            }
            topTicks.push({tick: world.time, cpu: Math.round(tickCpu * 10) / 10, phases: heavy});
            topTicks.sort((a, b) => b.cpu - a.cpu);
            if (topTicks.length > 3) topTicks.length = 3;
        }
        if (tickWall > maxTickWall) maxTickWall = tickWall;
        if (tickCpuSamples.length < 12 || tickCpu >= 5) {
            tickCpuSamples.push({tick: world.time, cpu: Math.round(tickCpu * 10) / 10, wall: Math.round(tickWall * 10) / 10, reportCpu: report && report.cpu});
        }
        if (report) {
            lastReport = report;
            if (Array.isArray(report.phases)) {
                if (!phaseSums) phaseSums = {};
                for (let p = 0; p < report.phases.length; p++) {
                    const ph = report.phases[p];
                    if (!ph || !ph.phase || !ph.cpu) continue;
                    phaseSums[ph.phase] = (phaseSums[ph.phase] || 0) + ph.cpu;
                }
            }
        }
        const completed = world.completeSites();
        const roomMem = global.Memory.rooms && global.Memory.rooms[world.roomName];
        if (!opts.noLabJump && !jumpedLabCooldown && roomMem && roomMem.labHubSearchFailed && roomMem.labHubSearchFailed > world.time) {
            world.jumpTime(roomMem.labHubSearchFailed);
            jumpedLabCooldown = true;
        }
        const mem = global.Memory;
        const hub = hubOf(mem, world.roomName);
        if (hub) hubTimeline.push({tick: world.time, rcl, x: hub.x, y: hub.y, mode: hub.mode});
        const fp = fingerprint(world.snapshotObjects());
        if (fp === lastLocal && completed === 0) stable++;
        else { stable = 0; lastLocal = fp; }
        reports.push({tick: world.time, rcl, completed, placed: report && report.placed, skipped: report && report.skipped, skipReason: report && report.skipReason, bootstrap: report && report.bootstrap, cpu: report && report.cpu});
        // Official plannerHarness (and this direct port): do not stop after
        // a short quiet stretch. Only stop when the planner reports it is
        // done, or when the tick cap is hit. A few quiet ticks used to end
        // #103 rooms at 25-49 while extensions and seals were still unfinished.
        if (plannerReportsDone(report)) { stop = 'planner-done'; break; }
    }
    byRcl[rcl] = {
        objects: world.snapshotObjects(),
        hub: hubOf(global.Memory, world.roomName),
        plan: global.Memory.rooms && global.Memory.rooms[world.roomName] && global.Memory.rooms[world.roomName].plan || null,
        stop,
        ticks: world.time,
    };
    lastFp = lastLocal;

    const elapsedMs = Number(process.hrtime.bigint() - loopHr0) / 1e6;
    const loopCpu = process.cpuUsage(loopCpu0);
    const loopCpuMs = (loopCpu.user + loopCpu.system) / 1000;
    const loopWallMs = elapsedMs;
    const cpuMs = plannerCpuMs;
    const plan = global.Memory.rooms && global.Memory.rooms[world.roomName] && global.Memory.rooms[world.roomName].plan || null;
    const hub = hubOf(global.Memory, world.roomName);
    // Persist already-emitted planner phase CPU AFTER the timed section so
    // baseline reuse stays valid (no planner change, no extra work in the probe).
    const phaseCpu = (lastReport && Array.isArray(lastReport.phases))
        ? lastReport.phases.map((ph) => ({phase: ph.phase, cpu: ph.cpu, ok: ph.ok, skipped: ph.skipped}))
        : null;
    const profile = (lastReport && lastReport.profile) ? lastReport.profile : null;
    return {
        world, objects: world.snapshotObjects(), plan, hub, hubTimeline, byRcl,
        elapsedMs, cpuMs, maxTickCpu, maxTickWall, maxTickAt,
        plannerCpuMs, plannerWallMs, loopCpuMs, loopWallMs, tickCpuSamples,
        cpuUserMs: loopCpu.user / 1000, cpuSystemMs: loopCpu.system / 1000,
        ticks: world.time, errors: world.errors.slice(), reports,
        fingerprint: lastFp, phaseCpu, phaseSums, profile, topTicks, cpuSkips,
    };
}

function planLayout(layout, opts) {
    const botDir = opts.botDir;
    const engine = opts._engine || load();
    // First pass
    const first = planOnce(layout, engine, botDir, opts);

    // Determinism: independent second run, same terrain.
    const second = planOnce(layout, engine, botDir, opts);
    const sameHub = !!(first.hub && second.hub && first.hub.x === second.hub.x && first.hub.y === second.hub.y);
    const sameFp = first.fingerprint === second.fingerprint;

    // Nuke / replan on a third world: start from first result, blast hub, re-plan at RCL 8.
    const engine2 = engine;
    const world = createWorld(layout, engine2, opts);
    world.installGlobals();
    // Live Memory keeps plan.anchors.hub across a nuke. createWorld starts a
    // fresh Memory, so seed the first-pass hub/mode before replan — otherwise
    // inferHubFromLiveCollar has no collar (nuke range 2 wiped storage/spawn).
    const roomMem = global.Memory.rooms[world.roomName]
        || (global.Memory.rooms[world.roomName] = {});
    if (first.plan) {
        try {
            roomMem.plan = JSON.parse(JSON.stringify(first.plan));
        } catch (e) {
            roomMem.plan = first.plan;
        }
    }
    if (first.hub) {
        roomMem.bunkerHub = {x: first.hub.x, y: first.hub.y};
        if (roomMem.plan) {
            roomMem.plan.anchors = roomMem.plan.anchors || {};
            roomMem.plan.anchors.hub = {x: first.hub.x, y: first.hub.y};
            if (first.plan && first.plan.mode) roomMem.plan.mode = first.plan.mode;
        }
    }
    if (first.plan && first.plan.mode === 'dynamic') roomMem.dynamicLayout = true;
    else delete roomMem.dynamicLayout;
    const {planner} = loadPlanner(botDir);
    // Rebuild first-pass structures so the nuke has something to destroy.
    const keepTypes = new Set(['controller', 'source', 'mineral']);
    // Fast-forward: set RCL 8 and insert completed structures from first pass, then nuke.
    world.setRcl(8);
    for (const o of first.objects) {
        if (keepTypes.has(o.type)) continue;
        // Use official createConstructionSite + complete so illegal tiles cannot sneak in.
        const ret = world.room.createConstructionSite(o.x, o.y, o.type, o.name);
        if (ret === global.OK || ret === 0) world.completeSites();
    }
    const beforeHub = first.hub;
    const beforeFp = fingerprint(world.snapshotObjects());
    const blastAt = beforeHub || {x: 25, y: 25};
    const removed = world.applyNukeAt(blastAt.x, blastAt.y);
    let afterHub = null;
    const nukeTicks = opts.replanTicks != null ? opts.replanTicks : 80;
    let stable = 0, lastFp = '';
    for (let i = 0; i < nukeTicks; i++) {
        world.beginTick();
        world.setRcl(8);
        if (typeof world.resetPlannerCpu === 'function') world.resetPlannerCpu();
        try { planner.buildRoom(); } catch (e) { world.errors.push('replan: ' + ((e && e.stack) || e)); }
        world.completeSites();
        afterHub = hubOf(global.Memory, world.roomName);
        const fp = fingerprint(world.snapshotObjects());
        if (fp === lastFp) stable++;
        else { stable = 0; lastFp = fp; }
        if (stable >= 4) break;
    }
    const afterFp = fingerprint(world.snapshotObjects());
    const hubMoved = !!(beforeHub && afterHub && (beforeHub.x !== afterHub.x || beforeHub.y !== afterHub.y));

    return {
        layoutId: layout.id,
        room: first.world.roomName,
        objects: first.objects,
        plan: first.plan,
        hub: first.hub,
        secondHub: second.hub,
        hubTimeline: first.hubTimeline,
        byRcl: Object.keys(first.byRcl).reduce((m, k) => {
            m[k] = {hub: first.byRcl[k].hub, stop: first.byRcl[k].stop, ticks: first.byRcl[k].ticks, counts: countTypes(first.byRcl[k].objects)};
            return m;
        }, {}),
        ticks: first.ticks,
        elapsedMs: first.elapsedMs,
        cpuMs: first.cpuMs,
        secondElapsedMs: second.elapsedMs,
        secondCpuMs: second.cpuMs,
        errors: first.errors.concat(second.errors, world.errors).slice(0, 40),
        reportsTail: first.reports.slice(-8),
        fingerprint: first.fingerprint,
        phaseCpu: first.phaseCpu,
        phaseSums: first.phaseSums,
        profile: first.profile,
        topTicks: first.topTicks,
        cpuSkips: first.cpuSkips,
        determinism: {sameHub, sameFp, firstHub: first.hub, secondHub: second.hub},
        nuke: {
            at: blastAt,
            removed: removed.length,
            firstHub: beforeHub,
            afterHub,
            hubMoved,
            beforeFp,
            afterFp,
            samePositions: beforeFp === afterFp,
        },
        cpuProbe: {
            planMs: first.cpuMs,
            planHrMs: first.plannerWallMs,
            replanMs: (process.cpuUsage && 0) || null,
            secondMs: second.cpuMs,
            maxTickCpu: first.maxTickCpu,
            maxTickWall: first.maxTickWall,
            maxTickAt: first.maxTickAt,
            plannerWallMs: first.plannerWallMs,
            loopCpuMs: first.loopCpuMs,
            loopWallMs: first.loopWallMs,
            tickCpuSamples: first.tickCpuSamples,
            timeoutRisk: first.cpuMs >= 400 || first.elapsedMs / Math.max(1, first.ticks) >= 8,
        },
        maxTickCpu: first.maxTickCpu,
        maxTickWall: first.maxTickWall,
        maxTickAt: first.maxTickAt,
        plannerWallMs: first.plannerWallMs,
        loopCpuMs: first.loopCpuMs,
        loopWallMs: first.loopWallMs,
        tickCpuSamples: first.tickCpuSamples,
    };
}

function countTypes(objects) {
    const c = {};
    for (const o of objects || []) {
        const t = o.type || o.structureType;
        c[t] = (c[t] || 0) + 1;
    }
    return c;
}

module.exports = {planLayout, planOnce, fingerprint, hubOf, countTypes};
