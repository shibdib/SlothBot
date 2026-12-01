
'use strict';
/**
 * Direct-planner construction matrix. Runs every layout and every check to
 * completion (does not stop at the first failure). --all batches SHAs in one
 * script/container, but each (SHA, layout) pair is a fresh Node process
 * (parallel, default 6) so PathFinder / INTEL state cannot leak.
 *
 *   node --no-node-snapshot /dojo/construction/direct/run-construction-direct.js --all
 */
const fs = require('fs');
const path = require('path');
const {spawn} = require('child_process');
const {loadAll} = require('./lib/terrains');
const {runAll, indexByType} = require('./lib/checks');
const ext = require('./lib/extendedChecks');
const {planLayout, countTypes} = require('./planDirect');
const {load, ENGINE_VERSIONS} = require('./officialEngine');

function parseArgs(argv) {
    const opts = {
        only: null, limit: 0, out: null, botDir: process.env.BOT_DIR || '/dojo/construction/vendor/SlothBot',
        ticksPerRcl: 80, maxTicks: 300, replanTicks: 80, cpuLimit: 300, skipPng: true,
        liveDir: null, all: false, package: false, label: null,
        worker: false, layoutFile: null, resultFile: null, parallel: 6,
    };
    for (let i = 2; i < argv.length; i++) {
        const a = argv[i];
        const next = () => argv[++i];
        if (a === '--only') opts.only = next();
        else if (a === '--limit') opts.limit = +next();
        else if (a === '--out') opts.out = next();
        else if (a === '--bot') opts.botDir = next();
        else if (a === '--ticks-per-rcl') opts.ticksPerRcl = +next();
        else if (a === '--max-ticks') opts.maxTicks = +next();
        else if (a === '--replan-ticks') opts.replanTicks = +next();
        else if (a === '--cpu-limit') opts.cpuLimit = +next();
        else if (a === '--live-dir') opts.liveDir = next();
        else if (a === '--label') opts.label = next();
        else if (a === '--all') opts.all = true;
        else if (a === '--package') opts.package = true;
        else if (a === '--worker') opts.worker = true;
        else if (a === '--layout-file') opts.layoutFile = next();
        else if (a === '--result-file') opts.resultFile = next();
        else if (a === '--parallel') opts.parallel = Math.max(1, +next() || 6);
    }
    return opts;
}

function stamp() {
    const d = new Date();
    const p = (n) => String(n).padStart(2, '0');
    return d.getFullYear() + p(d.getMonth() + 1) + p(d.getDate()) + '-' + p(d.getHours()) + p(d.getMinutes()) + p(d.getSeconds());
}

function readSha(botDir) {
    for (const p of [path.join(botDir, '..', 'SHA.txt'), path.join(botDir, 'SHA.txt')]) {
        try { if (fs.existsSync(p)) return fs.readFileSync(p, 'utf8').trim(); } catch (e) { /* ignore */ }
    }
    return botDir;
}

function pad(s, n) { s = String(s == null ? '' : s); return s.length >= n ? s.slice(0, n) : s + ' '.repeat(n - s.length); }

/** Redesign self-check names. Failures here alone score PASS-fallback. */
const FALLBACK_SOFT = new Set([
    'traffic', 'labs', 'inside-seal', 'seal-exposure', 'ramparts-key',
    'key-paths-open', 'hauler-access', 'unfilled-hauler-access', 'pathability',
]);

function isSoftFallbackFailure(check) {
    if (!check || check.ok) return true;
    if (check.name !== 'pathability') return FALLBACK_SOFT.has(check.name);
    const fails = check.failures || [];
    if (!fails.length) return true;
    return fails.every((f) => /lab/i.test(String(f.reason || '')));
}

function scoreFallback(plan, checks) {
    const allOk = checks.every((c) => c.ok);
    if (allOk) return {ok: true, fallback: false};
    const hard = checks.filter((c) => !c.ok && !isSoftFallbackFailure(c));
    if (hard.length) return {ok: false, fallback: !!(plan && plan.meta && plan.meta.fallback)};
    return {ok: true, fallback: true};
}

function resultLabel(r) {
    if (r.fallback && r.ok) return 'PASS-fallback';
    return r.ok ? 'PASS' : 'FAIL';
}

function scoreResult(layout, planned, C) {
    const objects = planned.objects || [];
    const plan = planned.plan;
    const extra = {
        hubTimeline: planned.hubTimeline,
        secondHub: planned.secondHub,
        errors: planned.errors,
        nuke: planned.nuke,
        cpuProbe: {
            firstUsed: planned.maxTickCpu,
            lastAfter: planned.maxTickCpu,
            gateFireCount: 0,
            planMs: planned.cpuMs,
            replanMs: planned.secondCpuMs,
            elapsedMs: planned.elapsedMs,
            maxTickCpu: planned.maxTickCpu,
            maxTickWall: planned.maxTickWall,
            maxTickAt: planned.maxTickAt,
            plannerWallMs: planned.plannerWallMs,
            loopCpuMs: planned.loopCpuMs,
            loopWallMs: planned.loopWallMs,
        },
        replanCpuProbe: {firstUsed: planned.secondCpuMs, lastAfter: planned.secondCpuMs},
    };
    const core = runAll(layout, objects, plan, C);
    const more = ext.runExtended(layout, objects, plan, C, extra);
    const checks = core.checks.concat(more.checks);
    const scored = scoreFallback(plan, checks);
    return {
        layoutId: layout.id,
        ok: scored.ok,
        fallback: scored.fallback,
        failureCount: checks.reduce((n, c) => n + c.failures.length, 0),
        checks,
        counts: countTypes(objects),
        hub: planned.hub,
        secondHub: planned.secondHub,
        ticks: planned.ticks,
        elapsedMs: planned.elapsedMs,
        cpuMs: planned.cpuMs,
        maxTickCpu: planned.maxTickCpu,
        maxTickWall: planned.maxTickWall,
        maxTickAt: planned.maxTickAt,
        plannerWallMs: planned.plannerWallMs,
        loopCpuMs: planned.loopCpuMs,
        loopWallMs: planned.loopWallMs,
        tickCpuSamples: planned.tickCpuSamples,
        plan,
        determinism: planned.determinism,
        nuke: planned.nuke,
        errors: planned.errors,
        byRcl: planned.byRcl,
        objects,
        phaseCpu: planned.phaseCpu || null,
        phaseSums: planned.phaseSums || null,
        profile: planned.profile || null,
        topTicks: planned.topTicks || null,
        cpuSkips: planned.cpuSkips || null,
    };
}

