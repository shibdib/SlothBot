'use strict';
// Slice 1 of the squad movement rework: inventory only, no behavior change.
// A fixture tick of squadEngine.run issues at most one creep.move per body.
// Live waitFor field assignments and leftover grouped-squad move call sites
// are closed lists so later slices cannot add a writer without updating this.
// Run: node test/squad-move-inventory-harness.js
const assert = require('assert');
const fs = require('fs');
const path = require('path');

const ROOT = path.join(__dirname, '..');
const engine = require(path.join(ROOT, 'default', 'modules', 'squadEngine.js'));
const shape = require(path.join(ROOT, 'default', 'modules', 'siegeSquad.js'));

function walkJs(dir, out) {
    const entries = fs.readdirSync(dir, {withFileTypes: true});
    for (let i = 0; i < entries.length; i++) {
        const ent = entries[i];
        if (ent.name.startsWith('.') || ent.name === 'node_modules') continue;
        const p = path.join(dir, ent.name);
        if (ent.isDirectory()) walkJs(p, out);
        else if (ent.name.endsWith('.js')) out.push(p);
    }
}

function codeLines(file) {
    const src = fs.readFileSync(file, 'utf8');
    const rel = path.relative(ROOT, file).split(path.sep).join('/');
    const lines = src.split('\n');
    const out = [];
    for (let i = 0; i < lines.length; i++) {
        const t = lines[i].trim();
        if (!t || t.startsWith('//') || t.startsWith('*') || t.startsWith('/*')) continue;
        out.push({file: rel, text: t, src: src});
    }
    return out;
}

function bagEqual(actual, expected, label) {
    const a = actual.slice().sort();
    const e = expected.slice().sort();
    assert.deepStrictEqual(a, e, label
        + '\n actual:\n  ' + a.join('\n  ')
        + '\n expected:\n  ' + e.join('\n  '));
}

// Live-creep misc.waitFor = writers. Spawn births copy queue misc onto the
// body; these five are the later mutations. Slice 2 deletes the combat ones.
const WAITFOR_FIELD_ASSIGNS = [
    'c.memory.misc.waitFor = waitFor;',
    'mem.misc.waitFor = ready.length;',
    'creep.memory.misc.waitFor = 2;',
    'follower.memory.misc.waitFor = 2;',
    'creep.memory.misc.waitFor = 0;',
];

const WAITFOR_MISC_OBJECT_WRITERS = [
    'mem.misc = loadout ? {loadout: loadout} : undefined;',
    'mem.misc = misc;',
];

const WAITFOR_QUEUE_BIRTHS = [
    'waitFor: waitFor,',
    'const misc = {waitFor: plan.waitFor};',
    'misc: {waitFor: 2}',
    'misc: {waitFor: waitFor, boosts: labBoosts},',
    'misc: {waitFor: 2, boosts: [RANGED_ATTACK, HEAL, MOVE]}, closestRoom: true, operation: \'guard\'',
    'misc: {waitFor: shWait, boosts: shBoosts}',
    'misc: {waitFor: waitFor}',
    'misc: {waitFor, boosts: [RANGED_ATTACK, HEAL, MOVE]}',
    'misc: {waitFor, boosts: [RANGED_ATTACK, HEAL, MOVE]},',
];

const ROLE_MOVE_CALLS = [
    'creep.move(dir);',
    'creep.fleeHome(true);',
    'creep.fleeHome(true);',
    'if (!creep.handleMilitaryCreep()) creep.fleeHome();',
    'body.move(step.dir);',
    'creep.shibMove(tile, {range: 0, forceSolo: true});',
    'return !!creep.shibSquadStep(dir);',
    'if (c.move(inward) === OK) moved = true;',
    'if (staging) this.creep.shibMove(staging, {range: 0, forceSolo: true});',
];

const ENGINE_MOVE_CALLS = [
    'const rc = creep.move(best);',
    'if (typeof creep.move === \'function\') rc = creep.move(dir);',
];

const PATHSQUAD_MOVE_CALLS = [
    'for (let m = 0; m < movers.length; m++) movers[m].move(dir);',
    'movers[i].move(move);',
];

