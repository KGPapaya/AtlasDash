/* global Phaser */
import { LEVELS } from '../levels.js';
import { audio } from '../audio.js';
import { progress } from '../progress.js';
import { JUMP_BUFFER_MS } from '../input-rules.js';
import { BASE_W, BASE_H, SS_LADDER, getSS, setSS, isCalibrated, setCalibrated } from '../config.js';
import {
  World,
  Player,
  stepPlayer,
  makeRng,
  PLAYER_X,
  PLAYER_SIZE,
  HALF,
  GROUND_HEIGHT,
  GROUND_TOP,
  CEILING_FLOOR,
  SPEED,
  FIXED_MS,
  BLOCK,
  PLAT_T,
  CEIL_TEETH,
  ORB_R,
} from '../sim.js';

// Adaptive supersample probe thresholds. Promote (sharper) only while comfortably
// above PROMOTE; demote (safety net, always on) the moment we sit below DEMOTE. The
// gap is hysteresis so it never oscillates. PROBE_WINDOW frames of actual gameplay are
// averaged per decision (~2.5s at 60fps) so a single hitch never flips the tier.
const FPS_PROMOTE = 58;
const FPS_DEMOTE = 50;
const PROBE_WINDOW = 150;

// Physics runs on a FIXED 1/60s timestep (src/sim.js), decoupled from the display
// refresh rate, and rendered positions are interpolated between the last two steps, so
// the jump arc is identical on 60/120/144Hz and motion stays smooth on any monitor.
const MAX_CATCHUP = 40; // ms; caps catch-up at ~2 steps/frame (anti-spiral + anti-tunnel)

// Retry flow: after a death the next attempt starts by itself (tap to skip the wait).
const RESPAWN_MS = 900;
const PRACTICE_RESPAWN_MS = 550;
const RETRY_GUARD_MS = 220; // ignore taps this soon after death so the fatal tap can't skip

// Practice checkpoints: dropped automatically while you run, only where it is safe to
// respawn (standing on the floor, nothing in the next CP_CLEAR_AHEAD px).
const CP_SPACING = 1100; // px between checkpoints (~1.8s of running)
const CP_CLEAR_AHEAD = 220;

const COLOR_BG = 0x0b0b16;
const COLOR_PLAYER = 0x2ee6ff;
const COLOR_PLAYER_EDGE = 0x0a3d4a; // dark cube outline (defined icon edge)
const COLOR_PLAYER_INNER = 0xbff6ff; // lighter inner detail square
const COLOR_GROUND = 0x12121c;
const COLOR_SPIKE = 0xff2e63;
const COLOR_SPIKE_EDGE = 0xff6f9c; // lightened spike outline so teeth read as defined triangles
const COLOR_BLOCK_FILL = 0x1a1a2e;
const COLOR_BLOCK_LINE = 0xffffff;
const COLOR_PORTAL = 0x39ff6a;
const COLOR_ORB = 0xffe14d;
const COLOR_PAD = 0xff7ad9;
const COLOR_INVERT = 0xb14dff; // gravity-invert portal (violet)
const COLOR_RESTORE = 0x2b8cff; // gravity-restore portal (blue)
const COLOR_CHECKPOINT = 0x39ff6a;
const COLOR_BAR = 0x2ee6ff;
const COLOR_BAR_BG = 0x191926;
const COLOR_ICON = 0x9fb0d0;

// One-time hints, shown above the first one of each in a run until you have cleared a
// level that uses it (spike: level 1 only, first few attempts).
const HINTS = {
  spike: 'Tap or press Space to jump',
  orb: 'Tap inside the ring to jump again',
  pad: 'Stay on the floor. The pad launches you',
  flip: 'Gates flip gravity. Tap still jumps',
};
const HINT_PATTERNS = { orb: ['orbGap'], pad: ['padWall'], flip: ['flipHop', 'flipLane'] };
const HINT_MAX_ATTEMPTS = 5; // stop nagging after this many saved attempts on a level

function prefersReducedMotion() {
  try {
    return !!(window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches);
  } catch (e) {
    return false;
  }
}

// Bottom-right HUD buttons, right to left. Hit-tested in the scene pointerdown so a tap
// on them never doubles as a jump.
// Hit areas are 56x52 world units: about 40x38 CSS px on a small landscape phone
// (the canvas is scaled to ~0.72 there), close to the 44px touch-target guideline,
// and they sit on the ground band so they never cover the play area.
const BTN_Y = BASE_H - 26;
const BTN_W = 56;
const BTN_H = 52;
const BTN_STEP = 58; // centre-to-centre spacing, right to left

export class GameScene extends Phaser.Scene {
  constructor() {
    super('GameScene');
  }

  init(data) {
    data = data || {};
    this.levelIndex = typeof data.level === 'number' ? data.level : 0;
    this.cfg = LEVELS[this.levelIndex];
    this.attempts = typeof data.attempts === 'number' ? data.attempts : 0;
    this.practice = !!data.practice;
    this.checkpoint = data.checkpoint || null; // practice: { steps, distance, player }
    this.autostart = !!data.autostart;
    this.gameState = 'ready';
    this.paused = false;
    this.resumeGuard = false;
    this.pointerJustDown = false;
    this.pointerHeld = false;
    this.heldPointers = new Set(); // ids of fingers/mouse buttons currently down
    this.jumpBufferUntil = 0;
    this.frameTime = 0;
    this.deadAt = 0;
    this.runInputs = 0;
    this.world = null;
    this.player = null;
    this.views = new Map(); // obstacle id -> { o, px, gos: [{ go, dx }] }
    this.portalView = null;
    this.acc = 0;
    this.prevPy = GROUND_TOP - HALF;
    this.prevSpin = 0;
    this.prevPortalX = 0;
    this.prevDist = 0;
    this.startDist = 0;
    this.lastCpDist = 0;
    this.cpMarker = null;
    this.hinted = new Set();
  }

