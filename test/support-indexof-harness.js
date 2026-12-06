'use strict';
/*
 * Regression harness for bug-20261202-133813364 ("support.indexOf is not a function").
 * INTEL_INDEX.requestingSupport may be a Set, Array, boolean, undefined, or null.
 * Every helper must accept all of them: no throw, and correct membership.
 */
const assert = require('assert');
const path = require('path');

const {isSupportIterable, supportHas, supportSome, supportEach} = require(
    path.join(__dirname, '..', 'default', 'modules', 'supportList.js')
);

let failed = 0;

function test(name, fn) {
    try {
        fn();
        console.log('PASS ' + name);
    } catch (e) {
        failed++;
        console.error('FAIL ' + name + ': ' + e.message);
    }
}

function shapes() {
    return {
        set: new Set(['E1N1', 'E2N2']),
        array: ['E1N1', 'E2N2'],
        trueValue: true,
        undef: undefined,
        nul: null,
        zero: 0,
        str: 'E1N1',
    };
}

test('supportHas: Set and Array find members and reject strangers', () => {
    const s = shapes();
    assert.strictEqual(supportHas(s.set, 'E1N1'), true);
    assert.strictEqual(supportHas(s.set, 'E9N9'), false);
    assert.strictEqual(supportHas(s.array, 'E2N2'), true);
    assert.strictEqual(supportHas(s.array, 'E9N9'), false);
});

test('supportHas: non-list shapes never throw and report no membership', () => {
    const s = shapes();
    for (const key of ['trueValue', 'undef', 'nul', 'zero', 'str']) {
        assert.doesNotThrow(() => supportHas(s[key], 'E1N1'), key);
        assert.strictEqual(supportHas(s[key], 'E1N1'), false, key);
    }
});

test('supportHas: empty or missing target is never a member', () => {
    const s = shapes();
    assert.strictEqual(supportHas(s.set, undefined), false);
    assert.strictEqual(supportHas(s.array, ''), false);
});

test('supportSome: Set and Array match by predicate', () => {
    const s = shapes();
    assert.strictEqual(supportSome(s.set, (r) => r === 'E2N2'), true);
    assert.strictEqual(supportSome(s.array, (r) => r === 'E2N2'), true);
    assert.strictEqual(supportSome(s.set, (r) => r === 'E9N9'), false);
    assert.strictEqual(supportSome(s.array, (r) => r === 'E9N9'), false);
});

test('supportSome: non-list shapes never throw and never match', () => {
    const s = shapes();
    for (const key of ['trueValue', 'undef', 'nul', 'zero', 'str']) {
        assert.doesNotThrow(() => supportSome(s[key], () => true), key);
        assert.strictEqual(supportSome(s[key], () => true), false, key);
    }
});

test('supportEach: visits every member of a Set and an Array', () => {
    const s = shapes();
    const fromSet = [];
    const fromArray = [];
    supportEach(s.set, (r) => { fromSet.push(r); });
    supportEach(s.array, (r) => { fromArray.push(r); });
    assert.deepStrictEqual(fromSet, ['E1N1', 'E2N2']);
    assert.deepStrictEqual(fromArray, ['E1N1', 'E2N2']);
});

test('supportEach: non-list shapes never throw and visit nothing', () => {
    const s = shapes();
    for (const key of ['trueValue', 'undef', 'nul', 'zero', 'str']) {
        let calls = 0;
        assert.doesNotThrow(() => supportEach(s[key], () => { calls++; }), key);
        assert.strictEqual(calls, 0, key);
    }
});

test('supportEach: returning true stops the walk early', () => {
    const s = shapes();
    const seen = [];
    supportEach(s.set, (r) => { seen.push(r); return true; });
    assert.deepStrictEqual(seen, ['E1N1']);
});

test('observer throttle bypass shape: true support yields no bypass and no throw', () => {
    const s = shapes();
    assert.doesNotThrow(() => supportSome(s.trueValue, () => true));
    assert.strictEqual(supportSome(s.trueValue, () => true), false);
    assert.strictEqual(supportSome(s.set, (r) => r === 'E1N1'), true);
});

test('isSupportIterable: only Set and Array shapes are walkable', () => {
    const s = shapes();
    assert.strictEqual(isSupportIterable(s.set), true);
    assert.strictEqual(isSupportIterable(s.array), true);
    for (const key of ['trueValue', 'undef', 'nul', 'zero', 'str']) {
        assert.doesNotThrow(() => isSupportIterable(s[key]), key);
        assert.strictEqual(isSupportIterable(s[key]), false, key);
    }
});

if (failed) {
    console.error(failed + ' support-indexof harness test(s) failed');
    process.exitCode = 1;
} else {
    console.log('All support-indexof harness tests passed');
}
