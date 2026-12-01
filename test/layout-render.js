#!/usr/bin/env node
/*
 * ASCII / PPM render of a fastfill stamp or a planned construction-direct layout.
 *
 *   node test/layout-render.js
 *   node test/layout-render.js --rot 1
 *   node test/layout-render.js --layout shard0-E7N7 --bot .
 *   node test/layout-render.js --layout shard0-E7N7 --ppm /tmp/e7n7.ppm
 */
'use strict';

const fs = require('fs');
const path = require('path');

global.STRUCTURE_SPAWN = 'spawn';
global.STRUCTURE_STORAGE = 'storage';
global.STRUCTURE_TERMINAL = 'terminal';
global.STRUCTURE_TOWER = 'tower';
global.STRUCTURE_EXTENSION = 'extension';
global.STRUCTURE_ROAD = 'road';
global.STRUCTURE_LINK = 'link';
global.STRUCTURE_CONTAINER = 'container';
global.STRUCTURE_OBSERVER = 'observer';
global.STRUCTURE_FACTORY = 'factory';
global.STRUCTURE_POWER_SPAWN = 'powerSpawn';
global.STRUCTURE_NUKER = 'nuker';
global.STRUCTURE_LAB = 'lab';
global.STRUCTURE_RAMPART = 'rampart';
global.STRUCTURE_WALL = 'constructedWall';
global.TERRAIN_MASK_WALL = 1;
global.TERRAIN_MASK_SWAMP = 2;
global.RESOURCE_ENERGY = 'energy';

const templates = require(path.join(__dirname, '../default/modules/roomPlanner/planTemplates.js'));
const ext = require(path.join(__dirname, 'construction-direct/lib/extendedChecks.js'));

const GLYPH = {
    hub: '@',
    seat: '+',
    spawn: 'P',
    storage: 'S',
    terminal: 'M',
    link: 'L',
    container: 'C',
    factory: 'F',
    tower: 'T',
    lab: 'B',
    powerSpawn: 'W',
    nuker: 'N',
    observer: 'O',
    extension: 'e',
    road: '.',
    rampart: '#',
    constructedWall: 'x',
};

function parseArgs(argv) {
    const opts = {rot: 0, layout: null, bot: path.join(__dirname, '..'), ppm: null, maxTicks: 300, from: null};
    for (let i = 2; i < argv.length; i++) {
        const a = argv[i];
        const next = () => argv[++i];
        if (a === '--rot') opts.rot = +next() || 0;
        else if (a === '--layout') opts.layout = next();
        else if (a === '--bot') opts.bot = path.resolve(next());
        else if (a === '--ppm') opts.ppm = next();
        else if (a === '--from') opts.from = path.resolve(next());
        else if (a === '--max-ticks') opts.maxTicks = +next() || 300;
    }
    return opts;
}

function glyphFor(kind) {
    return GLYPH[kind] || (kind && kind[0]) || '?';
}

function renderStamp(rot) {
    const geom = templates.geomFor(rot);
    const cells = new Map();
    const put = (p, kind) => {
        cells.set(p.x + ',' + p.y, {x: p.x, y: p.y, kind: kind || p.kind || p.structureType});
    };
    put({x: 0, y: 0}, 'hub');
    geom.seats.forEach((p) => put(p, 'seat'));
    geom.core.forEach((p) => put(p, p.structureType));
    geom.buffers.forEach((p) => put(p, p.structureType));
    geom.towers.forEach((p) => put(p, 'tower'));
    geom.labs.forEach((p) => put(p, 'lab'));
    geom.specials.forEach((p) => put(p, p.structureType));
    geom.cluster.forEach((p) => put(p, 'extension'));
    geom.outer.forEach((p) => put(p, 'extension'));
    geom.roads.forEach((p) => {
        const k = p.x + ',' + p.y;
        if (!cells.has(k)) put(p, 'road');
    });
    let x1 = 0, y1 = 0, x2 = 0, y2 = 0;
    cells.forEach((c) => {
        if (c.x < x1) x1 = c.x;
        if (c.y < y1) y1 = c.y;
        if (c.x > x2) x2 = c.x;
        if (c.y > y2) y2 = c.y;
    });
    const lines = [];
    for (let y = y1; y <= y2; y++) {
        let row = '';
        for (let x = x1; x <= x2; x++) {
            const c = cells.get(x + ',' + y);
            row += c ? glyphFor(c.kind) : ' ';
        }
        lines.push(row);
    }
    return {lines, cells, geom, x1, y1, x2, y2};
}

