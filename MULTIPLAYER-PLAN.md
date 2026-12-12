# Multiplayer plan (agreed 2026-12-12)

## Progress
- 2026-12-12, v105: first slice built in `duel.js` (hooks in game.js marked `duel`). Menu → "Play a friend" → make/join a
  4-digit room → host picks a level → both shoot in turn at the SAME fort, higher score wins, rematch (loser starts).
  Inputs only over Firebase RTDB (`vac/rooms/<code>`: meta, players, shot, aim, live, power, snap); the shooter's phone
  is the authority (live corrections every 8 frames, full snapshot at the end of each shot). Rejoin restores from the
  snapshot; a friend gone 60 s forfeits. Rules: `database.rules.json` (`firebase deploy --only database`).
- Needs: the RTDB instance created in the console (project skillsprouts-f2787), then the rules deployed.
- Not yet: fighting at each other's forts; robovac/swing motor state isn't synced (snapshots fix it each turn);
  old rooms aren't cleaned up.

## What the user wants
- **Live online duel** (option 3). Two players in a room take alternating shots, either on the same tower or at each other's forts.
- **It has to feel live.** The other player shouldn't wait for a shot to finish before seeing it.
- We dropped pass-and-play and the async challenge link. Multiplayer is only worth doing if it's live.

## How it should work
- **Send only the input.** When a player fires, send cat type, angle and power (a few bytes) through Firebase Realtime Database. Firebase is already set up for the user.
- **Both phones simulate right away.** Each phone runs the shot through its own Matter.js copy, so the opponent watches it fly live.
- **The shooter's phone is the authority.** Matter.js can come out slightly differently on different phones. While the shot plays out, the shooter sends small position and velocity corrections about every 100–200 ms, and the other phone blends toward them so nothing snaps. When everything is still, the shooter sends final positions of all blocks, cats and enemies, the other phone snaps to them, and the turn passes.
- **Still to build:** room codes or invites, a lobby screen, turn order, scores, disconnect and rejoin handling (forfeit or wait on a timeout), and a rule for who goes first.

## Where things are in the code (game.js, ~244 KB)
- `LEVELS` at line 149
- `loadLevel(i)` at 757
- `launchVel(type, p)` at 913
- `launch()` at 920. Hook the shot message here.
- A fixed-step `Engine.update(engine, STEP)` at 1474. That helps the two phones stay in step.
- The game is a PWA (`sw.js`, `manifest.json`), with physics from `matter.min.js` and the scenery in `backdrop.js`.
- Line numbers are from 2026-12-12; grep again before editing.

## Estimate
About 4–7 days of work. The hard part is keeping the physics in sync; the rest is plumbing.

## Side note: Claude Code "Code Mode"
`CLAUDE_CODE_EXPERIMENTAL_CODE_MODE=1` is an experimental setting from a TikTok (vault note in `AI Coding`). The decision was not to turn it on for this build: it barely helps with reading and editing code. Try it later in a connector-heavy session.
