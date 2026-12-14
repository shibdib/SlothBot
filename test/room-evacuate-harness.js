/*
 * Room evacuation (module.evacuate). No Screeps VM.
 * Run: node test/room-evacuate-harness.js
 */
'use strict';

const assert = require('assert');
const fs = require('fs');
const path = require('path');
const Module = require('module');

const ROOT = path.resolve(__dirname, '..');
const EVAC_FILE = path.join(ROOT, 'default/modules/module.evacuate.js');
const BREACH_FILE = path.join(ROOT, 'default/modules/module.breachEvac.js');

const used = [];
const termStub = {
    markTerminalsUsed: (from, to, resource, kind) => used.push({from, to, resource, kind}),
    recordTransferEnergyCost: () => 0,
};
const origRequire = Module.prototype.require;
Module.prototype.require = function (id) {
    if (id === 'termTransfers') return termStub;
    if (id === 'termNodes') return {canSend: () => true, roomsConnected: () => true};
    if (id === 'module.breachEvac') return origRequire.call(this, BREACH_FILE);
    if (id === 'module.evacuate') return origRequire.call(this, EVAC_FILE);
    return origRequire.apply(this, arguments);
};

const ev = require(EVAC_FILE);
const breach = require(BREACH_FILE);

global.roomLink = (n) => n;
const logs = [];
global.log = {a: (m) => logs.push(m), w: (m) => logs.push(m), i: (m) => logs.push(m), e: (m) => logs.push('E ' + m)};
global.OK = 0;
global.STORAGE_CAPACITY = 1000000;
global.TERMINAL_CAPACITY = 300000;
global.MY_ROOMS = [];

// ---- priority order -------------------------------------------------------
function testPriority() {
    const order = ['XGH2O', 'GH', 'power', 'ops', 'silicon', 'utrium_bar', 'H', 'battery', 'energy'];
    const classes = order.map(ev.resourceClass);
    for (let i = 1; i < classes.length; i++) {
        assert.ok(classes[i] >= classes[i - 1], `${order[i]} ships no earlier than ${order[i - 1]}`);
    }
    assert.ok(ev.resourceClass('XGH2O') < ev.resourceClass('power'));
    assert.ok(ev.resourceClass('power') < ev.resourceClass('ops'));
    assert.ok(ev.resourceClass('ops') < ev.resourceClass('silicon'));
    assert.ok(ev.resourceClass('silicon') < ev.resourceClass('H'), 'commodities before base minerals');
    assert.ok(ev.resourceClass('H') < ev.resourceClass('energy'));
    assert.strictEqual(ev.resourceClass('G'), ev.resourceClass('GH'), 'ghodium is a compound');

    const store = {energy: 90000, H: 50000, silicon: 300, ops: 800, power: 1200, XGH2O: 400, XUH2O: 2500, UO: 5000};
    const cands = ev.sendCandidates(store, {energy: 100000}, {reason: 'rebuild', keep: 0}, false);
    assert.deepStrictEqual(cands.map((c) => c.resource),
        ['XUH2O', 'XGH2O', 'UO', 'power', 'ops', 'silicon', 'H', 'energy'],
        'T3 (biggest first), compounds, power, ops, commodities, minerals, energy last');

    const dust = ev.sendCandidates({H: 40, energy: 90000}, null, {reason: 'rebuild', keep: 0}, false);
    assert.deepStrictEqual(dust.map((c) => c.resource), ['energy'], 'a pile under 100 does not ship');

    const pending = ev.sendCandidates({H: 5000, energy: 90000}, {energy: 1}, {reason: 'rebuild', keep: 0}, true);
    assert.deepStrictEqual(pending.map((c) => c.resource), ['H'], 'energy waits while stock is still outside the terminal');
}

function testKeep() {
    assert.strictEqual(ev.energyKeep({reason: 'rebuild'}), ev.REBUILD_KEEP, 'a rebuild keeps its energy for the new core');
    assert.strictEqual(ev.energyKeep({reason: 'rebuild', keep: 0}), 0, 'an explicit keep still wins');
    assert.strictEqual(ev.energyKeep({reason: 'siege'}), 30000);
    assert.strictEqual(ev.energyKeep({reason: 'nuke'}), 20000);
    assert.strictEqual(ev.energyKeep({reason: 'manual'}), 20000);
    assert.strictEqual(ev.energyKeep({reason: 'siege', keep: 5000}), 5000, 'number is the energy reserve');
    assert.strictEqual(ev.energyKeep({reason: 'siege', keep: {energy: 123}}), 123);
    assert.strictEqual(ev.resourceKeep({keep: {XGH2O: 3000}}, 'XGH2O'), 3000);

    const c = ev.sendCandidates({energy: 50000, XGH2O: 4000}, {energy: 10000}, {reason: 'siege', keep: {energy: 30000, XGH2O: 3000}}, false);
    assert.deepStrictEqual(c.map((x) => [x.resource, x.amount]), [['XGH2O', 1000], ['energy', 30000]],
        'keep holds back both a named resource and energy (storage energy counts toward the reserve)');
    const held = ev.sendCandidates({energy: 20000}, {energy: 10000}, {reason: 'siege'}, false);
    assert.strictEqual(held.length, 0, 'the siege reserve stays in the room');
}

