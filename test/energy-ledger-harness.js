'use strict';

global.EVENT_ATTACK = 1;
global.EVENT_BUILD = 4;
global.EVENT_HARVEST = 5;
global.EVENT_HEAL = 6;
global.EVENT_REPAIR = 7;
global.EVENT_UPGRADE_CONTROLLER = 9;
global.EVENT_TRANSFER = 12;
global.FIND_SOURCES = 105;
global.FIND_DROPPED_RESOURCES = 106;
global.FIND_STRUCTURES = 107;
global.FIND_TOMBSTONES = 118;
global.FIND_RUINS = 123;
global.BODYPART_COST = {work: 100, carry: 50, move: 50};
global.TOWER_ENERGY_COST = 10;
global.LINK_LOSS_RATIO = 0.03;

const ledger = require('../default/modules/module.energyLedger.js');

let failed = 0;
function check(name, actual, expected) {
    if (actual !== expected) {
        failed++;
        console.log(`FAIL ${name}: expected ${expected}, got ${actual}`);
    }
}

function store(n) {
    return {energy: n};
}

function mkRoom(name, o) {
    o = o || {};
    const room = {
        name,
        controller: o.remote ? null : {my: true, level: 8},
        storage: o.storage,
        terminal: undefined,
        containers: o.containers || [],
        links: [],
        towers: o.towers || [],
        spawns: o.spawns || [],
        extensions: o.extensions || [],
        labs: [],
        nuker: null,
        powerSpawn: null,
        factory: null,
        sources: [{id: name + '-src'}],
        droppedEnergy: [],
        events: [],
        logReads: 0,
        find() {
            return [];
        },
        getEventLog() {
            room.logReads++;
            return room.events;
        },
    };
    return room;
}

function world(time, bucket, owned, remotes) {
    ledger.reset();
    global.Game = {
        time,
        cpu: {bucket, limit: 20, getUsed() { return 0; }},
        creeps: {},
        rooms: {},
        market: {
            incomingTransactions: [],
            outgoingTransactions: [],
            orders: {},
            calcTransactionCost() { return 0; },
        },
    };
    global.ENERGY_EXPENSE = undefined;
    global.MY_ROOMS = owned.map(r => r.name);
    global.ROOM_REMOTE_TARGETS = {};
    for (let i = 0; i < owned.length; i++) Game.rooms[owned[i].name] = owned[i];
    if (remotes && remotes.length && owned.length) {
        global.ROOM_REMOTE_TARGETS[owned[0].name] = remotes.map(r => ({room: r.name, source: r.name + '-src'}));
        for (let i = 0; i < remotes.length; i++) Game.rooms[remotes[i].name] = remotes[i];
    }
}

function harvest(room, n) {
    return {event: EVENT_HARVEST, objectId: 'cr', data: {targetId: room.name + '-src', amount: n}};
}

// Harvest 10 into a container, upgrade 5 out of storage: residual 0.
{
    const cont = {id: 'c1', structureType: 'container', store: store(0)};
    const stor = {id: 's1', structureType: 'storage', store: store(100)};
    const room = mkRoom('W1N1', {containers: [cont], storage: stor});
    world(19, 10000, [room]);
    ledger.run();
    cont.store.energy = 10;
    stor.store.energy = 95;
    room.events = [
        harvest(room, 10),
        {event: EVENT_UPGRADE_CONTROLLER, objectId: 'cr2', data: {energySpent: 5, amount: 5}},
    ];
    Game.time = 20;
    ledger.run();
    const s = ledger.summary();
    check('ledger summary exists', !!s, true);
    check('harvest n', s && s.n, 1);
    check('harvest hv', s && s.inc.hv, 10);
    check('upgrade upg', s && s.sp.upg, 5);
    check('harvest residual', s && s.res, 0);
    check('harvest flag', s && s.flag.length, 0);
}

// Spawn cost counted from the creep body.
{
    const ext = {id: 'e1', structureType: 'extension', store: store(300)};
    const spawn = {id: 'sp1', structureType: 'spawn', store: store(0), spawning: null};
    const room = mkRoom('W2N2', {extensions: [ext], spawns: [spawn]});
    world(39, 10000, [room]);
    ledger.run();
    ext.store.energy = 100;
    spawn.spawning = {name: 'c1', needTime: 9, remainingTime: 9};
    Game.creeps.c1 = {
        body: [{type: 'work'}, {type: 'carry'}, {type: 'move'}],
        store: store(0),
        pos: {roomName: 'W2N2'},
        spawning: true,
    };
    Game.time = 40;
    ledger.run();
    const s = ledger.summary();
    check('spawn cost', s && s.sp.spn, 200);
    check('spawn residual', s && s.res, 0);
}

