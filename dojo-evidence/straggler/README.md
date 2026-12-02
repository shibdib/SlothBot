# Straggler regression on the SB-24 dojo branch (bisect + root cause)

Scenario `straggler` (dojo `scripts/unit-suite` unit, `lib/unitScenarios.js`): pre-boosted, pre-spawned 2x2 already sealed. Three bodies (lsqA0-2) start in W0N2 at 24-25,46-47; the fourth (lsqA3) starts one room behind in W0N1 near 25,4-5 and has to walk north through the W0N1 north exit (y=0) into W0N2 (y=49) to reunite. Squad destination W0N3. Pass = all 4 alive, all 4 in the same room, straggler caught up, no bot asserts.

## Result
- bot\SlothBot (dev line, 3f8614d7): 11/11 PASS, default+1-10.
- a714c0b0 (fixes branch head): 6/11 PASS; FAIL default,6,8,9,10 (squad-still x86 + oscillate asserts; lsqA3 sits on the W0N1 north exit edge at 25,1-2 and never crosses).
- Bisected on default,6,8,9,10 (all five fail together or pass together at every tested commit).

## First bad commit
**750fe1d5** `Combat-exit latch only on the edge facing the combat room; narrow-door harness for the W0N2 north exit (dojo SB-24 crossing oscillation)` (touches default/modules/squadEngine.js + test/narrow-door-harness.js). Full diff: `bad-commit-750fe1d5.diff`. Last good: **ad172143** (idx 5), first bad idx 6.

Bisect probes (first-parent commits of 164c3850..a714c0b0, oldest first; idx 0 = first commit after base; base 164c3850 passed 5/5):

