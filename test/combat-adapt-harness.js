/*
 * Wave escalation, siege economy score, nuke-repair learning, military reuse.
 * Does not need the Screeps VM.
 * Run: node test/combat-adapt-harness.js
 */

'use strict';

const fs = require('fs');
const path = require('path');
const vm = require('vm');

const ROOT = path.resolve(__dirname, '..');
const adapt = require(path.join(ROOT, 'default/modules/highCommand/hcCombatAdapt.js'));

let failed = 0;
function assert(cond, msg) {
    if (!cond) {
        failed++;
        console.error('FAIL ' + msg);
    }
}

function body(parts) {
    return parts.map((p) => (typeof p === 'string' ? {type: p, hits: 100} : p));
}

// --- escalation ---
assert(adapt.gapBump(10, 10) === null, 'equal combat parts do not escalate');
assert(adapt.gapBump(11, 10).bump === 1 && adapt.gapBump(11, 10).sooner === 100, '1.1x steps once');
assert(adapt.gapBump(15, 10).bump === 2 && adapt.gapBump(15, 10).sooner === 200, '1.5x steps twice');
assert(adapt.gapBump(20, 10).bump === 4 && adapt.gapBump(20, 10).sooner === 400, '2x steps four and pulls 400');
assert(adapt.gapBump(3, 0) === null, 'a scout does not escalate an empty wave');
assert(adapt.gapBump(4, 0).bump === 4, 'a real garrison with no friendlies is a 2x gap');

const opened = adapt.applyGap({level: 0, at: 0, seen: 0}, 20, 10, 1000);
assert(opened.level === 4 && opened.sooner === 400, 'first 2x sight opens at level 4');
const held = adapt.applyGap(opened, 20, 10, 1500);
assert(held.level === 4 && held.seen === opened.seen, 'cooldown holds the level');
const decayed = adapt.decayLevel(4, 1000, 1000 + adapt.DECAY_TICKS * 2);
assert(decayed.level === 2, 'two creep lives drop two levels');
const gone = adapt.decayLevel(2, decayed.at, decayed.at + adapt.DECAY_TICKS * 3);
assert(gone.level === 0, 'decay reaches zero and stops');

assert(adapt.escalatedWaitFor(2, 0) === 2, 'tower duo stays a duo');
assert(adapt.escalatedWaitFor(2, 1) === 2, '1.1x does not promote a duo');
assert(adapt.escalatedWaitFor(2, 2) === 4, '1.5x promotes the tower duo to a quad');
assert(adapt.escalatedWaitFor(4, 0) === 4, 'tower quad is the baseline');
assert(adapt.escalatedWaitFor(4, 8) === 4, 'escalation does not grow past a quad');
assert(adapt.launchPull(1) === 100 && adapt.launchPull(2) === 200 && adapt.launchPull(4) === 400, 'launch pull follows the level');

const tough = body([{type: 'attack', hits: 100, boost: 'XUH2O'}, {type: 'heal', hits: 100}, {type: 'attack', hits: 0, boost: 'XUH2O'}]);
assert(adapt.combatParts(tough) === 5, 'T3 attack counts as 4, dead parts do not, heal counts as 1');

