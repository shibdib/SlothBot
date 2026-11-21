/*
 * G1 terminal/market and safe-mode stock harness. No Screeps VM.
 * Run: node test/g1-term-safemode-harness.js
 */

'use strict';

const fs = require('fs');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');
const SMS = require(path.join(ROOT, 'default/modules/module.safeModeStock.js'));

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

// Text of a function or method body, from its header through the matching closing brace.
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

// 1) Safe-mode stock decisions with split ghodium.
const cost = 1000;
const base = {
    charges: 0, target: 2, cost, inColony: true, ghodium: 0, carried: 0,
    free: 1000, nearController: false, nearStore: false,
};

assert(SMS.nextStockAction(Object.assign({}, base, {storeSupply: 1000})) === 'moveStore',
    'split supply (400+600) walks to a store, not abort');
assert(SMS.nextStockAction(Object.assign({}, base, {storeSupply: 1000, nearStore: true})) === 'withdraw',
    'split supply withdraws when adjacent to a store');
assert(SMS.nextStockAction(Object.assign({}, base, {storeSupply: 800})) === 'abort',
    'room total below cost (400+400) aborts');
assert(SMS.nextStockAction(Object.assign({}, base, {ghodium: cost, storeSupply: 0})) === 'moveController',
    'holding cost walks to controller');
assert(SMS.nextStockAction(Object.assign({}, base, {ghodium: cost, nearController: true, storeSupply: 0})) === 'generate',
    'holding cost generates when adjacent to controller');

// 2) Pure store picker.
assert(SMS.pickGhodiumStore(400, 600, cost) === 'terminal', 'picker: terminal covers the remaining deficit');
assert(SMS.pickGhodiumStore(600, 400, cost) === 'storage', 'picker: storage covers the remaining deficit');
assert(SMS.pickGhodiumStore(0, 0, cost) === null, 'picker: empty rooms pick nothing');

// 3) Pressure sell orders honour the empire one-listing rule.
const sell = readSrc('default/modules/terminal/termSell.js');
const pressureBody = bodyOf(sell, 'placePressureSellOrders(terminal, myOrders) {');
assert(/hasEmpireOrder\([^)]*ORDER_SELL\)/.test(pressureBody),
    'placePressureSellOrders checks hasEmpireOrder for ORDER_SELL');
assert(/hasEmpireOrder\([^)]*ORDER_BUY\)/.test(pressureBody),
    'placePressureSellOrders checks hasEmpireOrder for ORDER_BUY');

// 4) Terminal dest locks.
const transfers = readSrc('default/modules/terminal/termTransfers.js');
const markBody = bodyOf(transfers, 'function markTerminalsUsed(');
const lockMatch = markBody.match(/usedTerminals\[to\]\s*=\s*\{tick:\s*Game\.time\s*\+\s*(\d+)\}/);
assert(!lockMatch || Number(lockMatch[1]) <= 10, 'markTerminalsUsed keeps the 10-tick dest lock');
const canUseBody = bodyOf(transfers, 'function canUseTerminal(');
assert(!/batteryDestLock/.test(canUseBody), 'canUseTerminal never reads the battery lock');

// 5) Candidate walks: no lone candidates[0] fallback, source deducted only after acceptance.
assert(!/addTransfer\(transfers, candidates\[0\]\)/.test(transfers),
    'no addTransfer(transfers, candidates[0]) call remains in termTransfers.js');

const resBody = bodyOf(transfers, 'function planResourceTransfers(');
assert(/for \(const \w+ of candidates\)/.test(resBody), 'planResourceTransfers walks sorted candidates');
const addIdx = resBody.search(/if \(!addTransfer\(transfers, \w+\)\) continue;/);
const deductIdx = resBody.indexOf('srcEntry.amount -=');
assert(addIdx >= 0 && deductIdx > addIdx, 'planResourceTransfers deducts source only after addTransfer accepts');

const batBody = bodyOf(transfers, 'function planBatteryTransfers(');
assert(/for \(const \w+ of candidates\)/.test(batBody), 'planBatteryTransfers walks sorted candidates');
assert(/isRoomCapacityPressured\(destRoom\)/.test(batBody), 'planBatteryTransfers skips capacity-pressured dests');

if (failed) {
    console.error(failed + ' failed');
    console.error('g1-term-safemode-harness: FAIL');
    process.exit(1);
}
console.log('g1-term-safemode-harness: PASS');
process.exit(0);
