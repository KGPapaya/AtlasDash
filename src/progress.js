// Saved per-level progress (best %, cleared flag, lifetime attempts) plus the last
// level played, persisted to localStorage so the menu can show how far you got.
// Every read/write is wrapped: private mode or a full quota just means in-memory only.
import { LEVELS } from './levels.js';

const KEY = 'atlas-progress-v1';

function blank() {
  return {
    best: LEVELS.map(() => 0), // 0..100, normal mode only
    cleared: LEVELS.map(() => false),
    attempts: LEVELS.map(() => 0),
    last: 0,
  };
}

function load() {
  const p = blank();
  try {
    const raw = JSON.parse(localStorage.getItem(KEY) || 'null');
    if (raw && typeof raw === 'object') {
      for (let i = 0; i < LEVELS.length; i++) {
        if (raw.best && isFinite(raw.best[i])) p.best[i] = Math.max(0, Math.min(100, Math.floor(raw.best[i])));
        if (raw.cleared) p.cleared[i] = raw.cleared[i] === true;
        if (raw.attempts && isFinite(raw.attempts[i])) p.attempts[i] = Math.max(0, Math.floor(raw.attempts[i]));
      }
      if (isFinite(raw.last)) p.last = Math.max(0, Math.min(LEVELS.length - 1, Math.floor(raw.last)));
    }
  } catch (e) {
    /* corrupt or unavailable: start fresh */
  }
  return p;
}

const state = load();

function save() {
  try {
    localStorage.setItem(KEY, JSON.stringify(state));
  } catch (e) {
    /* in-memory only */
  }
}

export const progress = {
  best(i) {
    return state.best[i] || 0;
  },
  cleared(i) {
    return !!state.cleared[i];
  },
  attempts(i) {
    return state.attempts[i] || 0;
  },
  last() {
    return state.last;
  },
  clearedCount() {
    return state.cleared.filter(Boolean).length;
  },
  setLast(i) {
    state.last = i;
    save();
  },
  addAttempt(i) {
    state.attempts[i] = (state.attempts[i] || 0) + 1;
    save();
  },
  // Record a finished run (death or clear). Returns true when pct beats the old best.
  record(i, pct, cleared) {
    const p = Math.max(0, Math.min(100, Math.floor(pct)));
    const isBest = p > (state.best[i] || 0);
    if (isBest) state.best[i] = p;
    if (cleared) state.cleared[i] = true;
    save();
    return isBest;
  },
};