  create() {
    const width = BASE_W;
    const height = BASE_H;
    this.accent = this.cfg.accent || COLOR_BAR;
    this.textRes = getSS(); // rasterize HUD/banner text at backing density so it stays crisp
    // Reduced motion: no screen shake, no full-screen flashes or beat pulsing.
    this.calm = prefersReducedMotion();
    progress.setLast(this.levelIndex);

    // Adaptive supersample: render the 960x540 world across the current backing store.
    this.cameras.main.setZoom(getSS());
    this.cameras.main.centerOn(BASE_W / 2, BASE_H / 2);
    this._fpsFrames = 0;
    this._fpsAccum = 0;

    this.buildBackdrop(width, height);

    const gridKey = 'atlas-grid-w';
    if (!this.textures.exists(gridKey)) {
      const g = this.make.graphics({ x: 0, y: 0, add: false });
      g.lineStyle(1, 0xffffff, 1);
      g.strokeRect(0, 0, BLOCK, BLOCK);
      g.generateTexture(gridKey, BLOCK, BLOCK);
      g.destroy();
    }

    // "Attempt N" sits in the world at the start line and scrolls away as you run.
    this.attemptLabel = this.add
      .text(width / 2, GROUND_TOP * 0.42, '', {
        fontFamily: 'Arial, sans-serif',
        fontSize: '22px',
        color: '#33405e',
        resolution: this.textRes,
      })
      .setOrigin(0.5)
      .setDepth(-5);

    this.add
      .rectangle(width / 2, GROUND_TOP + GROUND_HEIGHT / 2, width, GROUND_HEIGHT, COLOR_GROUND)
      .setDepth(-9);
    // Floor grid: the ground band scrolls with the world instead of sitting static.
    this.groundGrid = this.add
      .tileSprite(0, GROUND_TOP, width, GROUND_HEIGHT, gridKey)
      .setOrigin(0, 0)
      .setAlpha(0.16)
      .setDepth(-8);
    this.groundGrid.setTint(this.accent);
    this.groundLine = this.add.rectangle(width / 2, GROUND_TOP, width, 4, this.accent).setDepth(-7);
    this.addGlow(this.groundLine, this.accent, 4);

    if (this.cfg.gravity) {
      // Mirror the ground at the top. This band is the floor when gravity is inverted.
      this.add.rectangle(width / 2, GROUND_HEIGHT / 2, width, GROUND_HEIGHT, COLOR_GROUND).setDepth(-9);
      this.ceilGrid = this.add
        .tileSprite(0, 0, width, GROUND_HEIGHT, gridKey)
        .setOrigin(0, 0)
        .setAlpha(0.16)
        .setDepth(-8);
      this.ceilGrid.setTint(this.accent);
      this.ceilLine = this.add.rectangle(width / 2, CEILING_FLOOR, width, 4, this.accent).setDepth(-7);
      this.addGlow(this.ceilLine, this.accent, 4);
    }

    // Player cube: cyan body, dark outline, lighter inner square, as a container so it
    // can spin and squash as one crisp vector unit.
    const body = this.add
      .rectangle(0, 0, PLAYER_SIZE, PLAYER_SIZE, COLOR_PLAYER)
      .setStrokeStyle(4, COLOR_PLAYER_EDGE, 1);
    const inner = this.add
      .rectangle(0, 0, PLAYER_SIZE * 0.42, PLAYER_SIZE * 0.42, COLOR_PLAYER_INNER, 0.95)
      .setStrokeStyle(2, COLOR_PLAYER_EDGE, 0.8);
    this.playerGo = this.add.container(PLAYER_X, GROUND_TOP - HALF, [body, inner]);
    this.playerGo.setSize(PLAYER_SIZE, PLAYER_SIZE);
    this.addGlow(this.playerGo, COLOR_PLAYER, 6);

    if (!this.textures.exists('spark')) {
      const sg = this.make.graphics({ x: 0, y: 0, add: false });
      sg.fillStyle(0xffffff, 1);
      sg.fillCircle(8, 8, 8);
      sg.generateTexture('spark', 16, 16);
      sg.destroy();
    }
    this.trailEmitter = this.add
      .particles(0, 0, 'spark', {
        lifespan: 420,
        speedX: { min: -660, max: -560 }, // stream left at ~world speed for a wake
        speedY: { min: -22, max: 22 },
        scale: { start: 1.0, end: 0 },
        alpha: { start: 0.7, end: 0 },
        tint: COLOR_PLAYER,
        frequency: 8,
        blendMode: 'ADD',
      })
      .setDepth(-1);
    this.trailEmitter.startFollow(this.playerGo);
    this.trailEmitter.stop();

    // Landing dust: a small puff kicked back off the surface you land on. One emitter
    // per surface direction (floor puffs go up-left, ceiling puffs down-left), reused.
    const dust = (angle) => ({
      lifespan: 300,
      speed: { min: 60, max: 170 },
      angle,
      scale: { start: 0.45, end: 0 },
      alpha: { start: 0.6, end: 0 },
      tint: this.accent,
      blendMode: 'ADD',
      emitting: false,
    });
    this.dustFloor = this.add.particles(0, 0, 'spark', dust({ min: 195, max: 250 })).setDepth(-1);
    this.dustCeil = this.add.particles(0, 0, 'spark', dust({ min: 110, max: 165 })).setDepth(-1);

    // HUD: progress bar with a tick at your best run, level name, live % and best %.
    this.add.rectangle(16, 10, width - 32, 6, COLOR_BAR_BG).setOrigin(0, 0).setDepth(5);
    this.progressBar = this.add.rectangle(16, 10, width - 32, 6, this.accent).setOrigin(0, 0).setDepth(5);
    this.progressBar.scaleX = 0;
    const best = progress.best(this.levelIndex);
    this.bestTick = this.add
      .rectangle(16 + (width - 32) * (best / 100), 7, 3, 12, 0xffffff, 0.9)
      .setOrigin(0.5, 0)
      .setDepth(6)
      .setVisible(!this.practice && best > 0 && best < 100);
    this.levelLabel = this.add
      .text(16, 22, this.cfg.name + (this.practice ? '   Practice' : ''), {
        fontFamily: 'Arial, sans-serif',
        fontSize: '18px',
        color: '#ffffff',
        resolution: this.textRes,
      })
      .setDepth(5);
    this.percentLabel = this.add
      .text(width - 16, 22, '0%', { fontFamily: 'Arial, sans-serif', fontSize: '18px', color: '#ffffff', resolution: this.textRes })
      .setOrigin(1, 0)
      .setDepth(5);
    this.bestLabel = this.add
      .text(width - 16, 44, '', { fontFamily: 'Arial, sans-serif', fontSize: '13px', color: '#9fb0d0', resolution: this.textRes })
      .setOrigin(1, 0)
      .setDepth(5);
    this.refreshBestLabel();

    this.banner = this.add
      .text(width / 2, height / 2, '', {
        fontFamily: 'Arial, sans-serif',
        fontSize: '30px',
        color: '#ffffff',
        align: 'center',
        lineSpacing: 8,
        resolution: this.textRes,
      })
      .setOrigin(0.5)
      .setDepth(10);
    this.bigBanner = this.add
      .text(width / 2, height * 0.4, '', {
        fontFamily: 'Arial, sans-serif',
        fontSize: '64px',
        fontStyle: 'bold',
        color: '#ffffff',
        align: 'center',
        // Dark outline keeps the result legible over the bright sun behind it.
        stroke: '#0b0b16',
        strokeThickness: 10,
        resolution: this.textRes,
      })
      .setOrigin(0.5)
      .setDepth(10)
      .setVisible(false);
    // Dark panel behind banner text so it never sits straight on the sun or skyline.
    this.bannerPanel = this.add.graphics().setDepth(9).setVisible(false);

    this.spaceKey = this.input.keyboard.addKey(Phaser.Input.Keyboard.KeyCodes.SPACE);
    this.upKey = this.input.keyboard.addKey(Phaser.Input.Keyboard.KeyCodes.UP);
    this.escKey = this.input.keyboard.addKey(Phaser.Input.Keyboard.KeyCodes.ESC);
    this.menuKey = this.input.keyboard.addKey(Phaser.Input.Keyboard.KeyCodes.M);
    this.pauseKey = this.input.keyboard.addKey(Phaser.Input.Keyboard.KeyCodes.P);
    this.input.keyboard.addCapture('SPACE,UP,ESC,M,P');
    this.input.keyboard.on('keydown', () => audio.resume());
    this.input.on('pointerdown', (pointer) => {
      audio.resume();
      // The camera is zoomed by SS, so pointer.x/y live in canvas space; map them into
      // world space before hit-testing the HUD buttons (identity when SS === 1).
      const wp = this.cameras.main.getWorldPoint(pointer.x, pointer.y);
      if (this.muteHit && this.muteHit.getBounds().contains(wp.x, wp.y)) {
        audio.toggleMute();
        this.drawMuteIcon();
        return;
      }
      if (this.fsHit && this.fsHit.getBounds().contains(wp.x, wp.y)) {
        this.scale.toggleFullscreen();
        return;
      }
      if (this.pauseHit && this.pauseHit.getBounds().contains(wp.x, wp.y)) {
        if (this.paused) this.resumeGame();
        else this.pauseGame();
        return;
      }
      if (this.paused) {
        this.resumeGame();
        return;
      }
      this.pointerJustDown = true;
      this.heldPointers.add(pointer.id);
      this.pointerHeld = true;
    });
    // Track every finger separately (main.js enables 3 touch pointers), so a player
    // who holds with one thumb and taps with the other keeps a correct hold. Clear a
    // finger on its own release or focus loss instead of polling activePointer.isDown,
    // which can stay stuck "down" when a click is released outside the canvas (that
    // made one click bounce forever).
    const releaseHold = (pointer) => {
      this.heldPointers.delete(pointer.id);
      this.pointerHeld = this.heldPointers.size > 0;
    };
    this.input.on('pointerup', releaseHold);
    this.input.on('pointerupoutside', releaseHold);
    // Losing focus or hiding the tab mid-run pauses instead of letting you die blind.
    const onBlur = () => {
      this.heldPointers.clear();
      this.pointerHeld = false;
      this.spaceKey.reset();
      this.upKey.reset();
      this.pauseGame();
    };
    this.game.events.on(Phaser.Core.Events.BLUR, onBlur);
    this.game.events.on(Phaser.Core.Events.HIDDEN, onBlur);
    this.events.once(Phaser.Scenes.Events.SHUTDOWN, () => {
      this.game.events.off(Phaser.Core.Events.BLUR, onBlur);
      this.game.events.off(Phaser.Core.Events.HIDDEN, onBlur);
      this.time.paused = false;
      this.tweens.resumeAll();
    });

    this.createButtons();
    this.updateHud();
    this.setDecorX(0);
    this.applyCameraFx();

    if (this.autostart) {
      this.startRun();
    } else {
      const mode = this.practice ? '\nPractice: checkpoints on, best % not saved' : '';
      this.showBanner(this.cfg.name + mode + '\nPress Space or Tap to start\nEsc for menu');
    }
  }

