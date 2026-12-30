'use strict';
// Regression harness for the corrupt-object sweep in default/misc/globals.js.
// The sweep section is extracted from the source and run against realistic
// structure / construction-site shapes (an owned object whose owner is gone).

const assert = require('assert');
const fs = require('fs');
const path = require('path');

const src = fs.readFileSync(path.join(__dirname, '..', 'default', 'misc', 'globals.js'), 'utf8');
const start = src.indexOf('global.reportCorruptObject = function');
const cfg = src.indexOf('const configFile');
const end = src.lastIndexOf('try {', cfg);
assert(start > 0 && cfg > start && end > start, 'could not locate sweep section in globals.js');
const body = src.slice(start, end);
const factory = new Function('global', 'Game', 'Memory', 'OwnedStructure', 'log', body);

const STRUCTURES = 400;
const SITES = 100;
const TOTAL = STRUCTURES + SITES;

// corrupt: ids whose owner reads as missing
function build(corrupt) {
    const bad = new Set(corrupt || []);
    const checked = new Set();
    const destroyed = [];
    const removed = [];
    const state = {sinceReset: 100};

    class OwnedStructure {}

    const Game = {time: 1234, structures: {}, constructionSites: {}, rooms: {}};
    const Memory = {};
    const log = {a() {}, e() {}, d() {}};
    const g = {
        ticksSinceLastGlobalReset: () => state.sinceReset,
        invalidateStructureRoomCaches() {},
    };

    function ownerGetter(id) {
        return function () {
            checked.add(id);
            return bad.has(id) ? undefined : {username: 'me'};
        };
    }

    for (let i = 0; i < STRUCTURES; i++) {
        const id = 's' + i;
        const s = new OwnedStructure();
        s.id = id;
        Object.defineProperty(s, 'owner', {get: ownerGetter(id)});
        Object.defineProperty(s, 'my', {get: () => true});
        s.destroy = () => {
            destroyed.push(id);
            return 0;
        };
        Game.structures[id] = s;
    }
    for (let i = 0; i < SITES; i++) {
        const id = 'c' + i;
        const site = {id: id, remove() {
            removed.push(id);
            return 0;
        }};
        Object.defineProperty(site, 'owner', {get: ownerGetter(id)});
        Game.constructionSites[id] = site;
    }

    factory(g, Game, Memory, OwnedStructure, log);
    return {g, Game, Memory, state, checked, destroyed, removed};
}

function sweepAt(h, time) {
    h.Game.time = time;
    h.checked.clear();
    h.g.sweepCorruptOwnedStructures();
}

// Slice size on an ordinary tick.
(function () {
    const h = build();
    h.state.sinceReset = 100;
    sweepAt(h, 1201);
    assert.strictEqual(h.checked.size, 150, 'routine tick checks one slice');
})();

// The cursor covers every structure and site across successive ticks, with wraparound.
(function () {
    const h = build();
    const seen = new Set();
    for (let t = 1201; t <= 1204; t++) {
        sweepAt(h, t);
        assert(h.checked.size <= 150, 'slice is bounded on tick ' + t);
        h.checked.forEach((id) => seen.add(id));
    }
    assert.strictEqual(seen.size, TOTAL, 'four slices cover all ' + TOTAL + ' objects');
})();

// Full pass right after a global reset, and on the full period.
(function () {
    const h = build();
    h.state.sinceReset = 3;
    sweepAt(h, 1201);
    assert.strictEqual(h.checked.size, TOTAL, 'full pass while sinceReset <= 5');

    const edge = build();
    edge.state.sinceReset = 5;
    sweepAt(edge, 1201);
    assert.strictEqual(edge.checked.size, TOTAL, 'full pass at sinceReset 5');

    const past = build();
    past.state.sinceReset = 6;
    sweepAt(past, 1201);
    assert.strictEqual(past.checked.size, 150, 'slice at sinceReset 6');

    const period = build();
    period.state.sinceReset = 100;
    sweepAt(period, 1300);
    assert.strictEqual(period.checked.size, TOTAL, 'full pass when Game.time % 100 === 0');
})();

// Corruption inside the slice is purged on the tick it is reached; outside it, within one rotation.
(function () {
    const h = build(['s10', 'c50']);
    sweepAt(h, 1201);
    assert.deepStrictEqual(h.destroyed, ['s10'], 'structure in the slice destroyed on its tick');
    assert.deepStrictEqual(h.removed, [], 'site outside the slice not yet reached');
    for (let t = 1202; t <= 1204; t++) sweepAt(h, t);
    assert.deepStrictEqual(h.removed, ['c50'], 'site removed when its slice arrives');
})();

// A find failure requests one full pass; a corrupt object outside the slice is purged at once.
(function () {
    const h = build(['s390']);
    h.state.sinceReset = 100;
    h.g.reportCorruptFind('W1N1', 'structures', new Error('find failed'));
    sweepAt(h, 1201);
    assert.strictEqual(h.checked.size, TOTAL, 'requested sweep is a full pass');
    assert.deepStrictEqual(h.destroyed, ['s390'], 'corruption outside the slice purged on the request tick');
    sweepAt(h, 1202);
    assert(h.checked.size <= 150, 'request is one-shot after a purge');
})();

// The request clears even when nothing is purged, so a persistent flag does not force full walks.
(function () {
    const h = build();
    h.state.sinceReset = 100;
    h.g.reportCorruptFind('W1N1', 'structures', new Error('find failed'));
    sweepAt(h, 1201);
    assert.strictEqual(h.checked.size, TOTAL, 'requested sweep is a full pass');
    assert.deepStrictEqual(h.destroyed, [], 'nothing to purge');
    assert(h.Memory._corruptFindRooms && h.Memory._corruptFindRooms.W1N1, 'room flag persists in Memory');
    sweepAt(h, 1202);
    assert(h.checked.size <= 150, 'persistent room flag does not force a full pass again');
})();

// The console purge is still a full pass.
(function () {
    const h = build(['c50']);
    h.state.sinceReset = 100;
    h.Game.time = 1201;
    h.checked.clear();
    h.g.purgeCorruptOwnedStructures();
    assert.strictEqual(h.checked.size, TOTAL, 'purgeCorruptOwnedStructures checks everything');
    assert.deepStrictEqual(h.removed, ['c50']);
})();

console.log('sweep-corrupt-harness: ok');