// --- economy score ---
const empty = {storageEnergy: 0, terminalEnergy: 0, rampartMedHP: 3e6, rampartMaxHP: 3e6};
const full = {storageEnergy: 200000, terminalEnergy: 50000, rampartMedHP: 3e6, rampartMaxHP: 3e6};
const damaged = {storageEnergy: 200000, terminalEnergy: 50000, rampartMedHP: 3e6, rampartMaxHP: 30e6};
const cooling = {storageEnergy: 200000, terminalEnergy: 50000, rampartMedHP: 3e6, rampartMaxHP: 3e6, safeModeCooldown: 80000};
assert(adapt.siegeEconomyAdjust(empty, 'roomDenial', 1000) < adapt.siegeEconomyAdjust(full, 'roomDenial', 1000), 'empty storage+terminal ranks ahead of a stocked room');
assert(adapt.siegeEconomyAdjust(damaged, 'roomDenial', 1000) < adapt.siegeEconomyAdjust(full, 'roomDenial', 1000), 'damaged ramparts rank ahead of an intact face');
assert(adapt.siegeEconomyAdjust(cooling, 'roomDenial', 1000) === adapt.siegeEconomyAdjust(full, 'roomDenial', 1000) - 200, 'safe-mode cooldown past 10k ticks is a bonus');
assert(adapt.siegeEconomyAdjust({rampartMedHP: 3e6}, 'roomDenial', 1000) === 0, 'unknown energy is not treated as empty');
const siegeEmpty = adapt.siegeEconomyAdjust(empty, 'roomDenial', 1000);
const guardEmpty = adapt.siegeEconomyAdjust(empty, 'guard', 1000);
assert(guardEmpty === Math.round(siegeEmpty / 2), 'non-siege ops take half the economy adjust');

function loadWith(file, extraRequire) {
    const src = fs.readFileSync(file, 'utf8');
    const mod = {exports: {}};
    const req = (name) => {
        if (name === 'hcCombatAdapt') return adapt;
        if (extraRequire && extraRequire[name]) return extraRequire[name];
        throw new Error('unexpected require ' + name);
    };
    vm.runInThisContext(
        '(function (exports, require, module, global) {\n' + src + '\n})',
        {filename: file}
    )(mod.exports, req, mod, global);
    return mod.exports;
}

global.INTEL = {};
global.Memory = {empireCenter: {x: 0, y: 0, weight: 10, tick: 0, room: 'W0N0'}};
global.Game = {time: 10000, rooms: {}};
global.THREATS = [];
global.userStrength = function () { return 8; };
global.MAX_LEVEL = 8;
global.MY_STRENGTH = 8;
global.HOLD_SECTOR = false;
global.CREEP_LIFE_TIME = 1500;

const hcUtils = loadWith(path.join(ROOT, 'default/modules/highCommand/hcUtils.js'));
function scoreRoom(intel, type) {
    global.INTEL.W1N1 = Object.assign({name: 'W1N1', owner: 'bob', level: 8, towers: 2, cached: 10000}, intel);
    return hcUtils.scoreTarget('W1N1', type || 'roomDenial');
}
const lowScore = scoreRoom({storageEnergy: 0, terminalEnergy: 0, rampartMedHP: 3e6, rampartMaxHP: 3e6});
const highScore = scoreRoom({storageEnergy: 200000, terminalEnergy: 50000, rampartMedHP: 3e6, rampartMaxHP: 3e6});
assert(lowScore < highScore, 'scoreTarget prefers the drained room, got ' + lowScore + ' vs ' + highScore);
const hurtScore = scoreRoom({storageEnergy: 200000, terminalEnergy: 50000, rampartMedHP: 3e6, rampartMaxHP: 30e6});
const intactScore = scoreRoom({storageEnergy: 200000, terminalEnergy: 50000, rampartMedHP: 30e6, rampartMaxHP: 30e6});
assert(hurtScore < intactScore, 'scoreTarget prefers damaged ramparts over a thick intact face');

// --- nuke repair ---
const splash = adapt.nukeRangeDamage();
assert(adapt.classifyNukeRepair({hits0: 1e6, n0: 4, hits: 1e6, n: 4}) === false, 'unchanged ramparts are not a repair');
assert(adapt.classifyNukeRepair({hits0: 1e6, n0: 4, hits: 1e6 + splash / 2 + 1, n: 4}) === true, 'hits gained by more than half the splash');
assert(adapt.classifyNukeRepair({hits0: 5e6, n0: 2, hits: 5e6, n: 3}) === true, 'a new rampart in the blast counts');
assert(adapt.classifyNukeRepair({hits0: 1e6, n0: 2}) === false, 'the first look has no after sample');
assert(adapt.repairsNukes('fixer', {fixer: 1}) === true, 'learned repairer');
assert(adapt.repairsNukes('other', {fixer: 1}) === false, 'unknown player is not a repairer');

