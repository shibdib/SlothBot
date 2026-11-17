
'use strict';
/**
 * Load official engine modules used by the direct-planner harness:
 *   @screeps/common 2.16.1  constants
 *   @screeps/engine  4.3.2  utils.checkConstructionSite, checkTerrain,
 *                           checkControllerAvailability, fetchXYArguments,
 *                           encodeTerrain / decodeTerrain, checkStructureAgainstController
 *   @screeps/driver  5.3.0  native PathFinder (binary version 11)
 *
 * Paths assume NODE_PATH includes the dojo node_modules (or we're running
 * inside screeps-dojo:local).
 */
const fs = require('fs');
const path = require('path');

const ENGINE_VERSIONS = {
    engine: '4.3.2',
    common: '2.16.1',
    driver: '5.3.0',
    pathfinding: '0.4.17',
    pathFinderBinary: 11,
    engineRepo: 'https://github.com/screeps/engine',
    commonRepo: 'https://github.com/screeps/common',
};

function findRoot() {
    const candidates = [
        process.env.DOJO_NODE_MODULES,
        '/dojo/node_modules',
        path.resolve(__dirname, '../../../node_modules'),
        '/usr/local/lib/node_modules',
    ].filter(Boolean);
    for (const c of candidates) {
        if (fs.existsSync(path.join(c, '@screeps/engine'))) return c;
    }
    // walk up from require.resolve if already available
    try {
        const resolved = require.resolve('@screeps/engine/package.json');
        return path.dirname(path.dirname(path.dirname(resolved)));
    } catch (e) { /* fall through */ }
    throw new Error('Cannot find @screeps/engine (set DOJO_NODE_MODULES or run inside screeps-dojo:local)');
}

function load() {
    const nm = findRoot();
    const driverPath = path.join(__dirname, 'officialDriver.js');
    process.env.DRIVER_MODULE = driverPath;

    const C = require('@screeps/common/lib/constants');
    const utils = require('@screeps/engine/src/utils');
    // Bind constants into utils (getDriver loads officialDriver).
    utils.getDriver();

    const nativePath = path.join(nm, '@screeps/driver/native/build/Release/native.node');
    const pfFactory = require(path.join(nm, '@screeps/driver/lib/path-finder'));
    const native = require(nativePath);
    if (native.version !== ENGINE_VERSIONS.pathFinderBinary) {
        throw new Error(`PathFinder native version ${native.version}, expected ${ENGINE_VERSIONS.pathFinderBinary}`);
    }
    const pathFinder = pfFactory.create(native);

    function initTerrain(rooms) {
        // rooms: [{ room: 'W1N1', terrain: '0102... 2500 chars official encoding' }]
        pfFactory.init(native, rooms);
    }

    function makeCostMatrix() {
        // Official CostMatrix from engine/src/game/path-finder.js (no wrapFn).
        function CostMatrix() { this._bits = new Uint8Array(2500); }
        CostMatrix.prototype.set = function (xx, yy, val) {
            xx = xx | 0; yy = yy | 0;
            this._bits[xx * 50 + yy] = Math.min(Math.max(0, val), 255);
        };
        CostMatrix.prototype.get = function (xx, yy) {
            xx = xx | 0; yy = yy | 0;
            return this._bits[xx * 50 + yy];
        };
        CostMatrix.prototype.clone = function () {
            const n = new CostMatrix();
            n._bits = new Uint8Array(this._bits);
            return n;
        };
        CostMatrix.prototype.serialize = function () {
            return Array.prototype.slice.apply(new Uint32Array(this._bits.buffer));
        };
        CostMatrix.deserialize = function (data) {
            const instance = Object.create(CostMatrix.prototype);
            instance._bits = new Uint8Array(new Uint32Array(data).buffer);
            return instance;
        };
        return CostMatrix;
    }

    return {C, utils, pathFinder, initTerrain, makeCostMatrix, native, versions: ENGINE_VERSIONS, nodeModules: nm};
}

module.exports = {load, ENGINE_VERSIONS};
