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
// Linear room distance at which a commodity deposit gets a second miner.
const COMMODITY_LONG_WALK_DIST = 5;
const COMMODITY_MINERS_NEAR = 1;
const COMMODITY_MINERS_FAR = 2;
// Stock of a resource type at which an unworked type may open a new team.
const NEW_TYPE_MIN_STOCK = 1000;
const LOSS_WINDOW = 1500;
// Two deaths above the previous window pauses the team. It stays paused
// until that count falls back to zero and, when a net is known, the net
// is at or above the restore line. Source keepers and commodity rooms are
// not exempt: this function has no sticky exit-neighbor escape.
const COMMODITY_LOSS_LINE = 2;
const COMMODITY_RESTORE = 2;

function lossBag() {
    if (typeof global === 'undefined') return Object.create(null);
    if (!global._commodityLoss) global._commodityLoss = Object.create(null);
    return global._commodityLoss;
}

function rollLoss(rec, now) {
    if (!rec || !(now - rec.mark >= LOSS_WINDOW)) return;
    rec.prev = rec.n;
    rec.n = 0;
    rec.mark = now;
}

function noteCommodityLoss(room, now) {
    if (!room) return;
    const t = now || (typeof Game !== 'undefined' && Game.time) || 0;
    const bag = lossBag();
    let rec = bag[room];
    if (!rec) rec = bag[room] = {n: 0, prev: 0, mark: t};
    rollLoss(rec, t);
    rec.n++;
}

function commodityLossView(room, now) {
    const t = now || (typeof Game !== 'undefined' && Game.time) || 0;
    const rec = lossBag()[room];
    if (!rec) return {losses: 0, prevLosses: 0};
    rollLoss(rec, t);
    return {losses: rec.n, prevLosses: rec.prev};
}

/**
 * Pause a commodity team on a rising loss count or a negative net return.
 * A paused team stays paused until losses are back at zero and a measured
 * net, when there is one, is at or above the restore line.
 */
function commodityPause(wasPaused, row) {
    const o = row || {};
    const losses = o.losses || 0;
    const prev = o.prevLosses == null ? losses : o.prevLosses;
    const line = o.lossLine != null ? o.lossLine : COMMODITY_LOSS_LINE;
    const rising = losses >= line && losses > prev;
    const restore = o.restore != null ? o.restore : COMMODITY_RESTORE;
    const net = +o.net || 0;
    if (wasPaused) {
        if (rising) return true;
        if (o.measured && net < restore) return true;
        if (losses > 0) return true;
        return false;
    }
    if (rising) return true;
    if (o.measured && net < 0) return true;
    return false;
}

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

/** Miners for one commodity deposit: 2 only on a long walk, else 1. */
function commodityMinerCount(linear) {
    return linear >= COMMODITY_LONG_WALK_DIST ? COMMODITY_MINERS_FAR : COMMODITY_MINERS_NEAR;
}

/** True when the deposit has live miners and every one is recycling. */
function minersAllRecycling(row) {
    const live = (row && row.minersLive) || 0;
    return live > 0 && ((row.minersRecycling || 0) >= live);
}

/**
 * A fresh deposit (cooldown 0) still gets a team. Anything else has to sit
 * under the sector line, and the resource has to be under the stock cap.
 */
function keepsTeam(row) {
    if (!row) return false;
    if (row.ticksToDecay != null && row.ticksToDecay <= 0) return false;
    if (minersAllRecycling(row)) return false;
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
 * ctx: {bucket, roomCount, stocks, maxRange, freezeAdds, allowNewTypes, season}
 * allowNewTypes (alias: season) lets a resource with no stock open its
 * first team, bypassing only the new-type stock check. Only the season
 * deposit run sets it; every other check (range, cooldown, overstock,
 * freeze, team slots) still applies.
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
    const allowNewTypes = !!(options.allowNewTypes || options.season);
    const haveRooms = Object.create(null);
    for (let i = 0; i < have.length; i++) haveRooms[have[i]] = 1;
    // Only types already worked by a team, or with real stock, may open a team.
    const workedTypes = Object.create(null);
    for (let i = 0; i < list.length; i++) {
        const row = list[i];
        if (row && row.resource && haveRooms[row.room]) workedTypes[row.resource] = 1;
    }
    const qualified = [];
    for (let i = 0; i < list.length; i++) {
        const row = list[i];
        if (!row || !row.room || row.blocked) continue;
        if (!(row.dist <= maxRange)) continue;
        if (!haveRooms[row.room] && !workedTypes[row.resource] && !allowNewTypes
            && (stocks[row.resource] || 0) < NEW_TYPE_MIN_STOCK) continue;
        const sectorAvg = avg[sectorKey(row.room)] || 0;
        if (!keepsTeam({
            cooldown: row.cooldown || 0,
            sectorAvg,
            bucket,
            ticksToDecay: row.ticksToDecay,
            minersLive: row.minersLive || 0,
            minersRecycling: row.minersRecycling || 0,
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
    LOSS_WINDOW,
    COMMODITY_LOSS_LINE,
    COMMODITY_RESTORE,
    COMMODITY_LONG_WALK_DIST,
    NEW_TYPE_MIN_STOCK,
    commodityMinerCount,
    minersAllRecycling,
    noteCommodityLoss,
    commodityLossView,
    commodityPause,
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
