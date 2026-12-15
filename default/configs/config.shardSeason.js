/*
 * Copyright for Bob "Shibdib" Sardinia - See license file for more information,(c) 2023.
 */

// BACKUP THIS FILE BETWEEN UPDATES!!!!!!!


// General Settings
global.STATUS_COOLDOWN = 180; // Seconds between console status reports
global.GENERATE_PIXELS = false; // Generate pixels when feasible (not in war)
global.PIXEL_FARM = false; // Use this on spawn ins, bot will do nothing but farm pixels and keep the room from decaying
global.SELL_PIXELS = true; // Sell pixels
global.PIXEL_BUFFER = 1000; // Sell any pixels above this amount
global.DESIRED_LOGGING_LEVEL = 4; //Set level 1-5 (5 being most info)
global.TOWER_FIRST = false; // Set to true to have towers built before spawns
global.S12_SEND_GUARD_LOG = true; // Log terminal sends blocked by the Season 12 send guard (rate-limited)
global.FORCE_CLAIM = undefined;
global.CPU_SPIKE_NOTIFY = false; // Email Game.notify on tick timeouts and abnormal CPU spikes
global.CPU_HOURLY_NOTIFY = false; // Email Game.notify hourly CPU average/role/hot-tag audit
global.CPU_HOURLY_MINUTES = 60; // Real-time minutes between CPU audit emails
global.ENERGY_HOURLY_NOTIFY = false; // Email Game.notify hourly energy income/spend audit
global.ENERGY_HOURLY_MINUTES = 60; // Real-time minutes between energy audit emails
global.IDLE_WORKER_TICKS = 30; // Ticks a non-combat worker may sit with no energy and no intent before its hold flags are cleared
// Grafana / PandaScreeps (https://pandascreeps.com). Writes numeric stats to a
// memory segment so main Memory stringify stays cheap. PandaScreeps config:
// source=segment 30 (SCREEPS_MEMORY_SEGMENT=30). Grafana: grafana.pandascreeps.com
global.GRAFANA_STATS = true;
global.GRAFANA_SEGMENT = 30;
global.GRAFANA_TRANSFER_SEGMENT = 31; // Rolling terminal transfer log (JSON array, newest 200)
global.GRAFANA_INTERVAL = 20; // Ticks between segment writes (~1 min real-time)
global.GRAFANA_MONITOR_SEGMENT = 32; // Compact health summary (short keys, under 9KB)

// Diplomacy
global.AVOID_ALLIED_SECTORS = true; // Try not to claim rooms in allied sectors
global.COMBAT_SERVER = false; // If you'd like to declare everyone hostile
global.HOSTILES = []; // Manually set players as hostile
global.MANUAL_FRIENDS = ['kirk', 'WoodenRobot', 'Trollmones', 'giaco']; // Manually set players as friends (overrides COMBAT_SERVER)
global.NO_DIRECT_ATTACKS = ['0xDEADFEED']; // Manually set players that will not have their rooms sieged but still can be harassed
global.MANUAL_WAR_TARGETS = []; // Always-war list. Bypasses standing/qualification and is included in WAR_TARGETS even when otherwise at peace.
global.RAMPART_ACCESS = true // Allow friends and allies access through ramparts. Having this disabled does save CPU.
global.NAP_ALLIANCE = []; // Do not attack members of this alliance
global.FUNNEL_REQUESTS = false; // Whether to make energy funneling requests

// Remote Mining
global.REMOTE_MINING = true; // Whether we remote mine or not
global.REMOTE_DISTANCE_MAX = 65; // Max distance score per source (single-hauler service radius at RCL7+)
global.REMOTE_ROUTE_MAX = 3; // Max intel-weighted map hops for remote mining routes
global.REMOTE_ROUTE_PROBE_MAX = 8; // Max remote candidates considered per colony per refresh
global.REMOTE_ROUTE_PROBE_BUDGET = 3; // Empire-wide Game.map.findRoute calls for remotes per tick
global.REMOTE_LINEAR_MAX = 4; // Max linear room distance before route probe
global.REMOTE_SCORE_ROUTE_MULT = 20; // Estimate score multiplier per map hop
global.REMOTE_SCORE_ROUTE_BASE = 12; // Estimate score base offset
global.REMOTE_SCORE_SWAMP_PENALTY = 8; // Extra estimate score for swamp remotes
global.REMOTE_SCORE_PATH_MULT = 2; // Reject visible path scores above estimate * this (blocks winding paths)
global.REMOTE_NO_ROAD_SCORE_RATIO = 0.8; // Block high-score remotes without roads above MAX * ratio
global.REMOTE_CPU_DROP_RATIO = 0.5; // Drop a far remote whose energy/CPU stays under this fraction of the empire median
global.REMOTE_MAX_ROOMS_RCL6 = 1; // Max distinct remote rooms per RCL6 colony
global.REMOTE_MAX_ROOMS_RCL7 = 1; // Max distinct remote rooms per RCL7 colony
global.REMOTE_MAX_ROOMS_RCL8 = 2; // Max distinct remote rooms per RCL8 colony
global.REMOTE_REFRESH_STAGGER = 150; // Spread refreshRemoteRoomTargets across ticks
global.REMOTE_MINING_ROUTE_TTL = 1500; // miningRoutes cache TTL (ticks)
global.SK_MINING = false; // Do we SK mine
global.SK_MINING_LEVEL = 7; // What level do we do this (won't work before 7 atm)
global.SK_MINING_MAX_ROOMS = 2; // Cap per colony. RCL7 stays at 1; RCL8 uses 2 when CPU/bucket allow.

