import { withDb } from './bg-db.js';
import { runDelayedRules, hasDelayedAutoRules } from './bg-rules.js';

// Wakes delayed auto rules (delete / save_close with a delay). The next due time comes
// from the DB, so every worker start re-derives it (refreshRuleTimers at boot) — nothing
// in memory has to survive a restart.
//   next due < 30s: setTimeout (the worker is awake handling the event that armed it)
//   otherwise:      chrome.alarms, which wakes a dead worker; Chrome's minimum is 30s
// The alarm is always armed too, as the fallback if the worker dies before a short timer fires.
const ALARM = 'tabsql-rules';
const ALARM_MIN_S = 30;
let timer = null;
let debounce = null;

function arm(secs) {
  clearTimeout(timer);
  chrome.alarms.clear(ALARM);
  if (secs == null) return;
  if (secs < ALARM_MIN_S) timer = setTimeout(tick, secs * 1000 + 250);
  chrome.alarms.create(ALARM, { when: Date.now() + Math.max(secs, ALARM_MIN_S) * 1000 + 250 });
}

async function tick() {
  let next = null;
  try {
    await withDb(async () => { next = await runDelayedRules(); });
  } catch (e) { console.error('rule timer:', e); }
  arm(next);
}

// Debounced so bursts (tab creation, rule saves) cost one evaluation.
export function refreshRuleTimers(delayMs = 2000) {
  clearTimeout(debounce);
  debounce = setTimeout(tick, delayMs);
}

// settle's rules hook: a new/changed tab may have come under a delayed rule, possibly
// due sooner than whatever is armed.
export async function refreshIfDelayed() {
  if (await hasDelayedAutoRules()) refreshRuleTimers(5000);
}

chrome.alarms.onAlarm.addListener(a => { if (a.name === ALARM) tick(); });
