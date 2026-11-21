/*
 * G3 pathing cache correctness. No Screeps VM.
 * Run: node test/g3-pathing-harness.js
 */

'use strict';

const fs = require('fs');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');

let failed = 0;
function assert(cond, msg) {
    if (!cond) {
        failed++;
        console.error('FAIL ' + msg);
    }
}

function readSrc(rel) {
    return fs.readFileSync(path.join(ROOT, rel), 'utf8');
}

// Text of a function body, from its header through the matching closing brace.
function bodyOf(src, header) {
    const start = src.indexOf(header);
    if (start < 0) return '';
    const sig = src.indexOf(') {', start);
    if (sig < 0) return '';
    const open = sig + 2;
    let depth = 0;
    for (let i = open; i < src.length; i++) {
        if (src[i] === '{') depth++;
        else if (src[i] === '}') {
            depth--;
            if (depth === 0) return src.slice(open, i + 1);
        }
    }
    return '';
}

// 1) CPU-budget aborts must not become long-lived "no route" entries.
const route = readSrc('default/modules/pathFinder/pathRoute.js');
const findRouteBody = bodyOf(route, 'function findRoute(');
const routeDistanceBody = bodyOf(route, 'function routeDistance(');

assert(/let lastRouteBudgetAbort = false;/.test(route), 'pathRoute declares lastRouteBudgetAbort');
assert(/budgetAbort = true;/.test(findRouteBody), 'findRoute flags the 25-CPU budget abort');
assert(/lastRouteBudgetAbort = budgetAbort;/.test(findRouteBody), 'findRoute publishes the abort flag');
assert(/if \(!budgetAbort\) cacheRoute\(origin, destination, undefined, true, options\);/.test(findRouteBody),
    'findRoute does not cache a budget abort as a failed route');

const skipIdx = routeDistanceBody.indexOf('if (lastRouteBudgetAbort)');
const writeIdx = routeDistanceBody.indexOf('table[key] = {distance');
assert(skipIdx >= 0 && writeIdx > skipIdx,
    'routeDistance returns before writing the ROUTE_DISTANCE table on abort');
assert(!/distance:\s*Infinity,\s*tick/.test(route),
    'no {distance: Infinity, tick} literal in pathRoute.js');

// 2) Immobile creeps must be painted live, not baked into the cached base matrix.
const matrix = readSrc('default/modules/pathFinder/pathMatrix.js');
const baseBody = bodyOf(matrix, 'function getBaseMatrix(');
const addBody = bodyOf(matrix, 'function addCreepsToMatrix(');
const stampBody = bodyOf(matrix, 'function paintStamp(');

assert(!/room\.myCreeps/.test(baseBody), 'getBaseMatrix does not read room.myCreeps');
assert(!/sCreep\.pos\.x, sCreep\.pos\.y, 200/.test(baseBody), 'getBaseMatrix does not stamp immobile creeps');
assert(/function isImmobileCreep\(/.test(matrix), 'isImmobileCreep helper exists');
assert(/isImmobileCreep\(sCreep\)/.test(addBody) && /200\)/.test(addBody),
    'addCreepsToMatrix paints immobile creeps at cost 200');
assert(/isImmobileCreep\(c\)/.test(stampBody), 'paintStamp includes immobile creep positions');

if (failed) {
    console.error(failed + ' failed');
    console.error('g3-pathing-harness: FAIL');
    process.exit(1);
}
console.log('g3-pathing-harness: PASS');
process.exit(0);