function writeTables(outDir, rows, meta) {
    const md = [];
    md.push('# Direct-planner construction check');
    md.push('');
    md.push(`- bot: ${meta.botDir || ''}`);
    md.push(`- sha: ${(meta.sha || '').split('\n')[0]}`);
    md.push(`- started: ${meta.startedLocal || ''} America/New_York`);
    md.push(`- engine: @screeps/engine ${meta.versions.engine} (${meta.versions.engineRepo}), @screeps/common ${meta.versions.common}, @screeps/driver ${meta.versions.driver} (PathFinder native v${meta.versions.pathFinderBinary})`);
    md.push(`- harness: direct Node (no dojo server, no engine ticks). Placement via official checkConstructionSite / checkControllerAvailability. CPU (cpuMs) is process.cpuUsage around each planner.buildRoom() call, summed; maxTickCpu is the heaviest single invocation. Game.cpu.getUsed uses the same clock, reset at planner entry.`);
    md.push(`- maxTicks=${meta.maxTicks} (RCL 8 from tick 1, same as official plannerHarness) replanTicks=${meta.replanTicks} cpuLimit=${meta.cpuLimit}`);
    md.push('');
    const checkNames = [];
    for (const r of rows) for (const c of r.checks || []) if (!checkNames.includes(c.name)) checkNames.push(c.name);
    md.push('## Per-layout results');
    md.push('');
    md.push('| Layout | Result | Ticks | CPU ms | Fails | Hub | Mode | Ext | ' + checkNames.join(' | ') + ' |');
    md.push('|---|---|---:|---:|---:|---|---|---:| ' + checkNames.map(() => '---').join(' | ') + ' |');
    for (const r of rows) {
        const hub = r.hub ? `${r.hub.x},${r.hub.y}` : '—';
        const mode = (r.plan && r.plan.mode) || (r.hub && r.hub.mode) || '—';
        const fit = (r.checks || []).find((x) => x.name === 'extension-fit');
        const complete = (r.checks || []).find((x) => x.name === 'completeness');
        const extN = (fit && fit.metrics && fit.metrics.extensionCount != null)
            ? fit.metrics.extensionCount
            : (complete && complete.metrics && complete.metrics.extensionCount != null)
                ? complete.metrics.extensionCount
                : (r.counts && r.counts.extension) || '—';
        const cells = checkNames.map((n) => {
            const c = (r.checks || []).find((x) => x.name === n);
            if (!c) return '—';
            return c.ok ? 'PASS' : 'FAIL(' + ((c.failures && c.failures.length) || 1) + ')';
        });
        md.push(`| ${r.layoutId} | ${resultLabel(r)} | ${r.ticks || '-'} | ${r.cpuMs != null ? r.cpuMs.toFixed(1) : '-'} | ${r.failureCount || 0} | ${hub} | ${mode} | ${extN} | ${cells.join(' | ')} |`);
    }
    md.push('');
    md.push('## Failures by check');
    md.push('');
    for (const name of checkNames) {
        const failRows = rows.filter((r) => (r.checks || []).some((c) => c.name === name && !c.ok));
        const pass = rows.length - failRows.length;
        md.push(`### ${name}  (${pass}/${rows.length} pass)`);
        md.push('');
        if (!failRows.length) { md.push('All layouts passed.'); md.push(''); continue; }
        md.push('| Layout | Failure | At |');
        md.push('|---|---|---|');
        for (const r of failRows) {
            const c = r.checks.find((x) => x.name === name);
            for (const f of (c && c.failures) || []) {
                const at = (f.x != null) ? `${f.x},${f.y}` : '—';
                const reason = String(f.reason || f.message || f).replace(/\|/g, '/');
                md.push(`| ${r.layoutId} | ${reason} | ${at} |`);
            }
        }
        md.push('');
    }
    fs.writeFileSync(path.join(outDir, 'DIRECT.md'), md.join('\n'));
    const txt = [];
    txt.push(pad('LAYOUT', 28) + pad('RESULT', 14) + pad('TICKS', 7) + pad('CPU', 8) + pad('FAILS', 7) + pad('HUB', 10) + 'CHECKS');
    for (const r of rows) {
        const hub = r.hub ? `${r.hub.x},${r.hub.y}` : '-';
        const checks = (r.checks || []).map((c) => (c.ok ? 'PASS' : 'FAIL') + ':' + c.name).join(' ');
        txt.push(pad(r.layoutId, 28) + pad(resultLabel(r), 14) + pad(r.ticks || '-', 7) + pad(r.cpuMs != null ? r.cpuMs.toFixed(1) : '-', 8) + pad(r.failureCount || 0, 7) + pad(hub, 10) + checks);
    }
    const nPass = rows.filter((r) => r.ok && !r.fallback).length;
    const nFb = rows.filter((r) => r.ok && r.fallback).length;
    const nFail = rows.filter((r) => !r.ok).length;
    txt.push('');
    txt.push(`pass=${nPass} fallback=${nFb} fail=${nFail} of ${rows.length}`);
    fs.writeFileSync(path.join(outDir, 'DIRECT.txt'), txt.join('\n') + '\n');
    const slim = rows.map((r) => ({
        layoutId: r.layoutId, ok: r.ok, fallback: r.fallback, failureCount: r.failureCount, ticks: r.ticks,
        cpuMs: r.cpuMs, elapsedMs: r.elapsedMs, hub: r.hub, secondHub: r.secondHub,
        counts: r.counts, checks: r.checks, errors: r.errors, determinism: r.determinism,
        nuke: r.nuke, byRcl: r.byRcl,
    }));
    fs.writeFileSync(path.join(outDir, 'DIRECT.json'), JSON.stringify({meta, rows: slim}, null, 2));
}