// ---- receivers -------------------------------------------------------------
function testReceiver() {
    const feeFor = (amount, dest) => Math.ceil(amount * ({near: 0.1, far: 0.4, core: 0.11, mid: 0.2}[dest] || 0.3));
    const base = (o) => Object.assign({role: '', free: 100000, self: false, evacuating: false, dangerous: false, nuked: false, pressured: false}, o);

    let r = ev.chooseReceiver([base({name: 'far'}), base({name: 'near'}), base({name: 'mid'})], 'H', 10000, feeFor);
    assert.strictEqual(r.name, 'near', 'cheapest fee per unit wins');

    r = ev.chooseReceiver([base({name: 'near'}), base({name: 'core', role: 'core'})], 'H', 10000, feeFor);
    assert.strictEqual(r.name, 'core', 'a core room is discounted (0.11*0.85 < 0.1)');

    r = ev.chooseReceiver([
        base({name: 'near', self: true}),
        base({name: 'mid', evacuating: true}),
        base({name: 'far', dangerous: true}),
        base({name: 'core', nuked: true}),
    ], 'H', 1000, feeFor);
    assert.strictEqual(r, null, 'self, evacuating, under attack and nuked rooms never receive');

    r = ev.chooseReceiver([base({name: 'near', free: 3000}), base({name: 'far', free: 50000})], 'H', 20000, feeFor);
    assert.strictEqual(r.name, 'far', 'a room that fits the whole shipment beats a cheaper one that does not');

    r = ev.chooseReceiver([base({name: 'near', free: 3000}), base({name: 'far', free: 4000})], 'H', 20000, feeFor);
    assert.strictEqual(r.name, 'near');
    assert.strictEqual(r.amount, 3000, 'partial shipment is capped at free space');

    r = ev.chooseReceiver([base({name: 'near', pressured: true}), base({name: 'far'})], 'H', 1000, feeFor);
    assert.strictEqual(r.name, 'far', 'a room with a packed storage is the last choice');
    r = ev.chooseReceiver([base({name: 'near', pressured: true})], 'H', 1000, feeFor);
    assert.strictEqual(r.name, 'near', 'but still a choice when it is the only one');

    r = ev.chooseReceiver([base({name: 'near', free: 50})], 'H', 1000, feeFor);
    assert.strictEqual(r, null, 'no room for the minimum send');
    r = ev.chooseReceiver([base({name: 'near', free: 500})], 'energy', 1000, feeFor);
    assert.strictEqual(r, null, 'energy minimum is 1000');
}

function testPlanSend() {
    const feeFor = (amount) => Math.ceil(amount * 0.25);
    const cands = [{resource: 'XGH2O', amount: 4000}, {resource: 'H', amount: 20000}];
    const destsFor = (res) => res === 'XGH2O'
        ? []
        : [{name: 'a', role: 'core', free: 10000, self: false, evacuating: false, dangerous: false, nuked: false, pressured: false}];
    let p = ev.planSend(cands, 100000, destsFor, feeFor);
    assert.deepStrictEqual(p, {resource: 'H', amount: 10000, dest: 'a'}, 'a resource nobody can take is skipped, the next one ships');

    p = ev.planSend([{resource: 'H', amount: 20000}], 1000, destsFor, feeFor);
    assert.ok(p && p.amount <= 4000 && Math.ceil(p.amount * 0.25) <= 1000, 'shipment shrinks to the energy on hand: ' + JSON.stringify(p));

    p = ev.planSend([{resource: 'energy', amount: 9000}], 9500, (r) => destsFor('H'), feeFor);
    assert.ok(p && p.amount + Math.ceil(p.amount * 0.25) <= 9500, 'an energy payload also pays its own fee');

    assert.strictEqual(ev.planSend([], 100000, destsFor, feeFor), null);
}

