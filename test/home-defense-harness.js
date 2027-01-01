/*
 * Home defense decisions. No Screeps VM.
 * Run: node -r ./test/screeps-globals.js test/home-defense-harness.js
 */
'use strict';

try { require('./screeps-globals'); } catch (e) { /* runner already preloaded */ }

const assert = require('assert');
const fs = require('fs');
const path = require('path');

const hd = require(path.join(__dirname, '../default/modules/module.homeDefense.js'));

function testThreatBeatsNearestMelee() {
    const defender = {id: 'melee', x: 10, y: 20, attack: 10, ranged: 0};
    const ramparts = [
        {id: 'near', x: 11, y: 20},
        {id: 'breach', x: 40, y: 20},
    ];
    const hostiles = [
        {id: 'weak', x: 12, y: 20, attack: 1},
        {id: 'strong', x: 41, y: 20, attack: 15, attackBoost: 4, heal: 8, healBoost: 4, boosted: true},
    ];
    const scored = hostiles.map(h => hd.scoreHostile(h, ramparts, [{x: 25, y: 25}]));
    const strong = scored.find(h => h.id === 'strong');
    const weak = scored.find(h => h.id === 'weak');
    assert.ok(strong.threat > weak.threat, 'a boosted breach outscores a 1-attack creep on the near rampart');

    const station = hd.selectRampartStation(defender, ramparts, hostiles, {cores: [{x: 25, y: 25}]});
    assert.strictEqual(station.rampartId, 'breach');
    assert.strictEqual(station.stepOut, false);
    assert.strictEqual(station.reason, 'melee');

    // The breach is two tiles out, so no rampart is in range 1 of it. The
    // weak creep is standing on the rampart next to the defender. Melee still
    // walks to the breach.
    const off = hd.selectRampartStation(defender, ramparts, [
        {id: 'weak', x: 12, y: 20, attack: 1},
        {id: 'strong', x: 42, y: 20, attack: 15, attackBoost: 4, heal: 8, healBoost: 4, boosted: true},
    ], {cores: [{x: 25, y: 25}]});
    assert.strictEqual(off.rampartId, 'breach');
}

function testRangedCoversTheCluster() {
    const defender = {id: 'bow', x: 10, y: 20, attack: 0, ranged: 8, rampartId: 'near'};
    const ramparts = [
        {id: 'near', x: 11, y: 20},
        {id: 'cover', x: 30, y: 20},
    ];
    const hostiles = [
        {id: 'weak', x: 12, y: 20, attack: 1},
        {id: 'big', x: 31, y: 20, attack: 12, attackBoost: 4, boosted: true},
        {id: 'gun', x: 32, y: 22, ranged: 8},
        {id: 'doc', x: 29, y: 21, heal: 6, healBoost: 4, boosted: true},
    ];
    const station = hd.selectRampartStation(defender, ramparts, hostiles, {cores: [{x: 25, y: 25}]});
    assert.strictEqual(station.rampartId, 'cover', 'ranged stands where range 3 covers the cluster, not on the nearest rampart');
    assert.strictEqual(station.stepOut, false);
    assert.strictEqual(station.reason, 'ranged');
}

function testRangedStaysAtRangeThree() {
    const defender = {id: 'bow', x: 27, y: 20, attack: 0, ranged: 6, rampartId: 'cover'};
    const ramparts = [
        {id: 'cover', x: 27, y: 20},
        {id: 'stepin', x: 29, y: 20},
        {id: 'nearCreep', x: 5, y: 20},
    ];
    const hostiles = [
        {id: 'melee', x: 30, y: 20, attack: 12, attackBoost: 3, boosted: true},
    ];
    const station = hd.selectRampartStation(defender, ramparts, hostiles, {});
    assert.strictEqual(station.rampartId, 'cover', 'a rampart already at range 3 beats stepping into melee range');
    assert.strictEqual(station.stepOut, false);
}

function testWaveIsLowRisk() {
    const walls = [{id: 'w', x: 40, y: 40}];
    const far = hd.waveIsLowRisk([{id: 'civ', x: 5, y: 5, attack: 1}], walls, [{x: 40, y: 42}]);
    assert.strictEqual(far, true, 'one distant attack part is a cleanup');
    const gun = hd.waveIsLowRisk([{id: 'g', x: 20, y: 20, ranged: 4}], walls, []);
    assert.strictEqual(gun, false, 'ranged invaders are not a cleanup');
    assert.strictEqual(hd.waveIsLowRisk([], walls, []), false);
}

function testNoRampartAndLowRisk() {
    const defender = {id: 'melee', x: 20, y: 20, attack: 5, ranged: 0};
    const armed = hd.selectRampartStation(defender, [], [{id: 'a', x: 30, y: 20, attack: 6}], {});
    assert.strictEqual(armed.stepOut, true);
    assert.strictEqual(armed.reason, 'no-rampart');

    const kite = hd.selectRampartStation(defender, [], [{id: 'k', x: 37, y: 7, ranged: 4}], {});
    assert.strictEqual(kite.stepOut, false, 'melee does not chase a kiter across an unsealed room');
    assert.strictEqual(kite.reason, 'kite');

    const walls = [{id: 'wall', x: 20, y: 18}];
    const cleanup = hd.selectRampartStation(defender, walls, [{id: 'civ', x: 40, y: 40, attack: 0, heal: 1}], {});
    assert.strictEqual(cleanup.stepOut, true);
    assert.strictEqual(cleanup.reason, 'low-risk');

    const breach = hd.selectRampartStation(defender, walls, [{id: 'a', x: 21, y: 18, attack: 4}], {});
    assert.strictEqual(breach.stepOut, false);
    assert.strictEqual(breach.rampartId, 'wall');
}

function neighbor(extra) {
    return Object.assign({
        name: 'W2N1',
        rcl: 8,
        distance: 1,
        energyRecovery: false,
        boostsReady: true,
        underAttack: false,
        hasSpawn: true,
    }, extra);
}

function crisis(extra) {
    return Object.assign({
        heavy: true,
        boostedBreach: true,
        incomingDps: 900,
        incomingHeal: 600,
        localDps: 100,
        localHeal: 50,
        towerPower: 200,
        spawnsPressured: false,
        alreadyHandled: false,
        neighbors: [neighbor()],
    }, extra);
}

