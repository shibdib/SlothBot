/*
 * Copyright for Bob "Shibdib" Sardinia - See license file for more information,(c) 2023.
 */

// Public status speech. It is sent only when Memory.sayDebug is set, so normal
// operation makes no public say calls and writes no say state to memory.
function publicStatusSay(creep, text) {
    if (typeof Memory === 'undefined' || !Memory.sayDebug) return;
    if (!creep || typeof creep.say !== 'function') return;
    creep.say(text, true);
}

module.exports = publicStatusSay;
