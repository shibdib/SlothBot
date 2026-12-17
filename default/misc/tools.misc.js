/*
 * Copyright for Bob "Shibdib" Sardinia - See license file for more information,(c) 2023.
 */

// Get Tick Length
const tickLengthArray = [];
module.exports.tickLength = function () {
    if (!Memory.tickInfo) {
        Memory.tickInfo = {};
        Memory.lastTick = undefined;
        Memory.tickLength = undefined;
    }
    const seconds = Date.now() / 1000;
    const lastTick = Memory.tickInfo.lastTick || seconds;
    Memory.tickInfo.lastTick = seconds;
    const tickLength = seconds - lastTick;
    if (tickLengthArray.length >= 50) tickLengthArray.shift();
    tickLengthArray.push(tickLength);
    let sum = 0;
    for (let i = 0; i < tickLengthArray.length; i++) sum += tickLengthArray[i];
    const avg = Math.round((sum / tickLengthArray.length) * 1000) / 1000;
    Memory.tickInfo.tickLength = avg;
    // globals.js copies this once per global reset. Keep the live copy current.
}

// Respawn leftover-Memory wipe. `memCleaned` lives on the heap, so this runs
// once per global. The old gate required room.memory.bunkerHub, which C5 no
// longer dual-writes (plan.anchors.hub is authoritative). A code push then
// looked like "no empire" and deleted Memory.creeps while creeps were alive.
let memCleaned;

function roomHasEstablishedHub(room) {
    const mem = room && room.memory;
    if (!mem) return false;
    if (mem.praiseRoom) return true;
    const bunker = mem.bunkerHub;
    if (bunker && typeof bunker.x === 'number' && typeof bunker.y === 'number') return true;
    const hub = mem.plan && mem.plan.anchors && mem.plan.anchors.hub;
    return !!(hub && typeof hub.x === 'number' && typeof hub.y === 'number');
}

function empireLooksLive() {
    for (const _n in Game.creeps) return true;
    for (const name in Game.rooms) {
        const room = Game.rooms[name];
        if (!room || !room.controller) continue;
        let mine = false;
        let level = 0;
        try {
            mine = !!room.controller.my;
            level = room.controller.level || 0;
        } catch (e) {
            continue;
        }
        if (!mine) continue;
        if (level >= 2 || roomHasEstablishedHub(room)) return true;
    }
    return false;
}

// Expiry + cap for the siege/longbow debug list. Writers still cap at 400;
// cleanMemory is what drops a stale list once tracing stops, and what
// trims a still-fresh list if it ever grew past the cap.
const QUAD_TRACE_TTL = 1500;
const QUAD_TRACE_CAP = 400;

function pruneQuadMoveTrace() {
    const trace = Memory._quadMoveTrace;
    if (trace === undefined) return;
    if (!Array.isArray(trace) || trace.length === 0) {
        delete Memory._quadMoveTrace;
        return;
    }
    const newest = trace[trace.length - 1];
    const newestT = newest && newest.t;
    if (typeof newestT !== 'number' || (Game.time - newestT) > QUAD_TRACE_TTL) {
        delete Memory._quadMoveTrace;
        return;
    }
    if (trace.length > QUAD_TRACE_CAP) {
        trace.splice(0, trace.length - QUAD_TRACE_CAP);
    }
}

module.exports.QUAD_TRACE_TTL = QUAD_TRACE_TTL;
module.exports.QUAD_TRACE_CAP = QUAD_TRACE_CAP;

module.exports.cleanMemory = function () {
    if (!memCleaned && !empireLooksLive()) {
        log.a('cleanMemory: wiping leftover Memory (no creeps and no established rooms)');
        for (let key in Memory) delete Memory[key];
        Memory.spawnIn = Game.time;
    }
    if (!Memory.spawnIn) Memory.spawnIn = Game.time - 5000;
    memCleaned = true;
    pruneQuadMoveTrace();
}


// Single source of truth for CPU shares of the account limit.
// Callers keep their own ratios in config and pass them in.
const DEFAULT_CPU_LIMIT = 20;

// The one place the "no limit available" fallback is applied.
function cpuLimitOrDefault(limit) {
    const n = +limit;
    return n > 0 && isFinite(n) ? n : DEFAULT_CPU_LIMIT;
}

// Single CPU budget base for all gates. Uses the account limit, not the
// bucket-inflated tickLimit, so headroom checks stay within the real budget.
function budgetLimit() {
    return cpuLimitOrDefault(Game.cpu && Game.cpu.limit);
}

function cpuShare(limit, ratio) {
    const total = cpuLimitOrDefault(limit);
    return Math.round(total * ratio * 10) / 10;
}

