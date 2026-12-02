/*
 * After three maze-ops misses, drop unreachable construction/energy dest.
 * Behavior change: the role can pick another site. Room destination stays.
 * No Screeps VM. Run: node test/path-unreachable-dest-harness.js
 */

'use strict';

const fs = require('fs');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');
const MOVE = path.join(ROOT, 'default/modules/pathFinder/pathMove.js');
const CREEP = path.join(ROOT, 'default/prototypes/prototype.creep.js');
const BEGIN = '// BEGIN economySearchFail';
const END = '// END economySearchFail';

let failed = 0;
function assert(cond, msg) {
    if (!cond) {
        failed++;
        console.error('FAIL ' + msg);
    }
}

const src = fs.readFileSync(MOVE, 'utf8');
const begin = src.indexOf(BEGIN);
const end = src.indexOf(END);
if (begin < 0 || end < 0 || end <= begin) {
    console.error('FAIL economySearchFail markers missing in pathMove.js');
    process.exit(1);
}
const extracted = src.slice(begin + BEGIN.length, end);

const factory = new Function('Game', 'global', `
    function isEconomyPathMover(creep) {
        const mem = creep && creep.memory;
        if (!mem) return false;
        if (mem.military || mem.grouped) return false;
        return true;
    }
    ${extracted}
    return {
        noteEconomySearchFail: noteEconomySearchFail,
        dropUnreachableWorkDest: dropUnreachableWorkDest,
        workDestSkipped: workDestSkipped,
        skipWorkDest: skipWorkDest,
        economySearchFailCount: economySearchFailCount,
    };
`);

function pos(x, y, roomName) {
    return {x: x, y: y, roomName: roomName};
}

{
    const Game = {time: 8000, creeps: {rb1: {name: 'rb1'}}};
    const g = {};
    const h = factory(Game, g);
    const origin = pos(10, 10, 'E48S22');
    const target = pos(40, 40, 'E48S22');
    const creep = {
        name: 'rb1',
        memory: {
            role: 'remoteBuilder',
            destination: 'E48S22',
            colony: 'E47S22',
            constructionSite: 'site1',
            energyDestination: 'pile1',
            task: 'build',
            sitePos: {x: 40, y: 40, roomName: 'E48S22'},
        },
    };
    h.noteEconomySearchFail(creep, origin, target);
    h.noteEconomySearchFail(creep, origin, target);
    assert(creep.memory.constructionSite === 'site1', 'two misses keep the construction site');
    assert(creep.memory.energyDestination === 'pile1', 'two misses keep the energy dest');
    assert(creep.memory.destination === 'E48S22', 'room destination is never dropped');
    Game.time = 8010;
    h.noteEconomySearchFail(creep, origin, target);
    assert(h.economySearchFailCount(creep) === 3, 'third miss is counted');
    assert(creep.memory.constructionSite === undefined, 'third miss drops the construction site');
    assert(creep.memory.energyDestination === undefined, 'third miss drops the energy dest');
    assert(creep.memory.task === undefined, 'third miss clears the build task');
    assert(creep.memory.destination === 'E48S22', 'third miss keeps the room destination');
    assert(creep.memory.colony === 'E47S22', 'third miss keeps the colony assignment');
    assert(h.workDestSkipped('site1') === true, 'the dropped site is skipped');
    assert(h.workDestSkipped('pile1') === true, 'the dropped energy dest is skipped');
    Game.time = 8010 + 50;
    assert(h.workDestSkipped('site1') === false, 'skip expires after 50 ticks');
}

{
    const Game = {time: 9000, creeps: {att1: {name: 'att1'}}};
    const g = {};
    const h = factory(Game, g);
    const origin = pos(10, 10, 'E48S22');
    const target = pos(20, 20, 'E48S22');
    const military = {
        name: 'att1',
        memory: {role: 'attacker', military: true, destination: 'E48S22', constructionSite: 'keep'},
    };
    h.noteEconomySearchFail(military, origin, target);
    h.noteEconomySearchFail(military, origin, target);
    h.noteEconomySearchFail(military, origin, target);
    assert(military.memory.constructionSite === 'keep', 'military never drops work dest');
    assert(military.memory.destination === 'E48S22', 'military room dest is untouched');
}

{
    const creepSrc = fs.readFileSync(CREEP, 'utf8');
    const workAt = creepSrc.indexOf('Creep.prototype.constructionWork');
    const skipAt = creepSrc.indexOf('const skipBag = global._pfSkipWork', workAt);
    const availAt = creepSrc.indexOf('const available = (list)', workAt);
    assert(workAt > 0 && availAt > workAt, 'constructionWork still has an available() filter');
    assert(skipAt > workAt && skipAt < availAt, 'constructionWork reads the maze-fail skip bag');
    const window = creepSrc.slice(availAt, availAt + 220);
    assert(window.includes('skipBag') && window.includes('Game.time'),
        'constructionWork available() skips maze-failed site ids');
    assert(src.includes('if (rec.n >= 3) dropUnreachableWorkDest(creep)')
        || src.includes('if (dropWork !== false && rec.n >= 3) dropUnreachableWorkDest(creep)'),
        'the third maze miss is the dest drop');
    assert(src.includes('Drop the work id (not the room destination)'),
        'room destination is documented as kept');
}

if (failed) {
    console.error(failed + ' failed');
    process.exit(1);
}
console.log('path unreachable dest harness ok');