function testFeeKeep() {
    const feeFor = (amount) => Math.ceil(amount * 0.1);
    const destsFor = () => [{name: 'a', role: '', free: 100000, self: false, evacuating: false, dangerous: false, nuked: false, pressured: false}];
    const mem = {reason: 'manual', keep: 20000};

    // Live bug on E44S23: spare was offered as the payload, and the fee came out of the keep.
    // terminal 25000 + storage 5000 = 30000, keep 20000, spare 10000. A 10000 energy send
    // at 10% fee would leave 19000. Spendable is 10000, so payload + fee must stay <= 10000.
    const termE = 25000;
    const storE = 5000;
    const budget = ev.spendableEnergy(termE, storE, mem);
    assert.strictEqual(budget, 10000, 'spendable is storage+terminal minus keep, capped at terminal');

    const offered = ev.sendCandidates({energy: termE}, {energy: storE}, mem, false);
    assert.deepStrictEqual(offered, [{resource: 'energy', amount: 10000}]);

    const p = ev.planSend(offered, budget, destsFor, feeFor);
    assert.ok(p, 'an energy send still goes out when there is spare above keep');
    assert.strictEqual(p.resource, 'energy');
    assert.ok(p.amount + Math.ceil(p.amount * 0.1) <= budget,
        'payload plus fee stays within energy above keep: ' + JSON.stringify(p));
    assert.ok(termE + storE - p.amount - Math.ceil(p.amount * 0.1) >= 20000,
        'room energy does not fall below keep');

    // At exactly keep, no energy send, and a mineral send cannot spend keep on its fee.
    const atKeep = ev.spendableEnergy(15000, 5000, mem);
    assert.strictEqual(atKeep, 0);
    assert.strictEqual(ev.planSend([{resource: 'energy', amount: 5000}], atKeep, destsFor, feeFor), null,
        'no energy send when the room is at keep');
    assert.strictEqual(ev.planSend([{resource: 'H', amount: 5000}], atKeep, destsFor, feeFor), null,
        'a non-energy send does not spend keep energy on the fee');

    // Mineral send is allowed when there is enough energy above keep to pay the fee.
    const mineralBudget = ev.spendableEnergy(22000, 0, mem);
    assert.strictEqual(mineralBudget, 2000);
    const m = ev.planSend([{resource: 'H', amount: 5000}], mineralBudget, destsFor, feeFor);
    assert.ok(m && m.resource === 'H', 'mineral still ships when the fee fits in energy above keep');
    assert.ok(Math.ceil(m.amount * 0.1) <= mineralBudget, 'mineral fee stays within energy above keep: ' + JSON.stringify(m));

    // Storage energy counts toward keep, so a full terminal cannot spend past it.
    assert.strictEqual(ev.spendableEnergy(30000, 0, mem), 10000);
    assert.strictEqual(ev.spendableEnergy(10000, 20000, mem), 10000);
    assert.strictEqual(ev.spendableEnergy(5000, 25000, mem), 5000, 'cannot spend more than the terminal holds');
    assert.strictEqual(ev.spendableEnergy(5000, 10000, mem), 0, 'terminal energy is held when the room is under keep');

    // An explicit rebuild keep of 0: the whole terminal energy is spendable.
    assert.strictEqual(ev.spendableEnergy(9000, 1000, {reason: 'rebuild', keep: 0}), 9000);
}

// ---- storage onto terminal ---------------------------------------------------
function testStoreMove() {
    const mem = {reason: 'siege', keep: 30000};
    let m = ev.planStoreMove({energy: 90000, XGH2O: 900}, {energy: 100}, 50000, mem);
    assert.deepStrictEqual(m, {resource: 'energy', amount: 4900, fee: true}, 'fee energy first, ignoring the reserve');

    m = ev.planStoreMove({energy: 90000, H: 8000, XGH2O: 900, power: 300}, {energy: 6000}, 50000, mem);
    assert.strictEqual(m.resource, 'XGH2O', 'then by priority');
    m = ev.planStoreMove({energy: 90000, H: 8000}, {energy: 6000}, 5000, mem);
    assert.deepStrictEqual(m, {resource: 'H', amount: 5000}, 'capped at terminal space');
}

function testStoreMoveEnergyPhase() {
    const mem = {reason: 'siege', keep: 30000};
    const m = ev.planStoreMove({energy: 80000}, {energy: 6000}, 100000, mem);
    // spare = 80000 + 6000 - 30000 = 56000; 6000 already on the terminal, so 50000 moves.
    assert.deepStrictEqual(m, {resource: 'energy', amount: 50000});
    assert.strictEqual(ev.planStoreMove({energy: 20000}, {energy: 6000}, 100000, mem), null, 'nothing above the reserve');
    assert.strictEqual(ev.planStoreMove({energy: 80000, H: 500}, {energy: 6000}, 0, mem), null, 'terminal full');
    const rebuild = ev.planStoreMove({energy: 80000}, {energy: 6000}, 100000, {reason: 'rebuild', keep: 0});
    assert.deepStrictEqual(rebuild, {resource: 'energy', amount: 80000}, 'keep 0 keeps nothing');
    assert.strictEqual(ev.planStoreMove({energy: 80000}, {energy: 6000}, 100000, {reason: 'rebuild'}), null,
        'rebuild default: the stock stays where it is until a structure has to go');
    assert.deepStrictEqual(ev.planStoreMove({energy: 80000}, {energy: 6000}, 100000, {reason: 'rebuild', relocate: 'storage'}),
        {resource: 'energy', amount: 80000}, 'storage is the one moving: it empties onto the terminal');
    assert.deepStrictEqual(ev.planStoreMove({energy: 80000}, {energy: 6000}, 30000, {reason: 'rebuild', relocate: 'storage'}),
        {resource: 'energy', amount: 30000}, 'bounded by what the terminal holds');
}

