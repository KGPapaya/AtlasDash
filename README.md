# AtlasDash

A neon one-tap runner built with Phaser 3 and plain ES modules (no bundler).

## Gameplay

Press Space, the Up arrow, or tap/click to jump. Hold to keep bouncing. You run
forward on your own; reach the green portal at the end of the level without
touching a spike. Orbs give a second jump in mid-air, pink pads launch you over
tall walls, and violet/blue gates flip gravity.

There are 20 levels. Each level has the same layout on every attempt, so you can
learn it. Your best % and cleared levels are saved in the browser and shown on
the level select screen.

- After a crash the next attempt starts by itself (tap to skip the wait).
- P or the pause button pauses. Switching tabs or windows pauses too.
- Practice mode (toggle on the level select screen, or press P there) drops
  checkpoints as you run and respawns you at the last one. Practice runs do not
  change your best %.
- Esc or M goes back to the level select screen.
- A tap up to 110ms early still counts: it jumps on landing, or fires a jump orb
  as you reach it.
- The first spike, orb, pad and gravity gate you meet get a short label until
  you have cleared a level that uses them.
- On touch screens you can play with two thumbs (hold with one, tap with the
  other).
- If your device asks for reduced motion, the screen shake, flashes and beat
  pulse are switched off.

## How to run locally

ES modules must be served over HTTP, so opening `index.html` directly via
`file://` will not work. From the project root, run a static server:

    npx http-server -p 8080

Then open http://localhost:8080 in your browser.

## Level checker

The physics lives in `src/sim.js` with no Phaser dependency, and the level
layouts are seeded, so a script can prove every level is beatable:

    node scripts/check-levels.mjs

It searches every tap timing on every 1/60s step and reports each level's timing
tolerance: how late a tap can land and still clear the level. It exits non-zero if
a level is impossible or tighter than its floor. Run it after changing physics,
patterns, gaps or level seeds.
