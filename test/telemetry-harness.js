/*
 * Segment 30 diet and new fields, segment 31 transfer fees, segment 32 emp.
 * No Screeps VM. Run: node test/telemetry-harness.js
 */

'use strict';

const fs = require('fs');
const path = require('path');
const vm = require('vm');

const ROOT = path.resolve(__dirname, '..');
const monitor = require(path.join(ROOT, 'default/modules/module.monitor.js'));

let failed = 0;
function assert(cond, msg) {
    if (!cond) {
        failed++;
        console.error('FAIL ' + msg);
    }
}

// Screeps flat module names (module.grafanaUtil etc.) resolve to files in default/modules.
const LEAF_MODULES = [
    'module.grafanaConstants',
    'module.grafanaUtil',
    'module.grafanaTrade',
    'module.grafanaMarket',
    'module.grafanaCombat',
    'module.grafanaLabs',
    'module.grafanaDiet',
    'module.sliceBudget',
];

function loadScreepsFile(file, localRequire) {
    const src = fs.readFileSync(file, 'utf8');
    const mod = {exports: {}};
    vm.runInThisContext(
        '(function (exports, require, module) {\n' + src + '\n})',
        {filename: file}
    )(mod.exports, localRequire, mod);
    return mod.exports;
}

function loadGrafana() {
    const file = path.join(ROOT, 'default/modules/module.grafana.js');
    const stubs = {
        'tools.profiler': {registerFN: function () {}},
        'module.energyTracker': {
            snapshot: function () {
                return {income: 5, expense: 1, harvestPot: 10, idleSources: 0, last: null, samples: 1};
            },
        },
        'hcReadiness': {getEmpireReadiness: function () { return {combatReady: 1}; }},
        'hcState': {OPERATION_LIMIT: 2, SIEGE_LIMIT: 1, ALLOW_NEW_OPS: true},
        'cpuPhases': require(path.join(ROOT, 'default/modules/cpuPhases.js')),
        'module.memoryPersist': require(path.join(ROOT, 'default/modules/module.memoryPersist.js')),
    };
    const leaves = Object.create(null);
    const localRequire = function (name) {
        if (stubs[name]) return stubs[name];
        if (LEAF_MODULES.indexOf(name) !== -1) {
            if (!leaves[name]) {
                leaves[name] = loadScreepsFile(path.join(ROOT, 'default/modules', name + '.js'), localRequire);
            }
            return leaves[name];
        }
        throw new Error('unexpected require ' + name);
    };
    return loadScreepsFile(file, localRequire);
}

