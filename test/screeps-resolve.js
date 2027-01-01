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

// Shared Screeps constants and RoomPosition preload (test/screeps-globals.js).
// Loading it here gives every harness the full official constants list and
// the shared RoomPosition, so no harness needs a partial local copy.
const screepsGlobals = require('./screeps-globals.js');

// Installs the bot's real position helpers on the shared RoomPosition. Opt-in,
// so harnesses that bring their own RoomPosition or helpers are not changed.
function loadRoomPositionPrototype() {
    if (!screepsGlobals.RoomPosition || globalThis.RoomPosition !== screepsGlobals.RoomPosition) {
        throw new Error('loadRoomPositionPrototype needs the shared RoomPosition');
    }
    const pattern = /RoomPosition\.prototype\.checkForImpassible\s*=/;
    const files = [];
    (function walk(dir) {
        if (!fs.existsSync(dir)) return;
        const entries = fs.readdirSync(dir, {withFileTypes: true}).sort((a, b) => a.name < b.name ? -1 : 1);
        for (const ent of entries) {
            if (ent.name.startsWith('.') || ent.name === 'node_modules') continue;
            const p = path.join(dir, ent.name);
            if (ent.isDirectory()) { walk(p); continue; }
            if (!ent.name.endsWith('.js')) continue;
            if (pattern.test(fs.readFileSync(p, 'utf8'))) files.push(p);
        }
    })(DEFAULT_ROOT);
    if (files.length !== 1) {
        throw new Error('expected one checkForImpassible definition, found: ' + (files.join(', ') || 'none'));
    }
    require(files[0]);
    const sharedProto = screepsGlobals.RoomPosition.prototype;
    const globalProto = globalThis.RoomPosition && globalThis.RoomPosition.prototype;
    if (globalProto && globalProto !== sharedProto) {
        for (const name of Object.getOwnPropertyNames(globalProto)) {
            if (name.startsWith('checkFor') && typeof globalProto[name] === 'function'
                && typeof sharedProto[name] !== 'function') {
                sharedProto[name] = globalProto[name];
            }
        }
    }
    if (typeof sharedProto.checkForImpassible !== 'function') {
        throw new Error('checkForImpassible definition in ' + files[0] + ' did not install on the shared RoomPosition');
    }
    return files[0];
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
    loadRoomPositionPrototype,
    root: ROOT,
};
