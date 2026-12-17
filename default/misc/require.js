/*
 * Copyright for Bob "Shibdib" Sardinia - See license file for more information,(c) 2023.
 */

// Remember the tick this global was created on so heavy optional work
// (path network segment parse/build) can stay out of the post-upload settle window.
if (typeof Game !== 'undefined' && Game && global._bootTick === undefined) global._bootTick = Game.time;

require("globals")();
require("safeFind")();
require("globals.Helpers")();
// prototype.creep also loads its split modules (prototype.creep.movement,
// .work, .combat). Keep this line before prototype.creepCombat so the
// Creep.prototype installation order stays the same.
require("prototype.creep");
require("prototype.creepCombat");
require("prototype.powerCreep");
require("prototype.roomPosition");
require("prototype.roomObject");
require("prototype.room");
require('module.pathFinder');

// Safe role loader. A failed require is never cached, so one bad or legacy role id
// cannot idle every creep that uses it for the rest of this global. Names are
// normalized (trimmed, legacy aliases mapped) before the cache lookup. Failures are
// logged at most once per ROLE_RETRY_TICKS per role and retried after that window.
const ROLE_RETRY_TICKS = 25;
const roleCache = Object.create(null);
const roleFailures = Object.create(null);
// Roles currently mid-load. A role that requires itself through a cycle gets undefined instead of recursing.
const roleLoading = Object.create(null);

function normalizeRoleName(name) {
    if (typeof name !== 'string') return null;
    const trimmed = name.trim();
    if (!trimmed) return null;
    const aliases = global.ROLE_ALIASES;
    if (aliases && Object.prototype.hasOwnProperty.call(aliases, trimmed) && typeof aliases[trimmed] === 'string') {
        return aliases[trimmed];
    }
    return trimmed;
}

function safeLoadRole(name) {
    const role = normalizeRoleName(name);
    if (!role) return undefined;
    if (roleCache[role]) return roleCache[role];
    const now = typeof Game !== 'undefined' && Game ? Game.time : 0;
    const failure = roleFailures[role];
    if (failure && now - failure.tick < ROLE_RETRY_TICKS) return undefined;
    const candidates = role.indexOf('role.') === 0 ? [role] : ['role.' + role, role];
    if (roleLoading[role]) return undefined;
    roleLoading[role] = true;
    let lastError;
    try {
        for (let i = 0; i < candidates.length; i++) {
            try {
                const mod = require(candidates[i]);
                if (mod) {
                    roleCache[role] = mod;
                    delete roleFailures[role];
                    return mod;
                }
            } catch (e) {
                lastError = e;
            }
        }
    } finally {
        delete roleLoading[role];
    }
    // Do not cache the failure as a module: remember only when to retry.
    const firstReport = !failure;
    roleFailures[role] = {tick: now};
    if (firstReport || (failure && now - failure.tick >= ROLE_RETRY_TICKS * 10)) {
        const msg = `loadRole: could not load role '${role}'${lastError ? ': ' + (lastError.message || lastError) : ''}`;
        if (typeof log !== 'undefined' && log && log.e) log.e(msg);
        else console.log(msg);
    }
    return undefined;
}

if (typeof global.loadRole !== 'function') global.loadRole = safeLoadRole;
global.safeLoadRole = safeLoadRole;

// Optional module loader for telemetry. Returns null on failure and never caches the failure.
// Failures are logged at most once per OPTIONAL_RETRY_TICKS per module, then retried.
const OPTIONAL_RETRY_TICKS = 100;
const optionalFailures = Object.create(null);
// Optional modules mid-load. A module that re-enters its own load gets null instead of recursing,
// and the marker is always cleared so a throwing module is not later misreported as circular.
// Invariant: the finally in safeRequireOptional clears this marker on every exit path, including
// a throw from require() (for example a CPU timeout mid-load). A module name is never left poisoned.
const optionalLoading = Object.create(null);
// Last retry window in which a circular re-entry was logged, per module name (rate limit).
const optionalCircularWindow = Object.create(null);

function safeRequireOptional(name) {
    if (typeof name !== 'string' || !name) return null;
    const now = typeof Game !== 'undefined' && Game ? Game.time : 0;
    const failure = optionalFailures[name];
    if (failure && now - failure.tick < OPTIONAL_RETRY_TICKS) return null;
    if (optionalLoading[name]) {
        // Re-entry means a circular load. Log once per retry window, not every call.
        const win = Math.floor(now / OPTIONAL_RETRY_TICKS);
        if (optionalCircularWindow[name] !== win) {
            optionalCircularWindow[name] = win;
            const msg = `safeRequireOptional: circular load of '${name}' (re-entered while loading)`;
            if (typeof log !== 'undefined' && log && log.e) log.e(msg);
            else console.log(msg);
        }
        return null;
    }
    optionalLoading[name] = true;
    let lastError;
    try {
        const mod = require(name);
        if (mod) {
            delete optionalFailures[name];
            return mod;
        }
    } catch (e) {
        lastError = e;
    } finally {
        delete optionalLoading[name];
    }
    optionalFailures[name] = {tick: now};
    // Logged once per retry window (not only the first failure), with the stack,
    // so a persistent failure stays visible without flooding the console every tick.
    if (!failure || now - failure.tick >= OPTIONAL_RETRY_TICKS) {
        const msg = `safeRequireOptional: could not load '${name}'${lastError ? ': ' + (lastError.message || lastError) : ''}`;
        if (typeof log !== 'undefined' && log && log.e) log.e(msg);
        else console.log(msg);
        if (lastError && lastError.stack && typeof log !== 'undefined' && log && log.d) log.d(lastError.stack);
    }
    return null;
}

global.safeRequireOptional = safeRequireOptional;

// Tick at which a failed optional module may be loaded again (0 = no recorded failure).
global.safeRequireOptionalRetryAt = function (name) {
    const f = optionalFailures[name];
    return f ? f.tick + OPTIONAL_RETRY_TICKS : 0;
};

// Operations attach Creep/Observer prototypes used by military roles.
// Loaded from main.js loadLoopModules() so a global-reset parse tick does not
// also compile high-command + siege code. Boot tick does not run creeps.
//
// Verification note (bug-20261208-162227510): to confirm a CPU fix, compare the
// per-module means slothbot.cpu.byModule.* (Graphite) before and after the shipped
// commit over the same room set and tick window. If the mean does not drop by a
// clear margin, reopen the bug and target the top modules in byModule next.
// The grafana shrink change is output-neutral; judge its CPU effect with the same method.
//
// Module split rule (remoteMining): pure helpers with no module-level state live in
// remoteSizing and are re-exported by remoteMining, so existing callers do not change.
// Stateful caches (claim index, pool haul, combat caches) stay with remoteMining.
// A split-out module must not require remoteMining at load time (circular require).