// Tower repair counts 10 once, not also as creep repair.
{
    const tower = {id: 't1', structureType: 'tower', store: store(500)};
    const room = mkRoom('W3N3', {towers: [tower]});
    world(59, 10000, [room]);
    ledger.run();
    tower.store.energy = 490;
    room.events = [{event: EVENT_REPAIR, objectId: 't1', data: {targetId: 'rd1', amount: 800, energySpent: 10}}];
    Game.time = 60;
    ledger.run();
    const s = ledger.summary();
    check('tower twr', s && s.sp.twr, 10);
    check('tower rpr', s && s.sp.rpr, undefined);
    check('tower residual', s && s.res, 0);
}

// Non-sample ticks do nothing.
{
    const room = mkRoom('W4N4', {storage: {id: 's', store: store(5)}});
    world(21, 10000, [room]);
    for (let t = 21; t < 39; t++) {
        Game.time = t;
        ledger.run();
    }
    check('non-sample prev', ledger._heap().prev, null);
    check('non-sample reads', room.logReads, 0);
    check('non-sample summary', ledger.summary(), null);
}

// A snapshot that is not exactly one tick old is dropped.
{
    const room = mkRoom('W4N5', {storage: {id: 's', store: store(5)}});
    world(19, 10000, [room]);
    ledger.run();
    Game.time = 40;
    ledger.run();
    check('stale snapshot summary', ledger.summary(), null);
    check('stale snapshot reads', room.logReads, 0);
}

// Bucket under 3000 skips both phases.
{
    const room = mkRoom('W5N5', {storage: {id: 's', store: store(5)}});
    world(19, 2999, [room]);
    ledger.run();
    check('low bucket prev', ledger._heap().prev, null);
    Game.cpu.bucket = 10000;
    ledger.run();
    check('bucket ok prev set', !!ledger._heap().prev, true);
    Game.time = 20;
    Game.cpu.bucket = 2999;
    ledger.run();
    check('low bucket close summary', ledger.summary(), null);
    check('low bucket close reads', room.logReads, 0);
}

// Window caps at 50 samples and evicts the oldest.
{
    const cont = {id: 'c1', structureType: 'container', store: store(0)};
    const room = mkRoom('W6N6', {containers: [cont]});
    world(19, 10000, [room]);
    for (let k = 0; k < 55; k++) {
        const base = 20 * (k + 10);
        Game.time = base - 1;
        ledger.run();
        cont.store.energy += 10;
        room.events = [harvest(room, 10)];
        Game.time = base;
        ledger.run();
    }
    const s = ledger.summary();
    check('window n', s && s.n, 50);
    check('window hv', s && s.inc.hv, 500);
    check('window residual', s && s.res, 0);
}

// 30 owned rooms plus 20 remotes stay under the size cap.
{
    const owned = [];
    const remotes = [];
    for (let i = 0; i < 30; i++) {
        owned.push(mkRoom('E' + (10 + i) + 'S5', {storage: {id: 's' + i, store: store(1000)}}));
    }
    for (let i = 0; i < 20; i++) remotes.push(mkRoom('E' + (60 + i) + 'S6', {remote: true}));
    world(19, 10000, owned, remotes);
    ledger.run();
    for (let i = 0; i < owned.length; i++) {
        owned[i].storage.store.energy += 1000;
        owned[i].events = [harvest(owned[i], 10)];
    }
    for (let i = 0; i < remotes.length; i++) {
        remotes[i].events = [
            harvest(remotes[i], 5 * i),
            {event: EVENT_BUILD, objectId: 'b', data: {energySpent: 20}},
        ];
    }
    Game.time = 20;
    ledger.run();
    const s = ledger.summary();
    const size = s ? JSON.stringify(s).length : -1;
    check('size under cap', size > 0 && size <= 1200, true);
    check('size rm capped', s && Object.keys(s.rm).length, 15);
    check('size flags owned', s && s.flag.length > 0, true);
    check('size flags no remotes', s && s.flag.every(n => n.indexOf('S5') > 0), true);
}

if (failed) {
    process.exit(1);
}
console.log('ok');