function testEmp() {
    const summary = monitor.buildSummary({
        time: 10,
        bucket: 9000,
        cpuAvg: 20,
        cpuLimit: 100,
        errors: 0,
        rooms: [],
        emp: {
            raw: 2500000,
            bat: 12000,
            gov: {on: 1, trend: 4},
            trend: -1.4,
            rec: 2,
            ops: 3,
            bh: 1,
            t3: {XGHO2: 15234, XLHO2: 0, XKHO2: 800, XZH2O: 50, nope: 99},
        },
    });
    assert(summary.v === 'm32', 'version stays m32');
    assert(summary.emp && summary.emp.raw === 2500000 && summary.emp.bat === 12000, 'emp raw and batteries');
    assert(summary.emp.gov === 1 && summary.emp.trend === -1.4, 'explicit trend wins, gov is on');
    assert(summary.emp.rec === 2 && summary.emp.ops === 3 && summary.emp.bh === 1, 'emp rec ops bh');
    assert(summary.emp.t3.XGHO2 === 15000 && summary.emp.t3.XKHO2 === 800 && summary.emp.t3.XZH2O === 50, 't3 rounded');
    assert(!summary.emp.t3.XLHO2 && !summary.emp.t3.nope, 'zero and unknown t3 omitted');
    assert(JSON.stringify(summary.emp).length < 220, 'emp stays compact, got ' + JSON.stringify(summary.emp).length);

    const numeric = monitor.empireFromMemory(
        {_energyGov: 1, targetRooms: {A: {type: 'roomDenial'}, B: null}},
        {trend: 0, rec: 4, raw: 9, bat: 3, t3: {XLHO2: 2500}}
    );
    const shaped = monitor.buildSummary({time: 1, rooms: [], emp: numeric}).emp;
    assert(shaped.gov === 1 && shaped.trend === 0 && shaped.rec === 4 && shaped.ops === 1 && shaped.bh === 0, 'numeric gov and targetRooms ' + JSON.stringify(shaped));
    assert(shaped.t3.XLHO2 === 2500, 'XLHO2 kept when stocked');

    const off = monitor.buildSummary({
        time: 1,
        rooms: [],
        emp: monitor.empireFromMemory({
            _energyGov: {on: 0},
            _energyRecovery: {E1N1: 1, E2N2: 0, E3N3: 'yes'},
            _boostHold: {room: 'E1N1'},
        }, {raw: 1, bat: 0}),
    }).emp;
    assert(off.gov === 0 && off.rec === 2 && off.bh === 1 && off.trend == null, 'object gov off, recovery bag, boost hold');

    const rooms = [];
    let wide;
    let n = 0;
    do {
        rooms.push({
            name: 'E' + n + 'S99', rcl: 7, pct: 40, d: 0, hadPrev: true, en: 8000, ea: 6,
            energyState: 0, need: 100000, sp: 0, q: 2, lastSp: 400, cr: 4,
            roles: {hauler: 0}, miss: {hauler: 1}, rampKnown: true, rampMin: 1, rampAvg: 2,
            h: 1, hp: 4, tow: 1, cpu: 20,
        });
        n++;
        wide = monitor.buildSummary({
            time: 2, bucket: 1, cpuAvg: 1, cpuLimit: 20, errors: 0, rooms: rooms,
            emp: {raw: 42, bat: 7, gov: 1, ops: 1, bh: 1, t3: {XKHO2: 10}},
        });
    } while (JSON.stringify(wide).length <= 9000 && n < 80);
    const kept = JSON.parse(monitor.fit(wide));
    assert(kept.emp && kept.emp.raw === 42 && kept.emp.t3.XKHO2 === 10, 'emp survives room trim');
    assert(!kept.err, 'room trim is not the emergency stub');
    wide.blob = new Array(20000).join('z');
    const emergency = JSON.parse(monitor.fit(wide));
    assert(!emergency.emp && emergency.err === 'trim', 'emp drops only for the emergency stub');
}

function roomName(i) {
    return 'E' + i + 'N1';
}

