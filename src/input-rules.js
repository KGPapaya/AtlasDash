// Input timing shared by GameScene and the level checker (scripts/check-levels.mjs),
// so the checker models exactly the forgiveness the game gives.
//
// Early-tap window: a tap up to this long before touchdown still jumps on landing, and
// a tap up to this long before reaching a jump orb fires the orb on contact. One tap
// is spent by whichever happens first. Without the orb half, early orb taps were
// silently dropped and orbs were the tightest moment in every level that had them.
export const JUMP_BUFFER_MS = 110;
