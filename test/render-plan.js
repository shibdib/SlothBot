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
const SCALE = 16;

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
    seat: [255, 160, 220],
};

const GLYPH = {
    spawn: 'P', storage: 'S', terminal: 'M', link: 'L', container: 'C',
    factory: 'F', tower: 'T', lab: 'B', powerSpawn: 'W', nuker: 'N',
    observer: 'O', extension: 'e', road: '.', rampart: '#',
    constructedWall: 'x', hub: '@', seat: 's',
};

const LEGEND = [
    ['link', 'link'],
    ['container', 'container'],
    ['seat', 'filler seat'],
    ['extension', 'extension'],
    ['spawn', 'spawn'],
    ['tower', 'tower'],
    ['storage', 'storage'],
    ['terminal', 'terminal'],
    ['lab', 'lab'],
    ['rampart', 'rampart'],
    ['constructedWall', 'wall'],
    ['road', 'road'],
];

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

// 5x7 caps for legend labels. Bits are rows, LSB is the left pixel.
const FONT = {
    ' ': [0, 0, 0, 0, 0, 0, 0],
    A: [0x0e, 0x11, 0x11, 0x1f, 0x11, 0x11, 0x11],
    B: [0x1e, 0x11, 0x11, 0x1e, 0x11, 0x11, 0x1e],
    C: [0x0e, 0x11, 0x10, 0x10, 0x10, 0x11, 0x0e],
    D: [0x1e, 0x11, 0x11, 0x11, 0x11, 0x11, 0x1e],
    E: [0x1f, 0x10, 0x10, 0x1e, 0x10, 0x10, 0x1f],
    F: [0x1f, 0x10, 0x10, 0x1e, 0x10, 0x10, 0x10],
    G: [0x0e, 0x11, 0x10, 0x17, 0x11, 0x11, 0x0e],
    H: [0x11, 0x11, 0x11, 0x1f, 0x11, 0x11, 0x11],
    I: [0x1f, 0x04, 0x04, 0x04, 0x04, 0x04, 0x1f],
    K: [0x11, 0x12, 0x14, 0x18, 0x14, 0x12, 0x11],
    L: [0x10, 0x10, 0x10, 0x10, 0x10, 0x10, 0x1f],
    M: [0x11, 0x1b, 0x15, 0x15, 0x11, 0x11, 0x11],
    N: [0x11, 0x19, 0x15, 0x13, 0x11, 0x11, 0x11],
    O: [0x0e, 0x11, 0x11, 0x11, 0x11, 0x11, 0x0e],
    P: [0x1e, 0x11, 0x11, 0x1e, 0x10, 0x10, 0x10],
    R: [0x1e, 0x11, 0x11, 0x1e, 0x14, 0x12, 0x11],
    S: [0x0e, 0x11, 0x10, 0x0e, 0x01, 0x11, 0x0e],
    T: [0x1f, 0x04, 0x04, 0x04, 0x04, 0x04, 0x04],
    U: [0x11, 0x11, 0x11, 0x11, 0x11, 0x11, 0x0e],
    W: [0x11, 0x11, 0x11, 0x15, 0x15, 0x1b, 0x11],
    X: [0x11, 0x11, 0x0a, 0x04, 0x0a, 0x11, 0x11],
    Y: [0x11, 0x11, 0x0a, 0x04, 0x04, 0x04, 0x04],
};

function drawChar(setPx, x0, y0, ch, rgb) {
    const glyph = FONT[ch] || FONT[ch.toUpperCase()] || FONT.X;
    for (let row = 0; row < 7; row++) {
        const bits = glyph[row];
        for (let col = 0; col < 5; col++) {
            if (bits & (1 << (4 - col))) setPx(x0 + col, y0 + row, rgb);
        }
    }
}

function drawLabel(setPx, x0, y0, text, rgb) {
    let x = x0;
    const s = String(text).toUpperCase();
    for (let i = 0; i < s.length; i++) {
        drawChar(setPx, x, y0, s[i], rgb);
        x += 6;
    }
}

function render(planned, catalog) {
    const src = (catalog || []).find((l) => l.id === planned.layoutId || l.room === planned.room) || {};
    const terrain = src.terrain || planned.terrain;
    const objects = planned.objects || [];
    const hub = planned.hub || (planned.plan && planned.plan.anchors && planned.plan.anchors.hub);
    const seats = (planned.plan && planned.plan.anchors && planned.plan.anchors.seats) || [];
    const scale = SCALE;
    const mapW = 50 * scale;
    const mapH = 50 * scale;
    const legendW = 160;
    const w = mapW + legendW;
    const h = mapH;
    const pixels = Buffer.alloc(w * h * 3, 18);
    const setPx = (x, y, rgb) => {
        if (x < 0 || y < 0 || x >= w || y >= h) return;
        const i = (y * w + x) * 3;
        pixels[i] = rgb[0];
        pixels[i + 1] = rgb[1];
        pixels[i + 2] = rgb[2];
    };
    const put = (x, y, rgb) => {
        for (let sy = 0; sy < scale; sy++) {
            for (let sx = 0; sx < scale; sx++) {
                setPx(x * scale + sx, y * scale + sy, rgb);
            }
        }
    };
    for (let y = 0; y < 50; y++) {
        for (let x = 0; x < 50; x++) {
            const code = terrainAt(terrain, x, y);
            let rgb = COLOR.plain;
            if (code === 1) rgb = COLOR.wall;
            else if (code === 2) rgb = COLOR.swamp;
            put(x, y, rgb);
        }
    }
    const pri = {rampart: 1, constructedWall: 2, road: 3, extension: 4, seat: 5};
    const cell = Array(2500);
    for (let i = 0; i < seats.length; i++) {
        const s = seats[i];
        if (!s || s.x == null) continue;
        cell[s.y * 50 + s.x] = {type: 'seat', x: s.x, y: s.y};
    }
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
    const white = [230, 230, 230];
    drawLabel(setPx, mapW + 8, 8, 'LEGEND', white);
    for (let i = 0; i < LEGEND.length; i++) {
        const key = LEGEND[i][0];
        const label = LEGEND[i][1];
        const y = 24 + i * 20;
        const rgb = COLOR[key] || [180, 180, 180];
        for (let dy = 0; dy < 12; dy++) {
            for (let dx = 0; dx < 12; dx++) setPx(mapW + 8 + dx, y + dy, rgb);
        }
        drawLabel(setPx, mapW + 24, y + 2, label, white);
    }
    const legendTxt = LEGEND.map((e) => GLYPH[e[0]] + ' ' + e[1]).join('\n');
    return {pixels, w, h, lines, hub, plan: planned.plan, legendTxt, scale};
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
            + (variant ? ' compact' : '') + ' scale=' + view.scale + 'px\n'
            + 'legend:\n' + view.legendTxt + '\n\n' + view.lines.join('\n') + '\n');
        console.log('wrote', png, txt, 'hub=' + hub, 'mode=' + mode, 'scale=' + view.scale);
    }
}

main();