function renderObjects(objects, terrain, hub) {
    const cells = new Map();
    if (terrain) {
        for (let y = 0; y < 50; y++) {
            for (let x = 0; x < 50; x++) {
                const code = typeof terrain === 'string'
                    ? Number(terrain[y * 50 + x] || 0)
                    : (terrain.get ? terrain.get(x, y) : 0);
                if (code === 1) cells.set(x + ',' + y, {x, y, kind: 'wall'});
                else if (code === 2) cells.set(x + ',' + y, {x, y, kind: 'swamp'});
            }
        }
    }
    for (const o of objects || []) {
        if (!o || o.x == null) continue;
        const pri = {rampart: 1, constructedWall: 2, road: 3, extension: 4}[o.type] || 9;
        const cur = cells.get(o.x + ',' + o.y);
        const curPri = cur ? ({wall: 0, swamp: 0, road: 3, extension: 4}[cur.kind] || 8) : -1;
        if (pri >= curPri) cells.set(o.x + ',' + o.y, {x: o.x, y: o.y, kind: o.type});
    }
    if (hub) cells.set(hub.x + ',' + hub.y, {x: hub.x, y: hub.y, kind: 'hub'});
    let x1 = 49, y1 = 49, x2 = 0, y2 = 0;
    cells.forEach((c) => {
        if (c.kind === 'wall' || c.kind === 'swamp') return;
        if (c.x < x1) x1 = c.x;
        if (c.y < y1) y1 = c.y;
        if (c.x > x2) x2 = c.x;
        if (c.y > y2) y2 = c.y;
    });
    x1 = Math.max(0, x1 - 1);
    y1 = Math.max(0, y1 - 1);
    x2 = Math.min(49, x2 + 1);
    y2 = Math.min(49, y2 + 1);
    const lines = [];
    for (let y = y1; y <= y2; y++) {
        let row = '';
        for (let x = x1; x <= x2; x++) {
            const c = cells.get(x + ',' + y);
            if (!c) row += ' ';
            else if (c.kind === 'wall') row += ' ';
            else if (c.kind === 'swamp') row += '~';
            else row += glyphFor(c.kind);
        }
        lines.push(row);
    }
    return {lines, x1, y1, x2, y2};
}

function writePpm(file, lines) {
    const COLOR = {
        ' ': [30, 30, 30],
        '~': [40, 70, 40],
        '.': [90, 90, 90],
        '#': [70, 120, 180],
        x: [80, 80, 80],
        e: [200, 180, 60],
        P: [220, 80, 80],
        S: [240, 240, 240],
        M: [180, 120, 40],
        L: [80, 200, 220],
        C: [160, 100, 40],
        F: [200, 80, 160],
        T: [220, 140, 40],
        B: [80, 200, 80],
        W: [160, 80, 220],
        N: [220, 40, 40],
        O: [180, 180, 220],
        '+': [255, 255, 80],
        '@': [255, 255, 255],
    };
    const h = lines.length;
    const w = lines.reduce((m, r) => Math.max(m, r.length), 0);
    const scale = 8;
    const rows = ['P3', `${w * scale} ${h * scale}`, '255'];
    for (let y = 0; y < h; y++) {
        const line = lines[y] || '';
        for (let sy = 0; sy < scale; sy++) {
            const pix = [];
            for (let x = 0; x < w; x++) {
                const rgb = COLOR[line[x] || ' '] || [120, 120, 120];
                for (let sx = 0; sx < scale; sx++) pix.push(rgb[0], rgb[1], rgb[2]);
            }
            rows.push(pix.join(' '));
        }
    }
    fs.writeFileSync(file, rows.join('\n') + '\n');
}

