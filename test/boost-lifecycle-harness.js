'use strict';

/*
 * REQUIRED DELIVERABLE (bf-boost-claim-lifecycle-1): fill this harness.
 *
 * This stub is assert-free on purpose so pre-coder stages can list it.
 * The gate and verify fail an unfilled harness. Do not leave it like this.
 *
 * Add real assert(...) cases, with fixtures (no live Screeps required), for:
 *   1. fully boosted
 *   2. given up: timeout
 *   3. given up: missing compound
 *   4. given up: lab lost
 *   5. creep dead
 *   6. creep recycled
 *   7. leak-sweep: a leftover neededBoosts and/or boosts.labs / lab.neededBoost
 *      after a missed close is cleared by the owner sweep on its cadence
 *
 * After close() or a successful sweep, ALL of these must be gone together:
 *   creep.memory.neededBoosts, creep.memory.boosts (labs + requestedBoosts),
 *   lab memory neededBoost / preReservedFor / requestors for that creep.
 * close() is the only terminal writer. Sweep may call close(); nothing else
 * may delete those fields in the test's production path.
 */
