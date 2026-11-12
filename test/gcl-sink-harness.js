/*
 * GCL sink selection. No Screeps VM.
 * Run: node test/gcl-sink-harness.js
 */

'use strict';

const sink = require('../default/modules/module.gclSink');

let failed = 0;
function assert(cond, msg) {
    if (!cond) {
        failed++;
        console.error('FAIL ' + msg);
    }
}

function rows(energy, free, n) {
    const out = [];
    for (let i = 0; i < n; i++) out.push({energy, free});
    return out;
}

const rich = sink.averageStorage(rows(650000, 350000, 25));
assert(sink.empireEnergyRich(rich, false) === true, '650k average storage turns the sink on');
const mid = sink.averageStorage(rows(400000, 600000, 25));
assert(sink.empireEnergyRich(mid, false) === false, '400k average stays off');
assert(sink.empireEnergyRich(mid, true) === true, 'once on, 400k stays on');
const poor = sink.averageStorage(rows(299000, 700000, 25));
assert(sink.empireEnergyRich(poor, true) === false, 'under 300k turns the sink off');
const full = sink.averageStorage(rows(200000, 50000, 10));
assert(sink.empireEnergyRich(full, false) === true, '50k free storage is near full');
const almost = sink.averageStorage(rows(200000, 50001, 10));
assert(sink.empireEnergyRich(almost, false) === false, 'one above the free-space line is not full');
assert(sink.empireEnergyRich(null, true) === false, 'no storages is not rich');
assert(sink.empireEnergyRich(sink.averageStorage([{energy: 900000}]), false) === false, 'a row without free space is skipped');

assert(sink.chooseSink('E44S23', 7, true) === 'E44S23', 'the funnel room is the sink while it is below 8');
assert(sink.chooseSink('E44S23', 8, true) === null, 'RCL8 is not a sink');
assert(sink.chooseSink('E44S23', 7, false) === null, 'a poor empire does not mark a sink');
assert(sink.chooseSink(null, 1, true) === null, 'no funnel room means no sink until a claim exists');

const memory = {_gclSink: 'E1N1'};
const rooms = {
    E1N1: {gclSink: 1, lowPower: 1},
    E44S23: {lowPower: 1, storage: 1},
};
assert(sink.applySink(memory, rooms, 'E44S23') === 'E44S23', 'apply returns the sink');
assert(memory._gclSink === 'E44S23', 'empire memory follows the sink');
assert(rooms.E1N1.gclSink === undefined, 'the previous room loses the flag');
assert(rooms.E44S23.gclSink === 1, 'the sink room is marked');
assert(rooms.E44S23.lowPower === undefined, 'low power is cleared on the sink so it can still upgrade');
assert(rooms.E44S23.storage === 1, 'other memory on the sink stays');

sink.applySink(memory, rooms, null);
assert(memory._gclSink === undefined, 'turning the sink off clears the empire key');
assert(rooms.E44S23.gclSink === undefined, 'turning the sink off clears the room flag');

if (failed) {
    console.error(failed + ' failed');
    process.exit(1);
}
console.log('gcl sink harness ok');