| idx | sha | subject |
|---|---|---|
| 0 | dc9aa4f7 | Lab stand: skip own obstacle construction sites (dojo SB-24 quad boost stall) |
| 1 | 10e47f20 | Squad body next to its spawn asks boxed-in neighbours to step off (dojo SB-24 hemmed 4th body) |
| 2 | 1cdba684 | Unjam: a committed wave blocked by an economy creep asks it to step off anywhere in the room |
| 3 | eddcd8d9 | Boost wait: a body yields its lab stand to a loaded labTech that cannot reach the lab (dojo SB-24 dirty-lab de... |
| 4 | 5c7b51da | Squad follower in its leader's room leaves the move to the engine (dojo SB-24 multi-move bounce at W0N2 arriva... |
| 5 | ad172143 | Squad follower one room from its leader leaves the crossing to the engine (dojo SB-24 W0N2 north-exit multi-mo... |
| 6 | 750fe1d5 | Combat-exit latch only on the edge facing the combat room; narrow-door harness for the W0N2 north exit (dojo S... |
| 7 | dd138286 | Squad unjam never shoves the labTech (dojo SB-24 seed 5: move boost never landed, body recycled) |
| 8 | ab962286 | Narrow door: lane choice ignores shove-able own creeps; square slides sideways onto the door columns before th... |
| 9 | 348a918e | Exit cross asks own non-squad creeps on the next tiles to step aside (dojo SB-24: lane through own scouts) |
| 10 | 78f73e61 | Merge remote-tracking branch 'origin/lc/dojo-quad-boost-labs' into lc/dojo-quad-boost-fixes |
| 11 | 7cd050dd | Squad shove only steps an own creep onto a tile it can enter (dojo SB-24 seed 1: waller shoved into a wall, sq... |
| 12 | 4d4d401b | Tired-exit hold only gates the roll itself, not an inland approach under a latched cross (dojo SB-24 seed 4: s... |
| 13 | 130053f9 | Combat-exit latch lets a whole-square roll into the combat room through (dojo SB-24 seeds 5-10: quad stuck sta... |
| 14 | 6d33862b | Square travel treats shove-able own creeps as passable (dojo SB-24 seed 10: haulers in the 2-wide north corrid... |
| 15 | 658de143 | Issuing a squad step uses the own-pass cost so a creep asked to step aside does not veto it (keeps the square ... |
| 16 | be0b61dc | Merge remote-tracking branch 'origin/lc/dojo-quad-boost-labs-2' into lc/dojo-quad-boost-fixes |
| 17 | 7a3cb67e | Square holds one tick when a landing tile still holds an own creep it just shoved (dojo SB-24 seed 6: partial ... |
| 18 | 09b21f4b | Square travel takes the route's first step when the route is complete; greedy only when the search cannot fini... |
| 19 | 360d033d | Exit align search treats shove-able own creeps as passable (dojo SB-24 seed 2: scouts beside the door sent the... |
| 20 | 5fd6d06c | Merge pull request #228 from shibdib/cursor/dojo-quad-boost-labs-3-b5ac |
| 21 | 56ccb0a9 | Formed-square clear step must make progress; a zero-progress sidestep is a hold (dojo SB-24 seeds 1/4/6/8: 4-t... |
| 22 | 91cdb258 | Exit cross shoves own creeps off the landing tiles beyond the border while the square is on its last rows (doj... |
| 23 | 4eef77b0 | Form origin is retaken when a body joins the wave (dojo SB-24 seeds 2/10: stale pin sent the late body to a qu... |
| 24 | 591e4ad2 | Merge pull request #239 from shibdib/cursor/dojo-quad-boost-labs-4-b5ac |
| 25 | e703c5ea | Boost: WORK plan rows carry the body part so dismantlers get XZH2O; claim read uses live body counts (dojo SB-... |
| 26 | 299572d5 | boostClaim: planHaul comment names the real order (largest shortfall within a rank); no behavior change |
| 27 | b92ca736 | labTech: a pickup that never started marks that supplier; re-pick the other warehouse (dojo SB-24 r14 s3/s8: t... |
| 28 | 51affc6c | pathTraffic: only an open boost claim pins a squad body; finished bodies yield (dojo SB-24 r15 move-stuck s1/s... |
| 29 | fb9f755d | boostClaim: haul oldest live boost claim first, not largest shortfall (#252) |
| 30 | 2b1d2208 | boostClaim: nearest mineral-ready lab tour; keep dismantler WORK pin (#259) |
| 31 | c0bd71f0 | Boost: finished bodies leave the lab wait ring, not only adjacent stands (#262) |
| 32 | 2d456c16 | Squad: one engine intent per body (dojo SB-24 r17 multi-move / move-stuck) (#264) |
| 33 | 3a3a0dcc | Boost: drop leftover boosts.labs once the body is done (dojo SB-24 r17 needed-boosts) (#265) |
| 34 | 7c508d25 | test: lab-ring-park-harness resolves flat module names under plain node (#262 harness never loaded boostClaim:... |
| 35 | 20bf8d72 | Squad: form-up assemble uses shove-able own-creep cost (dojo SB-24 r18 s10) (#267) |
| 36 | 659c3ee0 | Squad: engine does not file:move or cancelOrder a forming vacate (dojo SB-24 r18) (#268) |
| 37 | a714c0b0 | Squad: exit-align uses shove-able cost; blocked catchup reforms (dojo SB-24 r19) (#269) |

Probe results (straggler default,6,8,9,10): 164c3850 PASS5/5, 5c7b51da (idx 4) PASS, ad172143 (idx 5) PASS, **750fe1d5 (idx 6) FAIL5/5**, ab962286 (idx 8) FAIL, 09b21f4b (idx 18) FAIL, a714c0b0 FAIL (default,6,8,9,10) / PASS (1,2,3,4,5,7).
Run dirs on the dojo host (not in git): results\sb24\bs<sha8>\ .

## Trace (default layout, lsqA3, W0N1 x,y per tick; `_dbg.move` entries are pack/pack intents)
| bot | t1 | t2 | t3 | t4 | t5 | t6 | t7 | t8 | moves |
|---|---|---|---|---|---|---|---|---|---|
| ad172143 (good) | 25,4 | 25,3 | 25,2 | 25,1 | **W0N2 25,49** | | | | pack/cross x4 |
| dev bot\SlothBot (good) | 25,4 | 25,3 | 25,2 | 25,1 | **W0N2 25,49** | | | | pack/cross x4 |
| 750fe1d5 (bad) | 25,4 | 25,3 | 25,2 | 25,1 | 25,2 | 25,1 | 25,2 | 25,1 | pack/cross x77, pack/latch x74 |
| a714c0b0 (bad) | same as 750fe1d5 | | | | | | | | pack/cross 77, pack/latch 74 |

Bad-run intent log for lsqA3 (a714c0b0 default): t2-t4 `pack reason=cross dir=1` (north) at y=4,3,2; t5 `pack reason=latch dir=5` (south, inland) at 25,1; t6 `cross dir=1` at 25,2; t7 `latch dir=5` at 25,1; ... alternating every tick to the end of the run. The other three bodies sit on `hold reason=room` at 24,46 / 25,46 / 24,47 in W0N2 for all 199 ticks.
Bot asserts: `squad-still` x86 (lsqA0, t27-41, t82-90, ...), `oscillate` x1. Dojo fails: "all 4 bodies still alive", "all 4 in the same room (rooms=)", "straggler caught up / squad reunited".

## Root cause (high confidence: the exact intent that flips is the latch, trace above)
`squadEngine.guardCombatExit(intents, members, combatRoom, safeRoom, exitDir)`, branch `inSafe > 0`: any member in the safe room whose step equals `back.dir` (the direction toward the combat room) is rewritten to an inland step with `reason: 'latch'` when it is "at/going onto the exit".
- Before 750fe1d5 the test was `!edgeExitStep(m.x,m.y,dir) && !onEdge(m.x,m.y)` -> continue: a body at y=1 (not on an edge, not leaving from an edge) was NOT latched, so it stepped onto the exit tile y=0 and crossed.
- 750fe1d5 narrowed the edge test to the facing edge but ADDED `onFacingEdge(nx, ny, back.dir)` (the NEXT tile on the facing edge). That is exactly the approach step onto the exit tile, so a body at 25,1 stepping north is latched back to 25,2; next tick 'cross' brings it back to 25,1; forever. (It also blocks every ordinary approach onto the exit edge for any safe-room member.)
- The guard is room-geometry based, not squad-state based. It is meant for a 2x2 that is rolling together into a combat room (all four or none take the partial step). A lone straggler/catch-up body whose three mates are ALREADY in the destination room is not a partial square roll, but it hits the same latch. This is a case of a movement rule (latch/hold) keyed off room geometry rather than the squad state that actually decides whether a body may step onto the exit.
- Violates Bob's exit-crossing spec for this body: it should form one tile back from the exit, never stop on an exit tile, and step forward every tick; instead it ping-pongs on the tile before the exit.
Why only 5/11 fail on a714c0b0: seeds 1-5,7 place the straggler/threat such that the latch does not engage (not analysed); layout-dependent.

## Notes for the cloud agent (design, not a patch)
- No per-seed or special-case fix is wanted. The intended model: one general square-step decision (what tile each body should occupy this tick given the squad's state: forming, rolling together across an exit, catching up, holding) so that latch/hold/guard are expressed in that one model, not as post-hoc rewrites of intents (`guardCombatExit` rewrites already-computed intents).
- Regression guards that must keep passing: test/narrow-door-harness.js (added by 750fe1d5: W0N2 north exit crossing oscillation), squad-engine, siege-squad, squad-attack, catchup-route harnesses.
- Harness baseline on a714c0b0: 156 pass + 7 known fails (grafana-ledger, labs-dry-hold, plan-store, recycle-cheap, report-segment, shared-matrix, snap-store).

## Full movement-suite baseline (default + seeds 1, 5, 9; one run per seed)
Bots: **a714c0b0** = fixes branch head (bot dir SlothBot-sb24-a714c0b0); **dev** = bot\SlothBot on the dojo host (pipeline copy of SlothBot-b @ 3f8614d7, dev line). `+` pass, `-` fail. Run via scripts/run-quad-boost.ps1 -Scenario <unit> (cpu-scale lock), tags fs-<unit>-a714 / fs-<unit>-dev. run-protocol.ps1 was not used (it hardcodes bot\SlothBot and would write the stability ledger under the wrong SHA).

| unit | a714c0b0 | dev (bot\SlothBot) |
|---|---|---|
| straggler | 2/4 (def- s1+ s5+ s9-) | 4/4 (def+ s1+ s5+ s9+) |
| door-cross | 3/4 (def+ s1- s5+ s9+) | 4/4 (def+ s1+ s5+ s9+) |
| reform-after-exit | 4/4 (def+ s1+ s5+ s9+) | 4/4 (def+ s1+ s5+ s9+) |
| retreat-path | 4/4 (def+ s1+ s5+ s9+) | 4/4 (def+ s1+ s5+ s9+) |
| blocked-tile | 4/4 (def+ s1+ s5+ s9+) | 4/4 (def+ s1+ s5+ s9+) |
| choke-file | 4/4 (def+ s1+ s5+ s9+) | 4/4 (def+ s1+ s5+ s9+) |
| target-door-hold | 4/4 (def+ s1+ s5+ s9+) | 4/4 (def+ s1+ s5+ s9+) |
| open-field | 4/4 (def+ s1+ s5+ s9+) | 4/4 (def+ s1+ s5+ s9+) |
| tower-sideslip | 4/4 (def+ s1+ s5+ s9+) | 4/4 (def+ s1+ s5+ s9+) |
| in-room-pullback | 4/4 (def+ s1+ s5+ s9+) | 4/4 (def+ s1+ s5+ s9+) |
| rotate-in-place | 4/4 (def+ s1+ s5+ s9+) | 4/4 (def+ s1+ s5+ s9+) |
| quad-boost-formup | 4/4 (def+ s1+ s5+ s9+) | 0/4 (def- s1- s5- s9-) |

Notes:
- straggler: a714c0b0 fails default and s9 (and s6/s8/s10 in the earlier default+1-10 run); same root cause as above (guardCombatExit latch on the approach step).
- door-cross s1 on a714c0b0: `crossing quality: split=4>3 (lane-forced cap)`. The unit itself succeeded (re-formed inland at t12); this is a crossing-quality metric miss, dev passes it. Not bisected; may or may not share a cause with straggler.
- quad-boost-formup on dev: every seed fails `arrive` with baseStop=stall no-queue-after-220 (the dev bot never queues the quad in this scenario: no boost/form-up flow), so there is no usable dev baseline for that unit. On a714c0b0 it passes default+1,5,9 (and 1-30 earlier: r20/r20b).
- reform-after-exit, retreat-path, blocked-tile, choke-file, target-door-hold, open-field, tower-sideslip, in-room-pullback, rotate-in-place: 4/4 on both bots.
- civilian-boost (default only, not a movement unit): PASS on a714c0b0 (r21civ).
