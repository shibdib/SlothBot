
'use strict';
/**
 * Flatten every .js file under default/ the same way lib/loadBot.js (and SlothBot's grunt
 * moveFilesFlat) does, then provide a CommonJS require() that serves those
 * modules. Game/Memory/Room/PathFinder must already be installed on global.
 */
const fs = require('fs');
const path = require('path');
const vm = require('vm');

function flattenBot(botDir) {
    const modules = Object.create(null);
    const origin = Object.create(null);
    const root = path.join(botDir, 'default');
    const walk = (dir) => {
        for (const entry of fs.readdirSync(dir, {withFileTypes: true})) {
            const full = path.join(dir, entry.name);
            if (entry.isDirectory()) walk(full);
            else if (entry.isFile() && entry.name.endsWith('.js')) {
                const base = path.basename(entry.name, '.js');
                modules[base] = fs.readFileSync(full, 'utf8');
                origin[base] = full;
            }
        }
    };
    walk(root);
    return {modules, origin};
}

function loadBot(botDir) {
    try {
        return require('/dojo/lib/loadBot')(botDir);
    } catch (e) {
        if (e.code !== 'MODULE_NOT_FOUND') throw e;
    }
    // Same flatten as Gruntfile moveFilesFlat when the dojo loader is absent.
    return flattenBot(botDir);
}

function loadPlanner(botDir) {
    const loaded = loadBot(botDir);
    const cache = Object.create(null);
    const nodeRequire = require;

    function botRequire(name) {
        if (name === 'module' || name === 'path' || name === 'fs' || name === 'util') {
            return nodeRequire(name);
        }
        if (name === 'lodash' || name === 'underscore') {
            return nodeRequire('lodash');
        }
        const key = name.replace(/^\.\//, '').replace(/\\/g, '/');
        const base = path.basename(key, '.js');
        if (cache[base]) return cache[base].exports;
        const src = loaded.modules[base];
        if (src == null) {
            throw new Error("Cannot find bot module '" + name + "' (basename " + base + ")");
        }
        const mod = {exports: {}, id: base, filename: base + '.js'};
        cache[base] = mod;
        const wrapped = '(function (module, exports, require, __filename, __dirname) {\n' + src + '\n})';
        try {
            const fn = vm.runInThisContext(wrapped, {filename: loaded.origin[base] || (base + '.js')});
            fn(mod, mod.exports, botRequire, base + '.js', '/bot');
        } catch (e) {
            delete cache[base];
            e.message = 'Loading ' + (loaded.origin[base] || base) + ': ' + e.message;
            throw e;
        }
        return mod.exports;
    }

    // Load room prototypes and the bot's global helpers (not the full combat stack).
    // config.default + globals() define MY_USERNAME, MAX_CONSTRUCTION_SITES_PER_ROOM,
    // roomNeedsSafeFind, and other planner constants.
    const protoOrder = [
        'logger',
        'config.default',
        'globals',
        'globals.Helpers',
        'safeFind',
        'prototype.roomPosition',
        'prototype.roomObject',
        'prototype.room',
    ];
    for (const name of protoOrder) {
        if (loaded.modules[name] == null) continue;
        const exp = botRequire(name);
        if (typeof exp === 'function') {
            try { exp(); } catch (e) {
                if (global.log && global.log.e) global.log.e('boot ' + name + ': ' + e);
                else console.log('[direct] boot ' + name + ': ' + ((e && e.stack) || e));
            }
        }
    }
    // Bind log if the logger module exported a constructor or singleton.
    if (!global.log || typeof global.log.e !== 'function') {
        try {
            const L = botRequire('logger');
            if (L && typeof L === 'function') {
                try { global.log = new L(); } catch (e) { /* keep stub */ }
            } else if (L && typeof L.e === 'function') {
                global.log = L;
            }
        } catch (e) { /* keep gameRuntime stub */ }
    }

    const planner = botRequire('module.roomPlanner');
    return {planner, botRequire, loaded, origin: loaded.origin};
}

module.exports = {loadPlanner};