function installWorld() {
    const rooms = {};
    const names = [];
    for (let i = 0; i < 25; i++) {
        const name = roomName(i);
        names.push(name);
        const minerals = {energy: 180000, H: 0, XGHO2: 5000, XLHO2: 0};
        rooms[name] = {
            name: name,
            level: 8,
            energyAvailable: 1200,
            energyCapacityAvailable: 1200,
            energyState: 2,
            energyInfo: {income: 10, expense: 4, spareIncome: 6, trend: 1, upgrade: 1, upgraderDuty: 1, harvestPot: 12},
            energyDiag: {
                colonyRole: 'core', rawEnergy: 200000, stockEnergy: 200000, rawPct: 80, stockpilePct: 70,
                spawnExpense: 12, militarySpawnExpense: 0, upgradeExpense: 0,
            },
            controller: {my: true, level: 8, progress: 0, progressTotal: 0, ticksToDowngrade: 100000, safeMode: 0},
            storage: {store: minerals},
            terminal: {store: {energy: 20000, XLHO2: 0}},
            towers: [],
            nukes: [],
            hostileCreeps: [],
            memory: {producingBoost: 'XLHO2'},
            structures: [
                {structureType: 'rampart', hits: 5000000, hitsMax: 5000000},
                {structureType: 'spawn', hits: i === 0 ? 10 : 5000, hitsMax: 5000},
            ],
            labs: [{cooldown: 5, memory: {neededBoost: 'XGHO2'}, mineralType: 'XLHO2'}],
            factory: {level: 2, cooldown: i === 0 ? 4 : 0, memory: {producing: 'battery'}, store: {}},
            nuker: {cooldown: 0, store: {G: 5000, energy: 300000}},
            powerSpawn: {store: {power: 80, energy: 4000}},
        };
    }
    const orders = {};
    for (let i = 0; i < 20; i++) {
        orders['b' + i] = {type: 'buy', resourceType: 'res' + i, remainingAmount: i + 1, price: 1};
    }
    for (let i = 0; i < 5; i++) {
        orders['s' + i] = {type: 'sell', resourceType: 'sell' + i, remainingAmount: 100 + i, price: 2};
    }
    const remotes = {};
    for (let i = 0; i < 25; i++) remotes[roomName(i)] = [{room: 'W' + i + 'N1', source: 's'}];
    const targetRooms = {};
    for (let i = 0; i < 8; i++) targetRooms['W' + i + 'S9'] = {type: 'roomDenial', level: 1, waves: 1};

    global.GRAFANA_STATS = true;
    global.RESOURCE_ENERGY = 'energy';
    global.RESOURCE_POWER = 'power';
    global.RESOURCE_GHODIUM = 'G';
    global.RESOURCE_BATTERY = 'battery';
    global.ORDER_BUY = 'buy';
    global.STRUCTURE_RAMPART = 'rampart';
    global.STRUCTURE_WALL = 'wall';
    global.MY_USERNAME = 'me';
    global.BASE_MINERALS = ['H', 'O', 'U', 'L', 'K', 'Z', 'X'];
    global.TIER_3_BOOSTS = ['XGHO2', 'XLHO2', 'XZH2O', 'XZHO2', 'XUHO2', 'XLH2O', 'XUH2O', 'XKHO2'];
    global.ALL_BOOSTS = global.TIER_3_BOOSTS;
    global.BOOST_AMOUNT = function () { return 8000; };
    global.getResourceTotal = function (key) {
        if (key === 'XGHO2') return 20000;
        if (key === 'XLHO2') return 400;
        return 0;
    };
    global.MY_ROOMS = names;
    global.ROOM_REMOTE_TARGETS = remotes;
    global.ticksSinceLastGlobalReset = function () { return 100; };
    global.log = {d: function () {}, e: function () {}, a: function () {}, w: function () {}};
    global.Memory = {
        cpuWatch: {lastCpu: 40},
        targetRooms: targetRooms,
        _grafana: {},
        _banker: {},
    };
    global.Game = {
        time: 1000,
        creeps: {
            h1: {memory: {role: 'hauler', colony: names[0]}},
            h2: {memory: {role: 'hauler', colony: names[0]}},
            m1: {memory: {role: 'miner', colony: names[1], destination: 'W0S9'}},
        },
        rooms: rooms,
        cpu: {limit: 100, tickLimit: 500, bucket: 9000, getUsed: function () { return 40; }},
        gcl: {level: 8, progress: 10, progressTotal: 100},
        gpl: {level: 4, progress: 3, progressTotal: 50},
        resources: {pixel: 2},
        map: {getRoomLinearDistance: function () { return 2; }},
        market: {
            credits: 1000,
            orders: orders,
            incomingTransactions: [],
            outgoingTransactions: [{
                time: 900,
                transactionId: 'tx1',
                recipient: {username: 'ally'},
                resourceType: 'energy',
                amount: 1000,
                from: names[0],
                to: 'W8N8',
                description: 'haul',
            }],
            calcTransactionCost: function () { return 77; },
        },
    };
    global.RawMemory = {segments: {31: ''}};
    global._grafanaWin = null;
    global._grafanaTransferLog = null;
    return names;
}