function loadLiveDir(dir) {
    if (!dir || !fs.existsSync(dir)) return [];
    const layouts = [];
    const walk = (d) => {
        for (const name of fs.readdirSync(d)) {
            const p = path.join(d, name);
            if (fs.statSync(p).isDirectory()) walk(p);
            else if (name.endsWith('.json') && name !== 'EXTENDED.json' && name !== 'DIRECT.json') {
                try {
                    const r = JSON.parse(fs.readFileSync(p, 'utf8'));
                    if (r.objects && r.layoutId) {
                        // Static snapshot only (no re-plan unless terrain is present).
                        layouts.push(r);
                    }
                } catch (e) { /* skip */ }
            }
        }
    };
    walk(dir);
    return layouts;
}


const TERRAIN_CACHE = process.env.TERRAIN_CACHE || '/dojo/construction/cache/room-terrain';
const TERRAIN_DEPENDENT = new Set([
    'pathability', 'walls-ramparts', 'ramparts-key', 'seal-exposure', 'traffic', 'overlaps-placement',
    'build-order', 'hub', 'towers', 'links', 'upgrader-area', 'labs', 'completeness',
    'key-paths-open', 'hauler-access', 'unfilled-hauler-access', 'extension-fit', 'exit-roads', 'no-enclosed-roads',
]);

function parseLiveRoom(snap) {
    const id = String(snap.layoutId || '');
    const m = id.match(/^(shard[0-9A-Za-z]+)-([EW]\d+[NS]\d+)/i);
    if (m) return {shard: m[1], room: m[2]};
    const room = snap.room || (id.match(/([EW]\d+[NS]\d+)/i) || [])[1];
    return {shard: snap.shard || 'shard0', room: room || null};
}

function terrainLooksValid(terrain) {
    if (!terrain) return false;
    if (typeof terrain === 'string') return terrain.length >= 2500;
    if (Array.isArray(terrain)) return terrain.length >= 2500;
    return false;
}

function readCachedTerrain(shard, room) {
    if (!shard || !room) return null;
    const p = path.join(TERRAIN_CACHE, shard, room + '.txt');
    try {
        if (fs.existsSync(p)) {
            const t = fs.readFileSync(p, 'utf8').trim();
            if (terrainLooksValid(t)) return t;
        }
    } catch (e) { /* ignore */ }
    return null;
}

function writeCachedTerrain(shard, room, terrain) {
    const dir = path.join(TERRAIN_CACHE, shard);
    try {
        fs.mkdirSync(dir, {recursive: true});
        fs.writeFileSync(path.join(dir, room + '.txt'), terrain);
    } catch (e) { /* cache is optional */ }
}

function fetchEncodedTerrain(shard, room) {
    const {execFileSync} = require('child_process');
    const url = 'https://screeps.com/api/game/room-terrain?room=' + encodeURIComponent(room)
        + '&shard=' + encodeURIComponent(shard) + '&encoded=1';
    const raw = execFileSync('curl', ['-fsS', '--max-time', '20', url], {encoding: 'utf8'});
    const j = JSON.parse(raw);
    const row = Array.isArray(j.terrain) ? j.terrain[0] : null;
    const t = row && row.terrain;
    if (!terrainLooksValid(t)) throw new Error('unexpected terrain payload for ' + shard + '/' + room);
    return t;
}

function resolveLiveTerrain(snap) {
    if (terrainLooksValid(snap.terrain)) return {terrain: snap.terrain, source: 'snapshot'};
    const {shard, room} = parseLiveRoom(snap);
    const cached = readCachedTerrain(shard, room);
    if (cached) return {terrain: cached, source: 'cache'};
    if (!room) return {terrain: null, source: 'missing'};
    try {
        const t = fetchEncodedTerrain(shard, room);
        writeCachedTerrain(shard, room, t);
        return {terrain: t, source: 'screeps-api'};
    } catch (e) {
        return {terrain: null, source: 'missing', error: String(e && e.message || e)};
    }
}

