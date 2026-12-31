'use strict';
/*
 * Regression: a zero-progress foreign (non-barrier) site on a planned perimeter
 * hole must be removed so the rampart site can go in on a later tick.
 * Rampart/wall sites, in-progress sites and tiles rejected by
 * shouldBuildPerimeterTile must be left alone, and clears are bounded per tile.
 *
 * Run: node test/planRamparts.foreignSite.test.js
 */
const assert = require('assert');
const path = require('path');
const Module = require('module');

const target = require.resolve(path.join(__dirname, '..', 'default', 'modules', 'roomPlanner', 'planRamparts.js'));

let shouldBuild = () => true;

const barrier = (t) => t === 'rampart' || t === 'constructedWall' || t === 'wall';

const stubs = {
    planDoc: {
        ensurePlan: () => null, getPlan: () => null, packTiles: () => [], pushFailure: () => {
        }, FailureCodes: {}
    },
    planSiteBudget: {},
    planFlag: {isPlannerShadow: () => false},
    planLayout: {computeLayoutPending: () => false},
    planState: {
        quadTraps: {}, plannerShouldStop: () => false, canAffordMinCut: () => true,
        cpuBudgetExhausted: () => false, CPU_RESERVE_MINCUT: 0,
    },
    planGeomRamparts: {
        PERIMETER_PLAN_REV: 1,
        rampartCpuHigh: () => false,
        hasPerimeterSpots: () => true,
        getPerimeterSpots: () => [{x: 10, y: 10}],
        bunkerLevelAllowsPerimeter: () => true,
        getBuiltBarrierKeySet: () => new Set(),
        // Mirrors the rules of the real helper for removable foreign sites.
        isPerimeterHolePlaceable: (room, pos) => shouldBuild(pos, room) === true
            && pos.sites.every((s) => !barrier(s.structureType) && !s.progress),
        shouldBuildPerimeterTile: (pos, room) => shouldBuild(pos, room),
        choosePerimeterBarrierType: () => 'rampart',
        getRampartWalkCorridors: () => new Set(),
    },
    planTemplates: {protectedStructureTypes: [], stampForRoom: () => ({})},
    planGeomExtensions: {getExtensionDeficit: () => 0},
    planRoads: {mayRemoveBuilt: () => true},
    planUtils: {
        canPlaceConstructionSite: () => true,
        tryCreateConstructionSite: () => 0,
        canPlaceConstructedWall: () => true,
        isValidRampartPosition: () => true,
        bridgePerimeterGaps: (r, s) => s,
        isPerimeterBarrierTile: () => false,
        invalidateRoomConstructionSiteCache: () => {
        },
        roomConstructionSiteBudget: () => 5,
        listVisibleOwnedRooms: () => [],
        isPlannedConstructionSite: () => false,
        alreadyFreedSiteSlots: () => false,
        markFreedSiteSlots: () => {
        },
    },
};

// ---- Screeps globals -------------------------------------------------------
const registry = new Map();

class FakeRoomPosition {
    constructor(x, y, roomName) {
        const key = roomName + ':' + x + ',' + y;
        if (!registry.has(key)) {
            registry.set(key, {
                x, y, roomName, sites: [], snap: [],
                lookFor() {
                    return this.snap;
                },
                newTick() {
                    this.snap = this.sites.slice();
                },
            });
        }
        return registry.get(key);
    }
}

Object.assign(global, {
    STRUCTURE_RAMPART: 'rampart',
    STRUCTURE_WALL: 'constructedWall',
    STRUCTURE_LINK: 'link',
    STRUCTURE_ROAD: 'road',
    OK: 0,
    ERR_FULL: -8,
    ERR_NOT_OWNER: -1,
    LOOK_CONSTRUCTION_SITES: 'constructionSite',
    TERRAIN_MASK_WALL: 1,
    RoomPosition: FakeRoomPosition,
    ROOM_RAMPART_SPOTS: {},
    log: {
        a() {
        }, w() {
        }, e() {
        }
    },
    Game: {time: 1000, constructionSites: {}, cpu: {bucket: 10000}, map: {getRoomTerrain: () => ({get: () => 0})}},
});

