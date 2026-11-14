/*

 * Copyright for Bob "Shibdib" Sardinia - See license file for more information,(c) 2023.

 *

 * Prototype wiring for shibMove, routes, and safety checks.

 */


const {routeSafetyCache} = require('pathState');

const {normalizePos, getShibMove, clearShibMove, clearShibSquadMove} = require('pathUtils');

Creep.prototype.clearShibMove = function () {
    clearShibMove(this);
};
PowerCreep.prototype.clearShibMove = function () {
    clearShibMove(this);
};

const {shibMove} = require('pathMove');

const {findRoute, nativeFindRoute, getRoute, routeDistance} = require('pathRoute');

const {getMatrix} = require('pathMatrix');


require('pathSquad');

require('pathKite');

PowerCreep.prototype.shibMove = function (destination, options = {}) {
    return shibMove(this, destination, options);
};

Creep.prototype.shibMove = function (destination, options = {}) {
    // Grouped squads move only through squadEngine. A second path here
    // used to overwrite that step.
    if (!options.forceSolo && (options.squad || (this.memory && this.memory.grouped && this.memory.role === 'longbowSquad'))) {
        return false;
    }
    clearShibSquadMove(this);
    if (this.memory.grouped) options.squad = true;
    destination = normalizePos(destination);
    if (!destination) return false;
    // While en route, ignore room-center hops (25,25) so a cross-room path isn't torn down
    // every tick. Real in-room target changes must flow through so the cached path clears.
    const cached = getShibMove(this)?.target;
    if (cached && cached.roomName === destination.roomName && cached.x != null &&
        this.room.name !== destination.roomName &&
        destination.x === 25 && destination.y === 25) {
        destination = new RoomPosition(cached.x, cached.y, cached.roomName);
    }
    return shibMove(this, destination, options);
};

RoomPosition.prototype.shibMove = function (destination, options = {}) {
    return shibMove(this, destination, options, true);
};

Room.prototype.shibRoute = function (destination, options = {}) {
    const route = getRoute(this.name, destination, options);
    if (route) return route;
    return findRoute(this.name, destination, options);
};

Room.prototype.routeDistance = function (destination, options = {}) {
    const dest = destination && destination.name ? destination.name : destination;
    return routeDistance(this.name, dest, options);
};

Creep.prototype.showMatrix = function (destination, tunnel) {
    const options = {tunnel, showMatrix: true};
    return shibMove(this, destination, options);
};

Room.prototype.routeSafe = function (destination = this.name, maxThreat = 2, maxHeat = 1000, range = 20) {
    const dest = destination && destination.name ? destination.name : destination;
    if (!dest) return false;
    // A real route is at least the linear distance. Far rooms used to pay
    // Game.map.findRoute inside the misc spawn scan and still come back unsafe.
    if (Game.map.getRoomLinearDistance(this.name, dest) > range) return false;

    const cacheKey = `${this.name}.${dest}.${maxThreat}.${maxHeat}.${range}`;
    if (routeSafetyCache[cacheKey]?.expire > Game.time) return routeSafetyCache[cacheKey].status;

    // Sister colonies: native BFS + INTEL on the path. Intel-weighted findRoute
    // was 25 CPU per dest inside misc spawn (mq54).
    const ownedSet = typeof MY_ROOM_SET !== 'undefined' ? MY_ROOM_SET : null;
    const bothOwned = ownedSet && ownedSet.has && ownedSet.has(this.name) && ownedSet.has(dest);
    const route = bothOwned ? nativeFindRoute(this.name, dest) : findRoute(this.name, dest);
    let safe = true;
    if (route?.length > range) safe = false;
    else if (route?.length) {
        for (const r of route) {
            const intel = INTEL[r];
            if (intel && (intel.threatLevel >= maxThreat || intel.roomHeat >= maxHeat || intel.hostilePower > intel.friendlyPower)) {
                safe = false;
                break;
            }
        }
    }

    routeSafetyCache[cacheKey] = {status: safe, expire: Game.time + 50};
    return safe;
};