function testRemaining() {
    const stores = [
        {store: {energy: 50000, H: 700}, energy: true},
        {store: {energy: 100000, XGH2O: 40}, energy: true},
        {store: {energy: 2000, G: 800}, energy: false},
    ];
    const r = ev.remainingStock(stores, {reason: 'siege'});
    assert.strictEqual(r.other, 1500, 'dust under 100 is not stock');
    assert.strictEqual(r.energy, 120000, 'terminal + storage energy above the reserve; lab energy ignored');
    const done = ev.remainingStock([{store: {energy: 20000, H: 99}, energy: true}], {reason: 'siege'});
    assert.deepStrictEqual(done, {other: 0, energy: 0});
}

// ---- loader ----------------------------------------------------------------
function testLoader() {
    const mem = {reason: 'rebuild'};
    const sources = [
        {id: 'lab1', kind: 'lab', store: {energy: 2000, OH: 1500}, dist: 3},
        {id: 'fac', kind: 'factory', store: {energy: 1000, silicon: 700, battery: 400}, dist: 5},
        {id: 'ps', kind: 'powerSpawn', store: {energy: 4000, power: 90}, dist: 2},
        {id: 'nk', kind: 'nuker', store: {energy: 300000, G: 3000}, dist: 1},
    ];
    const pick = ev.pickLoad(sources, {energy: 6000}, 100000, mem);
    assert.deepStrictEqual([pick.src, pick.resource], ['nk', 'G'], 'same class: the nearer source first');
    const noNuker = ev.pickLoad(sources.slice(0, 3), {energy: 6000}, 100000, mem);
    assert.deepStrictEqual([noNuker.src, noNuker.resource], ['lab1', 'OH'], 'compound before commodity');

    assert.deepStrictEqual(ev.sourceItems('nuker', {energy: 300000, G: 3000}, mem), [{resource: 'G', amount: 3000}], 'nuker gives ghodium, not its charge');
    assert.deepStrictEqual(ev.sourceItems('powerSpawn', {energy: 4000, power: 90}, mem), [], 'power under the minimum stays');
    assert.deepStrictEqual(ev.sourceItems('powerSpawn', {energy: 4000, power: 100}, mem), [{resource: 'power', amount: 100}]);
    assert.deepStrictEqual(ev.sourceItems('factory', {energy: 1000, silicon: 700, battery: 400}, mem).map((x) => x.resource), ['silicon', 'battery']);
    assert.deepStrictEqual(ev.sourceItems('lab', {energy: 2000}, mem), [], 'lab energy stays');

    assert.strictEqual(ev.pickLoad(sources, {}, 0, mem), null, 'terminal full: nothing to load');

    const storageFirst = ev.pickLoad([{id: 'st', kind: 'storage', store: {energy: 50000, H: 9000}, dist: 9}, {id: 'lab1', kind: 'lab', store: {H: 300}, dist: 1}], {energy: 100}, 100000, mem);
    assert.strictEqual(storageFirst.resource, 'energy', 'fee energy is the first load when the terminal is dry');
    assert.strictEqual(storageFirst.src, 'st');

    assert.strictEqual(ev.nextLoaderAction({active: false}), 'clear');
    assert.strictEqual(ev.nextLoaderAction({active: true, inRoom: false}), 'moveRoom');
    assert.strictEqual(ev.nextLoaderAction({active: true, inRoom: true, carried: 50, nearTerminal: false}), 'moveTerminal');
    assert.strictEqual(ev.nextLoaderAction({active: true, inRoom: true, carried: 50, nearTerminal: true}), 'transfer');
    assert.strictEqual(ev.nextLoaderAction({active: true, inRoom: true, carried: 0, item: null}), 'clear');
    assert.strictEqual(ev.nextLoaderAction({active: true, inRoom: true, carried: 0, item: {}, nearSource: false}), 'moveSource');
    assert.strictEqual(ev.nextLoaderAction({active: true, inRoom: true, carried: 0, item: {}, nearSource: true}), 'withdraw');
}