  update(time, delta) {
    this.frameTime = time;
    if (Phaser.Input.Keyboard.JustDown(this.escKey) || Phaser.Input.Keyboard.JustDown(this.menuKey)) {
      this.toMenu();
      return;
    }
    const pauseTap = Phaser.Input.Keyboard.JustDown(this.pauseKey);
    const justPressed =
      Phaser.Input.Keyboard.JustDown(this.spaceKey) ||
      Phaser.Input.Keyboard.JustDown(this.upKey) ||
      this.pointerJustDown;
    this.pointerJustDown = false;

    if (this.paused) {
      if (pauseTap || justPressed) this.resumeGame();
      return;
    }
    if (pauseTap && this.gameState === 'running') {
      this.pauseGame();
      return;
    }

    // pointerHeld is maintained by explicit pointer/blur events (see create) so a
    // released or focus-lost pointer can never read as a permanent hold.
    let holding = this.pointerHeld || this.spaceKey.isDown || this.upKey.isDown;
    let pressed = justPressed;
    if (this.resumeGuard) {
      // After unpausing, ignore the key/tap that resumed until it is let go.
      if (!holding) this.resumeGuard = false;
      holding = false;
      pressed = false;
    }

    this.pulseBackground();

    if (this.gameState === 'running') {
      if (pressed) {
        this.jumpBufferUntil = time + JUMP_BUFFER_MS;
      }
      if (pressed || holding) this.runInputs++;
      // Fixed-timestep accumulator: step physics in constant 1/60 slices, then render
      // everything interpolated between the last two steps.
      this.acc += Math.min(delta, MAX_CATCHUP);
      while (this.acc >= FIXED_MS && this.gameState === 'running') {
        this.capturePrev();
        this.stepOnce(time, holding);
        this.acc -= FIXED_MS;
      }
      const alpha = this.gameState === 'running' ? Math.min(this.acc / FIXED_MS, 1) : 1;
      this.present(alpha);
      if (this.gameState === 'running') {
        this.scrollDecor(Math.min(delta, MAX_CATCHUP));
        this.perfProbe();
      }
    } else if (pressed) {
      this.handleMenuPress(time);
    }
  }

  // One fixed physics step: world first (it never depends on the player), then the
  // player against it, then render-side effects for whatever happened.
  stepOnce(time, holding) {
    const w = this.world;
    w.step();
    this.drainWorldEvents();
    if (w.finished) {
      this.completeLevel();
      return;
    }
    const fx = [];
    // A held button or a recent tap (the buffer) can fire a jump or a jump orb.
    const live = holding || time <= this.jumpBufferUntil;
    const alive = stepPlayer(w, this.player, { jump: live, orb: live }, fx);
    for (const e of fx) {
      if (e === 'land') {
        this.squashStretch(1.16, 0.86);
        this.landDust();
        audio.land();
      } else if (e === 'jump') {
        this.jumpBufferUntil = 0;
        this.squashStretch(0.86, 1.16);
        audio.jump();
      } else if (e === 'pad') {
        this.burst(PLAYER_X, this.player.py, COLOR_PAD, 18, 300, 460);
        audio.pad();
      } else if (e && e.orb) {
        this.jumpBufferUntil = 0; // the tap is spent on the orb
        const ov = this.views.get(e.orb.id);
        if (ov) {
          // Pop, then dim: a spent orb should stop looking like a target.
          const core = ov.gos[0].go;
          core.setScale(1.4);
          this.tweens.add({ targets: core, scale: 1, alpha: 0.35, duration: 200, ease: 'Quad.out' });
          if (ov.ring) ov.ring.setVisible(false);
          ov.ring = null;
        }
        this.burst(e.orb.x + e.orb.w / 2, e.orb.top + e.orb.w / 2, COLOR_ORB, 14, 200, 420);
        audio.orb();
      }
    }
    if (!alive) {
      this.die();
      return;
    }
    this.updateHud();
    if (this.practice) this.maybeCheckpoint();
  }

  drainWorldEvents() {
    const w = this.world;
    for (const e of w.events) {
      if (e.type === 'spawn') this.makeView(e.o);
      else if (e.type === 'cull') this.destroyView(e.o);
      else if (e.type === 'portal') this.spawnPortalView(w.portalX);
      else if (e.type === 'flip') {
        const pc = e.o.targetDir === -1 ? COLOR_INVERT : COLOR_RESTORE;
        this.burst(PLAYER_X, this.player.py, pc, 26, 280, 560);
        // Tint the backdrop only: a full-screen flash here hid the next hazard at the
        // exact moment the player has to read it.
        this.tintPulse(pc);
        audio.flip();
      }
    }
    w.events.length = 0;
  }

  // Practice: drop a checkpoint every CP_SPACING px, but only on the floor (or the
  // ceiling floor when flipped) with a clear runway, so a respawn is never a trap.
  maybeCheckpoint() {
    const w = this.world;
    const p = this.player;
    if (w.distance - this.lastCpDist < CP_SPACING || !p.grounded) return;
    const onFloor = w.gravityDir === 1 ? p.py + HALF === GROUND_TOP : p.py - HALF === CEILING_FLOOR;
    if (!onFloor || w.portalSpawned) return;
    for (const o of w.obstacles) {
      if (o.x < PLAYER_X + CP_CLEAR_AHEAD && o.x + o.w > PLAYER_X - HALF - 10) return;
    }
    this.lastCpDist = w.distance;
    this.checkpoint = { steps: w.steps, distance: w.distance, player: p.clone() };
    this.placeCheckpointMarker(w.distance);
    this.burst(PLAYER_X, p.py, COLOR_CHECKPOINT, 10, 140, 380);
    audio.checkpoint();
  }

