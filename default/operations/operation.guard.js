/*
 * Copyright for Bob "Shibdib" Sardinia - See license file for more information,(c) 2023.
 */

Creep.prototype.guardRoom = function () {
    let destination = this.memory.destination;

    // Destination can be cleared by path failures or reassignment races.
    // RoomPosition throws if roomName is undefined (roomNameToXY → substr).
    if (!destination) {
        this.attackInRange();
        this.healInRange();
        if (this.handleMilitaryCreep(false, roomHasFightRamparts(this.room), false)) return;

        // Become idle for highCommand reassignment; fall back toward colony
        // (same pattern as borderPatrol when destination is lost)
        this.memory.targetRoom = undefined;
        this.memory.target = undefined;
        this.memory.awaitingOrders = true;
        destination = this.memory.colony;
        if (destination) {
            this.memory.destination = destination;
            if (this.room.name !== destination) {
                return this.shibMove(new RoomPosition(25, 25, destination), {range: 24});
            }
        }
        if (roomHasHostiles(this.room)) return;
        if (this.findDefensivePosition()) return;
        return;
    }

    let sentence = ['Security', 'Guard', 'For', destination];
    let word = Game.time % sentence.length;
    this.say(sentence[word], true);

    this.attackInRange();
    this.healInRange();

    if (this.handleMilitaryCreep(false, roomHasFightRamparts(this.room), false)) return;

    if (this.room.name !== destination) {
        return this.shibMove(new RoomPosition(25, 25, destination), {range: 24});
    }
    this.operationManager();
    if (roomHasHostiles(this.room)) return;
    if (this.findDefensivePosition()) return;
};

function roomHasFightRamparts(room) {
    return !!(room && room.ramparts && room.ramparts.length);
}

function roomHasHostiles(room) {
    return !!(room && room.hostileCreeps && room.hostileCreeps.length);
}
