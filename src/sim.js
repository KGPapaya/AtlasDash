// Pure simulation core for AtlasDash: no Phaser, no DOM. GameScene renders it; the
// level checker (scripts/check-levels.mjs) runs it headless in Node to prove every
// level layout can be cleared.
//
// The WORLD (obstacles, scroll, spawns, gravity portals, finish portal) is fully
// determined by the level index and the step count. It never depends on the player.
// That is what makes each level the same layout on every attempt (so it can be
// learned), lets practice mode fast-forward to a checkpoint, and lets the checker
// share one world across many candidate players.
//
// The PLAYER is a small plain object stepped against the world once per fixed
// 1/60s physics step. Collision rules are carried over unchanged from the original
// per-frame GameScene loop (same hurt boxes, same landing tolerance, same order).
import { LEVELS } from './levels.js';
import { BASE_W, BASE_H } from './config.js';

export const PLAYER_X = 160;
export const PLAYER_SIZE = 40;
export const HALF = PLAYER_SIZE / 2;
export const GROUND_HEIGHT = 60;
export const GROUND_TOP = BASE_H - GROUND_HEIGHT; // 480
export const CEILING_FLOOR = GROUND_HEIGHT; // inverted-gravity floor (mirror of GROUND_TOP)

// Constant fast scroll. Difficulty comes from obstacle TYPES, not speed.
export const SPEED = 620;
export const GRAVITY = 4300;
export const JUMP_V = -900; // apex ~87px (~2.2 blocks), airtime ~0.42s
export const SPIN_RATE = 600;
export const FIXED_DT = 1 / 60; // seconds per physics step (the tuned 60fps arc)
export const FIXED_MS = 1000 / 60;

export const BLOCK = 40; // grid / block unit
export const SPIKE_W = 40;
export const SPIKE_H = 40;
const LAND_EPS = 8; // tolerance separating a top-landing from a side hit

// Ride platforms + ceiling hazards, tuned to the measured jump arc (apex ~87px).
export const PLAT_LOW = 72; // standalone platform top = groundTop - 72 (ground-reachable)
export const PLAT_HIGH = 108; // high platform top = groundTop - 108 (step-reachable only)
export const PLAT_T = 18; // platform slab thickness
export const CEIL_CLEAR = 70; // safe run-lane height beneath a ceiling section
export const CEIL_TEETH = 26;

// Jump orb (mid-air second jump) and jump pad (super launch over a tall wall).
export const PAD_V = -1240;
export const PAD_H = 12;
export const ORB_R = 28;
export const GATE_W = 26; // gravity portal width

export const SPAWN_X = BASE_W + 20; // patterns appear just off the right edge

