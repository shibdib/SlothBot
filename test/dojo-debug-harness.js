/*
 * Dojo debug rings stay empty unless Memory.dojoDebug is on.
 * Run: node test/dojo-debug-harness.js
 */

'use strict';

const path = require('path');
const dbgMod = require(path.join(__dirname, '../default/modules/dojoDebug.js'));

let failed = 0;
function assert(cond, msg) {
    if (!cond) {
        failed++;
        console.error('FAIL ' + msg);
    }
}

function testOff() {
    global.Memory = {};
    let built = false;
    dbgMod.dbg('squad', function () {
        built = true;
        return {phase: 'depart'};
    });
    dbgMod.dbg('move', {name: 'a'});
    assert(built === false, 'a payload function is not called when the flag is off');
    assert(global.Memory._dbg === undefined, 'no ring is created when the flag is off');
    global.Memory.dojoDebug = false;
    dbgMod.dbg('errors', {message: 'nope'});
    assert(global.Memory._dbg === undefined, 'an explicit false flag still writes nothing');
}

function testOn() {
    global.Memory = {dojoDebug: true};
    global.Game = {time: 12};
    dbgMod.dbg('spawn', {role: 'longbow'});
    const bag = global.Memory._dbg && global.Memory._dbg.spawn;
    assert(bag && bag.length === 1 && bag[0].role === 'longbow' && bag[0].t === 12,
        'an enabled channel records the entry, got ' + JSON.stringify(bag));
    for (let i = 0; i < dbgMod.CAP + 5; i++) dbgMod.dbg('move', {i: i});
    const moves = global.Memory._dbg.move;
    assert(moves.length === dbgMod.CAP, 'a channel keeps ' + dbgMod.CAP + ' entries, got ' + moves.length);
    assert(moves[0].i === 5 && moves[moves.length - 1].i === dbgMod.CAP + 4,
        'the oldest entries are the ones dropped');
}

testOff();
testOn();

if (failed) {
    console.error(failed + ' failed');
    process.exit(1);
}
console.log('dojo debug ok');
