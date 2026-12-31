/*
 * Shared Node resolver for flat Screeps module names.
 * test-gate.sh preloads this (node -r ./test/screeps-resolve.js) so every
 * harness can require('milCpu') / require('module.memoryPersist') the same
 * way bot code does, without each test reimplementing the lookup.
 * Maps a bare id to the unique file under default/ whose basename is the id.
 * Relative, absolute, and Node builtin / package requests fall through to Node.
 */
'use strict';

const fs = require('fs');
const path = require('path');
const Module = require('module');

const ROOT = path.resolve(__dirname, '..');
const DEFAULT_ROOT = path.join(ROOT, 'default');

function walkJs(dir, out) {
    if (!fs.existsSync(dir)) return;
    const entries = fs.readdirSync(dir, { withFileTypes: true })
        .sort((a, b) => a.name < b.name ? -1 : a.name > b.name ? 1 : 0);
    for (const ent of entries) {
        if (ent.name.startsWith('.') || ent.name === 'node_modules') continue;
        const p = path.join(dir, ent.name);
        if (ent.isDirectory()) {
            walkJs(p, out);
            continue;
        }
        if (!ent.name.endsWith('.js')) continue;
        const id = ent.name.slice(0, -3);
        if (!out.has(id)) out.set(id, p);
    }
}

let map;
function getMap() {
    if (!map) {
        map = new Map();
        walkJs(DEFAULT_ROOT, map);
    }
    return map;
}

// Shared Screeps constants preload (test/screeps-globals.js): the gate and
// the boost runner already preload this resolver, so loading the constants
// here gives every harness the full official constants list. Older branches
// without the file are unaffected.
if (fs.existsSync(path.join(__dirname, 'screeps-globals.js'))) {
    require('./screeps-globals.js');
}

if (!Module._screepsResolveInstalled) {
    Module._screepsResolveInstalled = true;
    const orig = Module._resolveFilename;
    Module._resolveFilename = function (request, parent, isMain, options) {
        if (typeof request === 'string' && !request.startsWith('.') && !path.isAbsolute(request)) {
            const file = getMap().get(request);
            if (file) return file;
        }
        return orig.call(this, request, parent, isMain, options);
    };
}

module.exports = {
    resolve(id) { return getMap().get(id) || null; },
    root: ROOT,
};