function scoreLiveSnapshot(snap, engine) {
    const objects = snap.objects || [];
    const plan = snap.plan || {anchors: {hub: ext.inferHub(null, objects)}, mode: null};
    const terr = resolveLiveTerrain(snap);
    const layout = {
        layoutId: snap.layoutId, id: snap.layoutId, room: snap.room, terrain: terr.terrain,
        controller: (objects.find((o) => o.type === 'controller') || null),
        sources: objects.filter((o) => o.type === 'source'),
        mineral: objects.find((o) => o.type === 'mineral') || null,
    };
    if (layout.controller) layout.controller = {x: layout.controller.x, y: layout.controller.y};
    if (layout.sources) layout.sources = layout.sources.map((s) => ({x: s.x, y: s.y}));
    if (layout.mineral) layout.mineral = {x: layout.mineral.x, y: layout.mineral.y};
    const extra = {hubTimeline: [], errors: [], nuke: null, cpuProbe: null, secondHub: null};
    const core = runAll(layout, objects, plan, engine.C);
    const more = ext.runExtended(layout, objects, plan, engine.C, extra);
    let checks = core.checks.concat(more.checks.filter((c) => c.name !== 'nuke-replan' && c.name !== 'cpu'));
    if (!terrainLooksValid(layout.terrain)) {
        checks = checks.filter((c) => !TERRAIN_DEPENDENT.has(c.name));
        checks.unshift({
            name: 'terrain-source', ok: false,
            failures: [{reason: 'terrain missing; skipped path/seal/placement checks' + (terr.error ? (' (' + terr.error + ')') : '')}],
        });
    } else {
        checks.unshift({name: 'terrain-source', ok: true, failures: [], source: terr.source});
    }
    return {
        layoutId: layout.id, ok: checks.every((c) => c.ok),
        failureCount: checks.reduce((n, c) => n + (c.failures ? c.failures.length : 0), 0),
        checks, counts: countTypes(objects), hub: plan.anchors && plan.anchors.hub, ticks: 0, live: true,
        terrainSource: terr.source,
    };
}

function filterLayouts(layouts, opts) {
    let out = layouts;
    if (opts.only) {
        const tokens = String(opts.only).split(',').map((s) => s.trim()).filter(Boolean);
        out = out.filter((l) => tokens.some((t) => (l.id && l.id.includes(t)) || (l.room && l.room.includes(t))));
    }
    if (opts.limit) out = out.slice(0, opts.limit);
    return out;
}

function workerPlanOne(opts, engine) {
    const layout = JSON.parse(fs.readFileSync(opts.layoutFile, 'utf8'));
    const planned = planLayout(layout, {
        botDir: opts.botDir,
        ticksPerRcl: opts.ticksPerRcl,
        maxTicks: opts.maxTicks,
        replanTicks: opts.replanTicks,
        cpuLimit: opts.cpuLimit,
        _engine: engine,
    });
    const r = scoreResult(layout, planned, engine.C);
    fs.mkdirSync(path.dirname(opts.resultFile), {recursive: true});
    fs.writeFileSync(opts.resultFile, JSON.stringify(r));
    console.log(`[direct-worker] ${layout.id} ${resultLabel(r)} fails=${r.failureCount || 0} ticks=${r.ticks || 0} cpu=${r.cpuMs != null ? r.cpuMs.toFixed(1) : '-'}ms hub=${r.hub ? r.hub.x + ',' + r.hub.y : '-'} stop=${(planned && planned.stop) || '-'}`);
    return r;
}

function spawnLayoutWorker(layout, opts, workDir) {
    const safe = String(layout.id).replace(/[^A-Za-z0-9._-]/g, '_');
    const layoutFile = path.join(workDir, safe + '.layout.json');
    const resultFile = path.join(workDir, safe + '.result.json');
    const logFile = path.join(workDir, safe + '.log');
    fs.writeFileSync(layoutFile, JSON.stringify(layout));
    const args = [
        '--no-node-snapshot', __filename,
        '--worker',
        '--layout-file', layoutFile,
        '--result-file', resultFile,
        '--bot', opts.botDir,
        '--max-ticks', String(opts.maxTicks),
        '--ticks-per-rcl', String(opts.ticksPerRcl),
        '--replan-ticks', String(opts.replanTicks),
        '--cpu-limit', String(opts.cpuLimit),
    ];
    return new Promise((resolve) => {
        const out = fs.openSync(logFile, 'w');
        const child = spawn(process.execPath, args, {
            stdio: ['ignore', out, out],
            env: process.env,
            cwd: fs.existsSync('/dojo') ? '/dojo' : process.cwd(),
        });
        child.on('close', (code, signal) => {
            try { fs.closeSync(out); } catch (e) { /* ignore */ }
            try {
                if (!fs.existsSync(resultFile)) {
                    const log = fs.existsSync(logFile) ? fs.readFileSync(logFile, 'utf8').slice(-2000) : '';
                    throw new Error('worker exited ' + (signal || code) + ' with no result' + (log ? (': ' + log.split('\n').slice(-8).join(' | ')) : ''));
                }
                resolve(JSON.parse(fs.readFileSync(resultFile, 'utf8')));
            } catch (e) {
                resolve({
                    layoutId: layout.id, ok: false, failureCount: 1, error: String(e && e.message || e), ticks: 0,
                    checks: [{name: 'harness', ok: false, failures: [{reason: String(e && e.message || e)}]}],
                });
            }
        });
    });
}

async function mapPool(items, parallel, fn) {
    const results = new Array(items.length);
    let i = 0;
    async function worker() {
        while (true) {
            const idx = i++;
            if (idx >= items.length) return;
            results[idx] = await fn(items[idx], idx);
        }
    }
    const n = Math.max(1, Math.min(parallel, items.length) || 1);
    await Promise.all(Array.from({length: n}, () => worker()));
    return results;
}

