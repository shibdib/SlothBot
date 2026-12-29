'use strict';
/*
 * Regression harness: per-room grafana keys (cpu, sites, siteProgress,
 * ctrlDelta, droppedEnergy, lastSpawnAgo). Run with: node test/telemetry-roomhealth-harness.js
 */
const assert = require('assert');
const fs = require('fs');
const path = require('path');

const ROOT = path.join(__dirname, '..');
const GRAFANA = path.join(ROOT, 'default', 'modules', 'module.grafana.js');
const MONITOR = path.join(ROOT, 'default', 'modules', 'module.monitor.js');

function stub() {
    const fn = () => stub();
    return new Proxy(fn, {
        get: (t, k) => (k === Symbol.toPrimitive ? () => 0 : stub()),
        apply: () => stub(),
        construct: () => stub(),
    });
}

const cache = {};
const real = {
    'module.monitor': () => cache.monitor || (cache.monitor = loadFile(MONITOR)),
    // Preserve num()'s numeric behavior; the generic stub would coerce every
    // construction-progress and dropped-energy sum to zero.
    'module.grafanaUtil': () => ({
        num: value => typeof value === 'number' && isFinite(value) ? value : 0,
    }),
};

function req(name) {
    return real[name] ? real[name]() : stub();
}

function loadFile(file) {
    const src = fs.readFileSync(file, 'utf8');
    const mod = {exports: {}};
    const fn = new Function('require', 'module', 'exports', 'global', src);
    fn(req, mod, mod.exports, globalThis);
    return mod.exports;
}

globalThis.Game = {time: 1000, rooms: {}};
globalThis.ROOM_CPU_ARRAY = {E1N1: [10, 20, 30]};

const grafana = loadFile(GRAFANA);
const roomExtras = grafana._test && grafana._test.roomExtras;
assert.strictEqual(typeof roomExtras, 'function', 'roomExtras must be exported via _test');

const ALLOWED = ['cpu', 'sites', 'siteProgress', 'ctrlDelta', 'droppedEnergy', 'lastSpawnAgo'];

function room(opts) {
    return Object.assign({constructionSites: [], droppedEnergy: []}, opts || {});
}

let failed = 0;
function test(name, fn) {
    try {
        fn();
        console.log('ok   ' + name);
    } catch (e) {
        failed++;
        console.log('FAIL ' + name + ': ' + (e && e.message));
    }
}

test('cpu is the ROOM_CPU_ARRAY average', () => {
    const out = roomExtras(room(), 'E1N1', null, 6, 0, 0);
    assert.strictEqual(out.cpu, 20);
});

test('cpu omitted when no sample exists', () => {
    const out = roomExtras(room(), 'E9N9', null, 6, 0, 0);
    assert.strictEqual('cpu' in out, false);
});

test('sites and siteProgress skip sites not ours', () => {
    const r = room({constructionSites: [
        {my: true, progress: 300}, {my: true, progress: 200}, {my: false, progress: 9999},
    ]});
    const out = roomExtras(r, 'E1N1', null, 6, 0, 0);
    assert.strictEqual(out.sites, 2);
    assert.strictEqual(out.siteProgress, 500);
});

test('sites with zero progress keep siteProgress 0', () => {
    const r = room({constructionSites: [{my: true, progress: 0}]});
    const out = roomExtras(r, 'E1N1', null, 6, 0, 0);
    assert.strictEqual(out.sites, 1);
    assert.strictEqual(out.siteProgress, 0);
});

test('no sites: sites 0 and siteProgress omitted', () => {
    const out = roomExtras(room(), 'E1N1', null, 6, 0, 0);
    assert.strictEqual(out.sites, 0);
    assert.strictEqual('siteProgress' in out, false);
});

test('droppedEnergy sums amounts of energy piles', () => {
    const r = room({droppedEnergy: [{amount: 50}, {amount: 25}]});
    const out = roomExtras(r, 'E1N1', null, 6, 0, 0);
    assert.strictEqual(out.droppedEnergy, 75);
});

test('droppedEnergy reuses prev when the grafana slice is tight', () => {
    const r = room({droppedEnergy: [{amount: 99}]});
    const slice = {over() { return false; }, remain() { return 1; }};
    const out = roomExtras(r, 'E9N9', null, 6, 0, 0, slice, {droppedEnergy: 12});
    assert.strictEqual(out.droppedEnergy, 12);
});

test('ctrlDelta is progress minus previous same-level sample', () => {
    const out = roomExtras(room(), 'E1N1', {p: 1000, l: 6}, 6, 1500, 0);
    assert.strictEqual(out.ctrlDelta, 500);
});

