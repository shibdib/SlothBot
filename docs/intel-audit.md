# Intel audit

Three consumers have to be able to answer a question from what intel already recorded:

1. **Attack planning.** Which rooms are cheap to crack and worth taking. A later change will prefer quick kills. This pass only makes the numbers available.
2. **Awareness.** Who is near us, whether they are armed, and whether the picture is still fresh.
3. **Expansion.** Which unowned rooms are worth a claim, and which remotes are worth a miner.

Target selection (`scoreTarget` in `hcUtils.js`) is unchanged. It can read `easeC` and `easeV` later.

## Sources

Room intel is `global.INTEL[room]`, saved into segments 0–3 about every 500 ticks (`module.segmentManager.js`). The heap index `global.INTEL_INDEX` is rebuilt every 50 ticks and patched when a row changes. It is not stored.

| Source | What it stores | Where | Refresh | CPU | Footprint |
| --- | --- | --- | --- | --- | --- |
| `Room.cacheRoomIntel` | The room row. Every visit stamps safe mode and power banks. The light pass (~150 ticks) stamps sources, owner, reservation, stores, towers, hostiles, highways. The heavy pass stamps minerals, ramparts, spawn count, tower positions. | `INTEL[room]`. `lastObservation` every visit, `microUpdate` on the light pass, `cached` on the heavy pass. | Visit: any creep or observer with vision. Light: 150 ticks. Heavy: 1500 ticks in our rooms, 7500 in others, 100 while a siege or stronghold is open. One heavy room per tick. | The face search and the exit path search are the expensive parts. Both are skipped when the tick is over the limit, under 80 CPU remaining, or the observer set `_intelSkipHeavy`. A heavy pass that would not fit is not stamped, so the next visit retries. | One object per seen room. Segments drop the oldest quarter if a segment crosses 95KB. |
| Observer | Same row, light pass only. | `INTEL[room]`, plus `Memory.observerState` for the manual target. | One room per owned observer about every 5 ticks. Skips a room seen in the last 75 ticks and any room a creep can already see. | If the tick is hot it writes only owner, level, safe mode, sources, and `lastObservation`. Otherwise it runs the light pass and does not run the heavy pass. | No second copy. |
| Scouts and explorers | Call `cacheRoomIntel`. Explorers also set `hubCheck` / `hubCheckAt` (the bunker can be pathed to). | `INTEL[room]` | When the creep is in the room. Explorers refresh a highway or anything older than 150 ticks. | Same as a creep visit. The observer does not run `areExitsReachable`; a creep does, once, when ownership changes. | `hubCheck` is a boolean. |
| Player intel | Hate, kills, remote hits, rooms seen, RCL digits, stored energy in thousands, boost sightings, per-room safe mode, labs, terminal mineral thousands, struggle history. | `Memory._pi`, at most 8 users. `Memory._px` for strongholds with no player, at most 8. | On the enemy light scan, on a fight, and when war targets are rebuilt. Not on a quiet tick. | A short walk of up to 6 combat creeps, and only when the defense note did not already do it. | Capped. Struggle rows drop after 50k quiet ticks. |
| Highway, power, deposit, portal | Power bank decay tick, amount, hits, position, whether someone else is mining it. Deposit type, cooldown, absolute decay tick. Portal destination and absolute decay tick. | Same room row. Indexed in `INTEL_INDEX.power`, `.commodity`, `.highways`. | Power: every vision, because a bank can be claimed in tens of ticks. Deposits and portals: light pass. | Power uses the structure list already built for the room. The open-tile count around a bank is the one extra walk, and high command uses it to see if a squad fits. | A handful of numbers on highway rooms only. |

`Memory.rooms` is colony state (plans, spawns, threat anchors for our rooms). It is not the world map.

## Consumers and the fields they read

### Attack planning and target selection

| Reader | Fields | Freshness it checks |
| --- | --- | --- |
| `scoreTarget` | `owner`, `level`, `towers`, `rampartMedHP`, `cached`, `denialUntil`, plus player `avoidScore` | Age of `cached`. A denial window. |
| `siegeEconomyAdjust` | `cached`, `storageEnergy`, `terminalEnergy`, `rampartMedHP`, `rampartMaxHP`, `safeModeCooldown` | Ignores the row when `cached` is older than 5000. |
| Diplomacy war list | `lastCombat`, `armedHostile`, `threatLevel`, `towers`, `level`, `sources`, `storageEnergy`, `terminalEnergy`, player hate and economy | Combat ticks decay. |
| Launch gates | `owner`, `towers`, `safemode`, `lastSiege`, `lastOperation`, `denialUntil`, `level` | Safe mode and cooldowns are absolute ticks. |
| Strongholds | `invaderCore`, `invaderCoreInvuln`, `invaderCoreLevel`, `towers` | Core expiry. |
| Nukes | `towers`, `rampartMedHP`, `safemode`, `safeModeAvailable`, `safeModeCooldown`, `nukeTarget` | Safe mode covers the impact or it does not. |
| Squads | `towers`, `towerData`, `safemode`, `boostedDefense`, player `knownBooster` | Safe mode tick. |
| `operation.roomDenial` | `attackDirection` | Written with `attackAt`. |

