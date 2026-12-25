# Sloth Bot

Artificial Intelligence for the programming game Screeps.

This code is designed to function fine with no user interaction. It also uses flags to allow the user to guide it if
they desire.

For discussion or support message **Shibdib** on Discord.

_This was made as a way for me to learn JS, so excuse any horrible practices you may encounter. Slowly refactoring the
really ugly stuff._

Releases represent the "Stable" branch and are deemed working "good enough". Dev may contain some really bad bugs. 

## AI Management

This project is now largely AI managed, with some guidance from Shibdib. An AI analyst monitors the live bot, records findings and drafts fixes for review.

## Current Features
- Automated Room Building
- Automated Room Claiming
- Automated Room Defense
- Automated Boost Creation and Use
- Automated Market Interaction
- Automated Factory Code
- Automated Power Creep Code
- Alliance-aware targeting (see AVOID_ATTACKING_ALLIANCES and NAP_ALLIANCE in config.default.js)
- Manual Attack Target Designation (see MANUAL_OPERATIONS in config.default.js)
- Automated Attack Target Code 

## Setup

1. You either need to set up your IDE to use the grunt file to upload (HIGHLY RECOMMENDED) or manually separate the
   folders.
2. Modify the config.default.js file for your needs. Back up your edited settings before updating, because updates
   can overwrite config.default.js.

## Issues and Planned Work

Planned work and bugs are tracked in the issue tracker.

Please open issues and feel free to PR.