// mulberry32: tiny, fast, good enough for level layout. Same seed, same level.
export function makeRng(seed) {
  let a = seed >>> 0;
  return function rand() {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

// Seed per level. Optional `seed` on a level overrides it (lets a level be re-rolled
// without touching the others).
export function levelSeed(i) {
  const cfg = LEVELS[i];
  if (cfg && Number.isInteger(cfg.seed)) return cfg.seed;
  return (Math.imul(i + 1, 2654435761) ^ 0x5bd1e995) >>> 0;
}

// Same semantics as Phaser.Geom.Intersects.RectangleToRectangle (touching edges count).
function hit(ax, ay, aw, ah, bx, by, bw, bh) {
  if (aw <= 0 || ah <= 0 || bw <= 0 || bh <= 0) return false;
  return !(ax + aw < bx || ay + ah < by || ax > bx + bw || ay > by + bh);
}

export class World {
  constructor(levelIndex) {
    this.levelIndex = levelIndex;
    this.cfg = LEVELS[levelIndex];
    this.rand = makeRng(levelSeed(levelIndex));
    this.distance = 0;
    this.steps = 0;
    this.obstacles = [];
    this.nextId = 1;
    this.gravityDir = 1; // +1 normal (rest on ground), -1 inverted (rest on ceiling)
    this.portalX = null; // finish portal x once spawned
    this.portalSpawned = false;
    this.finished = false;
    // Renderer hooks. GameScene drains these after each step; headless runs ignore them.
    this.events = [];
    this.nextSpawnAt = this.between(this.cfg.gapMin, this.cfg.gapMax);
  }

  between(min, max) {
    return min + Math.floor(this.rand() * (max - min + 1));
  }

  pick(arr) {
    return arr[Math.floor(this.rand() * arr.length)];
  }

  progress() {
    return Math.max(0, Math.min(1, this.distance / this.cfg.goal));
  }

  // Advance the world one fixed step: scroll, trigger gravity portals, cull, scroll the
  // finish portal, then spawn by DISTANCE (not wall-clock), so pattern spacing is exact
  // regardless of frame rate or hitches.
  step() {
    const dx = SPEED * FIXED_DT;
    this.steps++;
    for (let i = this.obstacles.length - 1; i >= 0; i--) {
      const o = this.obstacles[i];
      o.x -= dx;
      if (o.type === 'gravportal' && !o.triggered && o.x + o.w / 2 <= PLAYER_X) {
        this.gravityDir = o.targetDir;
        o.triggered = true;
        this.events.push({ type: 'flip', o });
      }
      if (o.x + o.w < 0) {
        this.obstacles.splice(i, 1);
        this.events.push({ type: 'cull', o });
      }
    }

    if (this.portalSpawned) {
      this.portalX -= dx;
      if (this.portalX <= PLAYER_X) {
        this.finished = true;
        return;
      }
    }

    this.distance += dx;
    this.maybeSpawnPortal();
    while (!this.portalSpawned && this.distance >= this.nextSpawnAt) {
      const over = this.distance - this.nextSpawnAt; // keep exact spacing past the step
      const w = this.spawnPattern(this.pick(this.cfg.patterns), SPAWN_X - over);
      this.nextSpawnAt += w + this.between(this.cfg.gapMin, this.cfg.gapMax);
    }
  }

  maybeSpawnPortal() {
    if (this.portalSpawned) return;
    const remaining = this.cfg.goal - this.distance;
    if (remaining <= BASE_W - PLAYER_X) {
      this.portalSpawned = true;
      this.portalX = PLAYER_X + remaining; // reaches PLAYER_X exactly at the goal
      this.events.push({ type: 'portal' });
    }
  }

  push(o) {
    o.id = this.nextId++;
    this.obstacles.push(o);
    this.events.push({ type: 'spawn', o });
    return o;
  }

  // Returns the pattern's width in px (spacing to the next pattern starts after it).
  spawnPattern(key, x) {
    if (key === 'spike1') {
      this.spike(x);
      return SPIKE_W;
    }
    if (key === 'spike2') {
      this.spike(x);
      this.spike(x + SPIKE_W);
      return SPIKE_W * 2;
    }
    if (key === 'spike3') {
      this.spike(x);
      this.spike(x + SPIKE_W);
      this.spike(x + SPIKE_W * 2);
      return SPIKE_W * 3;
    }
    if (key === 'block') {
      const bw = this.between(60, 140);
      this.block(x, bw, BLOCK);
      return bw;
    }
    if (key === 'capped') {
      this.capped(x, BLOCK, 14); // short, clearable from the ground
      return BLOCK;
    }
    if (key === 'blockCapped') {
      // Platform then a tall spiked block: only clearable by jumping off the block.
      this.block(x, 80, BLOCK);
      this.capped(x + 160, 80, 24);
      return 160 + BLOCK;
    }
    if (key === 'blockSpike') {
      this.block(x, 80, BLOCK);
      this.spike(x + 80 + 120);
      return 80 + 120 + SPIKE_W;
    }
    if (key === 'platform') {
      // Low floating platform: jump on, ride at height, drop off.
      const bw = this.between(150, 200);
      this.platform(x, bw, PLAT_LOW);
      return bw;
    }
    if (key === 'highPlatform') {
      // A ground step, then a high platform you can only reach by jumping off it.
      this.block(x, 80, BLOCK);
      this.platform(x + 160, 160, PLAT_HIGH);
      return 320;
    }
    if (key === 'ceiling') {
      // Downward spikes from the top: pass under by staying grounded.
      const cw = this.between(240, 300);
      this.ceiling(x, cw);
      return cw;
    }
    if (key === 'orbGap') {
      // A spike pit too wide for one jump: jump, tap the orb mid-air, clear the rest.
      const n = 9;
      for (let i = 0; i < n; i++) this.spike(x + i * SPIKE_W);
      this.orb(x + 170, GROUND_TOP - 95);
      return n * SPIKE_W;
    }
    if (key === 'padWall') {
      // A wall too tall to jump: stay grounded onto the pad and get launched over it.
      this.pad(x, 64);
      this.capped(x + 200, 110, 20);
      return 240;
    }
    if (key === 'flipHop') {
      // Invert gravity, run on the ceiling, hop one ceiling spike, then restore.
      this.gravPortal(x + 40, -1);
      this.spike(x + 320, SPIKE_H, true);
      this.gravPortal(x + 620, 1);
      return 900;
    }
    if (key === 'flipLane') {
      // Invert gravity so the ceiling is the only lane past a near-full-height wall.
      this.gravPortal(x + 40, -1);
      for (let i = 0; i < 3; i++) this.capped(x + 320 + i * BLOCK, 316, 24); // 340 tall
      this.gravPortal(x + 560, 1);
      return 840;
    }
    this.spike(x);
    return SPIKE_W;
  }

  spike(x, h = SPIKE_H, inverted = false) {
    const top = inverted ? CEILING_FLOOR : GROUND_TOP - h;
    this.push({ type: 'spike', x, w: SPIKE_W, h, top, inverted });
  }

  block(x, w, h) {
    this.push({ type: 'block', x, w, h, top: GROUND_TOP - h });
  }

  capped(x, blockH, spikeH) {
    const h = blockH + spikeH;
    this.push({ type: 'capped', x, w: BLOCK, h, top: GROUND_TOP - h, blockH, spikeH });
  }

  platform(x, w, hAbove) {
    this.push({ type: 'platform', x, w, h: PLAT_T, top: GROUND_TOP - hAbove });
  }

  ceiling(x, w) {
    const lethalBottom = GROUND_TOP - CEIL_CLEAR;
    this.push({ type: 'ceiling', x, w, h: lethalBottom, top: 0, lethalBottom });
  }

  orb(cx, cy) {
    this.push({ type: 'orb', x: cx - ORB_R, w: ORB_R * 2, top: cy - ORB_R, cy });
  }

  pad(x, w) {
    this.push({ type: 'pad', x, w, h: PAD_H, top: GROUND_TOP - PAD_H });
  }

  gravPortal(x, dir) {
    this.push({
      type: 'gravportal',
      x: x - GATE_W / 2,
      w: GATE_W,
      top: CEILING_FLOOR,
      h: GROUND_TOP - CEILING_FLOOR,
      targetDir: dir,
      triggered: false,
    });
  }
}

export class Player {
  constructor() {
    this.py = GROUND_TOP - HALF; // player-center y
    this.vy = 0;
    this.grounded = true;
    this.wasGrounded = true;
    this.prevBottom = GROUND_TOP;
    this.spin = 0; // degrees (visual only)
    this.usedOrbs = new Set(); // orb ids already used on this pass
    this.usedPads = new Set();
  }

  clone() {
    const p = new Player();
    p.py = this.py;
    p.vy = this.vy;
    p.grounded = this.grounded;
    p.wasGrounded = this.wasGrounded;
    p.prevBottom = this.prevBottom;
    p.spin = this.spin;
    p.usedOrbs = new Set(this.usedOrbs);
    p.usedPads = new Set(this.usedPads);
    return p;
  }
}

// Forgiving 28x28 hurt box, independent of the cube's spin.
const HURT = HALF - 6;

// Step the player once against the (already stepped) world.
//   input.jump  jump if grounded (hold, or a buffered tap)
//   input.orb   activate an overlapped jump orb (tap or hold)
// fx, if given, collects 'land' | 'jump' | 'pad' | 'die' and {orb: o} for the renderer.
// Returns false when the player died this step.
export function stepPlayer(world, p, input, fx) {
  const h = FIXED_DT;
  const dir = world.gravityDir;
  p.vy += GRAVITY * dir * h;
  p.py += p.vy * h;
  if (dir === 1) {
    if (p.py < HALF) {
      p.py = HALF;
      p.vy = 0;
    }
  } else if (p.py > BASE_H - HALF) {
    p.py = BASE_H - HALF;
    p.vy = 0;
  }
  const bottom = p.py + HALF;
  const top = p.py - HALF;

  const hx = PLAYER_X - HURT;
  const hy = p.py - HURT;
  const hs = HURT * 2;
  const footL = PLAYER_X - (HALF - 2);
  const footR = PLAYER_X + (HALF - 2);
  let supportTop = GROUND_TOP;
  let supportBottom = CEILING_FLOOR;
  let dead = false;

  for (const o of world.obstacles) {
    if (o.type === 'spike') {
      // Lethal zone is the lower-center of the spike, so clearing the apex is safe.
      const hitW = Math.min(20, o.w * 0.5);
      const hitH = o.h * 0.55;
      const sx = o.x + (o.w - hitW) / 2;
      const sy = o.inverted ? CEILING_FLOOR : GROUND_TOP - hitH;
      if (hit(hx, hy, hs, hs, sx, sy, hitW, hitH)) dead = true;
    } else if (o.type === 'capped') {
      if (hit(hx, hy, hs, hs, o.x + 3, o.top + 3, o.w - 6, o.h - 6)) dead = true;
    } else if (o.type === 'block') {
      if (footR > o.x && footL < o.x + o.w) {
        if (p.prevBottom <= o.top + LAND_EPS) supportTop = Math.min(supportTop, o.top);
        else dead = true; // ran into the side
      }
    } else if (o.type === 'platform') {
      if (footR > o.x && footL < o.x + o.w) {
        if (p.prevBottom <= o.top + LAND_EPS) supportTop = Math.min(supportTop, o.top);
        else if (hy + hs > o.top && hy < o.top + o.h) dead = true; // side or underside
      }
    } else if (o.type === 'ceiling') {
      if (hit(hx, hy, hs, hs, o.x, 0, o.w, o.lethalBottom)) dead = true;
    }
    if (dead) {
      if (fx) fx.push('die');
      return false;
    }
  }

  if (dir === 1) {
    if (bottom >= supportTop) {
      p.py = supportTop - HALF;
      p.vy = 0;
      p.grounded = true;
    } else {
      p.grounded = false;
    }
  } else if (top <= supportBottom) {
    p.py = supportBottom + HALF;
    p.vy = 0;
    p.grounded = true;
  } else {
    p.grounded = false;
  }
  p.prevBottom = p.py + HALF;

  // Rotation: spin while airborne; snap to a clean quarter-turn on landing.
  if (!p.grounded) {
    p.spin += SPIN_RATE * dir * h;
  } else if (!p.wasGrounded) {
    p.spin = Math.round(p.spin / 90) * 90;
    if (fx) fx.push('land');
  }
  p.wasGrounded = p.grounded;

  // Input-driven actions against the settled state: pads, then orbs, then jump.
  const onGround =
    dir === 1 ? p.py + HALF >= GROUND_TOP - 16 : p.py - HALF <= CEILING_FLOOR + 16;
  for (const o of world.obstacles) {
    if (o.type === 'pad') {
      const overlapX = footR > o.x && footL < o.x + o.w;
      if (overlapX && onGround && !p.usedPads.has(o.id)) {
        p.vy = PAD_V * dir;
        p.grounded = false;
        p.usedPads.add(o.id);
        if (fx) fx.push('pad');
      } else if (!overlapX) {
        p.usedPads.delete(o.id);
      }
    }
  }
  for (const o of world.obstacles) {
    if (o.type === 'orb') {
      const over = hit(PLAYER_X - HURT, p.py - HURT, hs, hs, o.x, o.top, o.w, o.w);
      if (over && input.orb && !p.usedOrbs.has(o.id)) {
        p.vy = JUMP_V * dir;
        p.grounded = false;
        p.usedOrbs.add(o.id);
        if (fx) fx.push({ orb: o });
      } else if (!over) {
        p.usedOrbs.delete(o.id);
      }
    }
  }
  if (input.jump && p.grounded) {
    p.vy = JUMP_V * dir;
    p.grounded = false;
    if (fx) fx.push('jump');
  }
  return true;
}
