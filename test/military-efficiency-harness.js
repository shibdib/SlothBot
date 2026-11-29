/*
 * milcpu harness: military CPU cuts must not change any decision.
 * (a) single-flight memo does not redo the expensive work in the same tick
 * (b) parkOffBunkerTraffic still parks / still exits the same way
 * (c) housekeeping / operationManagement / retire still commit the same steps
 * (d) no tick skipping, no formation changes
 */

const fs = require('fs');
const path = require('path');
const Module = require('module');

let failed = 0;
let passed = 0;

function assert(cond, msg) {
    if (cond) passed++;
    else {
        failed++;
        console.error('FAIL ' + msg);
    }
}

const ROOT = path.join(__dirname, '..');
const milCpu = require(path.join(ROOT, 'default', 'modules', 'milCpu.js'));

// ---------------------------------------------------------------- globals
global.CREEP_LIFE_TIME = 1500;
global.OK = 0;
global.ERR_TIRED = -11;
global.TOP = 1;
global.RIGHT = 3;
global.BOTTOM = 5;
global.LEFT = 7;

const fixture = {roads: new Set(), roadCalls: 0, exitCalls: 0};

const DIRS = {
    1: [0, -1], 2: [1, -1], 3: [1, 0], 4: [1, 1],
    5: [0, 1], 6: [-1, 1], 7: [-1, 0], 8: [-1, -1],
};

class FakePos {
    constructor(x, y, roomName) {
        this.x = x;
        this.y = y;
        this.roomName = roomName || 'W1N1';
    }

    getRangeTo(t) {
        const p = (t && t.pos) || t;
        return Math.max(Math.abs(this.x - p.x), Math.abs(this.y - p.y));
    }

    isExit() {
        return this.x === 0 || this.x === 49 || this.y === 0 || this.y === 49;
    }

    checkForRoad() {
        fixture.roadCalls++;
        return fixture.roads.has(this.x + ',' + this.y);
    }

    checkForWall() {
        return false;
    }

    checkForObstacleStructure() {
        return false;
    }

    checkIfOutOfBounds() {
        return this.x < 0 || this.y < 0 || this.x > 49 || this.y > 49;
    }

    getAdjacentPosition(dir) {
        const d = DIRS[dir];
        return new FakePos(this.x + d[0], this.y + d[1], this.roomName);
    }
}

global.RoomPosition = FakePos;
global.Game = {
    time: 100,
    map: {
        describeExits() {
            fixture.exitCalls++;
            return {1: 'W1N2', 3: 'W2N1', 5: 'W1N0', 7: 'W0N1'};
        },
        getRoomLinearDistance(a, b) {
            return a === b ? 0 : 2;
        },
    },
};
global.Creep = function Creep() {};

// ------------------------------------------------------- stubbed module load
function makeStub() {
    const noop = function () {};
    return new Proxy({}, {
        get(t, p) {
            return typeof p === 'string' ? noop : undefined;
        },
    });
}

function loadStubbed(file, overrides) {
    const abs = path.resolve(file);
    const orig = Module._load;
    Module._load = function (request, parent) {
        if (parent && parent.filename === abs) {
            if (overrides && Object.prototype.hasOwnProperty.call(overrides, request)) return overrides[request];
            return makeStub();
        }
        return orig.apply(this, arguments);
    };
    delete require.cache[abs];
    try {
        return require(abs);
    } finally {
        Module._load = orig;
        delete require.cache[abs];
    }
}

// ============================================================ (a) memo core
(function testMemo() {
    const bag = milCpu.tickBag();
    let calls = 0;
    const fn = () => {
        calls++;
        return {v: calls};
    };
    const a = milCpu.memoTick(bag, 'k', 5, fn);
    const b = milCpu.memoTick(bag, 'k', 5, fn);
    assert(calls === 1, 'memo: second same-tick call does not recompute');
    assert(a === b, 'memo: same-tick call returns the same value');
    milCpu.memoTick(bag, 'other', 5, fn);
    assert(calls === 2, 'memo: a different key computes separately');
    milCpu.memoTick(bag, 'k', 6, fn);
    assert(calls === 3, 'memo: a new tick recomputes');

    let nulls = 0;
    const nullFn = () => {
        nulls++;
        return null;
    };
    milCpu.memoTick(bag, 'n', 6, nullFn);
    milCpu.memoTick(bag, 'n', 6, nullFn);
    assert(nulls === 1, 'memo: null results are memoized too');
})();