function printStandoff(layout, objects, plan) {
    const r = ext.checkRampartStandoff(layout, objects, plan);
    const a = ext.checkHaulerAccess(layout, objects, plan);
    const u = ext.checkUnfilledHaulerAccess(layout, objects, plan);
    const k = ext.checkKeyPathsOpen(layout, objects, plan);
    const e = ext.checkExitRoads(layout, objects, plan);
    const n = ext.checkNoEnclosedRoads(layout, objects, plan);
    const s = ext.checkInsideSeal(layout, objects, plan);
    console.log('inside-seal', s.ok ? 'PASS' : 'FAIL', JSON.stringify(s.metrics));
    console.log('rampart-standoff', r.ok ? 'PASS' : 'FAIL');
    const types = Object.keys(r.metrics.byType || {}).sort();
    if (types.length) {
        console.log('type        min  n');
        for (const t of types) {
            const m = r.metrics.byType[t];
            console.log((t + '          ').slice(0, 12) + String(m.min).padStart(3) + ' ' + String(m.n).padStart(3));
        }
    }
    console.log('hauler-access', a.ok ? 'PASS' : 'FAIL',
        'maxHops=' + a.metrics.maxHops, 'unreachable=' + a.metrics.unreachable,
        'extensions=' + a.metrics.extensions, 'filled=' + a.metrics.filled);
    console.log('unfilled-hauler-access', u.ok ? 'PASS' : 'FAIL',
        'checked=' + u.metrics.checked, 'maxHops=' + u.metrics.maxHops,
        'noRoad=' + u.metrics.noRoad, 'unreachable=' + u.metrics.unreachable);
    console.log('key-paths-open', k.ok ? 'PASS' : 'FAIL',
        'checked=' + k.metrics.checked, 'maxGrowth=' + k.metrics.maxGrowth,
        'slack=' + k.metrics.slack);
    console.log('exit-roads', e.ok ? 'PASS' : 'FAIL',
        'sides=' + e.metrics.sides, 'paved=' + e.metrics.paved);
    console.log('no-enclosed-roads', n.ok ? 'PASS' : 'FAIL',
        'roads=' + n.metrics.roads, 'enclosed=' + n.metrics.enclosed);
}

function main() {
    const opts = parseArgs(process.argv);
    if (!opts.layout && !opts.from) {
        const stamp = renderStamp(opts.rot);
        console.log('fastfill stamp rot=' + opts.rot
            + ' bbox=' + (stamp.x2 - stamp.x1 + 1) + 'x' + (stamp.y2 - stamp.y1 + 1)
            + ' seats=' + stamp.geom.seats.length
            + ' ext=' + (stamp.geom.cluster.length + stamp.geom.outer.length)
            + ' towers=' + stamp.geom.towers.length
            + ' labs=' + stamp.geom.labs.length);
        console.log(stamp.lines.join('\n'));
        if (opts.ppm) writePpm(opts.ppm, stamp.lines);
        return;
    }
    const terrains = require(path.join(__dirname, 'construction-direct/lib/terrains.js'));
    const layoutsDir = path.join(__dirname, 'construction-direct');
    const catalog = terrains.loadAll(path.join(layoutsDir, 'maps'));
    let layout = null;
    if (opts.from && fs.existsSync(opts.from)) {
        const planned = JSON.parse(fs.readFileSync(opts.from, 'utf8'));
        const src = catalog.find((l) => l.id === planned.layoutId || l.id === opts.layout
            || l.room === planned.room);
        layout = Object.assign({}, src || {}, planned);
        if (!opts.layout) opts.layout = planned.layoutId;
    } else {
        layout = catalog.find((l) => l.id === opts.layout || l.room === opts.layout);
        if (!layout) {
            const file = path.join(layoutsDir, 'layouts', opts.layout + '.json');
            if (fs.existsSync(file)) layout = JSON.parse(fs.readFileSync(file, 'utf8'));
        }
    }
    if (!layout) {
        console.error('layout not found: ' + opts.layout);
        process.exit(1);
    }
    let objects;
    let plan;
    let hub;
    let ticks;
    let cpuMs;
    if (layout.objects && Array.isArray(layout.objects) && layout.objects.length) {
        objects = layout.objects;
        plan = layout.plan;
        hub = layout.hub || (plan && plan.anchors && plan.anchors.hub);
        ticks = layout.ticks;
        cpuMs = layout.cpuMs;
    } else {
        const {planLayout} = require(path.join(__dirname, 'construction-direct/planDirect.js'));
        const {load} = require(path.join(__dirname, 'construction-direct/officialEngine.js'));
        const engine = load();
        const planned = planLayout(layout, {
            botDir: opts.bot,
            maxTicks: opts.maxTicks,
            cpuLimit: 300,
            _engine: engine,
        });
        objects = planned.objects || [];
        plan = planned.plan;
        hub = planned.hub;
        ticks = planned.ticks;
        cpuMs = planned.cpuMs;
    }
    const view = renderObjects(objects, layout.terrain, hub);
    console.log((layout.id || opts.layout) + ' hub=' + (hub ? hub.x + ',' + hub.y : 'none')
        + ' mode=' + ((plan && plan.mode) || '-')
        + ' ticks=' + ticks
        + ' cpuMs=' + (cpuMs && cpuMs.toFixed ? cpuMs.toFixed(1) : cpuMs));
    console.log(view.lines.join('\n'));
    printStandoff(layout, objects, plan);
    if (opts.ppm) writePpm(opts.ppm, view.lines);
}

main();