function testSegment30(grafana, names) {
    grafana.noteCreepDeath({role: 'hauler', colony: names[0], destination: 'W0S9'});
    grafana.noteCreepDeath({role: 'hauler', colony: names[0]});
    grafana.noteCreepDeath({role: 'miner', colony: names[1]});
    const before = grafana.winEvents();
    assert(before.creepsLost === 3, 'window counts deaths');
    assert(before.creepsLostByRole.hauler === 2 && before.creepsLostByRole.miner === 1, 'deaths by role');
    assert(before.creepsLostByRoom[names[0]] === 2 && before.creepsLostByRoom[names[1]] === 1, 'deaths by room');

    const stats = grafana.collect();
    assert(Object.keys(stats.rooms).length === 25, 'all owned rooms exported');
    assert(Object.keys(stats.remotes).length === 25, 'remotes kept');
    assert(Object.keys(stats.combat.targets).length === 8, 'combat targets kept');
    assert(stats.trade && stats.trade.out && stats.trade.out.ally, 'trade kept');

    const home = stats.rooms[names[0]];
    assert(home.labs && home.labs.reaction === 'XLHO2', 'lab reaction label');
    assert(home.labs.boosts && home.labs.boosts.XGHO2 === 1, 'boost lab count');
    assert(home.labs.deficit === 8000, 'reaction deficit, got ' + home.labs.deficit);
    assert(home.labs.active === 1 && typeof home.labs.active === 'number', 'lab active is numeric');
    assert(home.factory && home.factory.product === 'battery' && home.factory.producing === 1, 'factory product');
    assert(home.factory.level === 2 && home.factory.cooldown === 4 && home.factory.state === 1, 'factory state');
    assert(home.nuker && home.nuker.ready === 1 && home.nuker.ghodium === 5000 && home.nuker.energy === 300000 && home.nuker.cooldown === 0, 'nuker');
    assert(home.powerSpawn && home.powerSpawn.power === 80 && home.powerSpawn.energy === 4000 && home.powerSpawn.processing === 1, 'power spawn');
    assert(home.creepsLost === 2, 'per-room creep losses');
    assert(home.minerals && home.minerals.XGHO2 === 5000 && home.minerals.H == null && home.minerals.XLHO2 == null, 'zero minerals omitted');
    assert(home.roles && home.roles.hauler === 2 && home.roles.upgrader == null, 'zero roles omitted');
    assert(home.energySpend && home.energySpend.spawn === 12 && home.energySpend.upgrade == null, 'zero spend omitted');
    assert(stats.rooms[names[1]].creepsLost === 1, 'second room losses');
    assert(stats.events.creepsLost === 3, 'event total');
    assert(stats.events.creepsLostByRole.hauler === 2 && stats.events.creepsLostByRole.miner === 1, 'event roles');
    assert(stats.events.creepsLostByRoom[names[0]] === 2, 'event rooms');
    assert(stats.empire.boostsMissing === 6, 'six critical T3 missing, got ' + stats.empire.boostsMissing);
    assert(stats.empire.boostsShort === 7, 'short includes the thin pile, got ' + stats.empire.boostsShort);
    assert(Object.keys(stats.market.book.buy).length === grafana.BOOK_CAP, 'buy book capped');
    assert(stats.market.book.buy.res19 && !stats.market.book.buy.res0, 'largest orders kept');
    assert(Object.keys(stats.market.book.sell).length === 5, 'small sell book unchanged');

    const json = JSON.stringify(stats);
    assert(json.length < grafana.MAX_SEGMENT && json.length < 80000, 'segment 30 headroom ' + json.length);
    assert(grafana.shrink(stats, json) === json, 'shrink does not have to drop rooms');

    home.minerals.H = 0;
    home.roles.scout = 0;
    grafana.diet(stats);
    assert(home.minerals.H == null && home.roles.scout == null, 'diet drops injected zeros');

    grafana.resetWin();
    const after = grafana.winEvents();
    assert(after.creepsLost === 0, 'reset clears the death total');
    assert(Object.keys(after.creepsLostByRole).length === 0 && Object.keys(after.creepsLostByRoom).length === 0, 'reset clears the breakdown');
}

function testFees(grafana) {
    const log = grafana.transferLog();
    assert(log.length >= 1 && log[log.length - 1].fee === 77, 'segment 31 fee from calcTransactionCost, got ' + JSON.stringify(log[log.length - 1]));
    global.Game.market.calcTransactionCost = function () { return 15; };
    grafana.appendTransfer({
        time: 901, amount: 50, from: 'E0N1', to: 'E1N1', resourceType: 'U', description: 'x',
    }, true);
    assert(grafana.transferLog().pop().fee === 15, 'later row records the new fee');
    global.Game.market.calcTransactionCost = function () { throw new Error('range'); };
    grafana.appendTransfer({time: 902, amount: 50, from: 'E0N1', to: 'E9N9', resourceType: 'U'}, true);
    assert(grafana.transferLog().pop().fee === 0, 'a failed cost is zero');
    grafana.appendTransfer({time: 903, amount: 50, resourceType: 'U', fee: 4}, true);
    assert(grafana.transferLog().pop().fee === 4, 'an actual fee is kept');

    const rows = grafana.transferLog();
    rows.length = 0;
    for (let i = 0; i < 200; i++) {
        rows.push({
            t: i, dir: 'out', player: 'ally', resource: 'energy', amount: 10,
            from: 'E0N1', to: 'W8N8', order: 0, desc: new Array(801).join('x'), fee: 3,
        });
    }
    grafana.writeTransferLog();
    const raw = global.RawMemory.segments[31];
    assert(raw && raw.length <= grafana.TRANSFER_LOG_BYTES, 'transfer log stays under 100KB, got ' + (raw ? raw.length : 0));
    const parsed = JSON.parse(raw);
    assert(parsed.length > 0 && parsed.length <= grafana.TRANSFER_LOG_MAX, 'row cap held, got ' + parsed.length);
    assert(parsed.every(function (row) { return row.fee === 3; }), 'trimmed rows keep fee');
}

