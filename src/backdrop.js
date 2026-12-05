// The city-at-sunset backdrop shared by the menu and the game: stars, a sun, two
// skyline layers that drift at different speeds, a receding grid floor up to the
// horizon, and a beat-driven glow. All dim and behind everything else so text and
// hazards stay readable. Every scrolling layer is a tileSprite or one redrawn
// Graphics, so the whole backdrop costs a handful of draw calls.
import { BASE_W, BASE_H } from './config.js';
import { makeRng } from './sim.js';

const SKY_TOP = 0x0b0b16;
// The game's horizon. Star textures are this tall whichever scene makes them first, so
// the stars never depend on which screen loaded first.
const STAR_H = Math.round(BASE_H * 0.46);

export class Backdrop {
  // floorY: where the receding floor meets the front of the scene (the play floor in
  // the game, the bottom edge on the menu). horizon and sun default to the game's.
  constructor(scene, { accent, width, height, floorY, horizon = STAR_H, sun = { y: Math.round(height * 0.3), r: 66 } }) {
    this.scene = scene;
    this.accent = accent;
    this.floorY = floorY;
    this.horizon = horizon;
    this.parallax = [];

    const sky = scene.add.graphics().setDepth(-30);
    const mid = mix(0x150b2e, accent, 0.12);
    sky.fillGradientStyle(SKY_TOP, SKY_TOP, mid, mid, 1);
    sky.fillRect(0, 0, width, horizon);
    sky.fillGradientStyle(mid, mid, 0x09060f, 0x09060f, 1);
    sky.fillRect(0, horizon, width, height - horizon);

    makeTextures(scene);
    this.stars = ['atlas-stars-a', 'atlas-stars-b'].map((key) => {
      const s = scene.add.tileSprite(0, 0, width, horizon, key).setOrigin(0, 0).setDepth(-29);
      s.setAlpha(0.6);
      this.parallax.push({ go: s, f: 0.01 });
      return s;
    });

    this.buildSun(width / 2, sun.y, sun.r);

    const far = scene.add.tileSprite(0, horizon, width, 70, 'atlas-sky-far').setOrigin(0, 1).setDepth(-27.5);
    far.setTint(mix(0x120d24, accent, 0.16));
    this.parallax.push({ go: far, f: 0.03 });
    const near = scene.add.tileSprite(0, horizon, width, 100, 'atlas-sky-near').setOrigin(0, 1).setDepth(-27);
    near.setTint(mix(0x07050f, accent, 0.05));
    this.parallax.push({ go: near, f: 0.08 });
    const lit = scene.add.tileSprite(0, horizon, width, 100, 'atlas-sky-lit').setOrigin(0, 1).setDepth(-26.9);
    lit.setTint(mix(accent, 0xffffff, 0.35));
    lit.setAlpha(0.5);
    this.parallax.push({ go: lit, f: 0.08 });

    // Receding floor: fixed cross lines (drawn once) bunching toward the horizon, then
    // the sweeping fan lines (redrawn as you run), then a haze that hides the seam.
    const rows = scene.add.graphics().setDepth(-26.5);
    const H = floorY - horizon;
    for (let i = 1; i <= 16; i++) {
      const d = 1 + i * 0.45;
      rows.lineStyle(1.5, accent, 0.3 / Math.sqrt(d));
      const y = horizon + H / d;
      rows.beginPath();
      rows.moveTo(0, y);
      rows.lineTo(width, y);
      rows.strokePath();
    }
    this.floorFan = scene.add.graphics().setDepth(-26.4);
    const haze = scene.add.graphics().setDepth(-26.3);
    haze.fillGradientStyle(mid, mid, mid, mid, 0.95, 0.95, 0, 0);
    haze.fillRect(0, horizon, width, 46);
    scene.add.rectangle(width / 2, horizon, width, 2, accent, 0.45).setDepth(-26.2);

    this.pulseOverlay = scene.add.rectangle(0, 0, width, height, accent, 0).setOrigin(0, 0).setDepth(-25);
    this.setX(0);
  }

  // Place every scrolling layer for a scroll offset of `x` px. Each layer moves at its
  // own fraction of that: the further away, the slower.
  setX(x) {
    this.x = x;
    for (const l of this.parallax) l.go.tilePositionX = x * l.f;
    this.drawFloorFan();
  }

  // Stars twinkle slowly, the two layers out of phase. Callers skip this under
  // reduced motion.
  twinkle(time) {
    const s = Math.sin(time * 0.0012);
    this.stars[0].alpha = 0.6 + 0.3 * s;
    this.stars[1].alpha = 0.6 - 0.3 * s;
  }