const MOVE_RE = /\.(?:move|shibMove|shibSquadMovement|shibSquadStep|fleeHome)\s*\(/;

function collect(file, re) {
    return codeLines(path.join(ROOT, file))
        .filter(function (row) { return re.test(row.text); })
        .map(function (row) { return row.text; });
}

const defaultFiles = [];
walkJs(path.join(ROOT, 'default'), defaultFiles);
const waitAssigns = [];
for (let i = 0; i < defaultFiles.length; i++) {
    const rows = codeLines(defaultFiles[i]);
    for (let r = 0; r < rows.length; r++) {
        if (/misc\.waitFor\s*=/.test(rows[r].text)) waitAssigns.push(rows[r].text);
    }
}
bagEqual(waitAssigns, WAITFOR_FIELD_ASSIGNS,
    'live-creep misc.waitFor = writers must match the slice-1 inventory');

bagEqual(
    collect('default/modules/spawning/spawnIdleMilitary.js', /mem\.misc\s*=/),
    WAITFOR_MISC_OBJECT_WRITERS,
    'spawnIdleMilitary mem.misc replacements (park / assignClaim) are listed');

const spawnFiles = [
    'default/modules/spawning/spawnGlobal.js',
    'default/modules/spawning/spawnRemote.js',
    'default/modules/spawning/spawnMisc.js',
];
const births = [];
for (let i = 0; i < spawnFiles.length; i++) {
    const rows = codeLines(path.join(ROOT, spawnFiles[i]));
    for (let r = 0; r < rows.length; r++) {
        const t = rows[r].text;
        if (/misc:\s*\{/.test(t) && /waitFor/.test(t)) births.push(t);
        if (/^const misc = \{waitFor/.test(t)) births.push(t);
        if (/^waitFor:\s*waitFor,/.test(t)) births.push(t);
    }
}
bagEqual(births, WAITFOR_QUEUE_BIRTHS,
    'spawn-queue waitFor births must match the slice-1 inventory');

bagEqual(collect('default/roles/role.longbowSquad.js', MOVE_RE), ROLE_MOVE_CALLS,
    'role.longbowSquad grouped-squad move/flee call sites are listed leftovers');
bagEqual(collect('default/modules/squadEngine.js', MOVE_RE), ENGINE_MOVE_CALLS,
    'squadEngine move() sites are shoveOff plus issueOne');
bagEqual(collect('default/modules/pathFinder/pathSquad.js', MOVE_RE), PATHSQUAD_MOVE_CALLS,
    'pathSquad leftover packed movers are listed');

const engineSrc = fs.readFileSync(path.join(ROOT, 'default', 'modules', 'squadEngine.js'), 'utf8');
assert.ok(engineSrc.indexOf("if (creep._movedThisTick === Game.time && source !== 'pack' && source !== 'cross') return false;") >= 0,
    'issueOne refuses a second non-pack/cross move on the same body');
assert.ok(engineSrc.indexOf('if (heap.plans[creep.id] === now) return false;') >= 0,
    'a second squadEngine.run in the same tick is a no-op');

const twoMoves = [
    {via: 'move', nested: false, rc: 0},
    {via: 'move', nested: false, rc: 0},
];
assert.strictEqual(shape.engineIntentCount(twoMoves), 2,
    'two non-nested move() calls are two engine intents');
assert.strictEqual(shape.engineIntentCount([
    {via: 'move', nested: false, rc: 0},
    {via: 'shibMove', nested: false, rc: 0},
]), 2, 'issueOne plus a leftover shibMove is two issuers');

function boot() {
    engine.resetHeap();
    global.OK = 0;
    global.FIND_CREEPS = 2;
    global.FIND_STRUCTURES = 1;
    global.TERRAIN_MASK_WALL = 1;
    global.TERRAIN_MASK_SWAMP = 2;
    global.Memory = {};
    global.Game = {
        time: 40,
        rooms: {
            W0N2: {name: 'W0N2', find: function () { return []; }},
        },
        map: {getRoomTerrain: function () { return {get: function () { return 0; }}; }},
        getObjectById: function () { return null; },
    };
}

function body(spec) {
    const c = {
        id: spec.name,
        name: spec.name,
        hits: 1000,
        hitsMax: 1000,
        fatigue: 0,
        spawning: false,
        body: [
            {type: 'move', hits: 100}, {type: 'move', hits: 100},
            {type: 'move', hits: 100}, {type: 'move', hits: 100},
            {type: 'ranged_attack', hits: 100}, {type: 'heal', hits: 100},
        ],
        memory: {
            leader: !!spec.leader,
            destination: 'W0N3',
            colony: 'W0N1',
            grouped: true,
            sq: {},
            misc: {waitFor: 4, sealed: true, formColony: 'W0N1'},
        },
        pos: {x: spec.x, y: spec.y, roomName: 'W0N2'},
        _moves: [],
        move: function (dir) {
            this._moves.push({
                dir: dir,
                engine: !!this._engineIssue,
                issuer: this._moveIssuer || '',
            });
            return 0;
        },
        hasActiveBodyparts: function () { return true; },
    };
    return c;
}

boot();
const squad = [
    body({name: 'L', x: 24, y: 20, leader: true}),
    body({name: 'a', x: 25, y: 20}),
    body({name: 'b', x: 24, y: 21}),
    body({name: 'c', x: 25, y: 21}),
];
const role = {
    creep: squad[0],
    squadForWave: function () { return squad; },
    isSquadCommitted: function () { return true; },
};
engine.run(role);

let issued = 0;
const issuers = Object.create(null);
for (let i = 0; i < squad.length; i++) {
    const c = squad[i];
    assert.ok(c._moves.length <= 1, c.name + ' got ' + c._moves.length + ' move() calls in one engine tick');
    for (let m = 0; m < c._moves.length; m++) {
        assert.ok(c._moves[m].engine, c.name + ' move() must come from issueOne, not a leftover writer');
        issuers[c._moves[m].issuer || 'issueOne'] = true;
        issued++;
    }
}
assert.ok(issued > 0, 'the packed travel fixture must issue at least one step');
assert.strictEqual(Object.keys(issuers).length, 1,
    'one move issuer for the squad this tick, got ' + Object.keys(issuers).join(','));

const afterFirst = squad.map(function (c) { return c._moves.length; });
engine.run(role);
for (let i = 0; i < squad.length; i++) {
    assert.strictEqual(squad[i]._moves.length, afterFirst[i],
        squad[i].name + ' must not take a second engine run in the same tick');
}

console.log('squad-move-inventory-harness: PASS');