// ---- Game-side lifecycle -----------------------------------------------------
function makeStore(obj, capacity) {
    const store = Object.assign({}, obj);
    Object.defineProperty(store, 'getFreeCapacity', {enumerable: false, value: () => capacity - Object.keys(store).reduce((a, k) => a + store[k], 0)});
    Object.defineProperty(store, 'getUsedCapacity', {enumerable: false, value: () => Object.keys(store).reduce((a, k) => a + store[k], 0)});
    Object.defineProperty(store, 'getCapacity', {enumerable: false, value: () => capacity});
    return store;
}

function makeRoom(name, o) {
    const sent = [];
    const room = {
        name,
        memory: Object.assign({}, o.memory || {}),
        controller: {my: true, level: 8},
        sent,
    };
    if (o.terminal !== false) {
        room.terminal = {
            id: name + '-term',
            store: makeStore(o.terminalStore || {}, 300000),
            cooldown: 0,
            isActive: () => true,
            send: (res, amt, dest) => { sent.push({res, amt, dest}); room.terminal.cooldown = 10; return 0; },
        };
    }
    if (o.storage !== false) room.storage = {id: name + '-stor', store: makeStore(o.storageStore || {}, 1000000)};
    room.labs = [];
    return room;
}

function setupGame(rooms, time) {
    global.Game = {
        time: time || 1000,
        rooms: {},
        creeps: {},
        market: {
            orders: {},
            cancelled: [],
            cancelOrder(id) { global.Game.market.cancelled.push(id); return 0; },
            calcTransactionCost: (amount, from, to) => Math.ceil(amount * (to === 'E2N2' ? 0.1 : 0.3)),
        },
        map: {getRoomLinearDistance: () => 3},
    };
    global.MY_ROOMS = [];
    for (const r of rooms) {
        global.Game.rooms[r.name] = r;
        global.MY_ROOMS.push(r.name);
    }
    global.Memory = {rooms: {}};
    for (const r of rooms) global.Memory.rooms[r.name] = r.memory;
}

function testLifecycle() {
    const home = makeRoom('E1N1', {terminalStore: {energy: 20000, XGH2O: 3000, H: 9000}, storageStore: {energy: 200000}});
    const near = makeRoom('E2N2', {memory: {colonyProfile: {role: 'core'}}});
    const hot = makeRoom('E3N3', {memory: {dangerousAttack: 1}});
    const gone = makeRoom('E4N4', {memory: {evacuate: {reason: 'manual', since: 1}}});
    setupGame([home, near, hot, gone], 1000);
    global.Game.market.orders = {
        o1: {roomName: 'E1N1', type: 'buy'},
        o2: {roomName: 'E1N1', type: 'sell'},
        o3: {roomName: 'E2N2', type: 'buy'},
    };

    assert.deepStrictEqual(ev.begin(makeRoom('E9N9', {terminal: false}), {}).reason, 'no-terminal');
    const res = ev.begin(home, {reason: 'siege'});
    assert.ok(res.ok && !res.already);
    assert.strictEqual(home.memory.evacuate.reason, 'siege');
    assert.deepStrictEqual(global.Game.market.cancelled, ['o1'], 'only this room\'s buy orders are cancelled');
    assert.ok(ev.begin(home, {keep: 7000}).already, 'second call updates the running evacuation');
    assert.strictEqual(home.memory.evacuate.keep, 7000);
    assert.strictEqual(home.memory.evacuate.since, 1000);

    ev.run(home, []);
    assert.strictEqual(home.sent.length, 1, 'one send per terminal cooldown');
    assert.deepStrictEqual(home.sent[0], {res: 'XGH2O', amt: 3000, dest: 'E2N2'}, 'T3 first, to the only valid receiver');
    assert.strictEqual(used[used.length - 1].to, 'E2N2');
    ev.run(home, []);
    assert.strictEqual(home.sent.length, 1, 'terminal on cooldown: no second send');

    global.Game.time += 11;
    home.terminal.cooldown = 0;
    home.terminal.store.XGH2O = 0;
    home.memory.evacuate.nextTry = 0;
    ev.run(home, []);
    assert.strictEqual(home.sent[1].res, 'H');

    // The status pass counts what is left.
    assert.ok(home.memory.evacuate.left > 0);
    const st = ev.statusOf(home);
    assert.ok(st.active && st.reason === 'siege' && st.shipped >= 3000 && st.energyKeep === 7000);

    // time limit
    home.memory.evacuate.until = global.Game.time + 5;
    global.Game.time += 6;
    ev.run(home, []);
    assert.strictEqual(home.memory.evacuate, undefined, 'until passes: mode clears');

    // no terminal left: mode clears itself
    const stripped = makeRoom('E5N5', {terminalStore: {H: 1000}});
    setupGame([stripped, near], 2000);
    ev.begin(stripped, {reason: 'rebuild'});
    delete stripped.terminal;
    ev.run(stripped, []);
    assert.strictEqual(stripped.memory.evacuate, undefined);

    // exit leaves the room usable and the loader free
    const b = makeRoom('E6N6', {terminalStore: {H: 1000}});
    setupGame([b, near], 3000);
    global.Game.creeps.h1 = {memory: {evacLoad: 1}};
    ev.begin(b, {});
    b.memory._evCreep = 'h1';
    assert.strictEqual(ev.cancel(b, 'test'), true);
    assert.strictEqual(b.memory.evacuate, undefined);
    assert.strictEqual(b.memory._evCreep, undefined);
    assert.strictEqual(global.Game.creeps.h1.memory.evacLoad, undefined, 'loader released');
    assert.strictEqual(ev.cancel(b), false);

    // no receiver at all: nothing is sent, retry is delayed (CPU-light)
    const lonely = makeRoom('E7N7', {terminalStore: {H: 5000}});
    setupGame([lonely], 4000);
    ev.begin(lonely, {});
    ev.run(lonely, []);
    assert.strictEqual(lonely.sent.length, 0);
    assert.ok(lonely.memory.evacuate.nextTry > 4000);

    // a receiver that is itself evacuating gets nothing
    const src = makeRoom('E8N8', {terminalStore: {H: 5000}});
    const other = makeRoom('E8N7', {memory: {evacuate: {reason: 'nuke', since: 1}}});
    setupGame([src, other], 5000);
    ev.begin(src, {});
    ev.run(src, []);
    assert.strictEqual(src.sent.length, 0);
}