// ============================================ (b) early exit == old decision
(function testEarlyExit() {
    const ranges = [0, 3, 6, 8, 9, 10, 11, 20, 99];
    const bools = [false, true];
    let same = true;
    let lazy = true;
    for (const hubRange of ranges) {
        for (const nearEdge of bools) {
            for (const onApron of bools) {
                for (const onRoad of bools) {
                    const clear = hubRange > 8 && !nearEdge && !onApron;
                    const old = clear && (!onRoad || hubRange > 10);
                    let roadCalls = 0;
                    const got = milCpu.parkEarlyExit(hubRange, nearEdge, onApron, () => {
                        roadCalls++;
                        return onRoad;
                    });
                    if (got !== old) same = false;
                    if ((!clear || hubRange > 10) && roadCalls !== 0) lazy = false;
                    if (roadCalls > 1) lazy = false;
                }
            }
        }
    }
    assert(same, 'parkEarlyExit gives the old clear/onRoad decision for every input');
    assert(lazy, 'parkEarlyExit only looks at the road when it can change the answer');
})();

// ==================================== (b) parkOffBunkerTraffic on real code
const protoFile = path.join(ROOT, 'default', 'prototypes', 'prototype.creep.js');
loadStubbed(protoFile, {
    milCpu: milCpu,
    pathTraffic: {
        findYieldDirection() {},
        markMoveBlocked() {},
        isTileWalkable() {
            return true;
        },
    },
    pathFormation: {
        stepInlandOffExit() {
            return false;
        },
        isSquadCreep() {
            return false;
        },
        isQuadCreep() {
            return false;
        },
    },
});

function mkRoom(my) {
    return {
        name: 'W1N1',
        controller: {my: my !== false},
        spawns: [],
        hub: new FakePos(25, 25, 'W1N1'),
    };
}

function mkCreep(x, y, opts) {
    const o = opts || {};
    const moves = [];
    const creep = {
        room: mkRoom(o.my),
        pos: new FakePos(x, y, 'W1N1'),
        fatigue: o.fatigue || 0,
        memory: {destination: o.dest},
        name: 'rHa1',
        id: 'id1',
        moves: moves,
        shibCalls: 0,
        move(dir) {
            moves.push(dir);
            return global.OK;
        },
        shibMove() {
            creep.shibCalls++;
        },
    };
    return creep;
}

function park(creep, allowPath) {
    return Creep.prototype.parkOffBunkerTraffic.call(creep, allowPath);
}

(function testPark() {
    assert(typeof Creep.prototype.parkOffBunkerTraffic === 'function', 'parkOffBunkerTraffic is defined');

    // Far from the hub: clear exit, no goal build, no road look.
    fixture.roads = new Set();
    fixture.roadCalls = 0;
    fixture.exitCalls = 0;
    let c = mkCreep(40, 25, {dest: 'W2N1'});
    assert(park(c, false) === false, 'park: far clear creep returns false');
    assert(c.moves.length === 0, 'park: far clear creep does not move');
    assert(fixture.exitCalls === 0, 'park: far clear creep does not build the exit goal');
    assert(fixture.roadCalls === 0, 'park: far clear creep does not look up the road');

    // Fatigued and not-owned rooms never move.
    c = mkCreep(27, 25, {dest: 'W2N1', fatigue: 2});
    assert(park(c, true) === false && c.moves.length === 0, 'park: fatigued creep does nothing');
    c = mkCreep(27, 25, {dest: 'W2N1', my: false});
    assert(park(c, true) === false && c.moves.length === 0, 'park: not-owned room does nothing');

    // Near the hub: still parks, and the goal is built once per tick.
    fixture.exitCalls = 0;
    Game.time = 200;
    c = mkCreep(27, 25, {dest: 'W2N1'});
    const r1 = park(c, false);
    const r2 = park(c, false);
    assert(r1 === true && r2 === true, 'park: near-hub creep still parks');
    assert(c.moves.length === 2, 'park: a move is issued on every call (no skipping)');
    assert([2, 3, 4].indexOf(c.moves[0]) >= 0, 'park: moves away from the hub toward the exit side');
    assert(c.moves[0] === c.moves[1], 'park: memoized goal gives the same direction');
    assert(fixture.exitCalls === 1, 'park: second same-tick call does not redo the exit goal');
    Game.time = 201;
    park(c, false);
    assert(fixture.exitCalls === 2, 'park: next tick rebuilds the exit goal');

    // Road tile in the ring where the road matters: lazy look, then it parks.
    fixture.roads = new Set(['34,25']);
    fixture.roadCalls = 0;
    c = mkCreep(34, 25, {});
    assert(park(c, false) === true, 'park: clear creep standing on a road still steps off');
    assert(fixture.roadCalls >= 1, 'park: the road is looked up when it matters');
    assert(c.moves.length === 1, 'park: exactly one move off the road');

    fixture.roads = new Set();
    c = mkCreep(34, 25, {});
    assert(park(c, false) === false && c.moves.length === 0, 'park: clear creep off the road stays put');
})();