function testNeighborRambo() {
    const sent = hd.neighborRamboPlan(crisis());
    assert.strictEqual(sent.dispatch, true);
    assert.strictEqual(sent.from, 'W2N1');
    assert.strictEqual(sent.reason, 'outgunned');

    const nearer = hd.neighborRamboPlan(crisis({
        neighbors: [
            neighbor({name: 'W9N9', distance: 4, rcl: 7}),
            neighbor({name: 'W1N2', distance: 1, rcl: 6, boostsReady: true}),
            neighbor({name: 'W3N1', distance: 2, rcl: 8}),
        ],
    }));
    assert.strictEqual(nearer.dispatch, true);
    assert.strictEqual(nearer.from, 'W3N1', 'RCL 6 is skipped and the nearer RCL 8 wins');

    const healthy = hd.neighborRamboPlan(crisis({
        heavy: false,
        boostedBreach: false,
        incomingDps: 50,
        incomingHeal: 20,
        localDps: 400,
        localHeal: 200,
        towerPower: 600,
        spawnsPressured: false,
    }));
    assert.strictEqual(healthy.dispatch, false);
    assert.strictEqual(healthy.reason, 'healthy');

    const handled = hd.neighborRamboPlan(crisis({alreadyHandled: true}));
    assert.strictEqual(handled.dispatch, false);
    assert.strictEqual(handled.reason, 'handled');

    const recovery = hd.neighborRamboPlan(crisis({
        neighbors: [neighbor({energyRecovery: true})],
    }));
    assert.strictEqual(recovery.dispatch, false);
    assert.strictEqual(recovery.reason, 'recovery');

    const skipRecovery = hd.neighborRamboPlan(crisis({
        neighbors: [
            neighbor({name: 'W2N1', distance: 1, energyRecovery: true}),
            neighbor({name: 'W4N1', distance: 3, rcl: 8}),
        ],
    }));
    assert.strictEqual(skipRecovery.dispatch, true);
    assert.strictEqual(skipRecovery.from, 'W4N1');

    const dry = hd.neighborRamboPlan(crisis({
        neighbors: [neighbor({boostsReady: false})],
    }));
    assert.strictEqual(dry.dispatch, false);
    assert.strictEqual(dry.reason, 'no_boost');

    const pressured = hd.neighborRamboPlan(crisis({
        incomingDps: 10,
        incomingHeal: 10,
        localDps: 500,
        localHeal: 200,
        towerPower: 800,
        spawnsPressured: true,
    }));
    assert.strictEqual(pressured.dispatch, true, 'a pressured spawn still asks for help during a heavy fight');
}

function testExitCamp() {
    const one = hd.exitCampPlan('W1N1', [{
        id: 'c1', room: 'W1N2', x: 20, y: 49, outside: true, exitX: 20, exitY: 0,
        attack: 4, ranged: 2,
    }]);
    assert.strictEqual(one.deploy, true);
    assert.strictEqual(one.reason, 'camper');
    assert.strictEqual(one.hold.room, 'W1N1');
    assert.ok(one.hold.y >= 2 && one.hold.y <= 5, 'the hold is inside the exit, not on it');

    const inside = hd.exitCampPlan('W1N1', [{
        id: 'in', room: 'W1N1', x: 25, y: 25, attack: 10,
    }]);
    assert.strictEqual(inside.deploy, false);
    assert.strictEqual(inside.reason, 'none');

    const swarm = [];
    for (let i = 0; i < 4; i++) {
        swarm.push({id: 's' + i, room: 'W1N1', x: 10 + i, y: 0, attack: 5});
    }
    const packed = hd.exitCampPlan('W1N1', swarm);
    assert.strictEqual(packed.deploy, false);
    assert.strictEqual(packed.reason, 'swarm');

    const mixed = swarm.concat([{
        id: 'south', room: 'W1N0', x: 22, y: 0, outside: true, exitX: 22, exitY: 49,
        attack: 2, ranged: 1,
    }]);
    const quietEdge = hd.exitCampPlan('W1N1', mixed);
    assert.strictEqual(quietEdge.deploy, true);
    assert.strictEqual(quietEdge.exit.y, 49, 'a swarm on one exit does not hide a single camper on another');

    const sweep = hd.picketOrder(
        {id: 'p', ranged: 10, attack: 0, heal: 2, power: 400},
        [{id: 'c', room: 'W1N2', x: 20, y: 49, outside: true, attack: 3, ranged: 1, power: 80}],
        {home: 'W1N1', hx: 20, hy: 3}
    );
    assert.strictEqual(sweep.action, 'sweep');
    assert.strictEqual(sweep.range, 3);

    const hold = hd.picketOrder(
        {id: 'p', ranged: 6, power: 200},
        swarm,
        {home: 'W1N1', hx: 12, hy: 3}
    );
    assert.strictEqual(hold.action, 'hold');
    assert.strictEqual(hold.x, 12);
    assert.strictEqual(hold.y, 3);
}

function testClaimSafeMode() {
    const open = {
        safeMode: 0,
        safeModeAvailable: 2,
        safeModeCooldown: 0,
        claimParts: 1,
        claimRange: 3,
        exposed: true,
        breached: true,
        walled: false,
    };
    assert.strictEqual(hd.claimSafeModeDecision(open).activate, true);
    assert.strictEqual(hd.claimSafeModeDecision(open).reason, 'claim');

    const walled = Object.assign({}, open, {exposed: false, breached: false, walled: true});
    assert.strictEqual(hd.claimSafeModeDecision(walled).activate, false);
    assert.strictEqual(hd.claimSafeModeDecision(walled).reason, 'walled');

    const fighter = Object.assign({}, open, {claimParts: 0, claim: false});
    assert.strictEqual(hd.claimSafeModeDecision(fighter).activate, false);
    assert.strictEqual(hd.claimSafeModeDecision(fighter).reason, 'no_claim');

    const cooling = Object.assign({}, open, {safeModeCooldown: 400});
    assert.strictEqual(hd.claimSafeModeDecision(cooling).activate, false);
    assert.strictEqual(hd.claimSafeModeDecision(cooling).reason, 'cooldown');

    const empty = Object.assign({}, open, {safeModeAvailable: 0});
    assert.strictEqual(hd.claimSafeModeDecision(empty).activate, false);
    assert.strictEqual(hd.claimSafeModeDecision(empty).reason, 'no_charges');

    const far = Object.assign({}, open, {claimRange: 8});
    assert.strictEqual(hd.claimSafeModeDecision(far).activate, false);
    assert.strictEqual(hd.claimSafeModeDecision(far).reason, 'far');

    const sealed = hd.controllerGuardState(80000, 0, 4);
    assert.strictEqual(sealed.walled, true);
    assert.strictEqual(hd.claimSafeModeDecision(Object.assign({}, open, sealed)).activate, false);

    const broken = hd.controllerGuardState(0, 2, 4);
    assert.strictEqual(broken.exposed, true);
    assert.strictEqual(hd.claimSafeModeDecision(Object.assign({}, open, broken, {walled: false})).activate, true);

    const reached = hd.controllerGuardState(80000, 0, 1);
    assert.strictEqual(reached.walled, true, 'a private controller rampart stops CLAIM at range 1');
    assert.strictEqual(reached.breached, false);

    const paper = hd.controllerGuardState(0, 0, 1);
    assert.strictEqual(paper.breached, true, 'no controller rampart at range 1 is a breach');

    const defended = Object.assign({}, open, {canKillFirst: true});
    assert.strictEqual(hd.claimSafeModeDecision(defended).activate, false);
    assert.strictEqual(hd.claimSafeModeDecision(defended).reason, 'defended');
}

