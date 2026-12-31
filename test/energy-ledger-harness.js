'use strict';

global.EVENT_ATTACK = 1;
global.EVENT_BUILD = 4;
global.EVENT_HARVEST = 5;
global.EVENT_HEAL = 6;
global.EVENT_REPAIR = 7;
global.EVENT_UPGRADE_CONTROLLER = 9;
global.EVENT_TRANSFER = 12;
global.FIND_HOSTILE_CREEPS = 103;
global.FIND_SOURCES = 105;
global.FIND_DROPPED_RESOURCES = 106;
global.FIND_STRUCTURES = 107;
global.FIND_TOMBSTONES = 118;
global.FIND_RUINS = 123;
global.BODYPART_COST = {work: 100, carry: 50, move: 50, ranged_attack: 150, heal: 250, claim: 600};
global.CLAIM = 'claim';
global.TOWER_ENERGY_COST = 10;
global.LINK_LOSS_RATIO = 0.03;

const ledger = require('../default/modules/module.energyLedger.js');

let failed = 0;
let liveById = {};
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
        tombs: [],
        find(type) {
            if (type === FIND_HOSTILE_CREEPS) return room.hostiles || [];
            if (type === FIND_DROPPED_RESOURCES) {
                const raw = room.rawDropped || room.droppedEnergy || [];
                return raw.map(r => Object.assign({resourceType: 'energy'}, r));
            }
            return type === FIND_TOMBSTONES ? room.tombs : [];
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
    liveById = {};
    global.Game = {
        time,
        cpu: {bucket, limit: 20, getUsed() { return 0; }},
        creeps: {},
        rooms: {},
        getObjectById(id) { return liveById[id] || null; },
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
    world(26, 10000, [room]);
    ledger.run();
    cont.store.energy = 10;
    stor.store.energy = 95;
    room.events = [
        harvest(room, 10),
        {event: EVENT_UPGRADE_CONTROLLER, objectId: 'cr2', data: {energySpent: 5, amount: 5}},
    ];
    Game.time = 27;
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
    world(46, 10000, [room]);
    ledger.run();
    ext.store.energy = 100;
    spawn.spawning = {name: 'c1', needTime: 9, remainingTime: 9};
    Game.creeps.c1 = {
        body: [{type: 'work'}, {type: 'carry'}, {type: 'move'}],
        store: store(0),
        pos: {roomName: 'W2N2'},
        spawning: true,
    };
    Game.time = 47;
    ledger.run();
    const s = ledger.summary();
    check('spawn cost', s && s.sp.spn, 200);
    check('spawn residual', s && s.res, 0);
}

// Tower repair counts 10 once, not also as creep repair.
{
    const tower = {id: 't1', structureType: 'tower', store: store(500)};
    const room = mkRoom('W3N3', {towers: [tower]});
    world(66, 10000, [room]);
    ledger.run();
    tower.store.energy = 490;
    room.events = [{event: EVENT_REPAIR, objectId: 't1', data: {targetId: 'rd1', amount: 800, energySpent: 10}}];
    Game.time = 67;
    ledger.run();
    const s = ledger.summary();
    check('tower twr', s && s.sp.twr, 10);
    check('tower rpr', s && s.sp.rpr, undefined);
    check('tower residual', s && s.res, 0);
}

// Non-sample ticks do nothing. Sample ticks are % 20 === 6 (snapshot) and 7 (close).
{
    const room = mkRoom('W4N4', {storage: {id: 's', store: store(5)}});
    world(28, 10000, [room]);
    for (let t = 28; t < 46; t++) {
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
    world(26, 10000, [room]);
    ledger.run();
    Game.time = 47;
    ledger.run();
    check('stale snapshot summary', ledger.summary(), null);
    check('stale snapshot reads', room.logReads, 0);
}

// Bucket under 3000 skips both phases.
{
    const room = mkRoom('W5N5', {storage: {id: 's', store: store(5)}});
    world(26, 2999, [room]);
    ledger.run();
    check('low bucket prev', ledger._heap().prev, null);
    Game.cpu.bucket = 10000;
    ledger.run();
    check('bucket ok prev set', !!ledger._heap().prev, true);
    Game.time = 27;
    Game.cpu.bucket = 2999;
    ledger.run();
    check('low bucket close summary', ledger.summary(), null);
    check('low bucket close reads', room.logReads, 0);
}

// Window caps at 50 samples and evicts the oldest.
{
    const cont = {id: 'c1', structureType: 'container', store: store(0)};
    const room = mkRoom('W6N6', {containers: [cont]});
    world(26, 10000, [room]);
    for (let k = 0; k < 55; k++) {
        const base = 20 * (k + 10);
        Game.time = base + 6;
        ledger.run();
        cont.store.energy += 10;
        room.events = [harvest(room, 10)];
        Game.time = base + 7;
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
    world(26, 10000, owned, remotes);
    const all = owned.concat(remotes);
    const reads = () => all.reduce((n, r) => n + r.logReads, 0);
    // At most ROOMS_PER_TICK rooms per pair: enough pairs to sample each room once.
    const pairs = Math.ceil(all.length / ledger.ROOMS_PER_TICK);
    let maxReads = 0;
    for (let k = 0; k < pairs; k++) {
        Game.time = 20 * k + 26;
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
        const r0 = reads();
        Game.time = 20 * k + 27;
        ledger.run();
        maxReads = Math.max(maxReads, reads() - r0);
    }
    check('size rooms per close tick', maxReads <= ledger.ROOMS_PER_TICK, true);
    check('size every room sampled once', reads(), all.length);
    check('size rooms recorded', Object.keys(ledger._heap().rooms).length, all.length);
    const s = ledger.summary();
    const size = s ? JSON.stringify(s).length : -1;
    check('size under cap', size > 0 && size <= 1200, true);
    check('size rm capped', s && Object.keys(s.rm).length, 15);
    check('size flags owned', s && s.flag.length > 0, true);
    check('size flags no remotes', s && s.flag.every(n => n.indexOf('S5') > 0), true);
}

function roomSum(name) {
    return ledger._heap().rooms[name].sum;
}

function sumOf(o) {
    let n = 0;
    for (const k in o) n += o[k];
    return n;
}

function roomRes(name) {
    const s = roomSum(name);
    return s.d - (sumOf(s.inc) - sumOf(s.sp));
}

// a) A hauler carrying 1000 crosses from tracked room A to tracked room B.
{
    const a = mkRoom('W7N7', {storage: {id: 'sa', structureType: 'storage', store: store(500)}});
    const b = mkRoom('W8N7', {storage: {id: 'sb', structureType: 'storage', store: store(500)}});
    world(26, 10000, [a, b]);
    Game.creeps.h = {body: [{type: 'carry'}], store: store(1000), pos: {roomName: 'W7N7'}};
    ledger.run();
    Game.creeps.h.pos = {roomName: 'W8N7'};
    Game.time = 27;
    ledger.run();
    const s = ledger.summary();
    check('border A xout', roomSum('W7N7').sp.xout, 1000);
    check('border A xin', roomSum('W7N7').inc.xin, 0);
    check('border B xin', roomSum('W8N7').inc.xin, 1000);
    check('border B xout', roomSum('W8N7').sp.xout, 0);
    check('border A residual', roomRes('W7N7'), 0);
    check('border B residual', roomRes('W8N7'), 0);
    check('border empire xin', s && s.inc.xin, 1000);
    check('border empire xout', s && s.sp.xout, 1000);
    check('border empire residual', s && s.res, 0);
}

// f) A creep crossing a border with 0 energy produces no xin/xout.
{
    const a = mkRoom('W9N7', {storage: {id: 'sa', structureType: 'storage', store: store(500)}});
    const b = mkRoom('W9N8', {storage: {id: 'sb', structureType: 'storage', store: store(500)}});
    world(26, 10000, [a, b]);
    Game.creeps.z = {body: [{type: 'move'}], store: store(0), pos: {roomName: 'W9N7'}};
    ledger.run();
    Game.creeps.z.pos = {roomName: 'W9N8'};
    Game.time = 27;
    ledger.run();
    const s = ledger.summary();
    check('empty border xin', s && s.inc.xin, undefined);
    check('empty border xout', s && s.sp.xout, undefined);
    check('empty border A xout', roomSum('W9N7').sp.xout, 0);
    check('empty border B xin', roomSum('W9N8').inc.xin, 0);
    const none = ledger.borderFlows({z: {r: 'A', e: 0}}, [{name: 'z', room: 'B', e: 0}]);
    check('borderFlows empty xin', Object.keys(none.xin).length, 0);
    check('borderFlows empty xout', Object.keys(none.xout).length, 0);
}

// borderFlows pure helper: unknown creeps and same-room creeps are ignored.
{
    const bf = ledger.borderFlows(
        {h: {r: 'A', e: 5, b: 0}, s: {r: 'A', e: 3, b: 0}},
        [{name: 'h', room: 'B', e: 7}, {name: 'n', room: 'B', e: 9}, {name: 's', room: 'A', e: 3}]
    );
    check('borderFlows xin B', bf.xin.B, 7);
    check('borderFlows xout A', bf.xout.A, 7);
    check('borderFlows xin keys', Object.keys(bf.xin).length, 1);
    check('borderFlows xout keys', Object.keys(bf.xout).length, 1);
}

const BODY_TYPES = [];
for (let i = 0; i < 10; i++) BODY_TYPES.push('work');
for (let i = 0; i < 10; i++) BODY_TYPES.push('carry');
for (let i = 0; i < 10; i++) BODY_TYPES.push('move');

// A creep (10 WORK/10 CARRY/10 MOVE, ttl 750, carrying 200) dies in a room.
function corpseCase(name, t0, rate, toContainer) {
    const cont = {id: name + '-c', structureType: 'container', store: store(0), pos: {x: 10, y: 10}};
    const room = mkRoom(name, {containers: [cont]});
    world(t0 - 1, 10000, [room]);
    Game.creeps.cr = {
        body: BODY_TYPES.map(t => ({type: t})),
        store: store(200),
        pos: {roomName: name, x: 10, y: 10},
    };
    ledger.run();
    delete Game.creeps.cr;
    const corpse = ledger.corpseEnergy(BODY_TYPES, 750, 0, rate);
    const tomb = {
        id: name + '-t',
        pos: {x: 10, y: 10},
        store: store(toContainer ? 0 : 200 + corpse),
        creep: {name: 'cr', my: true, body: BODY_TYPES.map(t => ({type: t})), ticksToLive: 750},
    };
    if (toContainer) cont.store.energy = 200 + corpse;
    room.tombs = [tomb];
    Game.time = t0;
    ledger.run();
    return {s: ledger.summary(), corpse};
}

// b) Recycled creep: rate 1.0.
{
    const r = corpseCase('W1N2', 107, 1.0, false);
    check('recycle corpse value', r.corpse, 1000);
    check('recycle cor', r.s && r.s.inc.cor, r.corpse);
    check('recycle residual', r.s && r.s.res, 0);
    check('recycle room residual', roomRes('W1N2'), 0);
}

// c) Killed creep: rate 0.2.
{
    const r = corpseCase('W2N3', 127, 0.2, false);
    check('kill corpse value', r.corpse, 200);
    check('kill cor', r.s && r.s.inc.cor, r.corpse);
    check('kill residual', r.s && r.s.res, 0);
    check('kill room residual', roomRes('W2N3'), 0);
}

// d) Corpse energy spills into a container on the same tile, tombstone empty.
{
    const r = corpseCase('W3N4', 147, 1.0, true);
    check('spill cor', r.s && r.s.inc.cor, r.corpse);
    check('spill residual', r.s && r.s.res, 0);
    check('spill room residual', roomRes('W3N4'), 0);
}

// e) corpseEnergy unit checks.
{
    check('corpse ttl 0', ledger.corpseEnergy(BODY_TYPES, 0, 0, 1), 0);
    check('corpse ttl negative', ledger.corpseEnergy(BODY_TYPES, -5, 0, 1), 0);
    check('corpse no body', ledger.corpseEnergy(null, 100, 0, 1), 0);
    const fifty = [];
    for (let i = 0; i < 50; i++) fifty.push('heal');
    check('corpse part cap', ledger.corpseEnergy(fifty, 1500, 0, 1), 50 * 125);
    check('corpse part uncapped', ledger.corpseEnergy(fifty, 1500, 0, 0.2), 50 * 50);
    check('corpse claim life', ledger.corpseEnergy(['claim', 'move'], 600, 0, 1), 175);
    check('corpse object body', ledger.corpseEnergy([{type: 'work'}, {type: 'move'}], 1500, 0, 1), 150);
    check('corpse boosted', ledger.corpseEnergy(['work', 'work'], 1500, 1, 1), 220);
    check('corpse rate 1 body', ledger.corpseEnergy(BODY_TYPES, 750, 0, 1), 1000);
    check('corpse rate 0.2 body', ledger.corpseEnergy(BODY_TYPES, 750, 0, 0.2), 200);
}

// Foreign creeps: visible ones are registered with live(), unseen ones are not.
function live(c) {
    liveById[c.id] = c;
    return c;
}

// i) Foreign creep picks up a dropped pile of 1561 and stays in the room.
{
    const room = mkRoom('W10N10');
    room.droppedEnergy = [{id: 'p1', amount: 1561}];
    const f = {id: 'f1', my: false, pos: {roomName: 'W10N10'}, store: store(0)};
    room.hostiles = [f];
    world(26, 10000, [room]);
    live(f);
    ledger.run();
    room.droppedEnergy = [];
    f.store.energy = 1561;
    Game.time = 27;
    ledger.run();
    const s = ledger.summary();
    check('pickup foreign out', s && s.sp.foreign, 1561);
    check('pickup residual', roomRes('W10N10'), 0);
}

// ii) Same pickup, but the creep walks into an adjacent visible room.
{
    const a = mkRoom('W11N10');
    const b = mkRoom('W12N10');
    a.droppedEnergy = [{id: 'p2', amount: 1561}];
    const f = {id: 'f2', my: false, pos: {roomName: 'W11N10'}, store: store(0)};
    a.hostiles = [f];
    world(26, 10000, [a, b]);
    live(f);
    ledger.run();
    a.droppedEnergy = [];
    f.store.energy = 1561;
    f.pos = {roomName: 'W12N10'};
    Game.time = 27;
    ledger.run();
    const s = ledger.summary();
    check('move foreign out', s && s.sp.foreign, 1561);
    check('move A foreign out', roomSum('W11N10').sp.foreign, 1561);
    check('move B foreign out', roomSum('W12N10').sp.foreign, 0);
    check('move xin', s && s.inc.xin, undefined);
    check('move xout', s && s.sp.xout, undefined);
    check('move residual A', roomRes('W11N10'), 0);
    check('move residual B', roomRes('W12N10'), 0);
}

// iii) Foreign creep harvests 20 from a source in our remote: not hv, not fout.
{
    const home = mkRoom('W14N10');
    const remote = mkRoom('W13N10', {remote: true});
    const f = {id: 'f3', my: false, pos: {roomName: 'W13N10'}, store: store(0)};
    remote.hostiles = [f];
    world(26, 10000, [home], [remote]);
    live(f);
    ledger.run();
    f.store.energy = 20;
    remote.events = [{event: EVENT_HARVEST, objectId: 'f3', data: {targetId: 'W13N10-src', amount: 20}}];
    Game.time = 27;
    ledger.run();
    const s = ledger.summary();
    check('foreign harvest summary', !!s, true);
    check('foreign harvest hv', s && s.inc.hv, undefined);
    check('foreign harvest foreign out', s && s.sp.foreign, undefined);
    check('foreign harvest residual', roomRes('W13N10'), 0);
}

// iv) Foreign creep withdraws 500 from our container, then is out of sight.
{
    const cont = {id: 'c4', structureType: 'container', store: store(500)};
    const room = mkRoom('W15N10', {containers: [cont]});
    const f = {id: 'f4', my: false, pos: {roomName: 'W15N10'}, store: store(0)};
    room.hostiles = [f];
    world(26, 10000, [room]);
    ledger.run();
    cont.store.energy = 0;
    room.events = [{event: EVENT_TRANSFER, objectId: 'c4', data: {targetId: 'f4', amount: 500, resourceType: 'energy'}}];
    Game.time = 27;
    ledger.run();
    const s = ledger.summary();
    check('withdraw foreign out', s && s.sp.foreign, 500);
    check('withdraw residual', roomRes('W15N10'), 0);
}

// v) Foreign creep transfers 100 into our container: fin.
{
    const cont = {id: 'c5', structureType: 'container', store: store(0)};
    const room = mkRoom('W18N10', {containers: [cont]});
    const f = {id: 'f5', my: false, pos: {roomName: 'W18N10'}, store: store(100)};
    room.hostiles = [f];
    world(26, 10000, [room]);
    live(f);
    ledger.run();
    cont.store.energy = 100;
    f.store.energy = 0;
    room.events = [{event: EVENT_TRANSFER, objectId: 'f5', data: {targetId: 'c5', amount: 100, resourceType: 'energy'}}];
    Game.time = 27;
    ledger.run();
    const s = ledger.summary();
    check('deposit foreign in', s && s.inc.foreign, 100);
    check('deposit residual', roomRes('W18N10'), 0);
}

// vi) Source keeper tombstone appears with 620 energy: fin, not cor.
{
    const room = mkRoom('W19N10');
    world(26, 10000, [room]);
    ledger.run();
    room.tombs = [{id: 't6', pos: {x: 5, y: 5}, store: store(620), creep: {id: 'sk6', name: 'Keeper', my: false}}];
    Game.time = 27;
    ledger.run();
    const s = ledger.summary();
    check('keeper foreign in', s && s.inc.foreign, 620);
    check('keeper cor', (s && s.inc.cor) || 0, 0);
    check('keeper residual', roomRes('W19N10'), 0);
}

// vii) Our own recycle tombstone is counted only as cor.
{
    const r = corpseCase('W20N10', 167, 1.0, false);
    check('own tomb cor', r.s && r.s.inc.cor, r.corpse);
    check('own tomb foreign in', (r.s && r.s.inc.foreign) || 0, 0);
    check('own tomb foreign out', (r.s && r.s.sp.foreign) || 0, 0);
    check('own tomb residual', roomRes('W20N10'), 0);
}

// viii) Foreign creep builds its own site with 50: no bld, no fout.
{
    const room = mkRoom('W17N10');
    const f = {id: 'f8', my: false, pos: {roomName: 'W17N10'}, store: store(50)};
    room.hostiles = [f];
    world(26, 10000, [room]);
    live(f);
    ledger.run();
    f.store.energy = 0;
    room.events = [{event: EVENT_BUILD, objectId: 'f8', data: {energySpent: 50}}];
    Game.time = 27;
    ledger.run();
    const s = ledger.summary();
    check('foreign build summary', !!s, true);
    check('foreign build bld', (s && s.sp.bld) || 0, 0);
    check('foreign build foreign out', (s && s.sp.foreign) || 0, 0);
    check('foreign build residual', roomRes('W17N10'), 0);
}

// ix) Foreign creep carrying 100 picks up a 300 pile, then dies: tombstone 400 + corpse.
{
    const room = mkRoom('W21N10');
    room.droppedEnergy = [{id: 'p9', amount: 300}];
    const f = {id: 'f9', my: false, pos: {roomName: 'W21N10'}, store: store(100)};
    room.hostiles = [f];
    world(26, 10000, [room]);
    live(f);
    ledger.run();
    const body = [{type: 'move'}, {type: 'move'}, {type: 'carry'}, {type: 'work'}];
    const corpse = ledger.corpseEnergy(body, 1500, 0, 0.2);
    room.droppedEnergy = [];
    room.hostiles = [];
    delete liveById.f9;
    room.tombs = [{id: 't9', pos: {x: 9, y: 9}, store: store(400 + corpse),
        creep: {id: 'f9', name: 'x', my: false, body, ticksToLive: 1500}}];
    Game.time = 27;
    ledger.run();
    const s = ledger.summary();
    check('foreign death corpse>0', corpse > 0, true);
    check('foreign death foreign out', s && s.sp.foreign, 300);
    check('foreign death foreign in', s && s.inc.foreign, 400 + corpse);
    check('foreign death residual', roomRes('W21N10'), 0);
}

// x) room.droppedEnergy hides a pile near a keeper; the ledger must still see it (raw find).
{
    const room = mkRoom('W22N10');
    room.rawDropped = [{id: 'pk', amount: 1466}];
    room.droppedEnergy = [{id: 'pk', amount: 1466}];
    world(26, 10000, [room]);
    ledger.run();
    room.rawDropped = [{id: 'pk', amount: 1464}];
    room.droppedEnergy = []; // keeper walked within range 3
    Game.time = 27;
    ledger.run();
    const s = ledger.summary();
    check('hidden pile dec', s && s.sp.dec, 2);
    check('hidden pile residual', roomRes('W22N10'), 0);
}

// Terminal send fees. Each sender pays its own fee; the payload is counted once.
function terminalRoom(name, energy) {
    const room = mkRoom(name);
    room.terminal = {id: name + '-term', structureType: 'terminal', store: store(energy)};
    return room;
}

// xi) A 10k send with an 1800 fee: sender moves by 11800, dest by 10000, residual 0.
{
    const a = terminalRoom('W23N10', 20000);
    const b = terminalRoom('W24N10', 0);
    world(26, 10000, [a, b]);
    ledger.run();
    a.terminal.store.energy = 8200;
    b.terminal.store.energy = 10000;
    ledger.noteSendFee('W23N10', 1800);
    Game.market.outgoingTransactions = [
        {time: 27, resourceType: 'energy', amount: 10000, from: 'W23N10', to: 'W24N10', order: null},
    ];
    Game.market.incomingTransactions = [
        {time: 27, resourceType: 'energy', amount: 10000, from: 'W23N10', to: 'W24N10', order: null},
    ];
    Game.time = 27;
    ledger.run();
    check('fee send sender trm', roomSum('W23N10').sp.trm, 11800);
    check('fee send dest tr', roomSum('W24N10').inc.tr, 10000);
    check('fee send sender residual', roomRes('W23N10'), 0);
    check('fee send dest residual', roomRes('W24N10'), 0);
}

// xii) Round trip: each sender pays its own 1800 fee; each side nets -1800.
{
    const a = terminalRoom('W25N10', 20000);
    const b = terminalRoom('W26N10', 20000);
    world(26, 10000, [a, b]);
    ledger.run();
    a.terminal.store.energy = 18200;
    b.terminal.store.energy = 18200;
    ledger.noteSendFee('W25N10', 1800);
    ledger.noteSendFee('W26N10', 1800);
    Game.market.outgoingTransactions = [
        {time: 27, resourceType: 'energy', amount: 10000, from: 'W25N10', to: 'W26N10', order: null},
        {time: 27, resourceType: 'energy', amount: 10000, from: 'W26N10', to: 'W25N10', order: null},
    ];
    Game.market.incomingTransactions = [
        {time: 27, resourceType: 'energy', amount: 10000, from: 'W25N10', to: 'W26N10', order: null},
        {time: 27, resourceType: 'energy', amount: 10000, from: 'W26N10', to: 'W25N10', order: null},
    ];
    Game.time = 27;
    ledger.run();
    check('bounce A trm', roomSum('W25N10').sp.trm, 11800);
    check('bounce B trm', roomSum('W26N10').sp.trm, 11800);
    check('bounce A tr', roomSum('W25N10').inc.tr, 10000);
    check('bounce B tr', roomSum('W26N10').inc.tr, 10000);
    check('bounce A residual', roomRes('W25N10'), 0);
    check('bounce B residual', roomRes('W26N10'), 0);
}

// xiii) Payload with no fee recorded is counted exactly once.
{
    const a = terminalRoom('W27N10', 20000);
    const b = terminalRoom('W28N10', 0);
    world(26, 10000, [a, b]);
    ledger.run();
    a.terminal.store.energy = 10000;
    b.terminal.store.energy = 10000;
    Game.market.outgoingTransactions = [
        {time: 27, resourceType: 'energy', amount: 10000, from: 'W27N10', to: 'W28N10', order: null},
    ];
    Game.market.incomingTransactions = [
        {time: 27, resourceType: 'energy', amount: 10000, from: 'W27N10', to: 'W28N10', order: null},
    ];
    Game.time = 27;
    ledger.run();
    check('payload once sender trm', roomSum('W27N10').sp.trm, 10000);
    check('payload once dest tr', roomSum('W28N10').inc.tr, 10000);
    check('payload once sender residual', roomRes('W27N10'), 0);
    check('payload once dest residual', roomRes('W28N10'), 0);
}

// xiv) A fee noted before the snapshot belongs to an earlier window and is not counted.
{
    const a = terminalRoom('W29N10', 20000);
    world(26, 10000, [a]);
    ledger.noteSendFee('W29N10', 500);
    ledger.run();
    Game.time = 27;
    ledger.run();
    check('pre-snapshot fee not counted', roomSum('W29N10').sp.trm, 0);
}

if (failed) {
    process.exit(1);
}
console.log('ok');