async function runSuite(opts, engine) {
    const botDir = opts.botDir;
    const outDir = opts.out || `/dojo/results/construction-direct-${opts.label || 'run'}-${stamp()}`;
    fs.mkdirSync(outDir, {recursive: true});
    const layDir = path.join(outDir, 'layouts');
    fs.mkdirSync(layDir, {recursive: true});
    const workDir = path.join(outDir, '_workers');
    fs.mkdirSync(workDir, {recursive: true});

    let layouts = loadAll(path.join(__dirname, 'maps'));
    layouts = filterLayouts(layouts, opts);

    const sha = readSha(botDir);
    const startedLocal = new Date().toLocaleString('en-US', {timeZone: 'America/New_York'});
    const parallel = opts.parallel || 6;
    const meta = {
        botDir, sha, startedLocal, started: new Date().toISOString(),
        ticksPerRcl: opts.ticksPerRcl, maxTicks: opts.maxTicks, replanTicks: opts.replanTicks, cpuLimit: opts.cpuLimit,
        versions: ENGINE_VERSIONS, harness: 'direct-planner', rclStart: 8,
        isolation: 'fresh-node-per-layout', parallel,
    };
    fs.writeFileSync(path.join(outDir, 'SOURCE.txt'), [
        sha, 'BOT_DIR=' + botDir, 'harness=direct-planner',
        `engine=${ENGINE_VERSIONS.engine} common=${ENGINE_VERSIONS.common} driver=${ENGINE_VERSIONS.driver}`,
        `maxTicks=${opts.maxTicks}`, `ticksPerRcl=${opts.ticksPerRcl}`, `cpuLimit=${opts.cpuLimit}`, 'rclStart=8',
        'isolation=fresh-node-per-layout', 'parallel=' + parallel,
        'started=' + meta.started, 'startedLocal=' + startedLocal + ' America/New_York', '',
    ].join('\n'));

    console.log(`[direct] ${layouts.length} layouts, out=${outDir}, sha=${(sha || '').split('\n')[0]}, engine=${ENGINE_VERSIONS.engine}, isolation=fresh-node-per-layout parallel=${parallel}`);
    const rows = await mapPool(layouts, parallel, async (layout, i) => {
        console.log(`[direct] (${i + 1}/${layouts.length}) ${layout.id} starting worker`);
        const r = await spawnLayoutWorker(layout, opts, workDir);
        console.log(`[direct] ${layout.id} ${resultLabel(r)} fails=${r.failureCount || 0} ticks=${r.ticks || 0} cpu=${r.cpuMs != null ? r.cpuMs.toFixed(1) : '-'}ms hub=${r.hub ? r.hub.x + ',' + r.hub.y : '-'}`);
        fs.writeFileSync(path.join(layDir, layout.id + '.json'), JSON.stringify(r, null, 2));
        return r;
    });
    writeTables(outDir, rows, meta);

    if (opts.liveDir) {
        const snaps = loadLiveDir(opts.liveDir);
        if (snaps.length) {
            const liveDir = path.join(outDir, 'live');
            fs.mkdirSync(liveDir, {recursive: true});
            const liveRows = [];
            console.log(`[direct] scoring ${snaps.length} live snapshots (static; ephemeral objects ignored in overlaps-placement)`);
            for (const snap of snaps) {
                try {
                    const r = scoreLiveSnapshot(snap, engine);
                    liveRows.push(r);
                    fs.writeFileSync(path.join(liveDir, layoutSafe(r.layoutId) + '.json'), JSON.stringify(r, null, 2));
                    console.log(`[direct] live ${r.layoutId} ${r.ok ? 'PASS' : 'FAIL'} fails=${r.failureCount}`);
                } catch (e) {
                    console.log(`[direct] live ${snap.layoutId} ERROR ${((e && e.message) || e)}`);
                    liveRows.push({layoutId: snap.layoutId, ok: false, failureCount: 1, checks: [{name: 'harness', ok: false, failures: [{reason: String(e && e.message || e)}]}]});
                }
            }
            writeTables(liveDir, liveRows, Object.assign({}, meta, {live: true}));
        }
    }

    const nPass = rows.filter((r) => r.ok && !r.fallback).length;
    const nFb = rows.filter((r) => r.ok && r.fallback).length;
    const nFail = rows.filter((r) => !r.ok).length;
    console.log(`[direct] done pass=${nPass} fallback=${nFb} fail=${nFail} of ${rows.length} -> ${outDir}`);
    return {outDir, rows, meta, nPass, nFb, nFail};
}

function layoutSafe(id) {
    return String(id || 'layout').replace(/[^A-Za-z0-9._-]/g, '_');
}

function cpuMsOf(row) {
    // Planner-only sum (process.cpuUsage around each buildRoom). Do not prefer
    // checks.cpu.metrics.replanMs: scoreResult still stores maxUsed under that key.
    if (row && typeof row.cpuMs === 'number') return row.cpuMs;
    const c = (row.checks || []).find((x) => x.name === 'cpu');
    if (c && c.metrics && typeof c.metrics.planMs === 'number') return c.metrics.planMs;
    if (c && c.metrics && typeof c.metrics.replanMs === 'number') return c.metrics.replanMs;
    return null;
}

const RELATIVE_CPU = 1.5;
const RELATIVE_MAX_TICK = 1.5;
const ABSOLUTE_CPU = 5000;

