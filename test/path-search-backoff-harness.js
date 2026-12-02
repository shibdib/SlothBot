/*
 * Economy PathFinder backoff after a maze-ops incomplete search.
 * No Screeps VM. Run: node test/path-search-backoff-harness.js
 */

'use strict';

const fs = require('fs');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');
const MOVE = path.join(ROOT, 'default/modules/pathFinder/pathMove.js');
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
        SEARCH_FAIL_BACKOFF: SEARCH_FAIL_BACKOFF,
        searchFailKey: searchFailKey,
        economySearchHeld: economySearchHeld,
        noteEconomySearchFail: noteEconomySearchFail,
        economySearchFailCount: economySearchFailCount,
        economySearchFailUntil: economySearchFailUntil,
        clearEconomySearchFail: clearEconomySearchFail,
    };
`);

function makeGame(time) {
    return {time: time, creeps: {hau1: {name: 'hau1'}}};
}

function pos(x, y, roomName) {
    return {x: x, y: y, roomName: roomName};
}

function haulCreep() {
    return {name: 'hau1', memory: {role: 'hauler'}};
}

{
    const Game = makeGame(1000);
    const g = {_pfFail: null};
    const h = factory(Game, g);
    assert(h.SEARCH_FAIL_BACKOFF.join(',') === '4,8,16,32',
        'backoff ladder is 4/8/16/32, got ' + h.SEARCH_FAIL_BACKOFF.join(','));
}

{
    const Game = makeGame(2000);
    const g = {};
    const h = factory(Game, g);
    const origin = pos(10, 10, 'E48S22');
    const target = pos(40, 40, 'E48S22');
    const creep = haulCreep();
    h.noteEconomySearchFail(creep, origin, target);
    assert(h.economySearchFailCount(creep) === 1, 'first maze miss counts as 1');
    assert(h.economySearchFailUntil(creep) === 2000 + 4, 'first wait is 4 ticks');
    Game.time = 2000;
    assert(h.economySearchHeld(creep, origin, target) === true,
        'held on the fail tick (until is inclusive)');
    Game.time = 2003;
    assert(h.economySearchHeld(creep, origin, target) === true, 'held through tick 2003');
    Game.time = 2004;
    assert(h.economySearchHeld(creep, origin, target) === true, 'held on until tick 2004');
    Game.time = 2005;
    assert(h.economySearchHeld(creep, origin, target) === false, 'search again after 4 ticks');
}

{
    const Game = makeGame(3000);
    const g = {};
    const h = factory(Game, g);
    const origin = pos(10, 10, 'E31S16');
    const target = pos(20, 20, 'E31S16');
    const creep = haulCreep();
    h.noteEconomySearchFail(creep, origin, target);
    Game.time = 3005;
    h.noteEconomySearchFail(creep, origin, target);
    assert(h.economySearchFailCount(creep) === 2, 'same dest increments the fail count');
    assert(h.economySearchFailUntil(creep) === 3005 + 8, 'second wait is 8 ticks');
    Game.time = 3014;
    h.noteEconomySearchFail(creep, origin, target);
    assert(h.economySearchFailUntil(creep) === 3014 + 16, 'third wait is 16 ticks');
    Game.time = 3031;
    h.noteEconomySearchFail(creep, origin, target);
    assert(h.economySearchFailUntil(creep) === 3031 + 32, 'fourth wait is 32 ticks');
    Game.time = 3064;
    h.noteEconomySearchFail(creep, origin, target);
    assert(h.economySearchFailUntil(creep) === 3064 + 32, 'later waits stay at 32');
}

{
    const Game = makeGame(4000);
    const g = {};
    const h = factory(Game, g);
    const origin = pos(10, 10, 'E49S24');
    const a = pos(20, 20, 'E49S24');
    const b = pos(21, 20, 'E49S24');
    const creep = haulCreep();
    h.noteEconomySearchFail(creep, origin, a);
    assert(h.economySearchHeld(creep, origin, a) === true, 'held for dest A');
    assert(h.economySearchHeld(creep, origin, b) === false, 'a new dest xy is not held');
    h.clearEconomySearchFail(creep);
    assert(h.economySearchFailCount(creep) === 0, 'clear wipes the fail count');
    assert(h.economySearchHeld(creep, origin, a) === false, 'clear ends the hold');
}

{
    const Game = makeGame(5000);
    const g = {};
    const h = factory(Game, g);
    const origin = pos(10, 10, 'E52S16');
    const target = pos(20, 20, 'E52S16');
    const military = {name: 'att1', memory: {role: 'attacker', military: true}};
    h.noteEconomySearchFail(military, origin, target);
    assert(h.economySearchFailCount(military) === 0, 'military never records a search fail');
    assert(h.economySearchHeld(military, origin, target) === false, 'military is never held');
    const squad = {name: 'lbw1', memory: {role: 'longbow', grouped: true}};
    h.noteEconomySearchFail(squad, origin, target);
    assert(h.economySearchHeld(squad, origin, target) === false, 'grouped squad is never held');
}

{
    assert(src.includes("notePath('searchBackoff')"),
        'shibPath notes searchBackoff when the hold skips PathFinder');
    assert(src.includes('&& !economySearchHeld(creep, origin, target)'),
        'traveler repath does not delete the path while the hold is active');
    assert(src.includes('delete creep.memory._mazeOpsRetry'),
        'a maze-ops miss clears _mazeOpsRetry so later ticks are not 12000 ops');
    assert(src.includes('if (destMoved) clearEconomySearchFail(creep)'),
        'a new dest xy/room clears the fail, a range bump does not');
    assert(src.includes('recoverIncompletePath clears pathState'),
        'missing pathState after recovery is not treated as a dest change');
    const heldAt = src.indexOf('if (economySearchHeld(creep, origin, target))');
    const idleInHeld = src.indexOf('idleFor', heldAt);
    const recoverAt = src.indexOf('return recoverIncompletePath(creep, pathInfo);', heldAt);
    assert(heldAt > 0 && recoverAt > heldAt && (idleInHeld < 0 || idleInHeld > recoverAt + 80),
        'held searches recover or reuse a path; they do not idleFor');
    assert(extracted.includes('rec.until = Game.time + wait'),
        'backoff stores Game.time + wait, not a modulo tick');
}

if (failed) {
    console.error(failed + ' failed');
    process.exit(1);
}
console.log('path search backoff harness ok');