// ---- hub task ----------------------------------------------------------------
function testHubTask() {
    const room = makeRoom('E1N1', {terminalStore: {energy: 100}, storageStore: {energy: 90000, XGH2O: 400}});
    setupGame([room], 10);
    ev.begin(room, {reason: 'siege'});
    let t = ev.planHubTask(room, 1600);
    assert.deepStrictEqual(t, {withdrawTarget: 'E1N1-stor', deliveryTarget: 'E1N1-term', resource: 'energy', amount: 1600},
        'fee energy first, capped at carry');
    room.terminal.store.energy = 8000;
    t = ev.planHubTask(room, 1600);
    assert.strictEqual(t.resource, 'XGH2O');
    assert.strictEqual(t.amount, 400);
    delete room.memory.evacuate;
    assert.strictEqual(ev.planHubTask(room, 1600), null, 'no task outside the mode');
}

// ---- rebuild hook ---------------------------------------------------------------
function testRebuildHook() {
    const room = makeRoom('E1N1', {terminalStore: {H: 50000, energy: 9000}, storageStore: {energy: 400000}});
    setupGame([room], 50);
    room.storage.structureType = 'storage';
    room.terminal.structureType = 'terminal';
    assert.strictEqual(ev.rebuildMayDemolish(room, {store: makeStore({}, 1)}), true, 'an empty structure may go');
    assert.strictEqual(ev.rebuildMayDemolish(room, room.storage), false, 'storage with stock may not');
    assert.ok(room.memory.evacuate, 'the planner asking for demolition starts a rebuild evacuation');
    assert.strictEqual(room.memory.evacuate.reason, 'rebuild');
    assert.strictEqual(ev.energyKeep(room.memory.evacuate), ev.REBUILD_KEEP, 'the rebuild keeps its energy');
    assert.strictEqual(room.memory.evacuate.relocate, 'storage', 'the structure going is recorded');
    assert.strictEqual(ev.rebuildMayDemolish(room, room.terminal), false);
    assert.strictEqual(room.memory.evacuate.relocate, 'terminal', 'and follows the next one');

    const drained = {store: makeStore({H: 90, energy: 1500}, 300000)};
    assert.strictEqual(ev.rebuildMayDemolish(room, drained), true, 'down to dust: free to demolish');

    room.memory.evacuate.allowDemolish = 1;
    assert.strictEqual(ev.rebuildMayDemolish(room, room.storage), true, 'allowDemolish releases the hold');

    const noTerm = makeRoom('E2N1', {terminal: false, storageStore: {energy: 10000}});
    setupGame([noTerm], 60);
    assert.strictEqual(ev.rebuildMayDemolish(noTerm, noTerm.storage), true, 'a room that cannot evacuate is not held');

    // The planner's one demolition gate calls the hook.
    const roads = fs.readFileSync(path.join(ROOT, 'default/modules/roomPlanner/planRoads.js'), 'utf8');
    const gate = roads.slice(roads.indexOf('function mayRemoveBuilt'));
    assert.ok(gate.slice(0, 700).includes("require('module.evacuate').rebuildMayDemolish(room, obj)"),
        'mayRemoveBuilt asks module.evacuate before storage/terminal demolition');
}