const hcNukes = loadWith(path.join(ROOT, 'default/modules/highCommand/hcNukes.js'), {
    hcState: {},
    hcUtils: {
        checkForNap: function () { return false; },
        empireDistance: function () { return 3; },
        warPriorityMap: function () { return {}; },
    },
    hcReadiness: {getEmpireReadiness: function () { return {}; }},
    'module.notifications': {notify: function () {}, notifySiegeEvent: function () {}},
});
global.Memory._nukeFix = {fixer: 1};
const nukeOp = {isAtRisk: false};
const repairIntel = {name: 'W1N1', owner: 'fixer', towers: 3, rampartMedHP: 10e6};
const plainIntel = {name: 'W1N1', owner: 'plain', towers: 3, rampartMedHP: 10e6};
const repairScore = hcNukes.scoreOffensiveNuke('W1N1', nukeOp, repairIntel, {});
const plainScore = hcNukes.scoreOffensiveNuke('W1N1', nukeOp, plainIntel, {});
assert(repairScore === plainScore + adapt.NUKE_REPAIR_PENALTY, 'a repairer is down-ranked, got ' + repairScore + ' vs ' + plainScore);

// --- reuse ---
const need = body(['attack', 'heal', 'move', 'move']);
const short = body(['attack', 'move', 'move']);
const fit = body(['attack', 'heal', 'move', 'move', 'tough']);
const boosted = body([
    {type: 'attack', hits: 100, boost: 'XUH2O'},
    {type: 'heal', hits: 100, boost: 'XLHO2'},
    {type: 'move', hits: 100},
    {type: 'move', hits: 100},
]);
assert(adapt.bodyCovers(fit, need) === true, 'extra parts still cover the request');
assert(adapt.bodyCovers(short, need) === false, 'missing heal does not cover');
assert(adapt.ttlFits(149, 0) === false, 'no time to arrive');
assert(adapt.ttlFits(150, 0) === true, 'on-site body with 150 ticks fits');
assert(adapt.ttlFits(400, 6) === false, 'six rooms needs 450 ticks');
assert(adapt.ttlFits(450, 6) === true, 'six rooms at 450 ticks fits');
assert(adapt.withinReuseRange(7) === false, 'beyond six rooms from the colony is not pulled');
const roundTrip = adapt.pickClaim([
    {name: 'short', ttl: 400, hops: 8, spawnHops: 4, body: fit},
    {name: 'makesIt', ttl: 600, hops: 8, spawnHops: 4, body: fit},
], need);
assert(roundTrip && roundTrip.name === 'makesIt', 'TTL has to cover the walk home and back out');
const picked = adapt.pickClaim([
    {name: 'near', ttl: 1400, hops: 0, body: fit},
    {name: 'boosted', ttl: 500, hops: 2, body: boosted},
    {name: 'far', ttl: 1500, hops: 7, body: boosted},
], need);
assert(picked && picked.name === 'boosted', 'a boosted body beats a closer unboosted one');
assert(adapt.canPark({ttl: 100, role: 'longbowSquad', body: fit}, 0) === false, 'short TTL is recycled');
assert(adapt.canPark({ttl: 400, role: 'hauler', body: fit}, 0) === false, 'economy roles are not parked');
assert(adapt.canPark({ttl: 400, role: 'longbowSquad', body: fit}, 8) === false, 'the pool caps at 8');
assert(adapt.canPark({ttl: 400, role: 'longbowSquad', body: fit, already: true}, 8) === true, 'an already parked creep stays');

const sustain = fs.readFileSync(path.join(ROOT, 'default/modules/highCommand/hcSustainability.js'), 'utf8');
assert(sustain.indexOf('ratio > 2') !== -1, 'casualty-ratio cancel is still in place');
assert(sustain.indexOf('stampOperationCooldown') !== -1, 'operation cooldown is still stamped');
assert(sustain.indexOf('noteWaveEscalation') !== -1, 'sustainability records the combat gap');

if (failed) {
    console.error(failed + ' failed');
    process.exit(1);
}
console.log('combat-adapt-harness ok');