  placeCheckpointMarker(dist) {
    if (!this.cpMarker) {
      const y = this.world.gravityDir === 1 ? GROUND_TOP - 8 : CEILING_FLOOR + 8;
      this.cpMarker = this.add.rectangle(PLAYER_X, y, 14, 14, COLOR_CHECKPOINT, 0.9).setDepth(1);
      this.cpMarker.setAngle(45);
      this.addGlow(this.cpMarker, COLOR_CHECKPOINT, 4);
    }
    this.cpMarker.y = this.world.gravityDir === 1 ? GROUND_TOP - 8 : CEILING_FLOOR + 8;
    this.cpMarkerDist = dist;
  }

  // Adaptive resolution: average real in-game FPS over a window, then step the
  // supersample up (sharper) only while the device sustains a smooth rate, or down
  // (safety) if it drops. Promotion stops once calibrated; demotion stays armed.
  perfProbe() {
    const fps = this.game.loop.actualFps;
    if (!isFinite(fps) || fps <= 0) return;
    this._fpsFrames++;
    this._fpsAccum += fps;
    if (this._fpsFrames < PROBE_WINDOW) return;
    const avg = this._fpsAccum / this._fpsFrames;
    this._fpsFrames = 0;
    this._fpsAccum = 0;

    const idx = SS_LADDER.indexOf(getSS());
    if (avg < FPS_DEMOTE && idx > 0) {
      this.applySS(SS_LADDER[idx - 1]); // struggling: drop a tier
      setCalibrated(true); // the tier below this is the ceiling
    } else if (!isCalibrated() && avg >= FPS_PROMOTE && idx < SS_LADDER.length - 1) {
      this.applySS(SS_LADDER[idx + 1]); // headroom: try sharper, re-measure next window
    } else if (!isCalibrated()) {
      setCalibrated(true); // stable at the current tier: lock it in
    }
  }

  // Switch the live backing-store resolution. World coordinates are unchanged.
  applySS(ss) {
    setSS(ss);
    this.scale.setGameSize(BASE_W * ss, BASE_H * ss);
    this.cameras.main.setZoom(ss);
    this.cameras.main.centerOn(BASE_W / 2, BASE_H / 2);
    this.textRes = ss;
    for (const t of [this.attemptLabel, this.levelLabel, this.percentLabel, this.bestLabel, this.banner, this.bigBanner]) {
      if (t) t.setResolution(ss);
    }
    this._fpsFrames = 0;
    this._fpsAccum = 0;
  }

  // Snapshot the interpolated quantities BEFORE a physics step so present() can render
  // the smooth in-between position.
  capturePrev() {
    this.prevPy = this.player.py;
    this.prevSpin = this.player.spin;
    this.prevPortalX = this.world.portalX;
    this.prevDist = this.world.distance;
    for (const v of this.views.values()) v.px = v.o.x;
  }

  present(alpha) {
    const p = this.player;
    this.playerGo.y = this.prevPy + (p.py - this.prevPy) * alpha;
    this.playerGo.angle = this.prevSpin + (p.spin - this.prevSpin) * alpha;
    for (const v of this.views.values()) {
      const x = v.px + (v.o.x - v.px) * alpha;
      for (const part of v.gos) part.go.x = x + part.dx;
      // Fade a hint out once it passes the player, so it never pops off at the edge.
      if (v.hint) v.hint.go.setAlpha(Phaser.Math.Clamp((x + v.hint.dx - 40) / (PLAYER_X - 40), 0, 1));
    }
    if (this.portalView && this.world.portalX != null) {
      const px = this.prevPortalX == null ? this.world.portalX : this.prevPortalX;
      this.portalView.x = px + (this.world.portalX - px) * alpha;
    }
    const dist = this.prevDist + (this.world.distance - this.prevDist) * alpha;
    this.attemptLabel.x = BASE_W / 2 - (dist - this.startDist);
    if (this.cpMarker) this.cpMarker.x = PLAYER_X - (dist - this.cpMarkerDist);
  }

  // Scroll the decoration by wall-clock delta (it carries no collision).
  scrollDecor(ms) {
    this.setDecorX(this.decorX + SPEED * (ms / 1000));
  }

  // Place every scrolling decorative layer for a scroll offset of `x` px. Each layer
  // moves at its own fraction of the world speed: the further away, the slower.
  setDecorX(x) {
    this.decorX = x;
    if (this.groundGrid) this.groundGrid.tilePositionX = x;
    if (this.ceilGrid) this.ceilGrid.tilePositionX = x;
    for (const l of this.parallax) l.go.tilePositionX = x * l.f;
    this.drawFloorFan();
  }

  // Receding floor between the horizon and the play floor: fixed cross lines plus
  // lines fanning out from the vanishing point that sweep sideways as you run.
  drawFloorFan() {
    const g = this.floorFan;
    if (!g) return;
    g.clear();
    const top = this.horizon;
    const H = GROUND_TOP - top;
    const cx = BASE_W / 2;
    const S = 96; // spacing where the lines meet the play floor
    const off = (this.decorX * 0.55) % S;
    g.lineStyle(1.5, this.accent, 0.26);
    for (let k = -34; k <= 34; k++) {
      const xb = cx + k * S - off;
      const spread = Math.abs(xb - cx);
      // Start where the line enters the screen, and never in the haze at the horizon.
      const t0 = Math.max(0.06, spread > cx ? cx / spread : 0);
      if (t0 >= 1) continue;
      g.beginPath();
      g.moveTo(cx + (xb - cx) * t0, top + H * t0);
      g.lineTo(xb, GROUND_TOP);
      g.strokePath();
    }
  }

  // Drive the on-beat flash from the real audio scheduler so it lands on the kick.
  pulseBackground() {
    const ph = audio.beatPhase ? audio.beatPhase() : 0;
    const flash = ph > 0 && !this.calm ? 1 - ph : 0; // bright on the downbeat, decaying to the next
    if (this.pulseOverlay) this.pulseOverlay.alpha = 0.06 * flash;
    // Jump orbs breathe on the beat so they read as "tap here" from across the screen.
    for (const v of this.views.values()) {
      if (!v.ring) continue;
      v.ring.setScale(1 + 0.28 * flash);
      v.ring.setAlpha(0.25 + 0.6 * flash);
    }
    const lineA = 0.7 + 0.3 * flash;
    if (this.groundLine) this.groundLine.fillAlpha = lineA;
    if (this.ceilLine) this.ceilLine.fillAlpha = lineA;
    if (this.portalCore) this.portalCore.fillAlpha = 0.5 + 0.45 * flash;
    // Stars twinkle slowly, the two layers out of phase.
    if (this.stars && !this.calm) {
      const s = Math.sin(this.time.now * 0.0012);
      this.stars[0].alpha = 0.6 + 0.3 * s;
      this.stars[1].alpha = 0.6 - 0.3 * s;
    }
  }

  // Subtle squash/stretch (visual only; never touches the hurt box).
  squashStretch(sx, sy) {
    if (this.squashTween) this.squashTween.stop();
    this.playerGo.setScale(sx, sy);
    this.squashTween = this.tweens.add({
      targets: this.playerGo,
      scaleX: 1,
      scaleY: 1,
      duration: 150,
      ease: 'Back.out',
    });
  }