// ---- nuke / siege triggers (breachEvac decides, evacuate engine runs) -----------
function pos(x, y, rx, ry) {
    return {x, y, getRangeTo(o) { return Math.max(Math.abs(x - o.x), Math.abs(y - o.y)); }};
}

function testNukeTrigger() {
    const room = makeRoom('E1N1', {terminalStore: {H: 5000, energy: 9000}, storageStore: {energy: 100000}});
    room.terminal.my = true;
    room.terminal.pos = pos(25, 25);
    room.terminal.hits = 3000;
    room.terminal.hitsMax = 3000;
    room.storage.pos = pos(26, 25);
    room.storage.hits = 10000;
    room.storage.hitsMax = 10000;
    room.spawns = [];
    room.ramparts = [];
    room.hostileCreeps = [];
    room.nukes = [{pos: pos(25, 25), timeToLand: 800}];
    room.controller.safeMode = 0;
    room.controller.safeModeAvailable = 1;
    const near = makeRoom('E2N2', {});
    setupGame([room, near], 100);
    room.memory.nuke = 800;

    breach.run(room, []);
    assert.ok(room.memory.breachEvac, 'a nuke the structures cannot take trips the breach trigger');
    assert.ok(room.memory.evacuate, 'which starts the general evacuation');
    assert.strictEqual(room.memory.evacuate.reason, 'nuke');
    assert.ok(room.memory.evacuate.auto);

    ev.run(room, []);
    assert.strictEqual(room.sent.length, 1, 'and the terminal ships');

    // Far nuke: no trigger.
    const calm = makeRoom('E3N1', {terminalStore: {H: 5000}});
    calm.terminal.my = true;
    calm.terminal.pos = pos(25, 25);
    calm.terminal.hits = 3000;
    calm.terminal.hitsMax = 3000;
    calm.spawns = [];
    calm.ramparts = [];
    calm.hostileCreeps = [];
    calm.nukes = [{pos: pos(25, 25), timeToLand: 40000}];
    setupGame([calm, near], 100);
    calm.memory.nuke = 40000;
    breach.run(calm, []);
    assert.strictEqual(calm.memory.evacuate, undefined, 'a nuke landing in 40000 ticks does not evacuate yet');

    // Threat clears: auto evacuation ends, a manual one does not.
    room.nukes = [];
    room.memory.nuke = undefined;
    global.Game.time = 200;
    setupGame([room, near], 200);
    room.memory.nuke = undefined;
    breach.run(room, []);
    assert.strictEqual(room.memory.breachEvac, undefined);
    assert.strictEqual(room.memory.evacuate, undefined, 'auto evacuation exits when the nuke is gone');

    const manual = makeRoom('E4N1', {terminalStore: {H: 5000}});
    manual.terminal.my = true;
    manual.terminal.pos = pos(25, 25);
    manual.terminal.hits = 3000;
    manual.terminal.hitsMax = 3000;
    manual.spawns = [];
    manual.ramparts = [];
    manual.hostileCreeps = [];
    manual.nukes = [];
    setupGame([manual, near], 300);
    ev.begin(manual, {reason: 'manual'});
    manual.memory.breachEvac = 250;
    breach.run(manual, []);
    assert.ok(manual.memory.evacuate && !manual.memory.evacuate.auto, 'a manual evacuation survives the breach trigger clearing');
}

// ---- wiring ------------------------------------------------------------------
function src(rel) {
    return fs.readFileSync(path.join(ROOT, rel), 'utf8');
}

function testWiring() {
    // canUseTerminal gate, run in isolation.
    const tt = src('default/modules/terminal/termTransfers.js');
    const start = tt.indexOf('function canUseTerminal');
    const end = tt.indexOf('\n}\n', start) + 3;
    const fn = new Function('state', 'Game', 'Memory', tt.slice(start, end) + '\nreturn canUseTerminal;');
    const gate = fn({usedTerminals: {}}, {time: 10}, {rooms: {A: {evacuate: {reason: 'manual'}}, B: {}}});
    assert.strictEqual(gate('A'), false, 'planners cannot send to or from an evacuating room');
    assert.strictEqual(gate('B'), true);
    assert.strictEqual(gate('C'), true);

    assert.ok(src('default/modules/terminal/termRun.js').includes('this.room.memory.evacuate) return;'), 'termRun skips an evacuating room');
    assert.ok(src('default/modules/terminal/termMarket.js').includes('!room.memory.evacuate'), 'an evacuating room is not a market hub');
    assert.ok(src('default/main.colony.js').includes('evacuate.run(room, this.creeps)'), 'main.colony runs the mode');
    assert.ok(src('default/main.colony.js').includes('evacuate.driveLoad(minion)'), 'main.colony drives the loader');
    assert.ok(src('default/roles/role.hubManager.js').includes("require('module.evacuate').planHubTask"), 'hub manager carries storage while evacuating');
    assert.ok(src('default/modules/spawning/spawnEssential.js').includes('room.memory.evacuate) upgraderAmount = 0'), 'no new upgraders');
    assert.ok(src('default/modules/module.labController.js').includes('room.memory.dangerousAttack || room.memory.evacuate'), 'labs stop');
    assert.ok(src('default/modules/module.factoryController.js').includes('room.memory.dangerousAttack || room.memory.evacuate'), 'factory stops');
    assert.ok(src('default/misc/globals.js').includes('global.evacuateRoom'), 'console helper exists');
}