// Segment 31 is only loaded on stats ticks (segment broker). Rows recorded before the
// first load must join the stored history, not replace it.
function testTransferPending(grafana) {
    global._grafanaTransferLog = null;
    global._grafanaTransferPending = undefined;
    global.RawMemory = {segments: {}};
    grafana.appendTransfer({time: 950, amount: 5, resourceType: 'U', fee: 1}, true);
    assert(grafana.transferLog().length === 1, 'pending row kept while 31 is unloaded');
    grafana.writeTransferLog();
    assert(global.RawMemory.segments[31] === undefined, 'no write while 31 is unloaded');
    global.RawMemory.segments[31] = JSON.stringify([{t: 10, dir: 'in', resource: 'H', amount: 1}]);
    const log = grafana.transferLog();
    assert(log.length === 2 && log[0].t === 10 && log[1].t === 950, 'history first, then pending: ' + JSON.stringify(log));
    assert(!global._grafanaTransferPending, 'pending cleared');
    grafana.writeTransferLog();
    assert(JSON.parse(global.RawMemory.segments[31]).length === 2, 'both rows written');
}

function loadEnergyTracker() {
    const file = path.join(ROOT, 'default/modules/module.energyTracker.js');
    const src = fs.readFileSync(file, 'utf8');
    const profiler = {
        registerFN: function (fn) { return fn; },
        registerClass: function (c) { return c; },
        registerObject: function (o) { return o; },
        wrap: function (fn) { return fn(); },
    };
    const mod = {exports: {}};
    // Every other require in the tracker is lazy and wrapped in try/catch.
    const localRequire = function (name) {
        if (name === 'tools.profiler') return profiler;
        throw new Error('unexpected require ' + name);
    };
    vm.runInThisContext(
        '(function (exports, require, module) {\n' + src + '\n})',
        {filename: file}
    )(mod.exports, localRequire, mod);
    return mod.exports;
}