// =========================== (c) role housekeeping / operations / retire
const roleFile = path.join(ROOT, 'default', 'roles', 'role.longbowSquad.js');
const Role = loadStubbed(roleFile, {});

function mkRole(opts) {
    const o = opts || {};
    const log = [];
    const creep = {
        memory: Object.assign({}, o.memory || {}),
        fightFromRampart() {
            log.push('fightFromRampart');
            return !!o.rampart;
        },
        formSquad() {
            log.push('formSquad');
        },
        reserveWaveBoosts() {
            log.push('reserveWaveBoosts');
        },
        tryToBoost() {
            log.push('tryToBoost');
            return !!o.boosting;
        },
        borderPatrol() {
            log.push('borderPatrol');
        },
        guardRoom() {
            log.push('guardRoom');
        },
        strongholdAttack() {
            log.push('strongholdAttack');
        },
        denyRoom() {
            log.push('denyRoom');
        },
        harass() {
            log.push('harass');
        },
        remoteDenial() {
            log.push('remoteDenial');
        },
    };
    const r = Object.create(Role.prototype);
    r.creep = creep;
    r.observeTowerHabits = () => log.push('observe');
    r.healSquad = () => log.push('healSquad');
    r.shouldAttemptBoost = () => true;
    r.isSquadCommitted = () => !!o.committed;
    r.vacateBoostPad = () => {
        log.push('vacateBoostPad');
        return !!o.vacate;
    };
    r.offerReuse = () => log.push('offerReuse');
    return {r, log, creep};
}

(function testHousekeeping() {
    let t = mkRole({rampart: true});
    assert(t.r.housekeeping() === true, 'housekeeping: rampart fight returns true');
    assert(t.log.join() === 'observe,healSquad,fightFromRampart',
        'housekeeping: rampart fight runs observe, heal, rampart only');

    t = mkRole({memory: {misc: {intent: 'pullback'}}, rampart: true});
    t.r.housekeeping();
    assert(t.log.indexOf('fightFromRampart') < 0, 'housekeeping: a pullback never fights from a rampart');
    assert(t.log.indexOf('healSquad') >= 0, 'housekeeping: a pullback still heals');

    t = mkRole({boosting: true});
    assert(t.r.housekeeping() === true, 'housekeeping: solo that is boosting returns true');
    assert(t.log.join() === 'observe,healSquad,fightFromRampart,formSquad,reserveWaveBoosts,tryToBoost',
        'housekeeping: solo order is observe, heal, rampart, form, reserve, boost');

    t = mkRole({boosting: true, memory: {misc: {waitFor: 4}}, committed: false});
    assert(t.r.housekeeping() === false, 'housekeeping: uncommitted wave keeps going after boost');

    t = mkRole({boosting: true, memory: {misc: {waitFor: 4}}, committed: true});
    assert(t.r.housekeeping() === true, 'housekeeping: committed wave in boost returns true');

    t = mkRole({boosting: false, memory: {boostAttempt: true}, vacate: true});
    assert(t.r.housekeeping() === true, 'housekeeping: a pad vacate is this tick\'s intent, not a prelude to file:move');
    assert(t.log.indexOf('vacateBoostPad') >= 0, 'housekeeping: a finished body vacates the boost pad');

    t = mkRole({boosting: false});
    t.r.housekeeping();
    assert(t.log.indexOf('vacateBoostPad') >= 0,
        'housekeeping: always asks the pad to vacate; the helper no-ops if still boosting');
})();

(function testOperations() {
    const table = {
        borderPatrol: 'borderPatrol',
        guard: 'guardRoom',
        reactor: 'guardRoom',
        rebuild: 'guardRoom',
        stronghold: 'strongholdAttack',
        roomDenial: 'denyRoom',
        harass: 'harass',
        remoteDenial: 'remoteDenial',
    };
    for (const op in table) {
        const t = mkRole({memory: {operation: op}});
        t.r.operationManagement();
        assert(t.log.length === 1 && t.log[0] === table[op],
            'operationManagement: ' + op + ' attaches ' + table[op] + ' exactly once');
    }
    const none = mkRole({memory: {operation: 'unknown'}});
    none.r.operationManagement();
    assert(none.log.length === 0, 'operationManagement: unknown op attaches nothing');
})();

