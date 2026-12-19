'use strict';

const path = require('path');
const planFastFillerAction = require(path.join(__dirname, '../default/roles/role.fastFiller.js')).planFastFillerAction;

let failed = 0;
function assert(cond, msg) {
    if (!cond) {
        failed++;
        console.error('FAIL ' + msg);
    }
}

function state(over) {
    return Object.assign({x: 10, y: 10, seatX: 10, seatY: 10, energy: 0, free: 100, adjacent: []}, over);
}

function testIdleStableLoadedNoLink() {
    const adj = [{id: 'c1', type: 'container', energy: 100, freeEnergy: 400}];
    for (let i = 0; i < 3; i++) {
        const a = planFastFillerAction(state({energy: 100, free: 0, adjacent: adj}));
        assert(a.act === 'idle', 'loaded seated filler with partial container and no link is idle (tick ' + i + ')');
    }
}

function testLinkRefillsEmptyContainer() {
    const adj = [
        {id: 'l1', type: 'link', energy: 300, freeEnergy: 0},
        {id: 'c1', type: 'container', energy: 0, freeEnergy: 2000},
    ];
    const a = planFastFillerAction(state({energy: 100, free: 0, adjacent: adj}));
    assert(a.act === 'transfer' && a.id === 'c1', 'loaded filler with loaded link transfers into empty container');
}

function testEmptyLinkNoTransfer() {
    const adj = [
        {id: 'l1', type: 'link', energy: 0, freeEnergy: 800},
        {id: 'c1', type: 'container', energy: 0, freeEnergy: 2000},
    ];
    const a = planFastFillerAction(state({energy: 100, free: 0, adjacent: adj}));
    assert(a.act !== 'transfer', 'loaded filler does not transfer into container when link is empty');
    assert(a.act === 'idle', 'loaded filler with empty link and empty container is idle');
}

function testEmptyFillerWithdrawsFromLink() {
    const adj = [
        {id: 'l1', type: 'link', energy: 300, freeEnergy: 0},
        {id: 'c1', type: 'container', energy: 0, freeEnergy: 2000},
    ];
    const a = planFastFillerAction(state({energy: 0, free: 100, adjacent: adj}));
    assert(a.act === 'withdraw' && a.id === 'l1', 'empty filler withdraws from loaded link');
}

function testNoTransferWithdrawAlternation() {
    const model = {link: 0, container: 200, filler: 0};
    const acts = [];
    for (let tick = 0; tick < 10; tick++) {
        const adj = [
            {id: 'l1', type: 'link', energy: model.link, freeEnergy: 800 - model.link},
            {id: 'c1', type: 'container', energy: model.container, freeEnergy: 2000 - model.container},
        ];
        const a = planFastFillerAction(state({
            energy: model.filler,
            free: 100 - model.filler,
            adjacent: adj,
        }));
        acts.push(a.act);
        if (a.act === 'withdraw' && a.id === 'c1') {
            const amount = Math.min(100 - model.filler, model.container);
            model.filler += amount;
            model.container -= amount;
        } else if (a.act === 'transfer' && a.id === 'c1') {
            model.container += model.filler;
            model.filler = 0;
        }
    }
    assert(acts.indexOf('transfer') === -1, 'filler never transfers into container when link is empty');
    assert(acts.filter((x) => x === 'withdraw').length <= 1, 'filler does not repeatedly withdraw (no alternation)');
}

testIdleStableLoadedNoLink();
testLinkRefillsEmptyContainer();
testEmptyLinkNoTransfer();
testEmptyFillerWithdrawsFromLink();
testNoTransferWithdrawAlternation();

if (failed) {
    console.error('fastfill-idle-harness: ' + failed + ' assertion(s) failed');
    process.exitCode = 1;
} else {
    console.log('fastfill-idle-harness: all assertions passed');
}
