// Proves every level layout can be cleared by a human, using the exact game physics
// (src/sim.js) and the game's own input rules.
//
// Levels are fixed layouts (seeded), so an unlucky combination of patterns would be
// unbeatable forever instead of for one attempt. This script explores every input
// sequence (tap / no tap on each 1/60s step), merging duplicate states, then walks back
// from the finish to mark which states can still clear the level.
//
// A person is not frame-perfect, so a level is rated by its TOLERANCE: the largest k
// such that a player who aims each tap at a moment, but may land it anywhere in the k
// steps from that moment, can still always clear it. 1 step = 16.7ms. k = 1 means some
// jump has to be frame-perfect. The 110ms early-tap buffer from GameScene is modelled:
// a tap while airborne still jumps on landing, or fires a jump orb on contact, if
// that happens within the buffer.
//
// Run: node scripts/check-levels.mjs        (all levels)
//      node scripts/check-levels.mjs 14 15  (just levels 14 and 15)
// Exits non-zero if a level is impossible or its tolerance is under its floor.
import { LEVELS } from '../src/levels.js';
import { World, Player, stepPlayer, FIXED_MS } from '../src/sim.js';
import { JUMP_BUFFER_MS } from '../src/input-rules.js';

// Frames (steps) a buffered tap stays live, counting the tap's own frame. Mirrors the
// scene's `time <= jumpBufferUntil` test with frames spaced FIXED_MS apart.
export const BUFFER_STEPS = Math.floor(JUMP_BUFFER_MS / FIXED_MS) + 1;
const MAX_K = 10;

function key(p, buf) {
  return (
    p.py.toFixed(3) + '|' + p.vy.toFixed(2) + '|' + (p.grounded ? 1 : 0) + (p.wasGrounded ? 1 : 0) +
    '|' + buf + '|' + [...p.usedOrbs].join(',') + '|' + [...p.usedPads].join(',')
  );
}

// One step with the scene's input rules. `buf` = buffered-tap steps left (0 = none).
function advance(world, p, buf, tap) {
  const q = p.clone();
  const fx = [];
  const live = tap ? BUFFER_STEPS : buf; // a fresh tap (re)arms the buffer
  // One buffered tap is spent by whichever it triggers first: a jump or an orb.
  if (!stepPlayer(world, q, { jump: live > 0, orb: live > 0 }, fx)) return null;
  const used = fx.includes('jump') || fx.some((e) => e && e.orb);
  return { p: q, buf: used ? 0 : Math.max(0, live - 1) };
}

export function analyse(levelIndex) {
  const world = new World(levelIndex);
  const start = { p: new Player(), buf: 0, kids: [null, null] };
  const layers = [new Map([[key(start.p, 0), start]])];
  for (let t = 0; ; t++) {
    world.step();
    if (world.finished) break;
    const next = new Map();
    for (const node of layers[t].values()) {
      for (const tap of [0, 1]) {
        const r = advance(world, node.p, node.buf, !!tap);
        if (!r) continue;
        const k = key(r.p, r.buf);
        if (!next.has(k)) next.set(k, { p: r.p, buf: r.buf, kids: [null, null] });
        node.kids[tap] = k;
      }
    }
    if (next.size === 0) return { ok: false, distance: world.distance };
    layers.push(next);
  }
  const T = layers.length - 1;

  // R_k: states from which a k-tolerant player still clears the level.
  function tolerant(k) {
    const R = new Array(T + 1);
    R[T] = new Set(layers[T].keys());
    for (let t = T - 1; t >= 0; t--) {
      R[t] = new Set();
      for (const [key0, node] of layers[t]) {
        if (node.kids[0] && R[t + 1].has(node.kids[0])) {
          R[t].add(key0); // waiting is safe
          continue;
        }
        // Aim a tap here: every landing step in [t, t+k-1] must stay in R.
        let cur = node;
        let ok = true;
        for (let j = 0; j < k; j++) {
          const tt = t + j;
          if (tt >= T) break; // the level ends inside the window
          if (!cur || !cur.kids[1] || !R[tt + 1].has(cur.kids[1])) {
            ok = false;
            break;
          }
          cur = cur.kids[0] ? layers[tt + 1].get(cur.kids[0]) : null;
        }
        if (ok) R[t].add(key0);
      }
    }
    return R[0].size > 0;
  }

  let k = 0;
  while (k < MAX_K && tolerant(k + 1)) k++;
  return { ok: true, tolerance: k, maxStates: Math.max(...layers.map((l) => l.size)) };
}

// Minimum tolerance per level: generous early, a little tighter late, never close to
// frame-perfect. Measured 2026-12-04: levels 1-10 sit at 7-10+, 11-20 at 6-7.
export function floorFor(i) {
  return i < 10 ? 6 : 5;
}

const isMain =
  typeof process !== 'undefined' && process.argv[1] && process.argv[1].endsWith('check-levels.mjs');
if (isMain) {
  const only = process.argv.slice(2).map((n) => parseInt(n, 10) - 1);
  const indices = only.length ? only : LEVELS.map((_, i) => i);
  let failed = 0;
  for (const i of indices) {
    const t0 = Date.now();
    const r = analyse(i);
    const name = LEVELS[i].name.padEnd(9);
    if (!r.ok) {
      failed++;
      console.log(`${name} IMPOSSIBLE: nothing survives past ${Math.round(r.distance)}px of ${LEVELS[i].goal}`);
      continue;
    }
    const bad = r.tolerance < floorFor(i);
    if (bad) failed++;
    const k = r.tolerance >= MAX_K ? MAX_K + '+' : String(r.tolerance);
    console.log(
      `${name} ok  tolerance ${k.padStart(3)} steps (${Math.round(r.tolerance * 16.7)}ms), ` +
        `floor ${floorFor(i)}${bad ? '  TOO TIGHT' : ''}  [${Date.now() - t0}ms]`
    );
  }
  process.exit(failed ? 1 : 0);
}