function maxTickOf(row) {
    if (!row) return null;
    if (typeof row.maxTickCpu === 'number') return row.maxTickCpu;
    const c = (row.checks || []).find((x) => x.name === 'cpu' || x.name === 'cpu-max-tick');
    if (c && c.metrics && typeof c.metrics.maxTickCpu === 'number') return c.metrics.maxTickCpu;
    if (row.cpuProbe && typeof row.cpuProbe.maxTickCpu === 'number') return row.cpuProbe.maxTickCpu;
    return null;
}
function setCpuCheck(row, reason, extraMetrics) {
    let c = (row.checks || []).find((x) => x.name === 'cpu');
    if (!c) {
        c = {name: 'cpu', ok: true, failures: [], metrics: {}};
        row.checks = (row.checks || []).concat([c]);
    }
    c.metrics = Object.assign({}, c.metrics || {}, extraMetrics || {});
    c.failures = (c.failures || []).filter((f) => /timed out/i.test((f && f.reason) || ''));
    if (reason) c.failures.push({reason, x: null, y: null});
    c.ok = c.failures.length === 0;
    row.ok = (row.checks || []).every((x) => x.ok);
    row.failureCount = (row.checks || []).reduce((n, x) => n + ((x.failures && x.failures.length) || 0), 0);
}

function applyRelativeCpu(results) {
    if (!results || !results.length) return;
    const baseBy = {};
    for (const r of results[0].rows) baseBy[r.layoutId] = r;
    function setNamed(row, name, reason, extraMetrics) {
        let c = (row.checks || []).find((x) => x.name === name);
        if (!c) {
            c = {name, ok: true, failures: [], metrics: {}};
            row.checks = (row.checks || []).concat([c]);
        }
        c.metrics = Object.assign({}, c.metrics || {}, extraMetrics || {});
        if (name === 'cpu') {
            c.failures = (c.failures || []).filter((f) => /timed out/i.test((f && f.reason) || ''));
        } else if (name === 'cpu-max-tick') {
            c.failures = [];
        }
        if (reason) c.failures.push({reason, x: null, y: null});
        c.ok = c.failures.length === 0;
        row.ok = (row.checks || []).every((x) => x.ok);
        row.failureCount = (row.checks || []).reduce((n, x) => n + ((x.failures && x.failures.length) || 0), 0);
    }
    for (const r of results[0].rows) {
        const ms = cpuMsOf(r);
        const mt = maxTickOf(r);
        setNamed(r, 'cpu', null, {replanMs: ms, baselineMs: ms, vsBaseline: 1, maxTickCpu: mt, baselineMaxTickCpu: mt, maxTickVsBaseline: 1});
        setNamed(r, 'cpu-max-tick', null, {maxTickCpu: mt, baselineMaxTickCpu: mt, vsBaseline: 1, relativeLimit: RELATIVE_MAX_TICK});
    }
    for (let i = 1; i < results.length; i++) {
        for (const r of results[i].rows) {
            const baseRow = baseBy[r.layoutId];
            const prMs = cpuMsOf(r);
            const baseMs = baseRow ? cpuMsOf(baseRow) : null;
            const ratio = (typeof prMs === 'number' && typeof baseMs === 'number' && baseMs > 0) ? prMs / baseMs : null;
            const prTick = maxTickOf(r);
            const baseTick = baseRow ? maxTickOf(baseRow) : null;
            const tickRatio = (typeof prTick === 'number' && typeof baseTick === 'number' && baseTick > 0) ? prTick / baseTick : null;
            const metrics = {
                replanMs: prMs, baselineMs: baseMs, vsBaseline: ratio,
                relativeLimit: RELATIVE_CPU, absoluteFailAt: ABSOLUTE_CPU,
                maxTickCpu: prTick, baselineMaxTickCpu: baseTick, maxTickVsBaseline: tickRatio
            };
            let reason = null;
            // Absolute 5000 ms cap applies only when the baseline room itself is under the cap.
            // If the baseline is already >= 5000 ms, score on the 1.5x ratio alone.
            if (typeof prMs === 'number' && prMs >= ABSOLUTE_CPU && (typeof baseMs !== 'number' || baseMs < ABSOLUTE_CPU)) {
                reason = `replan CPU ${prMs.toFixed(1)} ms exceeds the ${ABSOLUTE_CPU} ms absolute cap (baseline ${baseMs != null ? baseMs.toFixed(1) : 'n/a'} ms)`;
            } else if (typeof prMs === 'number' && typeof baseMs === 'number' && prMs > RELATIVE_CPU * baseMs) {
                reason = `replan CPU ${prMs.toFixed(1)} ms is ${ratio.toFixed(2)}x baseline ${baseMs.toFixed(1)} ms (fail >${RELATIVE_CPU}x)`;
            }
            setNamed(r, 'cpu', reason, metrics);
            let tickReason = null;
            if (typeof prTick === 'number' && typeof baseTick === 'number' && prTick > RELATIVE_MAX_TICK * baseTick) {
                tickReason = `max-tick CPU ${prTick.toFixed(1)} ms is ${tickRatio.toFixed(2)}x baseline ${baseTick.toFixed(1)} ms (fail >${RELATIVE_MAX_TICK}x)`;
            }
            setNamed(r, 'cpu-max-tick', tickReason, {
                maxTickCpu: prTick, baselineMaxTickCpu: baseTick, vsBaseline: tickRatio, relativeLimit: RELATIVE_MAX_TICK
            });
        }
    }
    for (const s of results) {
        if (s.outDir && s.meta) writeTables(s.outDir, s.rows, s.meta);
        if (s.outDir) {
            const layDir = path.join(s.outDir, 'layouts');
            if (fs.existsSync(layDir)) {
                for (const r of s.rows) {
                    fs.writeFileSync(path.join(layDir, r.layoutId + '.json'), JSON.stringify(r, null, 2));
                }
            }
        }
    }
}
function failCoords(check) {
    return ((check && check.failures) || []).map((f) => {
        const at = (f.x != null) ? ` @ ${f.x},${f.y}` : '';
        return (f.reason || f.message || String(f)) + at;
    });
}