test('ctrlDelta omitted at RCL8', () => {
    const out = roomExtras(room(), 'E1N1', {p: 1000, l: 8}, 8, 1500, 0);
    assert.strictEqual('ctrlDelta' in out, false);
});

test('ctrlDelta omitted when level changed or no prior sample', () => {
    assert.strictEqual('ctrlDelta' in roomExtras(room(), 'E1N1', {p: 1000, l: 5}, 6, 1500, 0), false);
    assert.strictEqual('ctrlDelta' in roomExtras(room(), 'E1N1', null, 6, 1500, 0), false);
});

test('lastSpawnAgo is Game.time minus last spawn tick', () => {
    const out = roomExtras(room(), 'E1N1', null, 6, 0, 990);
    assert.strictEqual(out.lastSpawnAgo, 10);
});

test('lastSpawnAgo omitted when no spawn was ever seen', () => {
    const out = roomExtras(room(), 'E1N1', null, 6, 0, 0);
    assert.strictEqual('lastSpawnAgo' in out, false);
});

test('only the new keys are emitted (existing keys untouched)', () => {
    const r = room({constructionSites: [{my: true, progress: 1}], droppedEnergy: [{amount: 2}]});
    const out = roomExtras(r, 'E1N1', {p: 1, l: 6}, 6, 2, 995);
    Object.keys(out).forEach(k => assert.ok(ALLOWED.indexOf(k) >= 0, 'unexpected key ' + k));
});

test('missing room: no sites, droppedEnergy, or cpu', () => {
    const out = roomExtras(undefined, 'E2N2', null, 6, 0, 0);
    assert.strictEqual('sites' in out, false);
    assert.strictEqual('droppedEnergy' in out, false);
    assert.strictEqual('cpu' in out, false);
});

test('droppedEnergy is measured zero when room has no piles', () => {
    const out = roomExtras(room(), 'E9N9', null, 6, 0, 0);
    assert.strictEqual(out.droppedEnergy, 0);
});

test('throwing constructionSites getter omits sites but keeps droppedEnergy', () => {
    const r = {droppedEnergy: [{amount: 7}]};
    Object.defineProperty(r, 'constructionSites', {get: () => { throw new Error('no vision'); }});
    const out = roomExtras(r, 'E1N1', null, 6, 0, 0);
    assert.strictEqual('sites' in out, false);
    assert.strictEqual('siteProgress' in out, false);
    assert.strictEqual(out.droppedEnergy, 7);
    assert.strictEqual(out.cpu, 20);
});

test('throwing droppedEnergy getter omits droppedEnergy but keeps sites', () => {
    const r = {constructionSites: [{my: true, progress: 5}]};
    Object.defineProperty(r, 'droppedEnergy', {get: () => { throw new Error('no vision'); }});
    const out = roomExtras(r, 'E9N9', null, 6, 0, 0);
    assert.strictEqual(out.sites, 1);
    assert.strictEqual(out.siteProgress, 5);
    assert.strictEqual('droppedEnergy' in out, false);
});

test('lastSpawnAgo omitted when tick is in the future', () => {
    const out = roomExtras(room(), 'E1N1', null, 6, 0, Game.time + 10);
    assert.strictEqual('lastSpawnAgo' in out, false);
});

test('ctrlDelta omitted when progress is not finite', () => {
    const out = roomExtras(room(), 'E1N1', {p: 1000, l: 6}, 6, NaN, 0);
    assert.strictEqual('ctrlDelta' in out, false);
});

test('cpu omitted when ROOM_CPU_ARRAY entry is not an array', () => {
    globalThis.ROOM_CPU_ARRAY.E5N5 = 'abc';
    try {
        const out = roomExtras(room(), 'E5N5', null, 6, 0, 0);
        assert.strictEqual('cpu' in out, false);
    } finally {
        delete globalThis.ROOM_CPU_ARRAY.E5N5;
    }
});

test('cpu averages only finite numeric samples', () => {
    globalThis.ROOM_CPU_ARRAY.E6N6 = [10, NaN, Infinity, 20, '30'];
    try {
        const out = roomExtras(room(), 'E6N6', null, 6, 0, 0);
        assert.strictEqual(out.cpu, 15);
    } finally {
        delete globalThis.ROOM_CPU_ARRAY.E6N6;
    }
});

if (failed) {
    console.log(failed + ' test(s) failed');
    process.exitCode = 1;
} else {
    console.log('all roomhealth tests passed');
}