`scoreTarget` is not changed. `easeC` / `easeV` are the numbers it can sort on later: lower cost first, then higher value.

### Awareness and defense

| Reader | Fields | Freshness it checks |
| --- | --- | --- |
| `readThreat` / defense | `threatLevel`, `_tp`, `_tt` | The peak falls to 0 over 200 ticks. |
| Support | `requestingSupport`, neighbor `owner`, `threatLevel` | The decayed level. |
| Response | `hostilePower`, `friendlyPower`, `activeRemote`, `responseDispatched`, `invaderCore` | `activeRemote` and `responseDispatched` are ticks. |
| Notifications | `threatLevel`, `hostilePower`, `numberOfHostiles`, `activeDefenders` | Live hostiles drive the mail. |

`invaderCheck` only runs for our rooms and rooms within 2 of one. A remote's `threatLevel` is not a picture of the whole map.

### Expansion and remotes

| Reader | Fields | Freshness it checks |
| --- | --- | --- |
| Claim filter | `sources`, `hubCheck`, `owner`, `cached`, `obstacles`, `reservation` | `cached` within 10k ticks, else it queues a scout. |
| Claim score | `sources`, `failedClaim`, `mineral`, `thoriumAmount`, neighbor `owner` | None beyond that filter. |
| Remote admission | `sources`, `owner`, `obstacles`, `reservation`, `sk`, `swampRoom` | `swampRoom` is terrain. It does not go stale. |
| Remote pause | `invaderCore`, `towers`, `threatLevel`, `invaderTTL`, `lastPlayerSighting`, `roomHeat` | `intelObservationTick` is the newest of `lastObservation`, `cached`, and `microUpdate`. |
| Portal shortcuts | portal destination and remaining life | Absolute `until`. Older rows age from `microUpdate`. |

## Freshness

One stamp per pass. A tick on every key would grow the segments for no decision the consumers cannot already make.

| Stamp | Fields that are current as of it |
| --- | --- |
| `lastObservation` | Safe mode end, charges, cooldown, power bank. Set on every visit, including the cheap observer stamp. |
| `microUpdate` | Sources, owner, reservation, storage and terminal energy, RCL, spawn count, tower count, tower energy, armed hostiles, defender boost, ease. |
| `cached` | Mineral, obstacles, swamp, rampart median / max / min, `towerData`, nuke aim, loot. |
| `attackAt` | `attackDirection`, `attackTowerDmg`. Recomputed when the tower count changes or the sample is 750 ticks old, and only on a creep visit. |
| `breachAt` | `breach` (hits on the chosen edge). |
| `armedHostile` | Defenders are in the room. `defSeen` increments when that tick is more than 1000 old. |
| `raidAt` | An armed creep who does not own the room. |
| `lastSiege`, `lastCombat`, `nukeWatch.seen` | Our siege, a fight we took damage in, a nuke we saw. |
| Absolute ticks | `safemode`, `safeModeCooldown`, `invaderCore`, `power`, `commodityUntil`, portal `until`. |

`last attacked by anyone` is the newest of `lastSiege`, `lastCombat`, `raidAt`, and `nukeWatch.seen`. It is not a seventh copy.

## Gaps, by value