// Combat Settings
global.OFFENSIVE_OPERATIONS = false; // Room attacks (occupy / remote denial / siege). Harassment is independent.
global.OFFENSIVE_NUKES = false; // Escalate stalled roomDenial sieges with nukes
global.OFFENSIVE_NUKE_RESERVE = 1; // Keep this many loaded nukers available for MAD retaliation
global.OFFENSIVE_NUKE_COOLDOWN = 50000; // Ticks between proactive nuke launches (matches nuke land time)
global.OFFENSIVE_NUKE_MIN_WAVES = 12; // Escalate at the failed-siege wave cutoff
global.HARASSMENT_OPERATIONS = true; // Cheap longbows that raid threat remotes. Works when OFFENSIVE_OPERATIONS is false.
global.HARASSMENT_BUDGET_RATIO = 0.15; // Share of combat-ready rooms used as harasser cap
global.HARASSMENT_MAX = 3; // Hard cap on simultaneous harassers
global.REMOTE_DENIAL_MAX_WITH_HARASS = 1; // Fallback remote denial if harassment has no remotes
global.REMOTE_DENIAL_MAX_WITHOUT_HARASS = 3;
global.HOLD_SECTOR = true; // In-sector hostiles become the campaign (local police) and beat a far raid
global.NEW_SPAWN_DENIAL = false; // Also crush RCL<=3 war-target rooms outside our sectors (skips attack cooldown)
global.NCP_HOSTILE = false; // Always attack users of open source bots
global.ATTACK_COOLDOWN = 1500; //Time between attacks on a room
global.AVOID_ATTACKING_ALLIANCES = true; // Check LOAN and avoid attacking people in alliances
global.DEFENSIVE_BUBBLE = 1; // What range are we more aggressive

// Market Settings
global.BUY_ENERGY = true; // If true it will buy energy when above the buffer
global.BUY_ENERGY_CREDIT_BUFFER = 500000; // Stay above this to buy energy
global.CREDIT_BUFFER = 4000000; // Never spend below this; spendingAccount also keeps 50% of current credits
global.TERMINAL_ENERGY_BUFFER = 15000; // Floor retained after sends, trades, and tx costs
global.TERMINAL_ENERGY_TARGET = 35000; // Export-ready level (buffer + 10k send + tx headroom)
global.SELL_BOOSTS = true; // If we should sell spare boosts or not
global.SELL_POWER = true; // Sell power above the processing-room warehouse keep
global.SELL_ENERGY = false;
global.ARB_CREDIT_RESERVE = 5000000; // Credits kept back from crossed-book buys
global.ARB_CYCLE_CAP = 100000; // Max credits deployed on those buys per window
global.ARB_CYCLE_WINDOW = 1000; // Ticks before that cap resets

// Room Build
// Rampart levels
global.SPECIAL_RAMPARTS = 8; // What level do we build ramparts on important structures/controller/sources/on-ramps
global.PROTECT_STRUCTURES = true; // Rampart significant structures (tied to the above)
global.PROTECT_CONTROLLER = true; // Build ramparts around the controller
global.PROTECT_MINERAL = false; // Build ramparts around the mineral
global.PROTECT_SOURCES = false; // Build ramparts around the source
global.ROAD_LEVEL = 4 // What level to build roads
global.MAX_CONSTRUCTION_SITES_PER_ROOM = 5; // Per-room cap so one room cannot hog the global 100-site limit

// Manual Operations
global.MANUAL_OPERATIONS = []; // Manually set rooms to attack

// Signing and whatnot
global.SIGN_ROOMS = true;
global.OWNED_ROOM_SIGNS = [
    "SlothBot by Shibdib"
];

global.RESERVE_ROOM_SIGNS = [
    "Protected Territory - Unauthorized Entry Prohibited"
];

global.EXPLORED_ROOM_SIGNS = [
    "Explored by SlothBot"
];

global.ATTACK_ROOM_SIGNS = [
    "SlothBot"
];