// ---- Load module with stubbed bare requires --------------------------------
const origLoad = Module._load;
Module._load = function (request, parent) {
    if (parent && parent.filename === target && Object.prototype.hasOwnProperty.call(stubs, request)) {
        return stubs[request];
    }
    return origLoad.apply(this, arguments);
};

let removeCalls = 0;
let siteSeq = 0;

function makeSite(pos, structureType, progress) {
    const site = {
        id: 'site' + (siteSeq++), structureType, progress: progress || 0, pos,
        remove() {
            removeCalls++;
            pos.sites = pos.sites.filter((s) => s !== site);
            return 0;
        },
    };
    pos.sites.push(site);
    return site;
}

function makeRoom() {
    return {
        name: 'W1N1', memory: {perimeterPlanRev: 1}, controller: {level: 8}, level: 8,
        energyState: 1, creeps: [], constructionSites: [], hub: {x: 25, y: 25},
    };
}

function resetPos() {
    registry.clear();
    return new FakeRoomPosition(10, 10, 'W1N1');
}

try {
    delete require.cache[target];
    const mod = require(target);

    function run(room, placed) {
        return mod.ensurePerimeterSites(room, {
            maxPlace: 3,
            placeSite: (pos, type) => {
                placed.push([pos.x, pos.y, type]);
                return 0;
            },
        });
    }

    // 1. Zero-progress link site is removed; rampart goes in on a later tick.
    {
        shouldBuild = () => true;
        removeCalls = 0;
        const pos = resetPos();
        makeSite(pos, 'link', 0);
        pos.newTick();
        const room = makeRoom();
        const placed = [];
        run(room, placed);
        assert.strictEqual(removeCalls, 1, 'idle link site should be removed');
        assert.strictEqual(placed.length, 0, 'tile stays occupied until end of tick');
        pos.newTick();
        run(room, placed);
        assert.deepStrictEqual(placed, [[10, 10, 'rampart']], 'rampart placed on a later tick');
    }

    // 2. Rampart sites and in-progress foreign sites are left alone.
    {
        shouldBuild = () => true;
        removeCalls = 0;
        let pos = resetPos();
        makeSite(pos, 'rampart', 0);
        pos.newTick();
        let room = makeRoom();
        room.constructionSites = pos.sites.slice();
        Game.constructionSites = {[pos.sites[0].id]: pos.sites[0]};
        run(room, []);
        assert.strictEqual(removeCalls, 0, 'rampart site must not be removed');
        Game.constructionSites = {};

        pos = resetPos();
        makeSite(pos, 'link', 7);
        pos.newTick();
        room = makeRoom();
        run(room, []);
        assert.strictEqual(removeCalls, 0, 'in-progress site must not be removed');
    }

    // 3. Tiles rejected by shouldBuildPerimeterTile keep their sites.
    {
        shouldBuild = () => 'denylist';
        removeCalls = 0;
        const pos = resetPos();
        makeSite(pos, 'link', 0);
        pos.newTick();
        run(makeRoom(), []);
        assert.strictEqual(removeCalls, 0, 'unbuildable tile must not lose its site');
    }

    // 4. Clears per tile are bounded within the window, then allowed again.
    {
        shouldBuild = () => true;
        removeCalls = 0;
        const pos = resetPos();
        const room = makeRoom();
        for (let n = 0; n < 5; n++) {
            makeSite(pos, 'link', 0);
            pos.newTick();
            run(room, []);
        }
        assert.strictEqual(removeCalls, 3, 'clears bounded per tile');
        Game.time += 2000;
        makeSite(pos, 'link', 0);
        pos.newTick();
        run(room, []);
        assert.strictEqual(removeCalls, 4, 'budget resets after the window');
    }

    console.log('planRamparts.foreignSite: ok');
} finally {
    Module._load = origLoad;
}