function compareSuites(results, outDir) {
    fs.mkdirSync(outDir, {recursive: true});
    const labels = results.map((s) => s.label);
    const byId = {};
    for (const s of results) {
        for (const r of s.rows) {
            byId[r.layoutId] = byId[r.layoutId] || {};
            byId[r.layoutId][s.label] = r;
        }
    }
    const checkNames = [];
    for (const s of results) for (const r of s.rows) for (const c of r.checks || []) if (!checkNames.includes(c.name)) checkNames.push(c.name);
    const md = [];
    md.push('# Baseline vs PR comparison (direct planner, fresh process per layout)');
    md.push('');
    md.push('Labels: ' + results.map((s) => `${s.label} (${(s.meta.sha || '').split('\n')[0]})`).join(' | '));
    md.push('');
    md.push('| Layout | ' + labels.map((l) => l + ' result').join(' | ') + ' | ' + labels.map((l) => l + ' fails').join(' | ') + ' | Delta vs baseline |');
    md.push('|---| ' + labels.map(() => '---').join(' | ') + ' | ' + labels.map(() => '---:').join(' | ') + ' | --- |');
    const layoutIds = Object.keys(byId).sort();
    for (const id of layoutIds) {
        const rec = byId[id];
        const base = rec[labels[0]];
        const resultsCells = labels.map((l) => rec[l] ? (rec[l].ok ? 'PASS' : 'FAIL') : '—');
        const failCells = labels.map((l) => rec[l] ? String(rec[l].failureCount || 0) : '—');
        const deltas = [];
        for (let i = 1; i < labels.length; i++) {
            const cur = rec[labels[i]];
            if (!base || !cur) continue;
            const baseFails = new Set((base.checks || []).filter((c) => !c.ok).map((c) => c.name));
            const curFails = new Set((cur.checks || []).filter((c) => !c.ok).map((c) => c.name));
            const fixed = [...baseFails].filter((n) => !curFails.has(n));
            const regressed = [...curFails].filter((n) => !baseFails.has(n));
            const parts = [];
            if (fixed.length) parts.push('fixed: ' + fixed.join(','));
            if (regressed.length) parts.push('new: ' + regressed.join(','));
            if (!parts.length) parts.push('unchanged');
            deltas.push(labels[i] + ': ' + parts.join('; '));
        }
        md.push(`| ${id} | ${resultsCells.join(' | ')} | ${failCells.join(' | ')} | ${deltas.join(' / ')} |`);
    }
    md.push('');
    md.push('## Check pass counts');
    md.push('');
    md.push('| Check | ' + labels.join(' | ') + ' |');
    md.push('|---| ' + labels.map(() => '---:').join(' | ') + ' |');
    for (const name of checkNames) {
        const cells = results.map((s) => {
            const n = s.rows.filter((r) => (r.checks || []).some((c) => c.name === name && c.ok)).length;
            return `${n}/${s.rows.length}`;
        });
        md.push(`| ${name} | ${cells.join(' | ')} |`);
    }
    md.push('');
    md.push('## Replan CPU (absolute ms; PR fails only if >1.5× baseline or ≥5000 ms)');
    md.push('');
    md.push('| Layout | ' + labels.map((l) => l + ' ms').join(' | ') + ' | ' + labels.slice(1).map((l) => l + ' vs base').join(' | ') + ' |');
    md.push('|---| ' + labels.map(() => '---:').join(' | ') + ' | ' + labels.slice(1).map(() => '---:').join(' | ') + ' |');
    for (const id of layoutIds) {
        const rec = byId[id];
        const baseMs = rec[labels[0]] ? cpuMsOf(rec[labels[0]]) : null;
        const msCells = labels.map((l) => rec[l] && cpuMsOf(rec[l]) != null ? cpuMsOf(rec[l]).toFixed(1) : '—');
        const ratioCells = labels.slice(1).map((l) => {
            const ms = rec[l] ? cpuMsOf(rec[l]) : null;
            if (typeof ms !== 'number' || typeof baseMs !== 'number' || !(baseMs > 0)) return '—';
            return (ms / baseMs).toFixed(2) + 'x';
        });
        md.push(`| ${id} | ${msCells.join(' | ')} | ${ratioCells.join(' | ')} |`);
    }
    md.push('');
    md.push('## Regressions (baseline pass → PR fail)');
    md.push('');
    for (let i = 1; i < results.length; i++) {
        const label = labels[i];
        md.push('### ' + label);
        md.push('');
        let any = false;
        for (const id of layoutIds) {
            const base = byId[id][labels[0]];
            const cur = byId[id][label];
            if (!base || !cur) continue;
            const lines = [];
            for (const c of cur.checks || []) {
                if (c.ok) continue;
                const bc = (base.checks || []).find((x) => x.name === c.name);
                if (bc && !bc.ok) continue;
                for (const msg of failCoords(c)) lines.push(`- ${id} ${c.name}: ${msg}`);
            }
            if (lines.length) {
                any = true;
                md.push(...lines);
            }
        }
        if (!any) md.push('None.');
        md.push('');
        md.push('Worse on a check the baseline already fails:');
        md.push('');
        let worse = false;
        for (const id of layoutIds) {
            const base = byId[id][labels[0]];
            const cur = byId[id][label];
            if (!base || !cur) continue;
            for (const c of cur.checks || []) {
                if (c.ok) continue;
                const bc = (base.checks || []).find((x) => x.name === c.name);
                if (!bc || bc.ok) continue;
                const baseN = (bc.failures || []).length;
                const curN = (c.failures || []).length;
                const baseExt = base.counts && base.counts.extension;
                const curExt = cur.counts && cur.counts.extension;
                const extWorse = c.name === 'completeness' && typeof baseExt === 'number' && typeof curExt === 'number' && curExt < baseExt;
                if (curN > baseN || extWorse) {
                    worse = true;
                    const extra = extWorse ? ` (extensions ${baseExt} → ${curExt})` : '';
                    md.push(`- ${id} ${c.name}: baseline ${baseN} fail(s) → PR ${curN}${extra}`);
                    for (const msg of failCoords(c)) md.push(`  - ${msg}`);
                }
            }
        }
        if (!worse) md.push('None noted.');
        md.push('');
    }
    fs.writeFileSync(path.join(outDir, 'COMPARE.md'), md.join('\n'));
    fs.writeFileSync(path.join(outDir, 'COMPARE.txt'), md.join('\n'));
    console.log('[direct] wrote comparison ' + path.join(outDir, 'COMPARE.md'));
}