  // Lines fanning out from the vanishing point that sweep sideways as the scene scrolls.
  drawFloorFan() {
    const g = this.floorFan;
    g.clear();
    const top = this.horizon;
    const H = this.floorY - top;
    const cx = BASE_W / 2;
    const S = 96; // spacing where the lines meet the floor
    const off = (this.x * 0.55) % S;
    g.lineStyle(1.5, this.accent, 0.26);
    for (let k = -34; k <= 34; k++) {
      const xb = cx + k * S - off;
      const spread = Math.abs(xb - cx);
      // Start where the line enters the screen, and never in the haze at the horizon.
      const t0 = Math.max(0.06, spread > cx ? cx / spread : 0);
      if (t0 >= 1) continue;
      g.beginPath();
      g.moveTo(cx + (xb - cx) * t0, top + H * t0);
      g.lineTo(xb, this.floorY);
      g.strokePath();
    }
  }

  buildSun(cx, cy, r) {
    const col = mix(this.accent, 0xff9d5c, 0.35);
    const g = this.scene.add.graphics().setDepth(-28);
    g.fillStyle(col, 0.5);
    const step = 4;
    for (let y = -r; y <= r; y += step) {
      if (y > r * 0.2 && Math.floor(y / step) % 2 === 0) continue; // outrun scanline gaps
      const hw = Math.sqrt(Math.max(0, r * r - y * y));
      g.fillRect(cx - hw, cy + y, hw * 2, step - 1);
    }
    try {
      if (g.postFX && g.postFX.addGlow) g.postFX.addGlow(col, 3, 0);
    } catch (e) {
      /* No WebGL postFX available; the plain fill still renders. */
    }
  }
}

// White textures for the stars and skylines, made once per page and tinted per scene.
// Seeded so the skyline is the same every visit. 960 wide = one screen, so the repeat
// never shows inside a single view.
function makeTextures(scene) {
  if (scene.textures.exists('atlas-sky-lit')) return;
  const W = BASE_W;
  const rand = makeRng(0x5eed1e5);
  const g = scene.make.graphics({ x: 0, y: 0, add: false });
  for (const key of ['atlas-stars-a', 'atlas-stars-b']) {
    g.clear();
    for (let i = 0; i < 40; i++) {
      const x = rand() * W;
      const y = rand() * (STAR_H - 30);
      const big = rand() < 0.2;
      g.fillStyle(0xffffff, big ? 0.9 : 0.35 + rand() * 0.4);
      g.fillRect(Math.round(x), Math.round(y), big ? 2 : 1, big ? 2 : 1);
    }
    g.generateTexture(key, W, STAR_H);
  }
  // Far skyline: lower, wider blocks.
  g.clear();
  g.fillStyle(0xffffff, 1);
  for (let x = 0; x < W; ) {
    const w = 26 + Math.floor(rand() * 44);
    const h = 18 + Math.floor(rand() * 46);
    g.fillRect(x, 70 - h, Math.min(w, W - x) + 1, h);
    x += w;
  }
  g.generateTexture('atlas-sky-far', W, 70);
  // Near skyline (silhouette) and its lit windows, laid out from the same buildings.
  const buildings = [];
  for (let x = 0; x < W; ) {
    const w = 30 + Math.floor(rand() * 50);
    const h = rand() < 0.15 ? 8 + Math.floor(rand() * 14) : 34 + Math.floor(rand() * 62);
    buildings.push({ x, w: Math.min(w, W - x), h });
    x += w + (rand() < 0.3 ? 6 + Math.floor(rand() * 18) : 0);
  }
  g.clear();
  g.fillStyle(0xffffff, 1);
  for (const b of buildings) {
    g.fillRect(b.x, 100 - b.h, b.w, b.h);
    if (b.h > 60 && rand() < 0.4) g.fillRect(b.x + b.w / 2 - 1, 100 - b.h - 10, 2, 10); // antenna
  }
  g.generateTexture('atlas-sky-near', W, 100);
  g.clear();
  g.fillStyle(0xffffff, 1);
  for (const b of buildings) {
    if (b.h < 30) continue;
    for (let y = 100 - b.h + 8; y < 96; y += 7) {
      for (let x = b.x + 5; x < b.x + b.w - 5; x += 6) {
        if (rand() < 0.16) g.fillRect(x, y, 2, 3);
      }
    }
  }
  g.generateTexture('atlas-sky-lit', W, 100);
  g.destroy();
}

export function mix(a, b, t) {
  const ar = (a >> 16) & 255, ag = (a >> 8) & 255, ab = a & 255;
  const br = (b >> 16) & 255, bg = (b >> 8) & 255, bb = b & 255;
  return (
    (Math.round(ar + (br - ar) * t) << 16) |
    (Math.round(ag + (bg - ag) * t) << 8) |
    Math.round(ab + (bb - ab) * t)
  );
}
