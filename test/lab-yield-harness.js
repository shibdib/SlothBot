'use strict';
// Dojo SB-24: a boosting body yields a lab stand to a loaded labTech.
const assert = require('assert');
const path = require('path');
const Module = require('module');
const dir = path.join(__dirname, '..', 'default');
const orig = Module._resolveFilename;
Module._resolveFilename = function (req, parent, ...rest) {
    try { return orig.call(this, req, parent, ...rest); } catch (e) {
        const fsx = require('fs');
        const walk = d => { for (const f of fsx.readdirSync(d)) { const p = path.join(d, f); if (fsx.statSync(p).isDirectory()) { const r = walk(p); if (r) return r; } else if (f === req + '.js') return p; } return null; };
        const hit = walk(dir); if (hit) return hit; throw e;
    }
};
global.Memory = global.Memory || {}; global.Game = global.Game || {time: 1};
const {labTechNeedsStand} = require('siegeSquad');
const lab = {x: 36, y: 31};
// The SB-24 deadlock: body on the west stand, loaded labTech one step west.
assert.strictEqual(labTechNeedsStand({x: 35, y: 30}, lab, [{x: 34, y: 29, loaded: true}]), true, 'yield to loaded labTech');
assert.strictEqual(labTechNeedsStand({x: 35, y: 30}, lab, [{x: 34, y: 29, loaded: false}]), false, 'empty labTech is not filling');
assert.strictEqual(labTechNeedsStand({x: 35, y: 30}, lab, [{x: 35, y: 32, loaded: true}]), false, 'labTech already beside the lab');
assert.strictEqual(labTechNeedsStand({x: 35, y: 30}, lab, [{x: 31, y: 30, loaded: true}]), false, 'labTech far from this body');
assert.strictEqual(labTechNeedsStand({x: 35, y: 30}, lab, [{x: 41, y: 31, loaded: true}]), false, 'labTech far from the lab');
assert.strictEqual(labTechNeedsStand({x: 35, y: 30}, lab, []), false, 'no labTech');
const src = require('fs').readFileSync(path.join(dir, 'prototypes', 'prototype.creep.js'), 'utf8');
assert.ok(/labTechWantsIn\(creep, lab\)/.test(src) && /parkForLab\(creep, lab\)/.test(src), 'applyBoost wires the yield');
assert.ok(/function parkForLab\(/.test(src) && /function moveToLabPad\(/.test(src),
    'waiting bodies park off the stand until the lab is ready');
assert.ok(/if \(!stand\)/.test(src) && /markLabWait\(creep\)/.test(src),
    'no free stand is a lab wait, not a move onto an occupied pad');
assert.ok(/moveNearLab\(creep, lab, 1\)/.test(src),
    'a ready lab steps to range 1 instead of camping the pad');
console.log('lab-yield-harness: PASS');
