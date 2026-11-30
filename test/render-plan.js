#!/usr/bin/env node
/*
 * Write PNG + ASCII renders of planned layouts into test/renders/.
 *
 *   node test/render-plan.js --from-dir /tmp/cd-pr5
 *   node test/render-plan.js --from-dir /tmp/cd-pr5 shard0-E7N7 shard0-W1N1 gen-narrow-valley
 */
'use strict';

const fs = require('fs');
const path = require('path');
const zlib = require('zlib');

const ROOT = path.join(__dirname, '..');
const OUT = path.join(__dirname, 'renders');
const DEFAULTS = ['shard0-E7N7', 'shard0-W1N1', 'gen-narrow-valley'];

const COLOR = {
    wall: [28, 28, 28],
    swamp: [36, 70, 40],
    plain: [42, 42, 42],
    rampart: [70, 120, 180],
    constructedWall: [90, 90, 90],
    road: [110, 110, 110],
    extension: [210, 190, 70],
    spawn: [220, 70, 70],
    storage: [240, 240, 240],
    terminal: [190, 130, 50],
    link: [70, 210, 230],
    container: [170, 110, 50],
    factory: [210, 80, 160],
    tower: [230, 150, 50],
    lab: [70, 210, 90],
    powerSpawn: [170, 80, 230],
    nuker: [230, 50, 50],
    observer: [180, 180, 230],
    hub: [255, 255, 255],
};

const GLYPH = {
    spawn: 'P', storage: 'S', terminal: 'M', link: 'L', container: 'C',
    factory: 'F', tower: 'T', lab: 'B', powerSpawn: 'W', nuker: 'N',
    observer: 'O', extension: 'e', road: '.', rampart: '#',
    constructedWall: 'x', hub: '@',
};

function parseArgs(argv) {
    const opts = {fromDir: null, ids: []};
    for (let i = 2; i < argv.length; i++) {
        const a = argv[i];
        if (a === '--from-dir') opts.fromDir = path.resolve(argv[++i]);
        else if (a === '--out') opts.out = path.resolve(argv[++i]);
        else opts.ids.push(a);
    }
    if (!opts.ids.length) opts.ids = DEFAULTS.slice();
    opts.out = opts.out || OUT;
    return opts;
}

function crc32(buf) {
    return zlib.crc32(buf) >>> 0;
}

function chunk(tag, body) {
    const tb = Buffer.concat([Buffer.from(tag), body]);
    const out = Buffer.alloc(8 + tb.length);
    out.writeUInt32BE(body.length, 0);
    tb.copy(out, 4);
    out.writeUInt32BE(crc32(tb), 4 + tb.length);
    return out;
}

function writePng(file, pixels, w, h) {
    const raw = Buffer.alloc((w * 3 + 1) * h);
    for (let y = 0; y < h; y++) {
        const row = y * (w * 3 + 1);
        raw[row] = 0;
        pixels.copy(raw, row + 1, y * w * 3, (y + 1) * w * 3);
    }
    const ihdr = Buffer.alloc(13);
    ihdr.writeUInt32BE(w, 0);
    ihdr.writeUInt32BE(h, 4);
    ihdr[8] = 8;
    ihdr[9] = 2;
    const png = Buffer.concat([
        Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
        chunk('IHDR', ihdr),
        chunk('IDAT', zlib.deflateSync(raw, {level: 9})),
        chunk('IEND', Buffer.alloc(0)),
    ]);
    fs.writeFileSync(file, png);
}

function terrainAt(terrain, x, y) {
    if (typeof terrain === 'string') return Number(terrain[y * 50 + x] || 0);
    if (terrain && typeof terrain.get === 'function') return terrain.get(x, y);
    return 0;
}

function render(planned, catalog) {
    const src = (catalog || []).find((l) => l.id === planned.layoutId || l.room === planned.room) || {};
    const terrain = src.terrain || planned.terrain;
    const objects = planned.objects || [];
    const hub = planned.hub || (planned.plan && planned.plan.anchors && planned.plan.anchors.hub);
    const scale = 8;
    const pixels = Buffer.alloc(50 * 50 * 3 * scale * scale);
    const put = (x, y, rgb) => {
        for (let sy = 0; sy < scale; sy++) {
            for (let sx = 0; sx < scale; sx++) {
                const px = x * scale + sx;
                const py = y * scale + sy;
                const i = (py * 50 * scale + px) * 3;
                pixels[i] = rgb[0];
                pixels[i + 1] = rgb[1];
                pixels[i + 2] = rgb[2];
            }
        }
    };
    const grid = [];
    for (let y = 0; y < 50; y++) {
        let row = '';
        for (let x = 0; x < 50; x++) {
            const code = terrainAt(terrain, x, y);
            let rgb = COLOR.plain;
            let ch = ' ';
            if (code === 1) { rgb = COLOR.wall; ch = ' '; }
            else if (code === 2) { rgb = COLOR.swamp; ch = '~'; }
            put(x, y, rgb);
            grid.push({x, y, ch});
            row += ch;
        }
        grid[grid.length - 1].row = row;
    }
    const pri = {rampart: 1, constructedWall: 2, road: 3, extension: 4};
    const cell = Array(2500);
    for (let i = 0; i < objects.length; i++) {
        const o = objects[i];
        if (!o || o.x == null) continue;
        const k = o.y * 50 + o.x;
        const p = pri[o.type] || 9;
        if (!cell[k] || p >= (pri[cell[k].type] || 8)) cell[k] = o;
    }
    if (hub) cell[hub.y * 50 + hub.x] = {type: 'hub', x: hub.x, y: hub.y};
    const lines = [];
    for (let y = 0; y < 50; y++) {
        let row = '';
        for (let x = 0; x < 50; x++) {
            const code = terrainAt(terrain, x, y);
            let ch = code === 1 ? ' ' : code === 2 ? '~' : ' ';
            const o = cell[y * 50 + x];
            if (o) {
                ch = GLYPH[o.type] || (o.type && o.type[0]) || '?';
                put(x, y, COLOR[o.type] || [180, 180, 180]);
            }
            row += ch;
        }
        lines.push(row);
    }
    return {pixels, w: 50 * scale, h: 50 * scale, lines, hub, plan: planned.plan};
}

function main() {
    const opts = parseArgs(process.argv);
    const terrains = require(path.join(__dirname, 'construction-direct/lib/terrains.js'));
    const catalog = terrains.loadAll(path.join(__dirname, 'construction-direct/maps'));
    fs.mkdirSync(opts.out, {recursive: true});
    for (const id of opts.ids) {
        let planned = null;
        if (opts.fromDir) {
            const file = path.join(opts.fromDir, 'layouts', id + '.json');
            if (fs.existsSync(file)) planned = JSON.parse(fs.readFileSync(file, 'utf8'));
        }
        if (!planned) {
            console.error('missing planned layout ' + id + ' (pass --from-dir)');
            process.exit(1);
        }
        const view = render(planned, catalog);
        const png = path.join(opts.out, id + '.png');
        const txt = path.join(opts.out, id + '.txt');
        writePng(png, view.pixels, view.w, view.h);
        const hub = view.hub ? view.hub.x + ',' + view.hub.y : '-';
        const mode = (view.plan && view.plan.mode) || '-';
        const variant = view.plan && view.plan.anchors && view.plan.anchors.fastfillVariant;
        fs.writeFileSync(txt, id + ' hub=' + hub + ' mode=' + mode
            + (variant ? ' compact' : '') + '\n' + view.lines.join('\n') + '\n');
        console.log('wrote', png, txt, 'hub=' + hub, 'mode=' + mode);
    }
}

main();