function testSafeModePolicy() {
    const e36 = hd.safeModeNeeded({
        canDefend: true,
        spawnDead: false,
        beingHit: false,
        worstRatio: 1,
        imminentTicks: Infinity,
    });
    assert.strictEqual(e36.needed, false, 'E36S11-style self-defending raid does not spend a charge');
    assert.strictEqual(e36.reason, 'self_defending');

    const e2 = hd.safeModeNeeded({
        canDefend: true,
        spawnDead: false,
        beingHit: false,
        worstRatio: 1,
        imminentTicks: Infinity,
        claimImminent: false,
    });
    assert.strictEqual(e2.needed, false, 'E2N28-style tower-handled raid does not spend a charge');

    const noSpawn = hd.safeModeNeeded({
        canDefend: true,
        spawnDead: true,
        beingHit: false,
        worstRatio: 1,
        imminentTicks: Infinity,
    });
    assert.strictEqual(noSpawn.needed, false, 'a missing spawn with no one at the core is not a charge');

    const towerDying = hd.safeModeNeeded({
        canDefend: false,
        spawnDead: false,
        beingHit: true,
        worstRatio: 100 / 3000,
        imminentTicks: 8,
    });
    assert.strictEqual(towerDying.needed, true);
    assert.strictEqual(towerDying.reason, 'imminent_loss');
    assert.strictEqual(towerDying.urgency, 200);

    const lastCharge = hd.safeModeEligible({
        safeModeAvailable: 1,
        lastCharge: true,
        urgency: 120,
        safeModeCooldown: 0,
        upgradeBlocked: 0,
        ticksToDowngrade: 200000,
        downgradeFloor: 95000,
    });
    assert.strictEqual(lastCharge.ok, false);
    assert.strictEqual(lastCharge.reason, 'reserving_charge');

    const lastMust = hd.safeModeEligible({
        safeModeAvailable: 1,
        lastCharge: true,
        urgency: 200,
        safeModeCooldown: 0,
        upgradeBlocked: 0,
        ticksToDowngrade: 200000,
        downgradeFloor: 95000,
    });
    assert.strictEqual(lastMust.ok, true, 'the last charge fires before a critical is lost');

    const noCharges = hd.safeModeEligible({safeModeAvailable: 0, lastCharge: true, urgency: 200});
    assert.strictEqual(noCharges.ok, false);
    assert.strictEqual(noCharges.reason, 'no_charges');

    const blocked = hd.safeModeEligible({
        safeModeAvailable: 3, upgradeBlocked: 100, lastCharge: false, urgency: 200,
    });
    assert.strictEqual(blocked.ok, false);
    assert.strictEqual(blocked.reason, 'upgrade_blocked');

    const cooling = hd.safeModeEligible({
        safeModeAvailable: 3, safeModeCooldown: 4000, lastCharge: false, urgency: 200,
    });
    assert.strictEqual(cooling.ok, false);
    assert.strictEqual(cooling.reason, 'cooldown');

    const core = hd.scoreSafeModeVitality({
        level: 8, storedEnergy: 400000, storage: true, terminal: true, factory: true, colonyRole: 'core',
    });
    const frontier = hd.scoreSafeModeVitality({
        level: 8, storedEnergy: 0, storage: true, terminal: true, colonyRole: 'frontier',
    });
    assert.ok(core > frontier, 'core wealth outranks an empty frontier');

    const winner = hd.pickSafeModeWinner([
        {name: 'E2N28', eligible: true, bid: 80},
        {name: 'E3N29', eligible: false, bid: 900},
        {name: 'E1N1', eligible: true, bid: 80},
    ]);
    assert.strictEqual(winner.name, 'E1N1', 'ineligible rooms do not block; ties break by room name');

    const claim = hd.safeModeNeeded({
        canDefend: true,
        claimImminent: true,
        canKillFirst: false,
        beingHit: false,
        worstRatio: 1,
    });
    assert.strictEqual(claim.needed, true);
    assert.strictEqual(claim.reason, 'claim_creep');

    const claimHeld = hd.safeModeNeeded({
        canDefend: true,
        claimImminent: true,
        canKillFirst: true,
        beingHit: false,
        worstRatio: 1,
    });
    assert.strictEqual(claimHeld.needed, false, 'towers that kill the claimer first keep the charge');

    assert.strictEqual(hd.ticksToLoss(3000, 400), 8);
    assert.strictEqual(hd.ticksToLoss(3000, 0), Infinity);

    const defense = fs.readFileSync(path.join(__dirname, '../default/modules/module.defense.js'), 'utf8');
    assert.ok(/function claimSafeModeIntent/.test(defense), 'claim intent is computed, not a bypass activate');
    assert.ok(!/activateSafeMode\(room, \{reasons: \['claim_creep'\]/.test(defense),
        'claim-creep no longer calls activateSafeMode on its own');
    assert.ok(/pickSafeModeWinner/.test(defense), 'empire arbitration uses pickSafeModeWinner');
    assert.ok(/getClaimHostiles/.test(defense), 'claimers enter the same threatening set');
    assert.ok(/if \(result !== OK\) return/.test(defense), 'safeModeInfo is written only after a successful activate');
}

function testHomeSpawnPlan() {
    const invader = {owner: 'Invader', attack: 1, ranged: 2, heal: 1};
    const towers = hd.homeSpawnPlan({hostiles: [invader], towerPower: 600});
    assert.strictEqual(towers.count, 0);
    assert.strictEqual(towers.reason, 'towers', 'one invader a tower volley out-damages is not a defender');
    assert.strictEqual(towers.queue, 'none');

    const edge = hd.homeSpawnPlan({
        hostiles: [{owner: 'Invader', x: 0, y: 20, attack: 1, ranged: 2, heal: 1}],
        towerPower: 600,
    });
    assert.ok(edge.count >= 1, 'an invader on the exit is not left to a tower that will not shoot a dancer');
    assert.strictEqual(edge.queue, 'solo', 'a ranged invader in an unsealed room is a solo longbow, not melee');

    const dry = hd.homeSpawnPlan({hostiles: [invader], towerPower: 0});
    assert.ok(dry.count >= 1);
    assert.strictEqual(dry.reason, 'invader');
    assert.strictEqual(dry.boost, false, 'the local body is not sent to a lab');
    assert.strictEqual(dry.queue, 'solo', 'ranged invaders without a seal are a solo longbow');

    const healed = hd.homeSpawnPlan({
        hostiles: [{owner: 'Invader', attack: 6, heal: 5, healBoost: 4, boosted: true}],
        towerPower: 150,
    });
    assert.ok(healed.count >= 2, 'a boosted invader the edge shot cannot heal through gets a pair');
    assert.strictEqual(healed.queue, 'defender', 'melee-only invaders stay melee even when boosted');

    const player = hd.homeSpawnPlan({
        hostiles: [{owner: 'Bob', attack: 10, ranged: 6, heal: 4}],
        towerPower: 1800,
    });
    assert.strictEqual(player.reason, 'player');
    assert.ok(player.count >= 1, 'a player in the room still gets a response when towers are ahead');
    assert.strictEqual(player.queue, 'solo', 'an unsealed player raid is a solo longbow, not melee');

    const quiet = hd.homeSpawnPlan({hostiles: [], towerPower: 600});
    assert.strictEqual(quiet.count, 0);
    assert.strictEqual(quiet.queue, 'none');

    const hold = hd.homeSpawnPlan({hostiles: [], hold: true, sealed: true});
    assert.strictEqual(hold.count, 1);
    assert.strictEqual(hold.reason, 'hold');
    assert.strictEqual(hold.queue, 'defender');

    const holdOpen = hd.homeSpawnPlan({hostiles: [], hold: true, sealed: false});
    assert.strictEqual(holdOpen.count, 0, 'cooldown melee is not spawned without a built seal');
    assert.strictEqual(holdOpen.reason, 'hold');

    const holdLive = hd.homeSpawnPlan({hostiles: [], hold: true, sealed: true, live: 1});
    assert.strictEqual(holdLive.count, 0, 'cooldown does not queue a second body when one is live');
}

function testDefenseComposition() {
    const kiter = {owner: 'slacker', x: 37, y: 7, attack: 0, ranged: 4, heal: 0};

    const unsealed = hd.homeSpawnPlan({
        hostiles: [kiter],
        towerPower: 150,
        sealed: false,
    });
    assert.strictEqual(unsealed.queue, 'solo', 'unsealed home vs a ranged kiter is a solo longbow');
    assert.notStrictEqual(unsealed.queue, 'defender', 'must not spawn melee in an unsealed room');
    assert.strictEqual(unsealed.waitFor, 1);

    const sealedMelee = hd.homeSpawnPlan({
        hostiles: [{owner: 'Bob', attack: 10, ranged: 0, heal: 1}],
        towerPower: 0,
        sealed: true,
    });
    assert.strictEqual(sealedMelee.queue, 'defender', 'sealed perimeter keeps melee defenders');
    assert.ok(sealedMelee.count >= 1);

    const sealedRanged = hd.homeSpawnPlan({
        hostiles: [{owner: 'Bob', attack: 0, ranged: 8, heal: 4}],
        towerPower: 0,
        sealed: true,
    });
    assert.strictEqual(sealedRanged.queue, 'defender', 'sealed rooms still station melee on the wall vs ranged');

    const meleeInv = hd.homeSpawnPlan({
        hostiles: [{owner: 'Invader', attack: 6, ranged: 0, heal: 0}],
        towerPower: 0,
        sealed: false,
    });
    assert.strictEqual(meleeInv.queue, 'defender', 'melee-only invaders may still be melee without a seal');

    const remote = hd.homeSpawnPlan({
        hostiles: [kiter],
        towerPower: 0,
        sealed: false,
        remote: true,
    });
    assert.ok(remote.queue === 'solo' || remote.queue === 'squad' || remote.queue === 'quad', 'a remote fight is ranged');
    assert.notStrictEqual(remote.queue, 'defender');

    const e2n28 = hd.homeSpawnPlan({
        hostiles: [
            {owner: 'slacker', x: 37, y: 7, ranged: 4, attack: 0, heal: 0},
            {owner: 'Hydralisk', x: 40, y: 10, ranged: 4, attack: 0, heal: 0},
        ],
        towerPower: 600,
        sealed: false,
    });
    assert.ok(e2n28.queue === 'squad' || e2n28.queue === 'quad', 'E2N28-style kiters get a ranged squad');
    assert.notStrictEqual(e2n28.queue, 'defender');
    assert.strictEqual(e2n28.queue, 'squad', 'two player kiters are a duo, not a 4-body wait');
    assert.strictEqual(e2n28.waitFor, 2);
}

function testRemoteResponse() {
    const small = hd.remoteResponsePlan({
        armed: true, threatLevel: 2, hostilePower: 80,
        parts: {attack: 2, ranged: 1, heal: 0, work: 0},
        ttl: 400, distance: 1, soloPower: 300,
    });
    assert.strictEqual(small.queue, 'solo');
    assert.strictEqual(small.reason, 'sized');

    const healerGroup = hd.remoteResponsePlan({
        armed: true, threatLevel: 2, hostilePower: 220,
        parts: {attack: 6, ranged: 4, heal: 4, work: 0},
        ttl: 800, distance: 1, soloPower: 300,
    });
    assert.strictEqual(healerGroup.queue, 'squad', 'a 2-3 invader group with a healer is not one longbow');

    const dying = hd.remoteResponsePlan({
        armed: true, threatLevel: 2, hostilePower: 80,
        parts: {attack: 2, ranged: 1, heal: 0},
        ttl: 40, distance: 1, soloPower: 300,
    });
    assert.strictEqual(dying.queue, 'none');
    assert.strictEqual(dying.reason, 'gone', 'an invader that dies on the walk is not a spawn');

    const wave = hd.remoteResponsePlan({
        armed: true, threatLevel: 2, hostilePower: 900, boosted: true,
        parts: {attack: 20, ranged: 10, heal: 8},
        ttl: 800, distance: 2, soloPower: 300,
    });
    assert.strictEqual(wave.queue, 'quad', 'a boosted invader wave is not one longbow');

    const covered = hd.remoteResponsePlan({
        armed: true, threatLevel: 2, hostilePower: 80,
        parts: {attack: 2, ranged: 1, heal: 0},
        ttl: 400, distance: 1, existingCreeps: 1, existingPower: 300, soloPower: 300,
    });
    assert.strictEqual(covered.queue, 'none');
    assert.strictEqual(covered.reason, 'covered');

    const player = hd.remoteResponsePlan({
        armed: true, player: true, threatLevel: 3, hostilePower: 200,
        parts: {attack: 4, ranged: 4, heal: 2},
        ttl: 1000, distance: 1, soloPower: 300,
    });
    assert.strictEqual(player.queue, 'squad');
    assert.strictEqual(player.reason, 'player');

    const raid = hd.remoteResponsePlan({
        armed: true, player: true, threatLevel: 4, hostilePower: 200,
        parts: {attack: 6, ranged: 6, heal: 4},
        ttl: 1200, distance: 1, soloPower: 300,
    });
    assert.strictEqual(raid.queue, 'quad', 'a threat-4 player raid stays a quad');

    const stale = hd.remoteResponsePlan({armed: false, threatLevel: 0, ttl: 0});
    assert.strictEqual(stale.queue, 'none');
}

function testOutsideInvaderIsNotAPicket() {
    const nextDoor = hd.exitCampPlan('W1N1', [{
        id: 'inv', room: 'W1N2', x: 20, y: 49, outside: true, exitX: 20, exitY: 0,
        owner: 'Invader', attack: 4, ranged: 2,
    }]);
    assert.strictEqual(nextDoor.deploy, false);
    assert.strictEqual(nextDoor.reason, 'none', 'an invader in the next room does not spawn a home defender');

    const player = hd.exitCampPlan('W1N1', [{
        id: 'p', room: 'W1N2', x: 20, y: 49, outside: true, exitX: 20, exitY: 0,
        owner: 'Bob', attack: 4, ranged: 2,
    }]);
    assert.strictEqual(player.deploy, true, 'a player camping the exit is still a picket');
}

function testUnarmedHunters() {
    const hauler = {move: 16, carry: 32};
    assert.strictEqual(hd.classifyHostileBody(hauler, 'Screepburner').kind, 'unarmedPlayer', 'a CARRY/MOVE player hauler is unarmed, not armed');
    assert.strictEqual(hd.classifyHostileBody({move: 1}, 'Bob').kind, 'scout', 'a single MOVE is a scout');
    assert.strictEqual(hd.classifyHostileBody({move: 2, tough: 1}, 'Bob').kind, 'scout', 'a 3-part body with no CARRY is a scout');
    assert.strictEqual(hd.classifyHostileBody({move: 4, heal: 1}, 'Bob').kind, 'armed', 'a healer is armed');
    assert.strictEqual(hd.classifyHostileBody({move: 2, claim: 1}, 'Bob').kind, 'unarmedPlayer', 'a CLAIM player is not a scout');
    assert.strictEqual(hd.classifyHostileBody(hauler, 'Invader').kind, 'none', 'an unarmed NPC body is not a player');

    const unarmed = {armed: false, unarmedPlayer: true, threatLevel: 0, ttl: 929, distance: 1, soloPower: 300};
    const low = hd.remoteResponsePlan(unarmed);
    assert.strictEqual(low.queue, 'solo', 'an unarmed hauler gets one solo at threat 0');
    assert.strictEqual(low.reason, 'unarmed');
    const one = hd.remoteResponsePlan(Object.assign({}, unarmed, {threatLevel: 1}));
    assert.strictEqual(one.queue, 'solo', 'an unarmed hauler gets one solo at threat 1');
    assert.strictEqual(hd.remoteResponsePlan(Object.assign({}, unarmed, {ttl: 40})).reason, 'gone', 'a dying unarmed creep is not a spawn');
    assert.strictEqual(hd.remoteResponsePlan(Object.assign({}, unarmed, {existingCreeps: 1})).queue, 'none', 'a solo already there covers it');

    const scout = hd.remoteResponsePlan({armed: false, unarmedPlayer: false, threatLevel: 0, ttl: 0});
    assert.strictEqual(scout.queue, 'none', 'a scout is ignored');

    const armedPlayer = hd.remoteResponsePlan({
        armed: true, player: true, threatLevel: 3, hostilePower: 200,
        parts: {attack: 4, ranged: 4, heal: 2},
        ttl: 1000, distance: 1, soloPower: 300,
    });
    assert.strictEqual(armedPlayer.queue, 'squad', 'an armed player keeps the squad sizing');
}

// Live 2026-11-25 06:05-06:20 ET (ticks 8567060-8567400): E48S24 of E49S24
// had one non-Invader unarmed hostile at INTEL.threatLevel 1 and nothing
// responded. E49S24 rampMin was 3.02M, so the barrier floor was not involved.
// The threat path must queue one cheap solo, not quiet/none/squad.
function testLiveUnarmedE48S24() {
    const body = {move: 16, carry: 32};
    const cls = hd.classifyHostileBody(body, 'Screepburner');
    assert.strictEqual(cls.kind, 'unarmedPlayer', 'the E48S24 hauler class is unarmedPlayer');
    assert.strictEqual(cls.armed, false);
    const plan = hd.remoteResponsePlan({
        armed: false,
        unarmedPlayer: true,
        player: true,
        threatLevel: 1,
        hostilePower: 0,
        ttl: 800,
        distance: 1,
        soloPower: 300,
        existingCreeps: 0,
    });
    assert.strictEqual(plan.queue, 'solo', 'E48S24 threat 1 unarmed player gets one cheap defender');
    assert.strictEqual(plan.reason, 'unarmed');
    assert.notStrictEqual(plan.queue, 'none', 'must not stay quiet when the only hostile is an unarmed player');
    assert.notStrictEqual(plan.queue, 'squad', 'must not be a squad');
}

function tile(x, y, extras) {
    extras = extras || {};
    let obstacleLooks = 0;
    let creepLooks = 0;
    return {
        x, y,
        checkForObstacleStructure() {
            obstacleLooks++;
            return !!extras.obstacle;
        },
        checkForCreep() {
            creepLooks++;
            return extras.occ || null;
        },
        looks() { return obstacleLooks + creepLooks; },
        resetLooks() { obstacleLooks = 0; creepLooks = 0; },
    };
}

function bodyAttack(n) {
    const parts = [];
    for (let i = 0; i < n; i++) parts.push({type: 'attack', hits: 100});
    return parts;
}

function naiveStationForCreep(creep) {
    if (!creep || !creep.room || !creep.pos) return null;
    const room = creep.room;
    const hostiles = room.hostileCreeps || [];
    if (!hostiles.length) return null;
    const raw = [];
    for (let i = 0; i < hostiles.length; i++) {
        const hostile = hostiles[i];
        if (!hostile || !hostile.pos) continue;
        raw.push({
            id: hostile.id,
            x: hostile.pos.x,
            y: hostile.pos.y,
            parts: hostile.body,
        });
    }
    if (!raw.length) return null;
    const src = room.ramparts && room.ramparts.length ? room.ramparts : [];
    const ramparts = [];
    const taken = Object.create(null);
    const mine = room.myCreeps || [];
    for (let i = 0; i < mine.length; i++) {
        const other = mine[i];
        if (!other || other.id === creep.id || !other.memory || !other.memory.assignedRampart) continue;
        taken[other.memory.assignedRampart] = other.id;
    }
    for (let i = 0; i < src.length; i++) {
        const rampart = src[i];
        if (!rampart || !(rampart.hits > 0) || !rampart.pos) continue;
        if (rampart.pos.checkForObstacleStructure && rampart.pos.checkForObstacleStructure()) continue;
        const occ = rampart.pos.checkForCreep && rampart.pos.checkForCreep();
        if (occ && occ.id !== creep.id) continue;
        ramparts.push({
            id: rampart.id,
            x: rampart.pos.x,
            y: rampart.pos.y,
            hits: rampart.hits,
            assignedTo: taken[rampart.id],
            _obj: rampart,
        });
    }
    const counts = {attack: 0, ranged: 0};
    const body = creep.body || [];
    for (let i = 0; i < body.length; i++) {
        const part = body[i];
        if (!part || part.hits === 0) continue;
        if (part.type === 'attack') counts.attack++;
        else if (part.type === 'ranged_attack') counts.ranged++;
    }
    const cores = [];
    const add = (obj) => { if (obj && obj.pos) cores.push({x: obj.pos.x, y: obj.pos.y}); };
    add(room.controller);
    add(room.storage);
    add(room.terminal);
    const spawns = room.spawns || [];
    for (let i = 0; i < spawns.length; i++) add(spawns[i]);
    const towers = room.towers || [];
    for (let i = 0; i < towers.length; i++) add(towers[i]);
    const decision = hd.selectRampartStation({
        id: creep.id,
        x: creep.pos.x,
        y: creep.pos.y,
        attack: counts.attack,
        ranged: counts.ranged,
        rampartId: creep.memory && creep.memory.assignedRampart,
    }, ramparts, raw, {cores});
    if (!decision || decision.reason === 'quiet') return null;
    if (decision.reason === 'kite') return {rampart: null, stepOut: false, hold: true, reason: 'kite'};
    if (decision.stepOut || !decision.rampartId) return {rampart: null, stepOut: !!decision.stepOut};
    for (let i = 0; i < ramparts.length; i++) {
        if (ramparts[i].id === decision.rampartId) return {rampart: ramparts[i]._obj, stepOut: false};
    }
    return null;
}

function stationKey(station) {
    if (!station) return 'null';
    const id = station.rampart && station.rampart.id;
    return (id || 'none') + '|' + !!station.stepOut;
}

function testStationContextMatchesNaive() {
    global.Game = global.Game || {};
    global.Game.time = 8000;
    const near = tile(11, 20);
    const breach = tile(40, 20);
    const blocked = tile(15, 20, {obstacle: true});
    const occupied = tile(18, 20, {occ: {id: 'hauler'}});
    const room = {
        controller: {pos: {x: 25, y: 25}},
        storage: {pos: {x: 24, y: 25}},
        terminal: {pos: {x: 26, y: 25}},
        spawns: [{pos: {x: 25, y: 24}}],
        towers: [{pos: {x: 25, y: 26}}],
        ramparts: [
            {id: 'near', hits: 50000, pos: near},
            {id: 'breach', hits: 8000, pos: breach},
            {id: 'wall', hits: 50000, pos: blocked},
            {id: 'busy', hits: 50000, pos: occupied},
        ],
        hostileCreeps: [
            {id: 'weak', pos: {x: 12, y: 20}, body: bodyAttack(1)},
            {
                id: 'strong', pos: {x: 41, y: 20},
                body: [
                    {type: 'attack', hits: 100, boost: 'XUH2O'},
                    {type: 'attack', hits: 100, boost: 'XUH2O'},
                    {type: 'heal', hits: 100, boost: 'XLHO2'},
                ],
            },
        ],
        myCreeps: [],
    };
    const melee = {
        id: 'melee',
        pos: {x: 10, y: 20},
        body: bodyAttack(10),
        memory: {},
        room,
    };
    const bow = {
        id: 'bow',
        pos: {x: 10, y: 22},
        body: [{type: 'ranged_attack', hits: 100}, {type: 'ranged_attack', hits: 100}],
        memory: {assignedRampart: 'near'},
        room,
    };
    const parked = {
        id: 'parked',
        pos: {x: 18, y: 20},
        body: bodyAttack(5),
        memory: {assignedRampart: 'busy'},
        room,
    };
    room.myCreeps = [melee, bow, parked];

    function runPair() {
        const live = [hd.stationForCreep(melee), hd.stationForCreep(bow), hd.stationForCreep(parked)];
        delete room._stationTick;
        delete room._stationCtx;
        near.resetLooks();
        breach.resetLooks();
        blocked.resetLooks();
        occupied.resetLooks();
        const naive = [naiveStationForCreep(melee), naiveStationForCreep(bow), naiveStationForCreep(parked)];
        return {live, naive};
    }

    const first = runPair();
    assert.strictEqual(stationKey(first.live[0]), stationKey(first.naive[0]), 'melee station matches the per-creep walk');
    assert.strictEqual(stationKey(first.live[1]), stationKey(first.naive[1]), 'ranged station matches the per-creep walk');
    assert.strictEqual(stationKey(first.live[2]), stationKey(first.naive[2]), 'assigned occupant still matches');
    assert.ok(first.live[0] && first.live[0].rampart && first.live[0].rampart.id === 'breach', 'melee still walks to the breach');

    melee.memory.assignedRampart = first.live[0].rampart.id;
    const afterAssign = runPair();
    assert.strictEqual(stationKey(afterAssign.live[1]), stationKey(afterAssign.naive[1]),
        'the next defender sees the new assignedRampart the same way');

    delete room._stationTick;
    delete room._stationCtx;
    near.resetLooks();
    breach.resetLooks();
    blocked.resetLooks();
    occupied.resetLooks();
    hd.stationForCreep(melee);
    const afterFirst = near.looks() + breach.looks() + blocked.looks() + occupied.looks();
    hd.stationForCreep(bow);
    const afterSecond = near.looks() + breach.looks() + blocked.looks() + occupied.looks();
    assert.strictEqual(afterSecond, afterFirst, 'the second defender reuses the rampart looks from this tick');
}

function testCivilianPosHot() {
    const ranged = {x: 20, y: 20, ranged: true};
    assert.strictEqual(hd.civilianPosHot({x: 23, y: 20, hostiles: [ranged]}), true,
        'range 3 of a ranged hostile is fire');
    assert.strictEqual(hd.civilianPosHot({x: 24, y: 20, hostiles: [ranged]}), false,
        'range 4 of a ranged hostile is not fire');
    assert.strictEqual(hd.civilianPosHot({x: 23, y: 20, underRampart: true, hostiles: [ranged]}), false,
        'a live rampart covers the tile');
    assert.strictEqual(hd.civilianPosHot({x: 20, y: 20, safeMode: 200, hostiles: [ranged]}), false,
        'safe mode is cover');
    const melee = {x: 10, y: 10, attack: true};
    assert.strictEqual(hd.civilianPosHot({x: 12, y: 10, hostiles: [melee]}), true,
        'range 2 of melee is fire');
    assert.strictEqual(hd.civilianPosHot({x: 13, y: 10, hostiles: [melee]}), false,
        'range 3 of melee is not fire');
    const work = {x: 5, y: 5, work: true};
    assert.strictEqual(hd.civilianPosHot({x: 5, y: 6, hostiles: [work]}), true,
        'adjacent dismantle is fire');
    assert.strictEqual(hd.civilianPosHot({x: 7, y: 5, hostiles: [work]}), false,
        'range 2 dismantle is not fire');
}

function testRebuildWaitForGuardView() {
    assert.strictEqual(hd.rebuildWaitForGuardView({
        visible: true, armedHostiles: 1, escortPresent: false,
    }), true, 'visible armed hostile and no escort: wait');
    assert.strictEqual(hd.rebuildWaitForGuardView({
        visible: true, armedHostiles: 1, escortPresent: true,
    }), false, 'escort in the room: drones may enter');
    assert.strictEqual(hd.rebuildWaitForGuardView({
        visible: true, armedHostiles: 0, threatLevel: 2, hostilePower: 400,
    }), false, 'visible room with no armed hostiles ignores stale intel');
    assert.strictEqual(hd.rebuildWaitForGuardView({
        visible: false, armedHostiles: undefined, threatLevel: 1, hostilePower: 200,
    }), true, 'unseen harassed room: wait for the escort');
    assert.strictEqual(hd.rebuildWaitForGuardView({
        visible: true, armedHostiles: 2, safeMode: 1000, escortPresent: false,
    }), false, 'safe mode: drones may enter');
    assert.strictEqual(hd.rebuildWaitForGuardView({
        visible: false, threatLevel: 0, hostilePower: 0,
    }), false, 'quiet unseen room: do not wait');
}

function testCivilianCallSites() {
    const hauler = fs.readFileSync(path.join(__dirname, '../default/roles/role.hauler.js'), 'utf8');
    assert.ok(/civilianLeaveFire/.test(hauler), 'haulers step out of ranged fire');
    assert.ok(/if \(this\.housekeeping\(\)\) return;/.test(hauler),
        'hauler performRoleActions honours housekeeping leave-fire');
    const drone = fs.readFileSync(path.join(__dirname, '../default/roles/role.drone.js'), 'utf8');
    assert.ok(/civilianLeaveFire/.test(drone), 'drones step out of ranged fire in owned rooms');
    const combat = fs.readFileSync(path.join(__dirname, '../default/prototypes/prototype.creepCombat.js'), 'utf8');
    assert.ok(/Creep\.prototype\.civilianLeaveFire/.test(combat), 'leave-fire lives on the combat prototype');
    const leave = combat.slice(combat.indexOf('Creep.prototype.civilianLeaveFire'),
        combat.indexOf('function civilianLocalThreat'));
    assert.ok(/controller\.my/.test(leave), 'leave-fire only runs in owned rooms');
    assert.ok(/getRangeTo\(hub\) > 5/.test(leave), 'hub flee is not a no-op inside range 5');
    assert.ok(/if \(this\.shibMove\(hub/.test(leave), 'hub flee checks shibMove and falls through to local flee');
    assert.ok(/civilianFleeStep/.test(leave), 'leave-fire steps onto walkable bunker tiles, not PathFinder through extensions');
    assert.ok(/room\._civFireTick/.test(combat), 'hostile fire flags are cached per room per tick');
}

function testKiteHoldAndSoloQueue() {
    global.Game = global.Game || {};
    global.Game.time = 9100;
    const room = {
        name: 'W0N1',
        controller: {my: true, pos: {x: 25, y: 25}},
        ramparts: [],
        hostileCreeps: [{
            id: 'kiter', pos: {x: 25, y: 8},
            body: [{type: 'ranged_attack', hits: 100}, {type: 'ranged_attack', hits: 100}],
        }],
        myCreeps: [],
        towers: [],
        storage: null,
        terminal: null,
        spawns: [],
    };
    const melee = {
        id: 'melee',
        pos: {x: 25, y: 20},
        body: [{type: 'attack', hits: 100}, {type: 'attack', hits: 100}, {type: 'move', hits: 100}],
        memory: {role: 'defender'},
        room,
    };
    room.myCreeps = [melee];
    const station = hd.stationForCreep(melee);
    assert.ok(station, 'kite station is not quiet');
    assert.strictEqual(station.hold, true, 'stationForCreep must pass kite hold through');
    assert.strictEqual(station.stepOut, false);
    assert.strictEqual(station.reason, 'kite');

    const spawnSrc = fs.readFileSync(path.join(__dirname, '../default/modules/spawning/spawnEssential.js'), 'utf8');
    const start = spawnSrc.indexOf('function queueHomeRangedSquad');
    const end = spawnSrc.indexOf('\nfunction ', start + 10);
    const fn = spawnSrc.slice(start, end > start ? end : start + 1200);
    assert.ok(/role: 'longbow'/.test(fn), 'a small home threat queues a solo longbow');
    assert.ok(!/boosts:\s*\[RANGED_ATTACK/.test(fn), 'home defense does not wait on labs');

    const combatSrc = fs.readFileSync(path.join(__dirname, '../default/prototypes/prototype.creepCombat.js'), 'utf8');
    assert.ok(/station\.hold/.test(combatSrc) && /kiteHold/.test(combatSrc),
        'fightFromRampart consumes kite hold instead of chasing');

    const longbowSrc = fs.readFileSync(path.join(__dirname, '../default/roles/role.longbow.js'), 'utf8');
    assert.ok(/Idle leftover longbows still fight/.test(longbowSrc),
        'idle longbows without dest/op still call handleMilitaryCreep');
    assert.ok(/handleMilitaryCreep\(false, false, false\)/.test(longbowSrc),
        'leftover combat skips fightFromRampart so an unsealed kiter is approached');
    assert.ok(/case 'homeDefense'/.test(longbowSrc),
        'spawned homeDefense longbows go through guardRoom');

    const squadSrc = fs.readFileSync(path.join(__dirname, '../default/roles/role.longbowSquad.js'), 'utf8');
    assert.ok(/case 'homeDefense'/.test(squadSrc),
        'homeDefense longbowSquads go through guardRoom');
    assert.ok(/'homeDefense'\]\.includes\(creep\.memory\.operation\)/.test(squadSrc)
        || /'rebuild', 'homeDefense'/.test(squadSrc),
        'homeDefense is not recycled as a cancelled dest at home');

    assert.ok(/kiteHoldRetreat/.test(combatSrc) && /this\.heal\(this\)/.test(combatSrc),
        'kite hold heals and retreats toward cover instead of standing in the open');

    const spawnFull = spawnSrc;
    assert.ok(/perimeterHasMissingBarrier/.test(spawnFull),
        'sealed requires a built barrier, not a construction site');
    assert.ok(/countLiveHomeDefenders/.test(spawnFull),
        'queueing counts live defenders across melee and ranged roles');
}

function testTaskIdleHomeDefenders() {
    const idle = {my: true, memory: {role: 'longbow', colony: 'W0N1'}, room: {name: 'W0N1'}};
    const squad = {my: true, memory: {role: 'longbowSquad', colony: 'W0N1'}, room: {name: 'W0N1'}};
    const already = {my: true, memory: {role: 'longbow', destination: 'W0N1', operation: 'homeDefense'}, room: {name: 'W0N1'}};
    const remote = {my: true, memory: {role: 'longbowSquad', destination: 'W0N2', operation: 'guard'}, room: {name: 'W0N1'}};
    const siege = {my: true, memory: {role: 'longbow', destination: 'W0N3', operation: 'roomDenial'}, room: {name: 'W0N1'}};
    const drone = {my: true, memory: {role: 'drone'}, room: {name: 'W0N1'}};
    const away = {my: true, memory: {role: 'longbow'}, room: {name: 'W0N2'}};
    const pinnedBlob = new Set();
    for (let x = 21; x <= 23; x++) for (let y = 21; y <= 23; y++) pinnedBlob.add(x + ',' + y);
    const pinnedIdle = {
        my: true,
        memory: {role: 'longbow', colony: 'W0N1'},
        room: {name: 'W0N1'},
        pos: packedPos(22, 22, pinnedBlob),
    };
    const n = hd.taskIdleHomeDefenders({name: 'W0N1'}, {
        idle, squad, already, remote, siege, drone, away, pinnedIdle,
    });
    assert.strictEqual(n, 2, 'only leftover idle longbows in the home room are tasked');
    assert.strictEqual(pinnedIdle.memory.operation, undefined,
        'a pinned leftover is not tasked — dest/op would fill getCreepCount and skip the spawn');
    assert.strictEqual(idle.memory.operation, 'homeDefense');
    assert.strictEqual(idle.memory.destination, 'W0N1');
    assert.strictEqual(idle.memory.military, true);
    assert.strictEqual(squad.memory.operation, 'homeDefense');
    assert.strictEqual(squad.memory.destination, 'W0N1');
    assert.strictEqual(already.memory.operation, 'homeDefense');
    assert.strictEqual(remote.memory.destination, 'W0N2', 'a remote assignment is not stolen');
    assert.strictEqual(siege.memory.operation, 'roomDenial', 'a siege assignment is not stolen');
    assert.strictEqual(drone.memory.operation, undefined);
    assert.strictEqual(away.memory.operation, undefined);

    const spawnSrc = fs.readFileSync(path.join(__dirname, '../default/modules/spawning/spawnEssential.js'), 'utf8');
    assert.ok(/taskIdleHomeDefenders/.test(spawnSrc),
        'queueRoomDefenders tasks leftover idle longbows instead of only counting them');
    const combatSrc = fs.readFileSync(path.join(__dirname, '../default/prototypes/prototype.creepCombat.js'), 'utf8');
    assert.ok(/hasActiveBodyparts\(RANGED_ATTACK\)/.test(combatSrc)
        && /structuresOnly = true/.test(combatSrc),
        'WORK no longer forces structures-only on a longbow that can shoot');
}

function testLiveHomeDefenderCount() {
    const prev = global.Game && global.Game.creeps;
    global.Game = global.Game || {};
    global.Game.creeps = {
        idle: {my: true, memory: {role: 'longbow'}, room: {name: 'W0N1'}},
        melee: {my: true, memory: {role: 'defender'}, room: {name: 'W0N1'}},
        drone: {my: true, memory: {role: 'drone'}, room: {name: 'W0N1'}},
        remote: {my: true, memory: {role: 'longbowSquad', destination: 'W0N2', operation: 'guard'}, room: {name: 'W0N2'}},
        assigned: {my: true, memory: {role: 'longbow', destination: 'W0N1', operation: 'homeDefense'}, room: {name: 'W0N0'}},
    };
    try {
        assert.strictEqual(hd.countLiveHomeDefenders({name: 'W0N1'}), 3,
            'idle longbow + melee + assigned homeDefense count; remotes and drones do not');
        assert.strictEqual(hd.countLiveHomeDefenders({name: 'W0N2'}), 1);
        assert.strictEqual(hd.countLiveHomeDefenders({name: 'W0N1'}, {ranged: true}), 2,
            'ranged live count skips melee');
    } finally {
        if (prev) global.Game.creeps = prev;
        else delete global.Game.creeps;
    }
}

function packedPos(x, y, blocked) {
    return {
        x, y, roomName: 'W0N1',
        checkForObstacleStructure() { return blocked.has(x + ',' + y); },
        neighborBlocked(nx, ny) { return blocked.has(nx + ',' + ny); },
    };
}

function testPinnedLongbowIsNotRangedCoverage() {
    const cells = [];
    for (let x = 21; x <= 23; x++) for (let y = 21; y <= 23; y++) cells.push(x + ',' + y);
    const blob = new Set(cells);
    const pinned = {
        my: true,
        memory: {role: 'longbow', destination: 'W0N1', operation: 'homeDefense'},
        room: {name: 'W0N1'},
        pos: packedPos(22, 22, blob),
    };
    assert.strictEqual(hd.defenderIsPinned(pinned), true,
        'a longbow on a packed extension with no walkable neighbor is pinned');

    const corridor = {
        my: true,
        memory: {role: 'longbow', destination: 'W0N1', operation: 'homeDefense'},
        room: {name: 'W0N1'},
        pos: packedPos(25, 20, new Set()),
    };
    corridor.pos.checkForObstacleStructure = () => false;
    assert.strictEqual(hd.defenderIsPinned(corridor), false,
        'a longbow in the north corridor is not pinned');

    const melee = {
        my: true,
        memory: {role: 'defender'},
        room: {name: 'W0N1'},
        pos: packedPos(25, 20, new Set()),
    };
    melee.pos.checkForObstacleStructure = () => false;

    const prev = global.Game && global.Game.creeps;
    global.Game = global.Game || {};
    global.Game.creeps = {pinned, melee};
    try {
        assert.strictEqual(hd.countLiveHomeDefenders({name: 'W0N1'}), 1,
            'pinned leftover is not live coverage; melee kite-hold still is');
        assert.strictEqual(hd.countLiveHomeDefenders({name: 'W0N1'}, {ranged: true}), 0,
            'ranged live count skips melee and pinned leftover bows');
        const waitFor = 1;
        assert.ok(waitFor - hd.countLiveHomeDefenders({name: 'W0N1'}, {ranged: true}) > 0,
            'a solo unsealed kite still queues when the idle bows are pinned in the bunker');
    } finally {
        if (prev) global.Game.creeps = prev;
        else delete global.Game.creeps;
    }
    global.Game.creeps = {corridor};
    try {
        assert.strictEqual(hd.countLiveHomeDefenders({name: 'W0N1'}, {ranged: true}), 1,
            'a longbow that can walk still counts as ranged coverage');
    } finally {
        if (prev) global.Game.creeps = prev;
        else delete global.Game.creeps;
    }

    const spawnSrc = fs.readFileSync(path.join(__dirname, '../default/modules/spawning/spawnEssential.js'), 'utf8');
    assert.ok(/countLiveHomeDefenders\(room, \{ranged: true\}\)/.test(spawnSrc),
        'ranged homeDefense remaining uses live longbows, not melee');
    assert.ok(/stationaryHarvester - 0\.5/.test(spawnSrc),
        'in-room homeDefense is queued ahead of harvest so the solo leaves the pad');
}

function main() {
    testThreatBeatsNearestMelee();
    testRangedCoversTheCluster();
    testRangedStaysAtRangeThree();
    testWaveIsLowRisk();
    testNoRampartAndLowRisk();
    testNeighborRambo();
    testExitCamp();
    testClaimSafeMode();
    testSafeModePolicy();
    testHomeSpawnPlan();
    testDefenseComposition();
    testRemoteResponse();
    testOutsideInvaderIsNotAPicket();
    testUnarmedHunters();
    testLiveUnarmedE48S24();
    testStationContextMatchesNaive();
    testCivilianPosHot();
    testRebuildWaitForGuardView();
    testCivilianCallSites();
    testKiteHoldAndSoloQueue();
    testTaskIdleHomeDefenders();
    testLiveHomeDefenderCount();
    testPinnedLongbowIsNotRangedCoverage();
    console.log('home-defense-harness: ok');
}

main();