// repairTargetSets is cached per room. The Sets are rebuilt only when a barrier, road,
// or container id changes, never twice in one tick, and the owned-room rings keep moving.
function testRepairSetCache() {
    const realAdd = Set.prototype.add;
    let tracked = 0;
    try {
        global.EVENT_ATTACK = 1;
        global.EVENT_BUILD = 4;
        global.EVENT_HARVEST = 5;
        global.EVENT_HEAL = 6;
        global.EVENT_REPAIR = 7;
        global.EVENT_UPGRADE_CONTROLLER = 9;
        global.EVENT_TRANSFER = 12;
        global.TOWER_ENERGY_COST = 10;
        global.LINK_LOSS_RATIO = 0.03;
        global.RESOURCE_ENERGY = 'energy';
        global.ENERGY_EXPENSE = {};
        global.log = {d: function () {}, e: function () {}, a: function () {}, w: function () {}};
        global.Memory = {};
        global.ROOM_REMOTE_TARGETS = undefined;
        global._energyHour = undefined;
        global._etRepairWalks = 0;

        const ids = function (prefix, n) {
            const out = [];
            for (let i = 0; i < n; i++) out.push({id: prefix + i});
            return out;
        };
        let events = [];
        const room = {
            name: 'E1N1',
            controller: {my: true},
            getEventLog: function () { return events; },
            barriers: ids('rb-', 3),
            roads: ids('rd-', 2),
            containers: ids('ct-', 1),
            sources: [{id: 'src1', energy: 3000, energyCapacity: 3000, ticksToRegeneration: 100, memory: {}}],
            towers: [],
            links: [],
            droppedEnergy: [],
        };
        global.MY_ROOMS = ['E1N1'];
        global.Game = {
            time: 7001,
            creeps: {},
            rooms: {E1N1: room},
            getObjectById: function () { return null; },
            cpu: {limit: 100, bucket: 9000, getUsed: function () { return 0; }},
        };
        const et = loadEnergyTracker();

        Set.prototype.add = function (v) {
            if (typeof v === 'string' && /^(rb|rd|ct)-/.test(v)) tracked++;
            return realAdd.call(this, v);
        };

        const makeEvents = function (harvest, barrierTarget) {
            return [
                {event: EVENT_HARVEST, objectId: 'creep1', data: {targetId: 'src1', amount: harvest}},
                {event: EVENT_UPGRADE_CONTROLLER, objectId: 'creep2', data: {energySpent: 20}},
                {event: EVENT_REPAIR, objectId: 'creep3', data: {targetId: barrierTarget, energySpent: 100}},
                {event: EVENT_REPAIR, objectId: 'creep3', data: {targetId: 'rd-1', energySpent: 40}},
            ];
        };

        events = makeEvents(10, 'rb-1');
        et.runAll();
        let snap = et.snapshot('E1N1');
        assert(snap.last && snap.last.rprBar === 100 && snap.last.rprInf === 40,
            'repair split on a cold cache, got ' + JSON.stringify(snap.last));
        assert(tracked === 6, 'sets built once for two repair events in a tick, got ' + tracked);
        assert(snap.income === 10, 'income after first tick, got ' + snap.income);
        assert(global._etRepairWalks === 0, 'first build does not walk ids, got ' + global._etRepairWalks);

        Game.time = 7002;
        events = makeEvents(30, 'rb-1');
        et.runAll();
        snap = et.snapshot('E1N1');
        assert(tracked === 6, 'stable structures reuse the sets on the next tick, got ' + tracked);
        assert(snap.last && snap.last.rprBar === 100 && snap.last.rprInf === 40,
            'repair split unchanged on a cache hit, got ' + JSON.stringify(snap.last));
        assert(snap.income === 20, 'owned-room income ring moves every tick, got ' + snap.income);
        assert(snap.expense === 160, 'owned-room expense ring moves every tick, got ' + snap.expense);
        assert(global._etRepairWalks === 0, 'stable room does not walk ids on a later tick, got ' + global._etRepairWalks);

        Game.time = 7003;
        events = makeEvents(30, 'rb-1');
        et.runAll();
        et.runAll();
        assert(tracked === 6, 'a second runAll in the same tick does not rebuild the sets, got ' + tracked);
        assert(global._etRepairWalks === 0, 'same-tick repeat does not walk ids, got ' + global._etRepairWalks);

        // A structure id change invalidates the cache. The new rampart must count as a barrier.
        room.barriers = [{id: 'rb-0'}, {id: 'rb-new'}, {id: 'rb-2'}];
        Game.time = 7004;
        events = makeEvents(30, 'rb-new');
        et.runAll();
        snap = et.snapshot('E1N1');
        assert(tracked === 12, 'an id change rebuilds the sets once, got ' + tracked);
        assert(global._etRepairWalks === 1, 'an unknown id proves one walk, got ' + global._etRepairWalks);
        assert(snap.last && snap.last.rprBar === 100 && snap.last.rprInf === 40,
            'new barrier is split as a barrier, got ' + JSON.stringify(snap.last));

        // A repaired non-barrier id is proven absent by one walk, then later repairs skip the walk.
        Game.time = 7005;
        events = makeEvents(30, 'spawn-1');
        et.runAll();
        assert(global._etRepairWalks === 2, 'a new non-barrier target walks once, got ' + global._etRepairWalks);
        Game.time = 7006;
        events = makeEvents(30, 'spawn-1');
        et.runAll();
        assert(global._etRepairWalks === 2, 'a known-absent target does not walk again, got ' + global._etRepairWalks);
    } catch (e) {
        failed++;
        console.error('FAIL repair set cache threw: ' + (e && e.stack || e));
    } finally {
        Set.prototype.add = realAdd;
    }
}

testEmp();
const grafana = loadGrafana();
const names = installWorld();
testSegment30(grafana, names);
testFees(grafana);
testTransferPending(grafana);
testRepairSetCache();

if (failed) {
    console.error(failed + ' failed');
    process.exit(1);
}
console.log('telemetry harness ok');