async function main() {
    const opts = parseArgs(process.argv);

    if (opts.worker) {
        const engine = load();
        workerPlanOne(opts, engine);
        return;
    }

    const engine = load();
    console.log(`[direct] official engine ${ENGINE_VERSIONS.engine} common ${ENGINE_VERSIONS.common} driver ${ENGINE_VERSIONS.driver} PathFinder native v${ENGINE_VERSIONS.pathFinderBinary}`);

    if (opts.package) {
        const stampNow = stamp();
        const root = opts.out || `/dojo/results/construction-package-${stampNow}`;
        fs.mkdirSync(root, {recursive: true});
        const liveDir = opts.liveDir || '/dojo/results/construction-ext-live-20261116-170715';
        const cmpJs = '/dojo/results/compare-offline.js';
        function runCompare(baseDir, outDir, pairs) {
            const {spawnSync} = require('child_process');
            const args = [cmpJs, baseDir, outDir].concat(pairs);
            console.log('[direct] compare-offline ' + args.slice(1).join(' '));
            const r = spawnSync(process.execPath, args, {stdio: 'inherit'});
            if (r.status) throw new Error('compare-offline exited ' + r.status);
        }
        async function mk(label, botDir, outName) {
            console.log(`[direct] PACKAGE suite ${label} -> ${path.join(root, outName)}`);
            const r = await runSuite(Object.assign({}, opts, {
                botDir, label, out: path.join(root, outName), liveDir,
            }), engine);
            return {label, rows: r.rows, meta: r.meta, outDir: r.outDir};
        }
        const baseA = await mk('baseline', '/dojo/construction/vendor/SlothBot', 'baseline-a');
        const baseB = await mk('baseline-b', '/dojo/construction/vendor/SlothBot', 'baseline-b');
        const selfDir = path.join(root, 'selfcheck');
        runCompare(baseA.outDir, selfDir, ['baseline-b', baseB.outDir]);
        console.log('[direct] PACKAGE self-check written ' + selfDir);
        const pr100 = await mk('pr100', '/dojo/construction/vendor-pr100/SlothBot', 'pr100');
        const pr103 = await mk('pr103', '/dojo/construction/vendor-pr103/SlothBot', 'pr103');
        runCompare(baseA.outDir, root, ['pr100', pr100.outDir, 'pr103', pr103.outDir]);
        fs.writeFileSync(path.join(root, 'PACKAGE.txt'), [
            'package e2e (planner-only cpuMs + maxTickCpu 1.5x, ramparts 1.5x)',
            'root: ' + root,
            'baseline-a: ' + (baseA.meta.sha || '').split('\n')[0],
            'baseline-b: ' + (baseB.meta.sha || '').split('\n')[0],
            'pr100: ' + (pr100.meta.sha || '').split('\n')[0],
            'pr103: ' + (pr103.meta.sha || '').split('\n')[0],
            'selfcheck: ' + selfDir,
            'compare: ' + path.join(root, 'COMPARE.md'),
        ].join('\n') + '\n');
        console.log('[direct] PACKAGE done -> ' + root);
        return;
    }
    if (opts.all) {
        const stampNow = stamp();
        const suites = [
            {label: 'fabdf26e', botDir: '/dojo/construction/vendor/SlothBot'},
            {label: 'pr100', botDir: '/dojo/construction/vendor-pr100/SlothBot'},
            {label: 'pr103', botDir: '/dojo/construction/vendor-pr103/SlothBot'},
        ];
        const root = opts.out || `/dojo/results/construction-direct-all-${stampNow}`;
        fs.mkdirSync(root, {recursive: true});
        const results = [];
        for (const s of suites) {
            const r = await runSuite(Object.assign({}, opts, {
                botDir: s.botDir,
                label: s.label,
                out: path.join(root, s.label),
                liveDir: s.label === 'fabdf26e' ? (opts.liveDir || '/dojo/results/construction-ext-live-20261116-170715') : null,
            }), engine);
            results.push({label: s.label, rows: r.rows, meta: r.meta, outDir: r.outDir});
        }
        applyRelativeCpu(results);
        compareSuites(results, root);
        console.log('[direct] ALL done -> ' + root);
        return;
    }

    const r = await runSuite(opts, engine);
    return r;
}

main().catch((e) => {
    console.error(e && e.stack || e);
    process.exit(1);
});