  handleMenuPress(time) {
    if (this.gameState === 'ready') {
      this.startRun();
    } else if (this.gameState === 'dead') {
      if (time - this.deadAt >= RETRY_GUARD_MS) this.retry();
    } else if (this.gameState === 'complete') {
      this.scene.restart({ level: this.levelIndex + 1 });
    } else if (this.gameState === 'practiceDone') {
      this.scene.restart({ level: this.levelIndex, autostart: true });
    } else if (this.gameState === 'won') {
      this.scene.restart({ level: 0 });
    }
  }

  retry() {
    if (this.respawnTimer) this.respawnTimer.remove(false);
    this.scene.restart({
      level: this.levelIndex,
      attempts: this.attempts,
      autostart: true,
      practice: this.practice,
      checkpoint: this.practice ? this.checkpoint : null,
    });
  }

  toMenu() {
    audio.stopMusic();
    const next = this.gameState === 'complete' ? this.levelIndex + 1 : this.levelIndex;
    this.scene.start('MenuScene', { sel: next, practice: this.practice });
  }

  startRun() {
    this.gameState = 'running';
    this.world = new World(this.levelIndex);
    this.player = new Player();
    this.world.events.length = 0;
    if (this.checkpoint) this.fastForward(this.checkpoint);
    this.prevPy = this.player.py;
    this.prevSpin = this.player.spin;
    this.prevPortalX = this.world.portalX;
    this.prevDist = this.world.distance;
    this.startDist = this.world.distance;
    this.lastCpDist = this.world.distance;
    this.acc = 0;
    this.jumpBufferUntil = 0;
    this.attempts += 1;
    if (!this.practice) progress.addAttempt(this.levelIndex);
    this.attemptLabel.setText((this.practice ? 'Practice attempt ' : 'Attempt ') + this.attempts);
    this.playerGo.setVisible(true);
    this.updateHud();
    this.present(1);
    this.hideBanner();
    if (this.trailEmitter) this.trailEmitter.start();
    audio.startMusic();
  }

  // Practice respawn: replay the (player-independent) world to the checkpoint step with
  // no rendering, build views only for what is on screen, then restore the player.
  fastForward(cp) {
    const w = this.world;
    while (w.steps < cp.steps) w.step();
    w.events.length = 0;
    for (const o of w.obstacles) this.makeView(o);
    if (w.portalSpawned) this.spawnPortalView(w.portalX);
    this.player = cp.player.clone();
    this.playerGo.y = this.player.py;
    this.playerGo.angle = this.player.spin;
    this.placeCheckpointMarker(cp.distance);
    this.setDecorX(w.distance);
  }

  // ---- obstacle views (render-only mirrors of the sim's obstacle data) ----------------

  makeView(o) {
    const gos = [];
    let ring = null;
    if (o.type === 'spike') {
      const w = o.w;
      const h = o.h;
      const tri = o.inverted
        ? this.add.triangle(o.x, o.top, 0, 0, w, 0, w / 2, h, COLOR_SPIKE).setOrigin(0, 0)
        : this.add.triangle(o.x, o.top, 0, h, w, h, w / 2, 0, COLOR_SPIKE).setOrigin(0, 0);
      tri.setStrokeStyle(2, COLOR_SPIKE_EDGE, 1);
      this.addGlow(tri, COLOR_SPIKE, 3);
      gos.push({ go: tri, dx: 0 });
    } else if (o.type === 'block' || o.type === 'platform') {
      const h = o.type === 'platform' ? PLAT_T : o.h;
      const rect = this.add.rectangle(o.x, o.top, o.w, h, COLOR_BLOCK_FILL).setOrigin(0, 0);
      rect.setStrokeStyle(2, COLOR_BLOCK_LINE, 1);
      this.addGlow(rect, COLOR_BLOCK_LINE, 2);
      gos.push({ go: rect, dx: 0 });
    } else if (o.type === 'capped') {
      const w = o.w;
      const sh = o.spikeH;
      const rect = this.add
        .rectangle(o.x, GROUND_TOP - o.blockH, w, o.blockH, COLOR_BLOCK_FILL)
        .setOrigin(0, 0);
      rect.setStrokeStyle(2, COLOR_SPIKE, 1);
      const s1 = this.add.triangle(o.x, o.top, 0, sh, w / 2, sh, w / 4, 0, COLOR_SPIKE).setOrigin(0, 0);
      const s2 = this.add
        .triangle(o.x + w / 2, o.top, 0, sh, w / 2, sh, w / 4, 0, COLOR_SPIKE)
        .setOrigin(0, 0);
      s1.setStrokeStyle(2, COLOR_SPIKE_EDGE, 1);
      s2.setStrokeStyle(2, COLOR_SPIKE_EDGE, 1);
      this.addGlow(rect, COLOR_SPIKE, 2);
      gos.push({ go: rect, dx: 0 }, { go: s1, dx: 0 }, { go: s2, dx: w / 2 });
    } else if (o.type === 'ceiling') {
      const bodyH = o.lethalBottom - CEIL_TEETH;
      const body = this.add.rectangle(o.x, 0, o.w, bodyH, COLOR_BLOCK_FILL).setOrigin(0, 0);
      body.setStrokeStyle(2, COLOR_SPIKE, 0.9);
      this.addGlow(body, COLOR_SPIKE, 2);
      gos.push({ go: body, dx: 0 });
      const n = Math.max(1, Math.round(o.w / 30));
      const step = o.w / n;
      for (let i = 0; i < n; i++) {
        const tooth = this.add
          .triangle(o.x + i * step, bodyH, 0, 0, step, 0, step / 2, CEIL_TEETH, COLOR_SPIKE)
          .setOrigin(0, 0);
        tooth.setStrokeStyle(2, COLOR_SPIKE_EDGE, 1);
        gos.push({ go: tooth, dx: i * step });
      }
    } else if (o.type === 'orb') {
      const c = this.add.circle(o.x + ORB_R, o.cy, ORB_R, COLOR_ORB, 0.22);
      c.setStrokeStyle(3, COLOR_ORB, 1);
      this.addGlow(c, COLOR_ORB, 4);
      gos.push({ go: c, dx: ORB_R });
      ring = this.add.circle(o.x + ORB_R, o.cy, ORB_R + 8);
      ring.setStrokeStyle(2, COLOR_ORB, 1);
      ring.setAlpha(this.calm ? 0.5 : 0.25);
      gos.push({ go: ring, dx: ORB_R });
    } else if (o.type === 'pad') {
      const rect = this.add.rectangle(o.x, o.top, o.w, o.h, COLOR_PAD).setOrigin(0, 0);
      this.addGlow(rect, COLOR_PAD, 5);
      gos.push({ go: rect, dx: 0 });
    } else if (o.type === 'gravportal') {
      const color = o.targetDir === -1 ? COLOR_INVERT : COLOR_RESTORE;
      const gate = this.add.rectangle(o.x + o.w / 2, o.top + o.h / 2, o.w, o.h, color, 0.18);
      gate.setStrokeStyle(3, color, 1);
      this.addGlow(gate, color, 6);
      gos.push({ go: gate, dx: o.w / 2 });
    }
    const v = { o, px: o.x, gos, ring, hint: null };
    this.views.set(o.id, v);
    this.maybeHint(o, v);
  }

  destroyView(o) {
    const v = this.views.get(o.id);
    if (!v) return;
    for (const part of v.gos) {
      this.tweens.killTweensOf(part.go);
      part.go.destroy();
    }
    this.views.delete(o.id);
  }

