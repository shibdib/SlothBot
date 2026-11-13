'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('path');

// spawnHub reads Screeps direction constants while the module loads.
const SCREEPS_DIRS = ['TOP', 'TOP_RIGHT', 'RIGHT', 'BOTTOM_RIGHT', 'BOTTOM', 'BOTTOM_LEFT', 'LEFT', 'TOP_LEFT'];
for (let i = 0; i < SCREEPS_DIRS.length; i++) {
    if (global[SCREEPS_DIRS[i]] == null) global[SCREEPS_DIRS[i]] = i + 1;
}

const spawnFlow = require(path.join('..', 'default', 'modules', 'spawning', 'spawnFlow.js'));
const spawnHub = require(path.join('..', 'default', 'modules', 'spawning', 'spawnHub.js'));

const {
    rcl8UpgradeWorkFromSignals,
    rcl8LinkTargetFromSignals,
    rcl8SteerHarvestToController,
    upgraderFeedWorkCap,
} = spawnFlow;
const {filterStructuresCoveredByHub} = spawnHub;

function signals(extra) {
    return Object.assign({
        rcl: 8,
        funnelActive: false,
        flowStressed: false,
        trend: 2,
        energyState: 3,
        govOn: true,
        atRawTarget: true,
        spareIncome: 0,
        currentUpgrade: 0,
    }, extra);
}

test('RCL8 upgrader stays at 1 WORK while a funnel room exists', () => {
    const work = rcl8UpgradeWorkFromSignals(signals({
        funnelActive: true,
        spareIncome: 40,
        currentUpgrade: 1,
    }));
    assert.equal(work, 1);
});

test('RCL8 upgrader stays at 1 WORK unless the governor is on at the raw target', () => {
    assert.equal(rcl8UpgradeWorkFromSignals(signals({
        energyState: 1, atRawTarget: false, spareIncome: 40,
    })), 1);
    assert.equal(rcl8UpgradeWorkFromSignals(signals({govOn: false, spareIncome: 40})), 1);
    assert.equal(rcl8UpgradeWorkFromSignals(signals({spareIncome: 0})), 1);
    assert.equal(rcl8UpgradeWorkFromSignals(signals({energyState: 3, trend: -1, spareIncome: 40})), 1);
    assert.equal(rcl8UpgradeWorkFromSignals(signals({energyState: 3, flowStressed: true, spareIncome: 40})), 1);
    assert.equal(rcl8UpgradeWorkFromSignals(signals({rcl: 7, spareIncome: 40, currentUpgrade: 10})), 1);
});

test('RCL8 upgrader sizes one body to spare income and caps at 15', () => {
    assert.equal(rcl8UpgradeWorkFromSignals(signals({energyState: 2, spareIncome: 12})), 2);
    assert.equal(rcl8UpgradeWorkFromSignals(signals({spareIncome: 20, currentUpgrade: 1})), 11);
    assert.equal(rcl8UpgradeWorkFromSignals(signals({spareIncome: 40, currentUpgrade: 1})), 15);
    assert.equal(rcl8UpgradeWorkFromSignals(signals({spareIncome: 0, currentUpgrade: 1})), 1);
});

test('controller link target follows the RCL8 spend mode', () => {
    assert.equal(rcl8LinkTargetFromSignals({upgradeWork: 1, surplus: false, linkCap: 800}), 400);
    assert.equal(rcl8LinkTargetFromSignals({upgradeWork: 15, surplus: false, linkCap: 800}), 100);
    assert.equal(rcl8LinkTargetFromSignals({
        upgradeWork: 15, surplus: true, linkCap: 800, feedTicks: 40,
    }), 600);
    assert.equal(rcl8LinkTargetFromSignals({
        upgradeWork: 30, surplus: true, linkCap: 800, feedTicks: 40,
    }), 800);
});

test('RCL7 upgrader feed cap stays 5 and 12', () => {
    const prevGame = global.Game;
    const prevMemory = global.Memory;
    const prevRooms = global.MY_ROOMS;
    global.Memory = {};
    global.MY_ROOMS = [];
    global.Game = {time: 50, rooms: {}, cpu: {limit: 100, bucket: 10000, getUsed() { return 0; }}};
    const room = (state) => ({
        name: 'E39S16',
        level: 7,
        controller: {level: 7, my: true},
        energyState: state,
    });
    assert.equal(upgraderFeedWorkCap(room(0)), spawnFlow.UPGRADER_FEED_WORK_POOR);
    assert.equal(spawnFlow.UPGRADER_FEED_WORK_POOR, 5);
    assert.equal(upgraderFeedWorkCap(room(1)), spawnFlow.UPGRADER_FEED_WORK_RECOVERING);
    assert.equal(spawnFlow.UPGRADER_FEED_WORK_RECOVERING, 12);
    assert.equal(upgraderFeedWorkCap(room(2)), undefined);
    global.Game = prevGame;
    global.Memory = prevMemory;
    global.MY_ROOMS = prevRooms;
});

test('source links do not feed a leftover fat upgrader', () => {
    assert.equal(rcl8SteerHarvestToController({needsDrip: false, surplus: true, upgradeWork: 15}), false);
    assert.equal(rcl8SteerHarvestToController({needsDrip: true, surplus: true, upgradeWork: 15}), true);
    assert.equal(rcl8SteerHarvestToController({needsDrip: true, surplus: false, upgradeWork: 1}), true);
    assert.equal(rcl8SteerHarvestToController({needsDrip: true, surplus: false, upgradeWork: 15}), false);
});

test('hauler leaves hub-adjacent spawn structures to the hub manager', () => {
    const hub = {x: 25, y: 25};
    const near = {id: 'near', pos: {x: 26, y: 25}};
    const far = {id: 'far', pos: {x: 28, y: 25}};
    const corner = {id: 'corner', pos: {x: 26, y: 26}};
    const unplaced = {id: 'loose'};
    const all = [near, far, corner, unplaced];

    assert.deepEqual(filterStructuresCoveredByHub(all, hub, false).map(s => s.id), ['near', 'far', 'corner', 'loose']);
    assert.deepEqual(filterStructuresCoveredByHub(all, hub, true).map(s => s.id), ['far', 'loose']);
    assert.deepEqual(filterStructuresCoveredByHub(all, null, true).map(s => s.id), ['near', 'far', 'corner', 'loose']);
    assert.deepEqual(filterStructuresCoveredByHub([], hub, true), []);
});