function testRunIsCheapWhenIdle() {
    // No state: run is a no-op and touches nothing.
    const room = makeRoom('E1N1', {terminalStore: {H: 9000}});
    setupGame([room], 1);
    ev.run(room, []);
    assert.strictEqual(room.sent.length, 0);
    assert.strictEqual(room.memory.evacuate, undefined);
}

// ---- rebuild: the stock stays for the new core, the structure going empties first ---
function testRebuildRelocation() {
    // The terminal goes first: its energy walks back onto the storage, fee
    // energy stays while other stock still ships from it.
    const waiting = ev.planTerminalMove({energy: 30000, H: 5000}, 500000, {reason: 'rebuild', relocate: 'terminal'});
    assert.deepStrictEqual(waiting, {resource: 'energy', amount: 25000}, 'keeps the send fee while stock waits');
    const done = ev.planTerminalMove({energy: 30000, H: 40}, 500000, {reason: 'rebuild', relocate: 'terminal'});
    assert.deepStrictEqual(done, {resource: 'energy', amount: 30000}, 'dust does not hold the fee back');
    assert.deepStrictEqual(ev.planTerminalMove({energy: 30000}, 12000, {reason: 'rebuild', relocate: 'terminal'}),
        {resource: 'energy', amount: 12000}, 'bounded by the storage free space');
    assert.strictEqual(ev.planTerminalMove({energy: 30000}, 0, {reason: 'rebuild', relocate: 'terminal'}), null, 'storage full');
    assert.strictEqual(ev.planTerminalMove({energy: 30000}, 500000, {reason: 'rebuild', relocate: 'storage'}), null, 'only for the terminal');
    assert.strictEqual(ev.planTerminalMove({energy: 30000}, 500000, {reason: 'siege', relocate: 'terminal'}), null, 'only for a rebuild');

    // Hub task: terminal to storage while the terminal is the one going.
    const room = makeRoom('E1N1', {terminalStore: {energy: 40000}, storageStore: {energy: 300000}});
    setupGame([room], 10);
    ev.begin(room, {reason: 'rebuild', relocate: 'terminal'});
    assert.deepStrictEqual(ev.planHubTask(room, 1600),
        {withdrawTarget: 'E1N1-term', deliveryTarget: 'E1N1-stor', resource: 'energy', amount: 1600},
        'the terminal empties back onto the storage');
    ev.begin(room, {relocate: 'storage'});
    assert.deepStrictEqual(ev.planHubTask(room, 1600),
        {withdrawTarget: 'E1N1-stor', deliveryTarget: 'E1N1-term', resource: 'energy', amount: 1600},
        'then the storage empties onto the terminal');

    // The excess above the kept energy is all that ships out.
    const big = ev.sendCandidates({energy: 150000}, {energy: 250000}, {reason: 'rebuild'}, false);
    assert.deepStrictEqual(big, [{resource: 'energy', amount: 150000}], 'energy above the 200k kept ships');
    const small = ev.sendCandidates({energy: 50000}, {energy: 90000}, {reason: 'rebuild'}, false);
    assert.deepStrictEqual(small, [], 'a rebuild with 140k in the room keeps all of it');

    // The evacuation ends with the rebuild.
    room.memory.rebuild = {on: 1};
    ev.run(room, []);
    assert.ok(room.memory.evacuate, 'rebuild on: the evacuation runs');
    room.memory.rebuild.on = 0;
    ev.run(room, []);
    assert.strictEqual(room.memory.evacuate, undefined, 'rebuild over: the evacuation ends');
}

testPriority();
testKeep();
testReceiver();
testPlanSend();
testFeeKeep();
testStoreMove();
testStoreMoveEnergyPhase();
testRemaining();
testLoader();
testLifecycle();
testHubTask();
testRebuildHook();
testRebuildRelocation();
testNukeTrigger();
testWiring();
testRunIsCheapWhenIdle();
console.log('room-evacuate-harness ok');