  spawnPortalView(x) {
    if (this.portalView) return;
    const h = GROUND_TOP * 0.86;
    const gate = this.add.rectangle(0, 0, 26, h, COLOR_PORTAL, 0.18).setOrigin(0.5, 1);
    gate.setStrokeStyle(3, COLOR_PORTAL, 1);
    this.addGlow(gate, COLOR_PORTAL, 6); // on the gate only: a glow on the container lit it solid
    // Thin bright core that throbs on the beat (pulseBackground).
    const core = this.add.rectangle(0, -8, 2, h - 16, 0xd8ffe2, 0.75).setOrigin(0.5, 1);
    const view = this.add.container(x, GROUND_TOP, [gate, core]);
    this.portalView = view;
    this.portalCore = core;
    // Sparks rising off the gate. They are given the world's scroll speed so they travel
    // with the portal instead of streaming off it.
    this.portalFx = this.add
      .particles(0, 0, 'spark', {
        lifespan: 700,
        speedX: { min: -SPEED - 50, max: -SPEED + 50 },
        speedY: { min: -150, max: -40 },
        scale: { start: 0.7, end: 0 },
        alpha: { start: 1, end: 0 },
        tint: 0xc8ffd6, // paler than the gate so the sparks read against it
        blendMode: 'ADD',
        frequency: 22,
        emitZone: { type: 'random', source: new Phaser.Geom.Rectangle(-34, -h, 68, h) },
      })
      .setDepth(1);
    this.portalFx.startFollow(view);
  }

  // Gravity flip feedback: a colour wash over the backdrop only (depth below every
  // obstacle), so the hazards ahead stay fully visible.
  tintPulse(color) {
    if (this.calm) return;
    const r = this.add.rectangle(0, 0, BASE_W, BASE_H, color, 0.3).setOrigin(0, 0).setDepth(-6);
    this.tweens.add({ targets: r, alpha: 0, duration: 320, ease: 'Quad.out', onComplete: () => r.destroy() });
  }

  landDust() {
    const inv = this.world.gravityDir === -1;
    const em = inv ? this.dustCeil : this.dustFloor;
    if (em) em.explode(6, PLAYER_X - 8, this.player.py + (inv ? -HALF : HALF));
  }

  // Crash: the cube breaks into four quarters that fly back and tumble under gravity,
  // then settle on whichever surface is the floor and fade.
  shatter() {
    const go = this.playerGo;
    const q = PLAYER_SIZE / 2;
    const a0 = go.angle;
    const rad = Phaser.Math.DegToRad(a0);
    const cos = Math.cos(rad);
    const sin = Math.sin(rad);
    const dir = this.world.gravityDir;
    const T = 0.75; // seconds
    for (const [ox, oy] of [[-1, -1], [1, -1], [-1, 1], [1, 1]]) {
      const lx = (ox * q) / 2;
      const ly = (oy * q) / 2;
      const x0 = PLAYER_X + lx * cos - ly * sin;
      const y0 = go.y + lx * sin + ly * cos;
      const shard = this.add
        .rectangle(x0, y0, q, q, COLOR_PLAYER)
        .setStrokeStyle(3, COLOR_PLAYER_EDGE, 1)
        .setAngle(a0)
        .setDepth(2);
      const vx = ox * Phaser.Math.Between(80, 200) - 140; // thrown back by the impact
      const vy = (oy * Phaser.Math.Between(50, 150) - 300) * dir; // popped up, against gravity
      const spin = Phaser.Math.Between(-600, 600);
      const g = 1500 * dir;
      this.tweens.addCounter({
        from: 0,
        to: 1,
        duration: T * 1000,
        onUpdate: (tw) => {
          const k = tw.getValue();
          const t = k * T;
          let y = y0 + vy * t + 0.5 * g * t * t;
          y = dir === 1 ? Math.min(y, GROUND_TOP - q / 2) : Math.max(y, CEILING_FLOOR + q / 2);
          shard.x = x0 + vx * t;
          shard.y = y;
          shard.angle = a0 + spin * t;
          shard.alpha = 1 - k * k;
        },
        onComplete: () => shard.destroy(),
      });
    }
  }

  // ---- run outcomes -------------------------------------------------------------------

  die() {
    this.gameState = 'dead';
    this.deadAt = this.frameTime;
    audio.die();
    audio.stopMusic();
    if (this.trailEmitter) this.trailEmitter.stop();
    if (this.portalFx) this.portalFx.stop();
    this.burst(PLAYER_X, this.player.py, COLOR_SPIKE, 32, 360, 720);
    this.burst(PLAYER_X, this.player.py, COLOR_PLAYER, 14, 220, 720);
    this.shatter();
    this.playerGo.setVisible(false);
    if (!this.calm) this.cameras.main.shake(320, 0.02);
    this.flashCam(160, 0xff2e63);
    try {
      if (!this.calm && navigator.vibrate) navigator.vibrate(35); // Android buzz on crash
    } catch (e) {
      /* vibration unsupported */
    }

    const pct = Math.floor(this.world.progress() * 100);
    let isBest = false;
    if (!this.practice) {
      isBest = progress.record(this.levelIndex, pct, false) && pct > 0;
      if (isBest) audio.newBest();
      this.refreshBestLabel();
    }
    this.showBig(pct + '%', isBest ? 'New best!' : '');

    // A run with no input at all means nobody is playing: wait for a press instead of
    // looping attempts forever.
    if (this.runInputs > 0) {
      this.respawnTimer = this.time.delayedCall(this.practice ? PRACTICE_RESPAWN_MS : RESPAWN_MS, () => this.retry());
    } else {
      this.showBanner('\n\n\nPress Space or Tap to retry\nEsc for menu');
    }
  }

  completeLevel() {
    audio.complete();
    audio.stopMusic();
    if (this.trailEmitter) this.trailEmitter.stop();
    if (this.portalFx) this.portalFx.stop();
    this.burst(PLAYER_X, this.player.py, this.accent, 54, 380, 900);
    this.flashCam(200, 0xffffff);
    this.progressBar.scaleX = 1;
    this.percentLabel.setText('100%');
    if (this.practice) {
      this.gameState = 'practiceDone';
      this.showBanner(this.cfg.name + ' practice clear\nSpace or Tap: play it for real\nEsc for menu');
      return;
    }
    progress.record(this.levelIndex, 100, true);
    this.refreshBestLabel();
    const tries = 'Cleared on attempt ' + this.attempts;
    if (this.levelIndex + 1 < LEVELS.length) {
      this.gameState = 'complete';
      this.showBanner(
        this.cfg.name + ' complete\n' + tries + '\nSpace or Tap: ' + LEVELS[this.levelIndex + 1].name + '\nEsc for menu'
      );
    } else {
      this.gameState = 'won';
      this.showBanner('AtlasDash complete\nYou cleared every level\nSpace or Tap to play again\nEsc for menu');
    }
  }

  pauseGame() {
    if (this.gameState !== 'running' || this.paused) return;
    this.paused = true;
    this.time.paused = true;
    this.tweens.pauseAll();
    if (this.trailEmitter) this.trailEmitter.pause();
    if (this.portalFx) this.portalFx.pause();
    audio.pauseMusic();
    this.showBanner('Paused\nTap, Space or P to resume\nEsc for menu');
    this.drawPauseIcon();
  }