// Budget plus the limit it was cut from, so logs show both together.
function cpuBudgetLine(limit, ratio) {
    const total = cpuLimitOrDefault(limit);
    return {limit: total, ratio: ratio, budget: cpuShare(total, ratio)};
}

// Flat share of the account limit. militaryBudget reads CPU_TASK_LIMITS.military.
const MILITARY_CPU_SHARE = 0.15;

function militaryCpuLimit(totalLimit) {
    return cpuShare(totalLimit, MILITARY_CPU_SHARE);
}

module.exports.DEFAULT_CPU_LIMIT = DEFAULT_CPU_LIMIT;
module.exports.cpuLimitOrDefault = cpuLimitOrDefault;
module.exports.budgetLimit = budgetLimit;
module.exports.cpuShare = cpuShare;
module.exports.cpuBudgetLine = cpuBudgetLine;
module.exports.MILITARY_CPU_SHARE = MILITARY_CPU_SHARE;
module.exports.militaryCpuLimit = militaryCpuLimit;

// Set Task CPU Limits
module.exports.CPULimits = function () {
    let totalLimit = Game.cpu.limit;
    CPU_TASK_LIMITS['roomLimit'] = adjustedCPULimit(totalLimit * 0.9, Game.cpu.bucket, 2500);
    CPU_TASK_LIMITS['military'] = militaryCpuLimit(totalLimit);
    CPU_TASK_LIMITS['worldTasks'] = adjustedCPULimit(totalLimit * 0.08, Game.cpu.bucket, 2500);
}

// CPU Limit Tool
function adjustedCPULimit(limit, bucket, target = BUCKET_MAX * 0.8, maxCpuPerTick = Game.cpu.limit * 2) {
    var multiplier = 1;
    if (bucket < target) {
        multiplier = Math.sin(Math.PI * bucket / (2 * target));
    }
    if (bucket > target) {
        // Thanks @Deign for support with the sine function below
        multiplier = 2 + Math.sin((Math.PI * (bucket - BUCKET_MAX)) / (2 * (BUCKET_MAX - target)));
        // take care of our 10 CPU folks, to dip into their bucket reserves more...
        // help them burn through excess bucket above the target.
        if (limit === 10 && multiplier > 1.5)
            multiplier += 1;
    }

    return clamp(Math.round(limit * 0.2), Math.round(limit * multiplier), maxCpuPerTick);
}

// Status console with cache expiration and enhanced output formatting
let lastStatus = 0;
// Status table only. Does not clear Memory._campaign: a sticky campaign stays
// until the sector is clear, even after roomDenial ops abort.
function campaignStatusActive(camp) {
    if (!camp || !camp.user) return false;
    const rooms = [];
    if (camp.focus) rooms.push(camp.focus);
    const listed = camp.rooms;
    if (listed) {
        for (let i = 0; i < listed.length; i++) {
            const name = listed[i];
            if (name && rooms.indexOf(name) === -1) rooms.push(name);
        }
    }
    const targets = Memory.targetRooms;
    const aux = Memory.auxiliaryTargets;
    const denial = Memory._denial;
    const now = typeof Game !== 'undefined' && Game.time;
    for (let i = 0; i < rooms.length; i++) {
        const name = rooms[i];
        if (targets && targets[name]) return true;
        if (aux && aux[name]) return true;
        const row = denial && denial[name];
        if (row && row.u > now) return true;
    }
    return false;
}

