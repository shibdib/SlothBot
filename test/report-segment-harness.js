/*
 * Report segment harness: node test/report-segment-harness.js
 * Loads module.segmentManager.js against stub Game/RawMemory objects. No Screeps VM.
 */
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const Module = require('module');

const SEG = path.join(__dirname, '..', 'default', 'modules', 'module.segmentManager.js');
const MEMORY_PERSIST = path.join(__dirname, '..', 'default', 'modules', 'module.memoryPersist.js');
const origResolve = Module._resolveFilename;
Module._resolveFilename = function (req, ...rest) {
    if (req === 'module.memoryPersist') return MEMORY_PERSIST;
    return origResolve.call(this, req, ...rest);
};
const CPU_WATCH = path.join(__dirname, '..', 'default', 'modules', 'module.cpuWatch.js');
const ENERGY_TRACKER = path.join(__dirname, '..', 'default', 'modules', 'module.energyTracker.js');
const REPORT_ID = 33;

global.REPORT_SEGMENT = REPORT_ID;
global.Game = {time: 1};
let writes = [];

// Records every assignment to segment 33 so tests can count RawMemory writes.
function fakeRawMemory() {
    const store = {};
    const segments = new Proxy(store, {
        set(target, key, value) {
            if (String(key) === String(REPORT_ID)) writes.push({tick: global.Game.time, value});
            target[key] = value;
            return true;
        },
    });
    return {
        segments,
        setActiveSegments() {},
        setPublicSegments() {},
        setDefaultPublicSegment() {},
    };
}

// Fresh heap (global._segBroker) and fresh RawMemory for each test.
function fresh(tick) {
    delete require.cache[require.resolve(SEG)];
    delete global._segBroker;
    global.RawMemory = fakeRawMemory();
    global.Game.time = tick;
    writes = [];
    return require(SEG);
}

function lastWritten() {
    return JSON.parse(writes[writes.length - 1].value);
}

const tests = [];
function test(name, fn) {
    tests.push({name, fn});
}

// (a) Both reporters must use the real segment manager module name.
test('reporters require module.segmentManager', () => {
    const files = [CPU_WATCH, ENERGY_TRACKER];
    for (const file of files) {
        const src = fs.readFileSync(file, 'utf8');
        assert.ok(src.includes("require('module.segmentManager')"), file + ' must require module.segmentManager');
        assert.ok(!src.includes("require('segmentManager')"), file + ' must not require segmentManager');
    }
});

// (1) The 50KB cap keeps the newest entries and drops the oldest.
test('50KB cap keeps the newest lines and drops the oldest', () => {
    const seg = fresh(1000);
    const pad = 'x'.repeat(200);
    for (let i = 0; i < 1000; i++) seg.reportLog('Ec', `[Ec] line ${i} ${pad}`);
    seg.pinActive();

    assert.ok(writes.length === 1, 'expected one write');
    assert.ok(writes[0].value.length <= 50000, 'segment exceeds 50KB');
    const data = lastWritten();
    assert.strictEqual(data.v, 1);
    assert.strictEqual(data.u, 1000);
    assert.ok(data.lines.length < 1000, 'oldest lines were not dropped');

    const nums = data.lines.map((l) => Number(/line (\d+) /.exec(l)[1]));
    assert.strictEqual(nums[nums.length - 1], 999, 'newest line missing');
    assert.ok(nums[0] > 0, 'oldest line still present');
    for (let i = 1; i < nums.length; i++) {
        assert.strictEqual(nums[i], nums[i - 1] + 1, 'kept lines are not contiguous');
    }
});