  resumeGame() {
    if (!this.paused) return;
    this.paused = false;
    this.time.paused = false;
    this.tweens.resumeAll();
    if (this.trailEmitter) this.trailEmitter.resume();
    if (this.portalFx) this.portalFx.resume();
    audio.resumeMusic();
    this.hideBanner();
    this.drawPauseIcon();
    this.acc = 0;
    this.jumpBufferUntil = 0;
    this.heldPointers.clear();
    this.pointerHeld = false;
    this.resumeGuard = true;
  }

  updateHud() {
    const pct = this.world ? this.world.progress() : 0;
    this.progressBar.scaleX = pct;
    this.percentLabel.setText(Math.floor(pct * 100) + '%');
  }

  refreshBestLabel() {
    if (this.practice) {
      this.bestLabel.setText('Practice');
      return;
    }
    const best = progress.best(this.levelIndex);
    this.bestLabel.setText(progress.cleared(this.levelIndex) ? 'Cleared' : best > 0 ? 'Best ' + best + '%' : '');
    if (this.bestTick) {
      this.bestTick.x = 16 + (BASE_W - 32) * (best / 100);
      this.bestTick.setVisible(best > 0 && best < 100);
    }
  }

  flashCam(ms, color) {
    if (this.calm) return;
    this.cameras.main.flash(ms, (color >> 16) & 255, (color >> 8) & 255, color & 255);
  }

  // First-run teaching: label the first spike / orb / pad / gravity gate of a run, for
  // players who have not yet cleared a level that uses it. The label rides with the
  // obstacle as one of its view parts.
  maybeHint(o, v) {
    let key = null;
    if (o.type === 'spike' && !o.inverted) key = 'spike';
    else if (o.type === 'orb') key = 'orb';
    else if (o.type === 'pad') key = 'pad';
    else if (o.type === 'gravportal' && o.targetDir === -1) key = 'flip';
    if (!key || this.hinted.has(key)) return;
    if (!this.practice && progress.attempts(this.levelIndex) > HINT_MAX_ATTEMPTS) return;
    if (key === 'spike') {
      if (this.levelIndex !== 0 || progress.cleared(0)) return;
    } else {
      const pats = HINT_PATTERNS[key];
      const learned = LEVELS.some((L, i) => progress.cleared(i) && L.patterns.some((p) => pats.includes(p)));
      if (learned) return;
    }
    this.hinted.add(key);
    let dx = o.w / 2;
    let y = GROUND_TOP - 70;
    if (key === 'orb') y = o.top - 16;
    else if (key === 'pad') y = GROUND_TOP - 170;
    else if (key === 'flip') y = CEILING_FLOOR + 60;
    const t = this.add
      .text(o.x + dx, y, HINTS[key], {
        fontFamily: 'Arial, sans-serif',
        fontSize: '18px',
        fontStyle: 'bold',
        color: '#ffffff',
        stroke: '#0b0b16',
        strokeThickness: 6,
        resolution: this.textRes,
      })
      .setOrigin(0.5, key === 'flip' ? 0 : 1)
      .setDepth(4);
    const part = { go: t, dx };
    v.gos.push(part);
    v.hint = part;
  }

  addGlow(obj, color, strength) {
    try {
      if (obj.postFX && obj.postFX.addGlow) obj.postFX.addGlow(color, strength, 0);
    } catch (e) {
      /* No WebGL postFX available; the plain fill still renders. */
    }
  }

  // Synthwave backdrop, back to front: gradient sky, twinkling stars, outrun sun, two
  // skyline layers that drift at different speeds, a receding grid floor up to the
  // horizon, and a beat-driven glow. All dim and behind the play plane so hazards stay
  // readable. Every scrolling layer is a tileSprite or one redrawn Graphics, so the
  // whole backdrop costs a handful of draw calls.
  buildBackdrop(width, height) {
    const horizon = Math.round(height * 0.46);
    this.horizon = horizon;
    this.decorX = 0;
    this.parallax = [];
    const sky = this.add.graphics().setDepth(-30);
    const mid = mix(0x150b2e, this.accent, 0.12);
    sky.fillGradientStyle(COLOR_BG, COLOR_BG, mid, mid, 1);
    sky.fillRect(0, 0, width, horizon);
    sky.fillGradientStyle(mid, mid, 0x09060f, 0x09060f, 1);
    sky.fillRect(0, horizon, width, height - horizon);

    this.makeBackdropTextures(horizon);
    this.stars = ['atlas-stars-a', 'atlas-stars-b'].map((key) => {
      const s = this.add.tileSprite(0, 0, width, horizon, key).setOrigin(0, 0).setDepth(-29);
      s.setAlpha(0.6);
      this.parallax.push({ go: s, f: 0.01 });
      return s;
    });

    this.buildSun(width / 2, Math.round(height * 0.3), 66);

    const far = this.add.tileSprite(0, horizon, width, 70, 'atlas-sky-far').setOrigin(0, 1).setDepth(-27.5);
    far.setTint(mix(0x120d24, this.accent, 0.16));
    this.parallax.push({ go: far, f: 0.03 });
    const near = this.add.tileSprite(0, horizon, width, 100, 'atlas-sky-near').setOrigin(0, 1).setDepth(-27);
    near.setTint(mix(0x07050f, this.accent, 0.05));
    this.parallax.push({ go: near, f: 0.08 });
    const lit = this.add.tileSprite(0, horizon, width, 100, 'atlas-sky-lit').setOrigin(0, 1).setDepth(-26.9);
    lit.setTint(mix(this.accent, 0xffffff, 0.35));
    lit.setAlpha(0.5);
    this.parallax.push({ go: lit, f: 0.08 });

    // Receding floor: fixed cross lines (drawn once) bunching toward the horizon, then
    // the sweeping fan lines (redrawn as you run), then a haze that hides the seam.
    const rows = this.add.graphics().setDepth(-26.5);
    const H = GROUND_TOP - horizon;
    for (let i = 1; i <= 16; i++) {
      const d = 1 + i * 0.45;
      rows.lineStyle(1.5, this.accent, 0.3 / Math.sqrt(d));
      const y = horizon + H / d;
      rows.beginPath();
      rows.moveTo(0, y);
      rows.lineTo(width, y);
      rows.strokePath();
    }
    this.floorFan = this.add.graphics().setDepth(-26.4);
    const haze = this.add.graphics().setDepth(-26.3);
    haze.fillGradientStyle(mid, mid, mid, mid, 0.95, 0.95, 0, 0);
    haze.fillRect(0, horizon, width, 46);
    this.add.rectangle(width / 2, horizon, width, 2, this.accent, 0.45).setDepth(-26.2);

    this.pulseOverlay = this.add
      .rectangle(0, 0, width, height, this.accent, 0)
      .setOrigin(0, 0)
      .setDepth(-25);
  }

