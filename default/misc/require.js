/*
 * Copyright for Bob "Shibdib" Sardinia - See license file for more information,(c) 2023.
 */

// Remember the tick this global was created on so heavy optional work
// (path network segment parse/build) can stay out of the post-upload settle window.
if (typeof Game !== 'undefined' && Game && global._bootTick === undefined) global._bootTick = Game.time;

require("globals")();
require("safeFind")();
require("globals.Helpers")();
require("prototype.creep");
require("prototype.creepCombat");
require("prototype.powerCreep");
require("prototype.roomPosition");
require("prototype.roomObject");
require("prototype.room");
require('module.pathFinder');

// Operations attach Creep/Observer prototypes used by military roles.
// Loaded from main.js loadLoopModules() so a global-reset parse tick does not
// also compile high-command + siege code. Boot tick does not run creeps.
