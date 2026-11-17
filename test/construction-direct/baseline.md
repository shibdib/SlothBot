# Direct-planner construction check

- bot: /dojo/construction/vendor/SlothBot
- sha: shibdib/SlothBot fabdf26ec0fe197a74baa12316bfeef41b79cd1d
- started: 11/16/2026, 8:32:33 PM America/New_York
- engine: @screeps/engine 4.3.2 (https://github.com/screeps/engine), @screeps/common 2.16.1, @screeps/driver 5.3.0 (PathFinder native v11)
- harness: direct Node (no dojo server, no engine ticks). Placement via official checkConstructionSite / checkControllerAvailability. CPU (cpuMs) is process.cpuUsage around each planner.buildRoom() call, summed; maxTickCpu is the heaviest single invocation. Game.cpu.getUsed uses the same clock, reset at planner entry.
- maxTicks=300 (RCL 8 from tick 1, same as official plannerHarness) replanTicks=80 cpuLimit=300

## Per-layout results

| Layout | Result | Ticks | CPU ms | Fails | Hub | Mode | completeness | overlaps-placement | pathability | walls-ramparts | towers | hub | build-order | ramparts-key | traffic | upgrader-area | links | labs | cpu | nuke-replan |
|---|---|---:|---:|---:|---|---| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| shard0-W1N1 | FAIL | 801 | 2490.3 | 13 | 25,13 | fastfill | FAIL(6) | PASS | PASS | PASS | PASS | FAIL(1) | FAIL(2) | FAIL(1) | FAIL(2) | PASS | PASS | FAIL(1) | PASS | PASS |
| shard0-W8N3 | FAIL | 801 | 1185.2 | 16 | 22,27 | fastfill | FAIL(7) | PASS | FAIL(3) | FAIL(1) | PASS | PASS | FAIL(4) | PASS | PASS | PASS | PASS | FAIL(1) | PASS | PASS |
| shard0-W2N7 | FAIL | 801 | 1943.3 | 13 | 26,28 | fastfill | FAIL(7) | PASS | PASS | PASS | PASS | PASS | PASS | PASS | FAIL(5) | PASS | PASS | FAIL(1) | PASS | PASS |
| shard0-W3N5 | FAIL | 801 | 1189.0 | 24 | 29,9 | fastfill | FAIL(7) | PASS | FAIL(5) | FAIL(2) | PASS | PASS | FAIL(6) | FAIL(3) | PASS | PASS | PASS | FAIL(1) | PASS | PASS |
| shard0-W4N8 | FAIL | 801 | 1557.4 | 7 | 35,25 | fastfill | FAIL(6) | PASS | PASS | PASS | PASS | PASS | PASS | PASS | PASS | PASS | PASS | FAIL(1) | PASS | PASS |
| shard0-W5N2 | FAIL | 801 | 2515.4 | 8 | 37,25 | fastfill | FAIL(6) | PASS | PASS | PASS | PASS | PASS | PASS | FAIL(1) | PASS | PASS | PASS | FAIL(1) | PASS | PASS |
| shard0-W8N6 | FAIL | 801 | 1789.1 | 11 | 26,30 | fastfill | FAIL(6) | PASS | PASS | PASS | PASS | PASS | PASS | PASS | FAIL(4) | PASS | PASS | FAIL(1) | PASS | PASS |
| shard0-W9N9 | FAIL | 801 | 1148.9 | 8 | 25,22 | fastfill | FAIL(7) | PASS | PASS | PASS | PASS | PASS | PASS | PASS | PASS | PASS | PASS | FAIL(1) | PASS | PASS |
| shard0-E2N2 | FAIL | 801 | 1355.8 | 7 | 31,19 | fastfill | FAIL(6) | PASS | PASS | PASS | PASS | PASS | PASS | PASS | PASS | PASS | PASS | FAIL(1) | PASS | PASS |
| shard0-E4N8 | FAIL | 801 | 1072.0 | 7 | 37,37 | fastfill | FAIL(6) | PASS | PASS | PASS | PASS | PASS | PASS | PASS | PASS | PASS | PASS | FAIL(1) | PASS | PASS |
| shard0-E7N7 | FAIL | 801 | 2095.0 | 10 | 14,25 | fastfill | FAIL(7) | PASS | PASS | PASS | PASS | PASS | PASS | FAIL(1) | PASS | PASS | FAIL(1) | FAIL(1) | PASS | PASS |
| shard0-E8N1 | FAIL | 801 | 2749.5 | 7 | 25,25 | fastfill | FAIL(6) | PASS | PASS | PASS | PASS | PASS | PASS | PASS | PASS | PASS | PASS | FAIL(1) | PASS | PASS |
| shard0-E4S2 | FAIL | 801 | 1393.2 | 7 | 25,30 | fastfill | FAIL(6) | PASS | PASS | PASS | PASS | PASS | PASS | PASS | PASS | PASS | PASS | FAIL(1) | PASS | PASS |
| shard0-W17N3 | FAIL | 801 | 2328.6 | 12 | 25,27 | fastfill | FAIL(6) | PASS | FAIL(1) | PASS | PASS | FAIL(1) | FAIL(2) | PASS | PASS | PASS | FAIL(1) | FAIL(1) | PASS | PASS |
| shard0-E12S5 | FAIL | 801 | 1975.5 | 11 | 14,37 | fastfill | FAIL(7) | PASS | PASS | PASS | PASS | PASS | PASS | PASS | FAIL(2) | PASS | FAIL(1) | FAIL(1) | PASS | PASS |
| shard0-W4N1 | FAIL | 801 | 1573.9 | 19 | 29,39 | fastfill | FAIL(7) | PASS | PASS | PASS | PASS | PASS | PASS | FAIL(1) | FAIL(10) | PASS | PASS | FAIL(1) | PASS | PASS |
| gen-narrow-valley | FAIL | 801 | 1197.9 | 7 | 25,25 | fastfill | FAIL(6) | PASS | PASS | PASS | PASS | PASS | PASS | PASS | PASS | PASS | PASS | FAIL(1) | PASS | PASS |
| gen-many-exits | FAIL | 801 | 5495.2 | 16 | 25,22 | fastfill | FAIL(6) | PASS | FAIL(1) | FAIL(6) | PASS | FAIL(1) | PASS | PASS | PASS | PASS | PASS | FAIL(1) | FAIL(1) | PASS |
| gen-swamp-heavy | FAIL | 801 | 2073.4 | 14 | 27,22 | fastfill | FAIL(6) | PASS | PASS | FAIL(6) | PASS | PASS | PASS | PASS | PASS | PASS | FAIL(1) | FAIL(1) | PASS | PASS |
| gen-controller-corner | FAIL | 801 | 3597.7 | 14 | 25,25 | fastfill | FAIL(6) | PASS | PASS | FAIL(6) | PASS | PASS | PASS | PASS | PASS | PASS | FAIL(1) | FAIL(1) | PASS | PASS |
| gen-controller-against-wall | FAIL | 801 | 2105.6 | 11 | 33,25 | fastfill | FAIL(6) | PASS | PASS | FAIL(4) | PASS | PASS | PASS | PASS | PASS | PASS | PASS | FAIL(1) | PASS | PASS |
| gen-sources-in-corners | FAIL | 801 | 3144.6 | 24 | 25,22 | fastfill | FAIL(6) | PASS | FAIL(1) | FAIL(6) | PASS | FAIL(1) | FAIL(8) | PASS | PASS | PASS | FAIL(1) | FAIL(1) | PASS | PASS |
| gen-source-next-to-exit | FAIL | 801 | 2612.0 | 16 | 23,23 | fastfill | FAIL(7) | PASS | PASS | FAIL(6) | PASS | PASS | PASS | PASS | PASS | PASS | FAIL(2) | FAIL(1) | PASS | PASS |
| gen-tiny-buildable | FAIL | 801 | 1097.8 | 10 | 25,22 | fastfill | FAIL(7) | PASS | PASS | PASS | PASS | PASS | PASS | PASS | PASS | PASS | FAIL(2) | FAIL(1) | PASS | PASS |

## Failures by check

### completeness  (0/24 pass)

| Layout | Failure | At |
|---|---|---|
| shard0-W1N1 | lab incomplete: 0/10 | — |
| shard0-W1N1 | factory incomplete: 0/1 | — |
| shard0-W1N1 | link incomplete: 4/6 | — |
| shard0-W1N1 | observer incomplete: 0/1 | — |
| shard0-W1N1 | powerSpawn incomplete: 0/1 | — |
| shard0-W1N1 | nuker incomplete: 0/1 | — |
| shard0-W8N3 | extension incomplete: 46/60 | — |
| shard0-W8N3 | lab incomplete: 0/10 | — |
| shard0-W8N3 | factory incomplete: 0/1 | — |
| shard0-W8N3 | link incomplete: 3/6 | — |
| shard0-W8N3 | observer incomplete: 0/1 | — |
| shard0-W8N3 | powerSpawn incomplete: 0/1 | — |
| shard0-W8N3 | nuker incomplete: 0/1 | — |
| shard0-W2N7 | extension incomplete: 59/60 | — |
| shard0-W2N7 | lab incomplete: 0/10 | — |
| shard0-W2N7 | factory incomplete: 0/1 | — |
| shard0-W2N7 | link incomplete: 4/6 | — |
| shard0-W2N7 | observer incomplete: 0/1 | — |
| shard0-W2N7 | powerSpawn incomplete: 0/1 | — |
| shard0-W2N7 | nuker incomplete: 0/1 | — |
| shard0-W3N5 | extension incomplete: 48/60 | — |
| shard0-W3N5 | lab incomplete: 0/10 | — |
| shard0-W3N5 | factory incomplete: 0/1 | — |
| shard0-W3N5 | link incomplete: 3/6 | — |
| shard0-W3N5 | observer incomplete: 0/1 | — |
| shard0-W3N5 | powerSpawn incomplete: 0/1 | — |
| shard0-W3N5 | nuker incomplete: 0/1 | — |
| shard0-W4N8 | lab incomplete: 0/10 | — |
| shard0-W4N8 | factory incomplete: 0/1 | — |
| shard0-W4N8 | link incomplete: 4/6 | — |
| shard0-W4N8 | observer incomplete: 0/1 | — |
| shard0-W4N8 | powerSpawn incomplete: 0/1 | — |
| shard0-W4N8 | nuker incomplete: 0/1 | — |
| shard0-W5N2 | lab incomplete: 0/10 | — |
| shard0-W5N2 | factory incomplete: 0/1 | — |
| shard0-W5N2 | link incomplete: 4/6 | — |
| shard0-W5N2 | observer incomplete: 0/1 | — |
| shard0-W5N2 | powerSpawn incomplete: 0/1 | — |
| shard0-W5N2 | nuker incomplete: 0/1 | — |
| shard0-W8N6 | lab incomplete: 0/10 | — |
| shard0-W8N6 | factory incomplete: 0/1 | — |
| shard0-W8N6 | link incomplete: 4/6 | — |
| shard0-W8N6 | observer incomplete: 0/1 | — |
| shard0-W8N6 | powerSpawn incomplete: 0/1 | — |
| shard0-W8N6 | nuker incomplete: 0/1 | — |
| shard0-W9N9 | extension incomplete: 50/60 | — |
| shard0-W9N9 | lab incomplete: 0/10 | — |
| shard0-W9N9 | factory incomplete: 0/1 | — |
| shard0-W9N9 | link incomplete: 3/6 | — |
| shard0-W9N9 | observer incomplete: 0/1 | — |
| shard0-W9N9 | powerSpawn incomplete: 0/1 | — |
| shard0-W9N9 | nuker incomplete: 0/1 | — |
| shard0-E2N2 | lab incomplete: 0/10 | — |
| shard0-E2N2 | factory incomplete: 0/1 | — |
| shard0-E2N2 | link incomplete: 4/6 | — |
| shard0-E2N2 | observer incomplete: 0/1 | — |
| shard0-E2N2 | powerSpawn incomplete: 0/1 | — |
| shard0-E2N2 | nuker incomplete: 0/1 | — |
| shard0-E4N8 | lab incomplete: 0/10 | — |
| shard0-E4N8 | factory incomplete: 0/1 | — |
| shard0-E4N8 | link incomplete: 4/6 | — |
| shard0-E4N8 | observer incomplete: 0/1 | — |
| shard0-E4N8 | powerSpawn incomplete: 0/1 | — |
| shard0-E4N8 | nuker incomplete: 0/1 | — |
| shard0-E7N7 | extension incomplete: 55/60 | — |
| shard0-E7N7 | lab incomplete: 0/10 | — |
| shard0-E7N7 | factory incomplete: 0/1 | — |
| shard0-E7N7 | link incomplete: 3/6 | — |
| shard0-E7N7 | observer incomplete: 0/1 | — |
| shard0-E7N7 | powerSpawn incomplete: 0/1 | — |
| shard0-E7N7 | nuker incomplete: 0/1 | — |
| shard0-E8N1 | lab incomplete: 0/10 | — |
| shard0-E8N1 | factory incomplete: 0/1 | — |
| shard0-E8N1 | link incomplete: 4/6 | — |
| shard0-E8N1 | observer incomplete: 0/1 | — |
| shard0-E8N1 | powerSpawn incomplete: 0/1 | — |
| shard0-E8N1 | nuker incomplete: 0/1 | — |
| shard0-E4S2 | lab incomplete: 0/10 | — |
| shard0-E4S2 | factory incomplete: 0/1 | — |
| shard0-E4S2 | link incomplete: 4/6 | — |
| shard0-E4S2 | observer incomplete: 0/1 | — |
| shard0-E4S2 | powerSpawn incomplete: 0/1 | — |
| shard0-E4S2 | nuker incomplete: 0/1 | — |
| shard0-W17N3 | lab incomplete: 0/10 | — |
| shard0-W17N3 | factory incomplete: 0/1 | — |
| shard0-W17N3 | link incomplete: 3/6 | — |
| shard0-W17N3 | observer incomplete: 0/1 | — |
| shard0-W17N3 | powerSpawn incomplete: 0/1 | — |
| shard0-W17N3 | nuker incomplete: 0/1 | — |
| shard0-E12S5 | extension incomplete: 48/60 | — |
| shard0-E12S5 | lab incomplete: 0/10 | — |
| shard0-E12S5 | factory incomplete: 0/1 | — |
| shard0-E12S5 | link incomplete: 3/6 | — |
| shard0-E12S5 | observer incomplete: 0/1 | — |
| shard0-E12S5 | powerSpawn incomplete: 0/1 | — |
| shard0-E12S5 | nuker incomplete: 0/1 | — |
| shard0-W4N1 | extension incomplete: 48/60 | — |
| shard0-W4N1 | lab incomplete: 0/10 | — |
| shard0-W4N1 | factory incomplete: 0/1 | — |
| shard0-W4N1 | link incomplete: 4/6 | — |
| shard0-W4N1 | observer incomplete: 0/1 | — |
| shard0-W4N1 | powerSpawn incomplete: 0/1 | — |
| shard0-W4N1 | nuker incomplete: 0/1 | — |
| gen-narrow-valley | lab incomplete: 0/10 | — |
| gen-narrow-valley | factory incomplete: 0/1 | — |
| gen-narrow-valley | link incomplete: 4/6 | — |
| gen-narrow-valley | observer incomplete: 0/1 | — |
| gen-narrow-valley | powerSpawn incomplete: 0/1 | — |
| gen-narrow-valley | nuker incomplete: 0/1 | — |
| gen-many-exits | lab incomplete: 0/10 | — |
| gen-many-exits | factory incomplete: 0/1 | — |
| gen-many-exits | link incomplete: 4/6 | — |
| gen-many-exits | observer incomplete: 0/1 | — |
| gen-many-exits | powerSpawn incomplete: 0/1 | — |
| gen-many-exits | nuker incomplete: 0/1 | — |
| gen-swamp-heavy | lab incomplete: 0/10 | — |
| gen-swamp-heavy | factory incomplete: 0/1 | — |
| gen-swamp-heavy | link incomplete: 2/6 | — |
| gen-swamp-heavy | observer incomplete: 0/1 | — |
| gen-swamp-heavy | powerSpawn incomplete: 0/1 | — |
| gen-swamp-heavy | nuker incomplete: 0/1 | — |
| gen-controller-corner | lab incomplete: 0/10 | — |
| gen-controller-corner | factory incomplete: 0/1 | — |
| gen-controller-corner | link incomplete: 3/6 | — |
| gen-controller-corner | observer incomplete: 0/1 | — |
| gen-controller-corner | powerSpawn incomplete: 0/1 | — |
| gen-controller-corner | nuker incomplete: 0/1 | — |
| gen-controller-against-wall | lab incomplete: 0/10 | — |
| gen-controller-against-wall | factory incomplete: 0/1 | — |
| gen-controller-against-wall | link incomplete: 4/6 | — |
| gen-controller-against-wall | observer incomplete: 0/1 | — |
| gen-controller-against-wall | powerSpawn incomplete: 0/1 | — |
| gen-controller-against-wall | nuker incomplete: 0/1 | — |
| gen-sources-in-corners | lab incomplete: 0/10 | — |
| gen-sources-in-corners | factory incomplete: 0/1 | — |
| gen-sources-in-corners | link incomplete: 3/6 | — |
| gen-sources-in-corners | observer incomplete: 0/1 | — |
| gen-sources-in-corners | powerSpawn incomplete: 0/1 | — |
| gen-sources-in-corners | nuker incomplete: 0/1 | — |
| gen-source-next-to-exit | extension incomplete: 59/60 | — |
| gen-source-next-to-exit | lab incomplete: 0/10 | — |
| gen-source-next-to-exit | factory incomplete: 0/1 | — |
| gen-source-next-to-exit | link incomplete: 2/6 | — |
| gen-source-next-to-exit | observer incomplete: 0/1 | — |
| gen-source-next-to-exit | powerSpawn incomplete: 0/1 | — |
| gen-source-next-to-exit | nuker incomplete: 0/1 | — |
| gen-tiny-buildable | extension incomplete: 58/60 | — |
| gen-tiny-buildable | lab incomplete: 0/10 | — |
| gen-tiny-buildable | factory incomplete: 0/1 | — |
| gen-tiny-buildable | link incomplete: 2/6 | — |
| gen-tiny-buildable | observer incomplete: 0/1 | — |
| gen-tiny-buildable | powerSpawn incomplete: 0/1 | — |
| gen-tiny-buildable | nuker incomplete: 0/1 | — |

### overlaps-placement  (24/24 pass)

All layouts passed.

### pathability  (19/24 pass)

| Layout | Failure | At |
|---|---|---|
| shard0-W8N3 | source harvest tiles are not reachable from the core | 17,40 |
| shard0-W8N3 | no reachable upgrade spot within range 3 of the controller | 18,39 |
| shard0-W8N3 | S exit is sealed off from the core (blocks remotes / leaving the room) | 16,49 |
| shard0-W3N5 | source harvest tiles are not reachable from the core | 44,25 |
| shard0-W3N5 | mineral harvest tiles are not reachable from the core | 7,18 |
| shard0-W3N5 | no reachable upgrade spot within range 3 of the controller | 10,36 |
| shard0-W3N5 | S exit is sealed off from the core (blocks remotes / leaving the room) | 2,49 |
| shard0-W3N5 | W exit is sealed off from the core (blocks remotes / leaving the room) | 0,13 |
| shard0-W17N3 | source harvest tiles are not reachable from the core | 32,29 |
| gen-many-exits | mineral has no free adjacent harvest tile | 11,11 |
| gen-sources-in-corners | source has no free adjacent harvest tile | 45,45 |

### walls-ramparts  (16/24 pass)

| Layout | Failure | At |
|---|---|---|
| shard0-W8N3 | seal blocks the S exit needed for remotes (no owner-walkable path from the core) | 16,49 |
| shard0-W3N5 | seal blocks the S exit needed for remotes (no owner-walkable path from the core) | 2,49 |
| shard0-W3N5 | seal blocks the W exit needed for remotes (no owner-walkable path from the core) | 0,13 |
| gen-many-exits | seal leak: storage at (26,22) is reachable from an exit without crossing a wall or rampart | 27,21 |
| gen-many-exits | seal leak: terminal at (24,22) is reachable from an exit without crossing a wall or rampart | 23,21 |
| gen-many-exits | seal leak: spawn at (24,21) is reachable from an exit without crossing a wall or rampart | 23,20 |
| gen-many-exits | seal leak: spawn at (25,21) is reachable from an exit without crossing a wall or rampart | 24,20 |
| gen-many-exits | seal leak: spawn at (26,21) is reachable from an exit without crossing a wall or rampart | 25,20 |
| gen-many-exits | seal leak: hub at (25,22) is reachable from an exit without crossing a wall or rampart | 24,23 |
| gen-swamp-heavy | seal leak: storage at (28,22) is reachable from an exit without crossing a wall or rampart | 29,21 |
| gen-swamp-heavy | seal leak: terminal at (26,22) is reachable from an exit without crossing a wall or rampart | 25,21 |
| gen-swamp-heavy | seal leak: spawn at (26,21) is reachable from an exit without crossing a wall or rampart | 25,20 |
| gen-swamp-heavy | seal leak: spawn at (27,21) is reachable from an exit without crossing a wall or rampart | 26,20 |
| gen-swamp-heavy | seal leak: spawn at (28,21) is reachable from an exit without crossing a wall or rampart | 27,20 |
| gen-swamp-heavy | seal leak: hub at (27,22) is reachable from an exit without crossing a wall or rampart | 26,23 |
| gen-controller-corner | seal leak: storage at (26,25) is reachable from an exit without crossing a wall or rampart | 27,24 |
| gen-controller-corner | seal leak: terminal at (24,25) is reachable from an exit without crossing a wall or rampart | 23,24 |
| gen-controller-corner | seal leak: spawn at (24,24) is reachable from an exit without crossing a wall or rampart | 23,23 |
| gen-controller-corner | seal leak: spawn at (25,24) is reachable from an exit without crossing a wall or rampart | 24,23 |
| gen-controller-corner | seal leak: spawn at (26,24) is reachable from an exit without crossing a wall or rampart | 25,23 |
| gen-controller-corner | seal leak: hub at (25,25) is reachable from an exit without crossing a wall or rampart | 24,26 |
| gen-controller-against-wall | seal leak: storage at (34,25) is reachable from an exit without crossing a wall or rampart | 35,24 |
| gen-controller-against-wall | seal leak: spawn at (32,24) is reachable from an exit without crossing a wall or rampart | 33,23 |
| gen-controller-against-wall | seal leak: spawn at (33,24) is reachable from an exit without crossing a wall or rampart | 33,23 |
| gen-controller-against-wall | seal leak: spawn at (34,24) is reachable from an exit without crossing a wall or rampart | 33,23 |
| gen-sources-in-corners | seal leak: storage at (26,22) is reachable from an exit without crossing a wall or rampart | 27,21 |
| gen-sources-in-corners | seal leak: terminal at (24,22) is reachable from an exit without crossing a wall or rampart | 23,21 |
| gen-sources-in-corners | seal leak: spawn at (24,21) is reachable from an exit without crossing a wall or rampart | 23,20 |
| gen-sources-in-corners | seal leak: spawn at (25,21) is reachable from an exit without crossing a wall or rampart | 24,20 |
| gen-sources-in-corners | seal leak: spawn at (26,21) is reachable from an exit without crossing a wall or rampart | 25,20 |
| gen-sources-in-corners | seal leak: hub at (25,22) is reachable from an exit without crossing a wall or rampart | 24,23 |
| gen-source-next-to-exit | seal leak: storage at (24,23) is reachable from an exit without crossing a wall or rampart | 25,22 |
| gen-source-next-to-exit | seal leak: terminal at (22,23) is reachable from an exit without crossing a wall or rampart | 21,22 |
| gen-source-next-to-exit | seal leak: spawn at (22,22) is reachable from an exit without crossing a wall or rampart | 21,21 |
| gen-source-next-to-exit | seal leak: spawn at (23,22) is reachable from an exit without crossing a wall or rampart | 22,21 |
| gen-source-next-to-exit | seal leak: spawn at (24,22) is reachable from an exit without crossing a wall or rampart | 23,21 |
| gen-source-next-to-exit | seal leak: hub at (23,23) is reachable from an exit without crossing a wall or rampart | 22,24 |

### towers  (24/24 pass)

All layouts passed.

### hub  (20/24 pass)

| Layout | Failure | At |
|---|---|---|
| shard0-W1N1 | hub has no owner-walkable path to controller (stamp blocks access) | 30,12 |
| shard0-W17N3 | hub has no owner-walkable path to source (stamp blocks access) | 32,29 |
| gen-many-exits | hub has no owner-walkable path to mineral (stamp blocks access) | 11,11 |
| gen-sources-in-corners | hub has no owner-walkable path to source (stamp blocks access) | 45,45 |

### build-order  (19/24 pass)

| Layout | Failure | At |
|---|---|---|
| shard0-W1N1 | controller access is blocked behind roads/walls already legal at RCL 7 | 30,12 |
| shard0-W1N1 | controller access is blocked behind roads/walls already legal at RCL 8 | 30,12 |
| shard0-W8N3 | source access is blocked behind roads/walls already legal at RCL 7 | 17,40 |
| shard0-W8N3 | controller access is blocked behind roads/walls already legal at RCL 7 | 18,39 |
| shard0-W8N3 | source access is blocked behind roads/walls already legal at RCL 8 | 17,40 |
| shard0-W8N3 | controller access is blocked behind roads/walls already legal at RCL 8 | 18,39 |
| shard0-W3N5 | source access is blocked behind roads/walls already legal at RCL 6 | 44,25 |
| shard0-W3N5 | controller access is blocked behind roads/walls already legal at RCL 6 | 10,36 |
| shard0-W3N5 | source access is blocked behind roads/walls already legal at RCL 7 | 44,25 |
| shard0-W3N5 | controller access is blocked behind roads/walls already legal at RCL 7 | 10,36 |
| shard0-W3N5 | source access is blocked behind roads/walls already legal at RCL 8 | 44,25 |
| shard0-W3N5 | controller access is blocked behind roads/walls already legal at RCL 8 | 10,36 |
| shard0-W17N3 | source access is blocked behind roads/walls already legal at RCL 7 | 32,29 |
| shard0-W17N3 | source access is blocked behind roads/walls already legal at RCL 8 | 32,29 |
| gen-sources-in-corners | source access is blocked behind roads/walls already legal at RCL 1 | 45,45 |
| gen-sources-in-corners | source access is blocked behind roads/walls already legal at RCL 2 | 45,45 |
| gen-sources-in-corners | source access is blocked behind roads/walls already legal at RCL 3 | 45,45 |
| gen-sources-in-corners | source access is blocked behind roads/walls already legal at RCL 4 | 45,45 |
| gen-sources-in-corners | source access is blocked behind roads/walls already legal at RCL 5 | 45,45 |
| gen-sources-in-corners | source access is blocked behind roads/walls already legal at RCL 6 | 45,45 |
| gen-sources-in-corners | source access is blocked behind roads/walls already legal at RCL 7 | 45,45 |
| gen-sources-in-corners | source access is blocked behind roads/walls already legal at RCL 8 | 45,45 |

### ramparts-key  (19/24 pass)

| Layout | Failure | At |
|---|---|---|
| shard0-W1N1 | link inside the seal is not reachable once ramparts are up | 31,14 |
| shard0-W3N5 | tower inside the seal is not reachable once ramparts are up | 21,31 |
| shard0-W3N5 | tower inside the seal is not reachable once ramparts are up | 23,31 |
| shard0-W3N5 | tower inside the seal is not reachable once ramparts are up | 20,29 |
| shard0-W5N2 | tower inside the seal is not reachable once ramparts are up | 43,26 |
| shard0-E7N7 | tower inside the seal is not reachable once ramparts are up | 20,26 |
| shard0-W4N1 | tower inside the seal is not reachable once ramparts are up | 35,40 |

### traffic  (19/24 pass)

| Layout | Failure | At |
|---|---|---|
| shard0-W1N1 | single-tile choke on hub-to-source road at (26,11) | 26,11 |
| shard0-W1N1 | single-tile choke on hub-to-source road at (26,11) | 26,11 |
| shard0-W2N7 | single-tile choke on hub-to-source road at (32,39) | 32,39 |
| shard0-W2N7 | single-tile choke on hub-to-source road at (31,39) | 31,39 |
| shard0-W2N7 | single-tile choke on hub-to-source road at (29,39) | 29,39 |
| shard0-W2N7 | single-tile choke on hub-to-source road at (28,39) | 28,39 |
| shard0-W2N7 | single-tile choke on hub-to-source road at (27,40) | 27,40 |
| shard0-W8N6 | single-tile choke on hub-to-source road at (27,28) | 27,28 |
| shard0-W8N6 | single-tile choke on hub-to-source road at (21,7) | 21,7 |
| shard0-W8N6 | single-tile choke on hub-to-source road at (27,28) | 27,28 |
| shard0-W8N6 | single-tile choke on hub-to-controller road at (27,28) | 27,28 |
| shard0-E12S5 | filler-seat at (18,41) sits on a hub through-traffic tile | 18,41 |
| shard0-E12S5 | filler-seat at (18,43) sits on a hub through-traffic tile | 18,43 |
| shard0-W4N1 | single-tile choke on hub-to-source road at (29,44) | 29,44 |
| shard0-W4N1 | single-tile choke on hub-to-source road at (29,45) | 29,45 |
| shard0-W4N1 | single-tile choke on hub-to-source road at (29,46) | 29,46 |
| shard0-W4N1 | single-tile choke on hub-to-source road at (29,44) | 29,44 |
| shard0-W4N1 | single-tile choke on hub-to-source road at (29,45) | 29,45 |
| shard0-W4N1 | single-tile choke on hub-to-source road at (29,46) | 29,46 |
| shard0-W4N1 | single-tile choke on hub-to-controller road at (29,44) | 29,44 |
| shard0-W4N1 | single-tile choke on hub-to-controller road at (29,45) | 29,45 |
| shard0-W4N1 | single-tile choke on hub-to-controller road at (29,46) | 29,46 |
| shard0-W4N1 | filler-seat at (33,47) sits on a hub through-traffic tile | 33,47 |

### upgrader-area  (24/24 pass)

All layouts passed.

### links  (16/24 pass)

| Layout | Failure | At |
|---|---|---|
| shard0-E7N7 | no source link within range 2 of source at (7,23) | 7,23 |
| shard0-W17N3 | no source link within range 2 of source at (32,29) | 32,29 |
| shard0-E12S5 | no source link within range 2 of source at (11,41) | 11,41 |
| gen-swamp-heavy | no source link within range 2 of source at (27,26) | 27,26 |
| gen-controller-corner | no source link within range 2 of source at (35,35) | 35,35 |
| gen-sources-in-corners | no source link within range 2 of source at (45,45) | 45,45 |
| gen-source-next-to-exit | no source link within range 2 of source at (25,1) | 25,1 |
| gen-source-next-to-exit | no source link within range 2 of source at (15,30) | 15,30 |
| gen-tiny-buildable | no source link within range 2 of source at (18,18) | 18,18 |
| gen-tiny-buildable | no source link within range 2 of source at (32,32) | 32,32 |

### labs  (0/24 pass)

| Layout | Failure | At |
|---|---|---|
| shard0-W1N1 | labs 0/10 (need 10 to score the input-pair range-2 rule) | — |
| shard0-W8N3 | labs 0/10 (need 10 to score the input-pair range-2 rule) | — |
| shard0-W2N7 | labs 0/10 (need 10 to score the input-pair range-2 rule) | — |
| shard0-W3N5 | labs 0/10 (need 10 to score the input-pair range-2 rule) | — |
| shard0-W4N8 | labs 0/10 (need 10 to score the input-pair range-2 rule) | — |
| shard0-W5N2 | labs 0/10 (need 10 to score the input-pair range-2 rule) | — |
| shard0-W8N6 | labs 0/10 (need 10 to score the input-pair range-2 rule) | — |
| shard0-W9N9 | labs 0/10 (need 10 to score the input-pair range-2 rule) | — |
| shard0-E2N2 | labs 0/10 (need 10 to score the input-pair range-2 rule) | — |
| shard0-E4N8 | labs 0/10 (need 10 to score the input-pair range-2 rule) | — |
| shard0-E7N7 | labs 0/10 (need 10 to score the input-pair range-2 rule) | — |
| shard0-E8N1 | labs 0/10 (need 10 to score the input-pair range-2 rule) | — |
| shard0-E4S2 | labs 0/10 (need 10 to score the input-pair range-2 rule) | — |
| shard0-W17N3 | labs 0/10 (need 10 to score the input-pair range-2 rule) | — |
| shard0-E12S5 | labs 0/10 (need 10 to score the input-pair range-2 rule) | — |
| shard0-W4N1 | labs 0/10 (need 10 to score the input-pair range-2 rule) | — |
| gen-narrow-valley | labs 0/10 (need 10 to score the input-pair range-2 rule) | — |
| gen-many-exits | labs 0/10 (need 10 to score the input-pair range-2 rule) | — |
| gen-swamp-heavy | labs 0/10 (need 10 to score the input-pair range-2 rule) | — |
| gen-controller-corner | labs 0/10 (need 10 to score the input-pair range-2 rule) | — |
| gen-controller-against-wall | labs 0/10 (need 10 to score the input-pair range-2 rule) | — |
| gen-sources-in-corners | labs 0/10 (need 10 to score the input-pair range-2 rule) | — |
| gen-source-next-to-exit | labs 0/10 (need 10 to score the input-pair range-2 rule) | — |
| gen-tiny-buildable | labs 0/10 (need 10 to score the input-pair range-2 rule) | — |

### cpu  (23/24 pass)

| Layout | Failure | At |
|---|---|---|
| gen-many-exits | replan CPU 5450.4 ms exceeds the 5000 ms absolute cap | — |

### nuke-replan  (24/24 pass)

All layouts passed.