  // White textures for the stars and skylines, made once per page and tinted per level.
  // Seeded so the skyline is the same every visit. 960 wide = one screen, so the repeat
  // never shows inside a single view.
  makeBackdropTextures(horizon) {
    if (this.textures.exists('atlas-sky-lit')) return;
    const W = BASE_W;
    const rand = makeRng(0x5eed1e5);
    const g = this.make.graphics({ x: 0, y: 0, add: false });
    for (const key of ['atlas-stars-a', 'atlas-stars-b']) {
      g.clear();
      for (let i = 0; i < 40; i++) {
        const x = rand() * W;
        const y = rand() * (horizon - 30);
        const big = rand() < 0.2;
        g.fillStyle(0xffffff, big ? 0.9 : 0.35 + rand() * 0.4);
        g.fillRect(Math.round(x), Math.round(y), big ? 2 : 1, big ? 2 : 1);
      }
      g.generateTexture(key, W, horizon);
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

  buildSun(cx, cy, r) {
    const col = mix(this.accent, 0xff9d5c, 0.35);
    const g = this.add.graphics().setDepth(-28);
    g.fillStyle(col, 0.5);
    const step = 4;
    for (let y = -r; y <= r; y += step) {
      if (y > r * 0.2 && Math.floor(y / step) % 2 === 0) continue; // outrun scanline gaps
      const hw = Math.sqrt(Math.max(0, r * r - y * y));
      g.fillRect(cx - hw, cy + y, hw * 2, step - 1);
    }
    this.addGlow(g, col, 3);
  }

  // One-shot particle burst at (x,y); cleans itself up after the particles fade.
  burst(x, y, color, count, speed = 260, lifespan = 600) {
    const e = this.add
      .particles(x, y, 'spark', {
        lifespan,
        speed: { min: speed * 0.25, max: speed },
        scale: { start: 0.95, end: 0 },
        alpha: { start: 1, end: 0 },
        tint: color,
        blendMode: 'ADD',
        emitting: false,
      })
      .setDepth(3);
    e.explode(count);
    this.time.delayedCall(lifespan + 80, () => e.destroy());
  }

  // Camera-level grading: one cheap full-screen pass each. Gated for canvas fallback.
  applyCameraFx() {
    try {
      const cam = this.cameras.main;
      if (!cam.postFX) return;
      if (cam.postFX.addBloom) cam.postFX.addBloom(0xffffff, 1, 1, 1.1, 0.55, 4);
      if (cam.postFX.addVignette) cam.postFX.addVignette(0.5, 0.52, 0.78, 0.4);
      if (cam.postFX.addColorMatrix) cam.postFX.addColorMatrix().saturate(0.2);
    } catch (e) {
      /* No WebGL postFX available; plain fills still render. */
    }
  }

  showBanner(text) {
    this.banner.setText(text).setVisible(true);
    this.layoutBannerPanel();
  }

  hideBanner() {
    this.banner.setVisible(false);
    this.bigBanner.setVisible(false);
    this.layoutBannerPanel();
  }

  // Size the dark panel to cover whichever banner texts are showing.
  layoutBannerPanel() {
    const g = this.bannerPanel;
    if (!g) return;
    g.clear();
    let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
    for (const t of [this.banner, this.bigBanner]) {
      if (!t.visible || !t.text.trim()) continue;
      x0 = Math.min(x0, t.x - t.width / 2);
      x1 = Math.max(x1, t.x + t.width / 2);
      y0 = Math.min(y0, t.y - t.height / 2);
      y1 = Math.max(y1, t.y + t.height / 2);
    }
    if (x0 === Infinity) {
      g.setVisible(false);
      return;
    }
    const px = 34;
    const py = 18;
    g.fillStyle(0x07060d, 0.62);
    g.fillRoundedRect(x0 - px, y0 - py, x1 - x0 + px * 2, y1 - y0 + py * 2, 16);
    g.lineStyle(1.5, this.accent, 0.35);
    g.strokeRoundedRect(x0 - px, y0 - py, x1 - x0 + px * 2, y1 - y0 + py * 2, 16);
    g.setVisible(true);
  }

  // Big centred result after a death: the % reached, plus an optional callout.
  showBig(text, sub) {
    this.bigBanner.setText(sub ? text + '\n' + sub : text).setVisible(true);
    this.bigBanner.setFontSize(sub ? 52 : 64);
    this.bigBanner.setColor(sub ? '#39ff6a' : '#ffffff');
    this.bigBanner.setScale(0.7);
    this.tweens.add({ targets: this.bigBanner, scale: 1, duration: 220, ease: 'Back.out' });
    this.layoutBannerPanel();
  }

  // ---- HUD buttons: mute, fullscreen, pause (bottom-right, right to left) -------------

  createButtons() {
    let x = BASE_W - 30;
    this.muteX = x;
    this.muteG = this.add.graphics().setDepth(6);
    this.muteHit = this.add.rectangle(x, BTN_Y, BTN_W, BTN_H, 0x000000, 0.001).setDepth(6);
    this.drawMuteIcon();
    x -= BTN_STEP;
    // Fullscreen only where the browser supports the Fullscreen API (iPhone Safari does
    // not; those players use Add to Home Screen instead).
    if (this.scale.fullscreen && this.scale.fullscreen.available) {
      this.fsX = x;
      this.fsG = this.add.graphics().setDepth(6);
      this.fsHit = this.add.rectangle(x, BTN_Y, BTN_W, BTN_H, 0x000000, 0.001).setDepth(6);
      this.drawFullscreenIcon();
      x -= BTN_STEP;
    }
    this.pauseX = x;
    this.pauseG = this.add.graphics().setDepth(6);
    this.pauseHit = this.add.rectangle(x, BTN_Y, BTN_W, BTN_H, 0x000000, 0.001).setDepth(6);
    this.drawPauseIcon();
  }

  drawMuteIcon() {
    const g = this.muteG;
    if (!g) return;
    const x = this.muteX;
    const y = BTN_Y;
    g.clear();
    g.fillStyle(COLOR_ICON, 1);
    g.fillRect(x - 10, y - 4, 5, 8);
    g.fillTriangle(x - 5, y - 8, x - 5, y + 8, x + 1, y);
    if (audio.muted) {
      g.lineStyle(2.5, 0xff5577, 1);
      g.beginPath();
      g.moveTo(x - 12, y - 9);
      g.lineTo(x + 8, y + 9);
      g.strokePath();
    } else {
      g.lineStyle(2, COLOR_ICON, 1);
      g.beginPath();
      g.arc(x + 3, y, 5, -0.6, 0.6);
      g.strokePath();
      g.beginPath();
      g.arc(x + 3, y, 9, -0.6, 0.6);
      g.strokePath();
    }
  }

  drawFullscreenIcon() {
    const g = this.fsG;
    if (!g) return;
    const x = this.fsX;
    const y = BTN_Y;
    g.clear();
    g.lineStyle(2, COLOR_ICON, 1);
    const s = 8;
    const a = 5;
    for (const sx of [-1, 1]) {
      for (const sy of [-1, 1]) {
        const cx = x + sx * s;
        const cy = y + sy * s;
        g.beginPath();
        g.moveTo(cx - sx * a, cy);
        g.lineTo(cx, cy);
        g.lineTo(cx, cy - sy * a);
        g.strokePath();
      }
    }
  }

  drawPauseIcon() {
    const g = this.pauseG;
    if (!g) return;
    const x = this.pauseX;
    const y = BTN_Y;
    g.clear();
    g.fillStyle(COLOR_ICON, 1);
    if (this.paused) {
      g.fillTriangle(x - 6, y - 9, x - 6, y + 9, x + 9, y); // play
    } else {
      g.fillRect(x - 8, y - 9, 5, 18);
      g.fillRect(x + 3, y - 9, 5, 18);
    }
  }
}

function mix(a, b, t) {
  const ar = (a >> 16) & 255, ag = (a >> 8) & 255, ab = a & 255;
  const br = (b >> 16) & 255, bg = (b >> 8) & 255, bb = b & 255;
  return (
    (Math.round(ar + (br - ar) * t) << 16) |
    (Math.round(ag + (bg - ag) * t) << 8) |
    Math.round(ab + (bb - ab) * t)
  );
}