(function testRetire() {
    assert(Role.contestOrphan({operation: 'contestRemote'}) === true, 'contestOrphan: no destination is an orphan');
    assert(Role.contestOrphan({operation: 'contestRemote', destination: 'W2N1'}) === false,
        'contestOrphan: a live destination is not an orphan');
    assert(Role.contestOrphan({operation: 'contestRemote', idleMil: true}) === false,
        'contestOrphan: idle pool body is not retired');
    assert(Role.contestOrphan({operation: 'contestRemote', recycling: true}) === false,
        'contestOrphan: recycling body is not retired');

    let t = mkRole({memory: {operation: 'contestRemote'}});
    assert(t.r.retireContestOrphan() === true && t.log.indexOf('offerReuse') >= 0,
        'retireContestOrphan: orphan is offered for reuse');
    t = mkRole({memory: {operation: 'harass'}});
    assert(t.r.retireContestOrphan() === false && t.log.length === 0,
        'retireContestOrphan: a normal creep is untouched');
})();

// ================================== (d) no tick skip, no formation changes
(function testNoSkipNoFormation() {
    const roleSrc = fs.readFileSync(roleFile, 'utf8');
    const hk = roleSrc.slice(roleSrc.indexOf('    housekeeping() {'), roleSrc.indexOf('// One observer per squad'));
    assert(hk.length > 200, 'housekeeping source found');
    assert(hk.indexOf('Game.time %') < 0, 'housekeeping has no tick skipping');
    ['healSquad', 'fightFromRampart', 'formSquad', 'reserveWaveBoosts', 'tryToBoost', 'vacateBoostPad'].forEach((name) => {
        assert(hk.indexOf(name) >= 0, 'housekeeping still calls ' + name);
    });

    const protoSrc = fs.readFileSync(protoFile, 'utf8');
    const a = protoSrc.indexOf('Creep.prototype.parkOffBunkerTraffic = function');
    const b = protoSrc.indexOf('function isHaulTrafficTile');
    const parkSrc = protoSrc.slice(a, b);
    assert(a > 0 && b > a, 'parkOffBunkerTraffic source found');
    assert(parkSrc.indexOf('Game.time %') < 0, 'parkOffBunkerTraffic has no tick skipping');
    ['stepInlandOffExit', 'parkTileScore', 'this.move(bestDir)', 'this.shibMove(goal, {range: 1})'].forEach((tok) => {
        assert(parkSrc.indexOf(tok) >= 0, 'parkOffBunkerTraffic still has ' + tok);
    });

    ['rotatePackedQuad', 'isFormationPacked', 'leadPackedQuad', 'holdForWave', 'squadMateHeal',
        'healSquad', 'fireSquadCombat', 'recoverUnpackedQuad', 'stepFormationIntoDest'].forEach((name) => {
        assert(typeof Role.prototype[name] === 'function', 'squad method kept: ' + name);
    });

    const patrolFile = path.join(ROOT, 'default', 'operations', 'operation.borderPatrol.js');
    if (fs.existsSync(patrolFile)) {
        const src = fs.readFileSync(patrolFile, 'utf8');
        const s = src.indexOf('Creep.prototype.borderPatrol = function');
        const e = src.indexOf('function idleAtHome');
        const body = src.slice(s, e);
        // The say() text rotates on Game.time % sentence.length. That is cosmetic
        // and gates nothing, so it is not a tick skip. Any other Game.time % N would be.
        const gated = body.replace(/Game\.time\s*%\s*sentence\.length/g, '');
        assert(gated.indexOf('Game.time %') < 0, 'borderPatrol has no tick skipping');
        assert(body.indexOf('handleMilitaryCreep(false, true, false)') >= 0, 'borderPatrol still runs combat handling');
        assert(body.indexOf('holdPatrolEdge(this)') >= 0, 'borderPatrol still holds the patrol edge');
        const hot = body.split('destStillHot(dest)').length - 1;
        assert(hot <= 2, 'borderPatrol evaluates destStillHot at most twice');
    }

    const harassFile = path.join(ROOT, 'default', 'operations', 'operation.harass.js');
    if (fs.existsSync(harassFile)) {
        const src = fs.readFileSync(harassFile, 'utf8');
        assert(src.indexOf('Game.time %') < 0, 'harass has no tick skipping');
        assert(src.indexOf('highCommand.generateThreat(this)') >= 0, 'harass still generates threat every tick');
        assert(src.indexOf('noteHarassDrivenOut(owner, this.room.name)') >= 0, 'harass reuses the owner lookup');
    }
})();

console.log('military-efficiency-harness: ' + passed + ' passed, ' + failed + ' failed');
if (failed) process.exit(1);