| Rank | Gap | Who it hurts | What we did |
| --- | --- | --- | --- |
| 1 | Tower energy. `towers` is only the count that can shoot. A tower with 10 energy looked like a tower with 1000. | Attacks. Empty towers are the cheap kills. | `towerEnergy` is summed in the tower walk the light pass already does. |
| 2 | RCL and spawn count were heavy-only. Observers skip heavy, so a room we only observe kept a stale level while `lastObservation` looked fresh. | Attacks, and the empire-center weight for a room we do not own. | Both are copied on the enemy light pass. The structure list is already built for towers. |
| 3 | No cost-versus-value number. Median rampart HP is a thickness, not "is this a quick kill". | The later target pass. | `easeC` / `easeV`. Not fed into `scoreTarget`. |
| 4 | Hits on the way in were computed and dropped, or skipped because a full exit walk cost ~200 CPU. | Attacks. | `rampartMinHP` falls out of the rampart loop heavy intel already runs. `breach` is two tiles inland on the chosen edge, and only when that search finished inside its budget. |
| 5 | `boostedDefense` was read by the longbow first-wave check and never written. | Attacks and awareness. | The owner's combat creeps set it to 1–3. That check can now hold an undersized first wave. |
| 6 | Portal life was a relative `ticks` aged against `cached`. Heavy intel refreshes `cached` without rewriting the portal, so a live portal looked dead, and a dead one could look live. | Expansion and long hauls. | New rows store absolute `until`. Old rows age from `microUpdate`. |
| 7 | No count of how often they defend, and no tick for someone else hitting them. | Attacks, later. | `defSeen` (cap 15) and `raidAt`. |
| 8 | Dead keys on every row: `shardName`, `extensions`, `roadCount`, `pathingPenalty`, `alertEmail`, `claimClear`, `attackDirectionOrigin`. | Memory, and the 500-tick stringify. | Writers removed. The next intel save drops leftovers once. |
| 9 | Owner GCL and full terminal contents are not on the room row. | Attacks, a little. | Left alone. `Memory._pi.n` / `g` is the room-count floor. `sm[room].stk` is terminal minerals in thousands. Copying them onto every room would be a second copy. |
| 10 | `obstacles` has no tick. | Expansion. | Left alone. It is set once, when ownership changes, and walls do not move. |

`invaderCoreLevel`, `powerSpace`, `attackTowerDmg`, `miningRoutes`, and the denial counters are used. They stay.

## Attack ease

`attackEase` in `prototype.room.js`. Higher `easeC` is harder. Higher `easeV` is more energy and more spawns. A later sort wants low cost, then high value.

Cost starts at 4 per tower that can shoot, minus 6 when the average tower is under 150 energy and 3 when it is under 400. Face damage (`attackTowerDmg`) adds up to 24 if `attackAt` is under 2000 ticks old. Barrier hits add up to 30 per million, using `breach` when it is newer than `cached`, otherwise `rampartMinHP`. RCL 7+ adds 4. RCL 1–3 subtracts 4. An active safe mode adds 20. A charge that is off cooldown adds 8. A boosted defender adds 6 plus the tier (1–3). Any defender adds 4. Four or more defense sightings add 3. Cost does not go below 0.

Value is stored energy (storage plus terminal) / 25000, capped at 40, plus 3 per spawn.

## CPU and memory

Measured on a 1500-room JSON sample shaped like the live rows, including the new combat fields on 40 enemy rooms and the removed `shardName` (plus extension count, road count, and pathing penalty on those 40): **161841 bytes after, 187781 before, about 26KB less (~17 bytes a room).** The live save is four segments, so the win is split across them. The first save after a global reset also walks the cache once and deletes leftover dead keys.

CPU, from the call sites. This is not a shard profile.

| Change | When it runs | Effect |
| --- | --- | --- |
| Tower energy, RCL, spawn count, ease math | Enemy light pass, ~150 ticks | Additions on data the pass already touched. The spawn count is a length on the structure list towers just built. |
| Defender boost | Same pass, at most 6 combat creeps, and it stops once it has seen the room is armed and a few more creeps | Replaces the old `some()` plus the player-intel body walk, which now skips when this pass just ran. |
| `rampartMinHP` | Heavy pass, already looping rampart hits | One compare. |
| Exit sample | Only if the face search was asked to sample and finished with 1.5 CPU of its budget left | Two `lookForAt` calls on a cheap room. The search that used to cost ~200 CPU on a walled edge still does not run. Observers do not ask for it. |
| Dropped `shardName` and the other dead keys | Every room, every save | Smaller stringify every 500 ticks. |
| Dropped `room.roads` read that only stored `roadCount` | When a remote's roads complete | Skips a structure walk that nothing read. |

Net CPU is flat to down. The new work is on the light pass that already ran, bounded, and the save is smaller. No new room scan was added.

## Reference bots

Tigga keeps parallel tower arrays and a flood-fill of wall HP, then deletes them when the scout is stale. The useful part is the weak-room test (towers nearly empty) and a single wall-HP figure, not the arrays. Geir stores `breachHp` plus a timestamp and scores `1 - towers/max` and `1 - breach/10M`. Overmind stores an expiration and barrier averages, and does not keep per-tick creep history. The ease pair is that idea with the numbers this bot already pays to collect.

## Modules to upload

- `prototype.room`
- `playerIntel`
- `module.segmentManager`
- `pathRoute`
- `module.diplomacy`
- `module.defense`
- `role.cleaner`
- `remoteMining`
- `spawnRemote`
- `planRoads`
- `planGeomRoads`
- `role.remoteBuilder`