// (2) Chronological order and the "<tick> <tag> <line>" format.
test('lines are chronological and use "<tick> <tag> <line>"', () => {
    const seg = fresh(200);
    seg.reportLog('NT', '[NT] t200 449/292 a283 r24 c465 b10000.');
    seg.reportLog('SP', '[SP] t200 300/20 a10');
    seg.pinActive();

    global.Game.time = 201;
    seg.reportLog('TO', '[TO] -3 before 201 last 12.0/20 b9000->9100');
    seg.pinActive();

    const data = lastWritten();
    assert.deepStrictEqual(data.lines, [
        '200 NT [NT] t200 449/292 a283 r24 c465 b10000.',
        '200 SP [SP] t200 300/20 a10',
        '201 TO [TO] -3 before 201 last 12.0/20 b9000->9100',
    ]);

    const fmt = /^(\d+) (NT|SP|TO|C|Cr|Ch|Cc|E|Ec|Er)\d* \[/;
    let prev = -1;
    for (const l of data.lines) {
        const m = fmt.exec(l);
        assert.ok(m, 'bad format: ' + l);
        assert.ok(Number(m[1]) >= prev, 'lines out of order');
        prev = Number(m[1]);
    }
});

// (3) Several logs in one Game.time produce one RawMemory write with every line.
test('several reportLog calls in one tick make one RawMemory write', () => {
    const seg = fresh(300);
    seg.reportLog('C', '[C] t300 a1');
    seg.reportLog('Cr', '[Cr] rl a');
    seg.reportLog('Ch', '[Ch] hot b');
    seg.pinActive();

    assert.strictEqual(writes.length, 1, 'expected a single write for one tick');
    assert.deepStrictEqual(lastWritten().lines, [
        '300 C [C] t300 a1',
        '300 Cr [Cr] rl a',
        '300 Ch [Ch] hot b',
    ]);

    global.Game.time = 301;
    seg.reportLog('Cc', '[Cc] rooms');
    seg.pinActive();

    assert.strictEqual(writes.length, 2, 'a later tick should write again');
    assert.strictEqual(lastWritten().lines.length, 4);
    assert.strictEqual(lastWritten().u, 301);
});

// No logged lines means no write.
test('no write when nothing was logged', () => {
    const seg = fresh(400);
    seg.pinActive();
    assert.strictEqual(writes.length, 0);
});

// A write blocked by the 10-key save cap stays dirty, asks for segment 33 next tick, then retries.
test('deferred write stays dirty, requests segment 33, and retries next tick', () => {
    const seg = fresh(500);
    for (let id = 50; id < 60; id++) global.RawMemory.segments[id] = 'x';
    seg.reportLog('C', '[C] t500 a1');
    const list = seg.pinActive();

    assert.strictEqual(writes.length, 0, 'write should be deferred by the save cap');
    assert.ok(list.indexOf(REPORT_ID) >= 0, 'segment 33 should be requested for next tick');

    for (let id = 50; id < 60; id++) delete global.RawMemory.segments[id];
    global.Game.time = 501;
    seg.pinActive();

    assert.strictEqual(writes.length, 1, 'deferred write should happen on retry');
    const data = lastWritten();
    assert.strictEqual(data.u, 501);
    assert.deepStrictEqual(data.lines, ['500 C [C] t500 a1']);
});

// After a successful flush nothing is stringified or written again until new lines arrive.
test('no second write after a successful flush', () => {
    const seg = fresh(600);
    seg.reportLog('E', '[E] t600 x');
    seg.pinActive();
    seg.pinActive();
    assert.strictEqual(writes.length, 1, 'second pinActive in the same tick must not write');

    global.Game.time = 601;
    seg.pinActive();
    assert.strictEqual(writes.length, 1, 'clean buffer must not write on a later tick');
});

// A flushed report leaves the active set until new lines arrive.
test('report segment is not requested again after a successful flush', () => {
    const seg = fresh(700);
    seg.reportLog('E', '[E] t700 x');
    seg.pinActive();
    assert.strictEqual(writes.length, 1, 'flush wrote once');
    global.Game.time = 701;
    const list = seg.pinActive();
    assert.ok(list.indexOf(REPORT_ID) < 0, 'clean report segment must leave the active set');
});

// The path store trims once through exportPathCache(limit); no shrink loop over the heap cache.
test('storePathing exports a capped subset once and never loops cleanStore', () => {
    const src = fs.readFileSync(SEG, 'utf8');
    assert.ok(src.includes('pc.exportPathCache(CACHE.PATH_CACHE, limit)'), 'capped export call missing');
    const start = src.indexOf('module.exports.storePathing');
    const end = src.indexOf('function cleanStore');
    assert.ok(start >= 0 && end > start, 'storePathing body not found');
    const body = src.slice(start, end);
    assert.ok(!body.includes('cleanStore(CACHE.PATH_CACHE)'), 'storePathing must not clean the heap cache');
    assert.ok(!/while\s*\(/.test(body), 'storePathing must not contain a shrink loop');
});

let failed = 0;
for (const t of tests) {
    try {
        t.fn();
        console.log('ok - ' + t.name);
    } catch (e) {
        failed++;
        console.log('not ok - ' + t.name + '\n  ' + (e && e.message));
    }
}
if (failed) {
    console.log(failed + ' failed');
    process.exitCode = 1;
} else {
    console.log(tests.length + ' passed');
}
