/*
 * Copyright for Bob "Shibdib" Sardinia - See license file for more information,(c) 2023.
 *
 * Deposit teams. No Game or Memory access.
 *
 * One auxiliary team stays on a deposit while its cooldown is under the
 * sector average plus a bucket slack. A full bucket (10000) may farm about
 * 10 ticks above that average; an empty bucket only farms deposits well
 * under it. A deposit near the end of its 50k life is held to a lower line
 * so a team is not walked out for a few ticks of harvest.
 *
 * Empire stock stops the resource at about 30k per owned room. The team
 * cap follows the bucket (1–4) so a hot tick does not grow a highway fleet.
 */

'use strict';

const STOCK_PER_ROOM = 30000;
const BUCKET_FULL = 10000;
const DECAY_TIME = 50000;
const MAX_RANGE = 8;

function sectorKey(roomName) {
    const match = /^([WE])(\d+)([NS])(\d+)$/.exec(roomName || '');
    if (!match) return String(roomName || '');
    const xBand = Math.floor(Number(match[2]) / 10);
    const yBand = Math.floor(Number(match[4]) / 10);
    return match[1] + xBand + match[3] + yBand;
}

/**
 * Cooldown ticks added to the sector average.
 * -10 at an empty bucket, 0 at 5000, +10 at 10000.
 */
function bucketSlack(bucket) {
    const b = Math.max(0, Math.min(BUCKET_FULL, bucket || 0));
    return (b - BUCKET_FULL / 2) / (BUCKET_FULL / 20);
}

function cooldownLine(sectorAvg, bucket, ticksToDecay) {
    let line = (sectorAvg || 0) + bucketSlack(bucket);
    if (ticksToDecay != null && ticksToDecay >= 0) {
        line -= Math.max(0, DECAY_TIME - ticksToDecay) / 1000;
    }
    return line;
}

function stockLimit(roomCount) {
    const rooms = roomCount > 0 ? roomCount : 1;
    return rooms * STOCK_PER_ROOM;
}

function overstocked(stock, roomCount) {
    return (stock || 0) >= stockLimit(roomCount);
}

/**
 * A fresh deposit (cooldown 0) still gets a team. Anything else has to sit
 * under the sector line, and the resource has to be under the stock cap.
 */
function keepsTeam(row) {
    if (!row) return false;
    if (overstocked(row.stock, row.roomCount)) return false;
    const cooldown = row.cooldown || 0;
    if (cooldown <= 0) return true;
    return cooldown < cooldownLine(row.sectorAvg, row.bucket, row.ticksToDecay);
}

/** Concurrent deposit teams. Bucket under 2000 keeps a single team. */
function teamSlots(bucket) {
    const b = bucket || 0;
    if (b < 2000) return 1;
    if (b < 5000) return 2;
    if (b < 8000) return 3;
    return 4;
}

function sectorAverages(deposits) {
    const sums = Object.create(null);
    const counts = Object.create(null);
    for (let i = 0; i < deposits.length; i++) {
        const row = deposits[i];
        if (!row || !row.room) continue;
        const key = sectorKey(row.room);
        sums[key] = (sums[key] || 0) + (row.cooldown || 0);
        counts[key] = (counts[key] || 0) + 1;
    }
    const avg = Object.create(null);
    for (const key in counts) avg[key] = sums[key] / counts[key];
    return avg;
}

/**
 * deposits: {room, resource, cooldown, ticksToDecay, dist, blocked}
 * existing: room names that already have a commodity team
 * ctx: {bucket, roomCount, stocks, maxRange, freezeAdds}
 * blocked rooms still count toward the sector average (a walled or
 * power-bank highway is part of the sector) but do not get a team.
 * freezeAdds drops teams that failed the line and does not start new ones.
 */
function planTeams(deposits, existing, ctx) {
    const list = deposits || [];
    const have = existing || [];
    const options = ctx || {};
    const maxRange = options.maxRange != null ? options.maxRange : MAX_RANGE;
    const avg = sectorAverages(list);
    const stocks = options.stocks || {};
    const roomCount = options.roomCount || 1;
    const bucket = options.bucket || 0;
    const qualified = [];
    for (let i = 0; i < list.length; i++) {
        const row = list[i];
        if (!row || !row.room || row.blocked) continue;
        if (!(row.dist <= maxRange)) continue;
        const sectorAvg = avg[sectorKey(row.room)] || 0;
        if (!keepsTeam({
            cooldown: row.cooldown || 0,
            sectorAvg,
            bucket,
            ticksToDecay: row.ticksToDecay,
            stock: stocks[row.resource] || 0,
            roomCount,
        })) continue;
        qualified.push(row);
    }
    qualified.sort((a, b) => (a.cooldown - b.cooldown) || (a.dist - b.dist) || (a.room < b.room ? -1 : a.room > b.room ? 1 : 0));

    const haveSet = Object.create(null);
    for (let i = 0; i < have.length; i++) haveSet[have[i]] = 1;
    const qualifiedSet = Object.create(null);
    for (let i = 0; i < qualified.length; i++) qualifiedSet[qualified[i].room] = 1;

    if (options.freezeAdds) {
        const keep = [];
        const drop = [];
        for (let i = 0; i < have.length; i++) {
            if (qualifiedSet[have[i]]) keep.push(have[i]);
            else drop.push(have[i]);
        }
        return {keep, add: [], drop, sectorAvg: avg};
    }

    const slots = teamSlots(bucket);
    const keep = [];
    const add = [];
    for (let i = 0; i < qualified.length; i++) {
        const room = qualified[i].room;
        if (!haveSet[room]) continue;
        if (keep.length >= slots) break;
        keep.push(room);
    }
    for (let i = 0; i < qualified.length; i++) {
        const room = qualified[i].room;
        if (haveSet[room]) continue;
        if (keep.length + add.length >= slots) break;
        add.push(room);
    }
    const chosen = Object.create(null);
    for (let i = 0; i < keep.length; i++) chosen[keep[i]] = 1;
    for (let i = 0; i < add.length; i++) chosen[add[i]] = 1;
    const drop = [];
    for (let i = 0; i < have.length; i++) {
        if (!chosen[have[i]]) drop.push(have[i]);
    }
    return {keep, add, drop, sectorAvg: avg};
}

module.exports = {
    STOCK_PER_ROOM,
    DECAY_TIME,
    MAX_RANGE,
    sectorKey,
    bucketSlack,
    cooldownLine,
    stockLimit,
    overstocked,
    keepsTeam,
    teamSlots,
    sectorAverages,
    planTeams,
};
