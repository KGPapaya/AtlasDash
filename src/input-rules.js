// Input timing shared by GameScene and the level checker (scripts/check-levels.mjs),
// so the checker models exactly the forgiveness the game gives.
//
// Early-tap window: a jump pressed up to this long before touchdown still fires on
// landing, so taps feel tight instead of being silently dropped.
export const JUMP_BUFFER_MS = 110;
