/*
 * Loads planValidate and pathNetwork in both orders (each in a fresh process)
 * and calls planValidate.planFingerprint() after loading.
 * Run: node test/plan-validate-circular-require.js
 */
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const Module = require('module');
const {execFileSync} = require('child_process');

const ROOT = path.join(__dirname, '..', 'default', 'modules');
const MODULE_DIRS = [
    path.join(ROOT, 'roomPlanner'),
    path.join(ROOT, 'pathFinder'),
    ROOT,
];

// Screeps-only modules that the code under test requires at load time.
const STUBS = {
    'tools.profiler': {registerFN: (fn) => fn},
    planDoc: {getHub: () => null, getPlan: () => null, rebuildActive: () => false, getLayerPacked: () => null},
    planLabs: {},
    planGeomExtensions: {DYNAMIC_EXTENSION_FLOOR: 0},
    planTemplates: {FASTFILL_SEAT_OFFSETS: []},
    pathState: {notePath: () => {}},
    pathPathCache: {serializePath: () => null, roomObstacleVersion: () => 0},
    'module.segmentManager': {},
};

function installResolver() {
    const originalLoad = Module._load;
    Module._load = function (request, parent, isMain) {
        if (Object.prototype.hasOwnProperty.call(STUBS, request)) return STUBS[request];
        if (Module.builtinModules.includes(request)) return originalLoad.call(this, request, parent, isMain);
        for (const dir of MODULE_DIRS) {
            const file = path.join(dir, request + '.js');
            if (fs.existsSync(file)) return originalLoad.call(this, file, parent, isMain);
        }
        return originalLoad.call(this, request, parent, isMain);
    };
}

function loadInOrder(order) {
    installResolver();
    for (const name of order) require(name);
    const planValidate = require('planValidate');
    const fakeRoom = {
        name: 'W1N1',
        controller: {my: true, level: 6},
        memory: {},
        extensions: [],
        constructionSites: [],
        labs: [],
    };
    const fp = planValidate.planFingerprint(fakeRoom);
    assert.strictEqual(typeof fp, 'string');
}

if (process.argv[2]) {
    loadInOrder(JSON.parse(process.argv[2]));
    console.log('ok');
} else {
    const orders = [
        ['planValidate', 'pathNetwork'],
        ['pathNetwork', 'planValidate'],
    ];
    for (const order of orders) {
        let out;
        try {
            out = execFileSync(process.execPath, [__filename, JSON.stringify(order)], {
                encoding: 'utf8',
                stdio: ['ignore', 'pipe', 'pipe'],
            });
        } catch (e) {
            const text = String(e.stderr || e.message || e);
            assert.ok(!/Circular reference/i.test(text), 'circular reference for order ' + order.join(' -> '));
            throw e;
        }
        assert.strictEqual(out.trim(), 'ok', 'load failed for order ' + order.join(' -> '));
    }
    console.log('plan-validate circular require: ok');
}