module.exports.status = function () {
    const currentTime = _.round(new Date().getTime() / 1000, 2);
    const timeSinceLastStatus = currentTime - lastStatus;

    if (timeSinceLastStatus >= STATUS_COOLDOWN) {
        lastStatus = currentTime;

        const gclProgress = ((Game.gcl.progress / Game.gcl.progressTotal) * 100).toFixed(2);
        log.a(`GCL ${Game.gcl.level} <font color="#888888">(${gclProgress}%)</font> | bucket <font color="#00B7EB">${Game.cpu.bucket}</font> | creeps <font color="#4CAF50">${_.size(Game.creeps)}</font>`, ' ');
        const center = Memory.empireCenter;
        if (center && center.room) {
            log.a(`Empire center ${roomLink(center.room)}`, ' ');
        }

        let header = "Room".padEnd(14) + "RCL".padEnd(16) + "Energy".padEnd(10) + "Income".padEnd(10) + "CPU".padEnd(8) + "Creeps".padEnd(8) + "Mineral";
        log.a(header, ' ');

        // Helper to pad string based on its visible length (ignoring HTML tags)
        const padVisible = (str, targetLength) => {
            const visibleLength = str.replace(/<[^>]*>/g, '').length;
            if (visibleLength < targetLength) {
                return str + ' '.repeat(targetLength - visibleLength);
            }
            return str;
        };

        const creepByColony = Object.create(null);
        for (const creepName in Game.creeps) {
            const mem = Game.creeps[creepName].memory;
            const colony = mem && mem.colony;
            if (!colony) continue;
            creepByColony[colony] = (creepByColony[colony] || 0) + 1;
        }

        (global.MY_ROOMS || []).forEach(roomName => {
            const room = Game.rooms[roomName];
            if (!room || !room.controller) return;

            const roomCreeps = creepByColony[room.name] || 0;
            const cpuArr = global.ROOM_CPU_ARRAY || {};
            const avgCpu = cpuArr[room.name] ? (_.round(average(cpuArr[room.name]), 1) || '0.0') : '0.0';
            const lowPowerText = room.memory.noRemote ? '<font color="#FF4500">*</font>' : ' ';

            let progress = ((room.controller.progress / room.controller.progressTotal) * 100).toFixed(1) + "%";
            if (room.controller.level === 8) progress = "MAX";

            const rclStr = `${room.controller.level} <font color="#888888">(${progress})</font>`;
            const energyAmt = room.energy >= 1000 ? (room.energy / 1000).toFixed(1) + 'k' : room.energy;
            const energyStr = `<font color="#FFD700">${energyAmt}</font>`;

            const income = room.energyIncome || 0;
            const incColor = income > 0 ? '#4CAF50' : income < 0 ? '#FF4500' : '#888888';
            const incStr = `<font color="${incColor}">${income > 0 ? '+' + income : income}</font>`;

            const resource = room.mineral ? room.mineral.mineralType : 'N/A';
            const resourceActive = (room.mineral && !room.mineral.ticksToRegeneration) ? `<font color="#00B7EB">${resource}</font>` : `<font color="#555555">${resource}</font>`;

            let row = padVisible(`${roomLink(room.name)}${lowPowerText}`, 14);
            row += padVisible(rclStr, 16);
            row += padVisible(energyStr, 10);
            row += padVisible(incStr, 10);
            row += padVisible(`${avgCpu}`, 8);
            row += padVisible(`${roomCreeps}`, 8);
            row += resourceActive;

            log.a(row, ' ');
        });

        // -------------------------
        // OPERATIONS INFO
        // -------------------------
        const operations = {...Memory.targetRooms, ...Memory.auxiliaryTargets};
        const activeOps = Object.keys(operations).filter(k => operations[k]);

        if (activeOps.length > 0) {
            let scoutCount = 0;
            activeOps.forEach(key => {
                const op = operations[key];
                if (op.type === 'scout' || op.type === 'attack') {
                    scoutCount++;
                    return;
                }

                const typeColor = op.type.toLowerCase().includes('denial') ? '#FF4500' : '#00B7EB';
                let opStr = `<font color="${typeColor}">${op.type}</font> ${roomLink(key)}`;
                if (op.assignedRoom) opStr += ` from ${roomLink(op.assignedRoom)}`;

                if (op.enemyDead || op.friendlyDead) {
                    opStr += ` <font color="#FF4500">${op.enemyDead || 0}</font>/<font color="#4CAF50">${op.friendlyDead || 0}</font> dead`;
                } else if (op.type === 'pending' && op.dDay) {
                    opStr += ` T-${op.dDay - Game.time}`;
                }
                log.a(opStr, ' ');
            });

            if (scoutCount > 0) {
                log.a(`<font color="#888888">... plus ${scoutCount} active scouting missions.</font>`, ' ');
            }
        }

        // -------------------------
        // DIPLOMACY & HARASSMENT
        // -------------------------
        const activeHarassers = _.filter(Game.creeps, c => c.memory && c.memory.operation === 'harass');
        const enemies = global.ENEMIES || [];
        const warTargets = global.WAR_TARGETS || [];
        if (activeHarassers.length > 0 || (enemies.length > 0)) {
            if (warTargets.length > 0) {
                log.a(`War: <font color="#FF4500">${warTargets.map(t => t.user).join(", ")}</font>`, ' ');
            } else if (enemies.length > 0) {
                log.a(`Hostile: <font color="#FF4500">${enemies.join(", ")}</font>`, ' ');
            }
            const camp = Memory._campaign;
            if (camp && camp.user && campaignStatusActive(camp)) {
                log.a(`Campaign: ${camp.user} ${camp.sector || ''} ${camp.phase || ''} focus ${camp.focus || '-'}`, ' ');
            }
            if (activeHarassers.length > 0) {
                const targetRooms = _.uniq(activeHarassers.map(c => c.memory.targetRoom || c.memory.destination).filter(Boolean)).join(", ");
                log.a(`Harass: ${activeHarassers.length} → ${targetRooms || 'threat remotes'}`, ' ');
            }
        }

        getUptime();
    }
};

