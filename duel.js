// ---------------------------------------------------------------- live online duel (see MULTIPLAYER-PLAN.md)
// Two phones in a room take turns shooting at the same fort; whoever scores more wins.
// Only inputs travel: the shot (cat, pull), the power tap, and the aim while dragging. Both phones run the shot
// through their own Matter.js. The shooter's phone is the authority: while the shot plays it sends small position
// corrections (the other phone blends toward them) and the list of what broke; when it's over it writes a snapshot
// of every body, which the other phone snaps to, and the turn passes.
// Firebase Realtime Database, loaded only when someone taps "Play a friend". Room data lives at vac/rooms/<4 digits>.
// This file is a classic script sharing game.js's globals (state, engine, current, queue, pull, ...).

const DUEL_FIREBASE = {
  apiKey: 'AIzaSyBR6Y178cCWBqsF3mpLIbH_SWpDlU_VThU',
  projectId: 'skillsprouts-f2787',
  databaseURL: 'https://skillsprouts-f2787-default-rtdb.firebaseio.com',
  appId: '1:672662248930:web:acabdf8ad026f80d0cadbb',
};
const DUEL_SDK = 'https://www.gstatic.com/firebasejs/10.14.1/';
const DUEL_COLORS = ['#f2994a', '#8e7cc3'];
const DUEL_LIVE_EVERY = 8;          // frames between position corrections while a shot plays (~130 ms)
const DUEL_AIM_EVERY = 6;           // frames between aim updates while the shooter drags
const DUEL_SETTLE_MAX = 150;        // after the cats stop, wait at most this long for the fort to stop moving
const DUEL_GONE_WAIT = 60 * 60;     // a friend who drops out has a minute to come back before it counts as a forfeit
const DUEL_CAT_NID = 100000;        // net ids for cats: DUEL_CAT_NID + turn * 4 + k

// `duel` itself is declared in game.js: set while in the duel lobby or a duel game
let duelDb = null;
let duelUI = { screen: 'home', entry: '', msg: '', shake: 0 };   // the lobby screens

const duelPid = (() => {
  try { let p = sessionStorage.getItem('vacPid'); if (!p) { p = Math.random().toString(36).slice(2, 12); sessionStorage.setItem('vacPid', p); } return p; }
  catch (e) { return Math.random().toString(36).slice(2, 12); }
})();
const duelSaved = () => { try { return JSON.parse(localStorage.getItem('vacRoom') || 'null'); } catch (e) { return null; } };
const duelSave = v => { try { if (v) localStorage.setItem('vacRoom', JSON.stringify(v)); else localStorage.removeItem('vacRoom'); } catch (e) { /* private mode */ } };

function duelLoadScript(src) {
  return new Promise((ok, fail) => { const s = document.createElement('script'); s.src = src; s.onload = ok; s.onerror = () => fail(new Error('load ' + src)); document.head.appendChild(s); });
}
async function duelConnect() {
  if (duelDb) return duelDb;
  if (!window.firebase) { await duelLoadScript(DUEL_SDK + 'firebase-app-compat.js'); await duelLoadScript(DUEL_SDK + 'firebase-database-compat.js'); }
  const app = firebase.apps.find(a => a.name === 'vac') || firebase.initializeApp(DUEL_FIREBASE, 'vac');
  duelDb = app.database();
  return duelDb;
}

// ---- lobby: open, make, join, leave

function openDuel() {
  state = 'duel';
  duelUI = { screen: duel && duel.code ? 'room' : 'home', entry: '', msg: '', shake: 0 };
}
function duelError(msg) { duelUI = { screen: 'error', entry: '', msg, shake: 0 }; }

async function duelMake() {
  duelUI.screen = 'loading';
  try {
    const db = await duelConnect();
    for (let tries = 0; tries < 8; tries++) {
      const code = String(1000 + Math.floor(Math.random() * 9000));
      const tx = await db.ref('vac/rooms/' + code + '/meta').transaction(cur => cur ? undefined :
        { host: duelPid, created: firebase.database.ServerValue.TIMESTAMP, level: 0, v: GAME_VERSION });
      if (tx.committed) { await duelEnter(code, 0); return; }
    }
    duelError('Could not make a room. Try again?');
  } catch (e) { console.warn(e); duelError('No connection. Check the internet and try again.'); }
}
async function duelJoin(code) {
  duelUI.screen = 'loading';
  try {
    const db = await duelConnect(), room = db.ref('vac/rooms/' + code);
    const meta = (await room.child('meta').get()).val();
    if (!meta) { duelError(`There's no room ${code}. Check the code?`); return; }
    const players = (await room.child('players').get()).val() || {};
    // which seat: the host's, the one this phone had before, or whichever is free
    const taken = new Set(Object.entries(players).filter(([k]) => k !== duelPid).map(([, p]) => p.seat));
    const saved = duelSaved();
    let seat = meta.host === duelPid ? 0 : saved && saved.code === code ? saved.seat : 1;
    if (taken.has(seat)) seat = 1 - seat;
    if (taken.has(seat)) { duelError(`Room ${code} is already full.`); return; }
    await duelEnter(code, seat);
  } catch (e) { console.warn(e); duelError('No connection. Check the internet and try again.'); }
}
async function duelEnter(code, seat) {
  duelLeaveQuiet();
  const db = await duelConnect(), room = db.ref('vac/rooms/' + code);
  duel = { code, seat, room, meta: null, players: {}, oppHere: false, oppGone: 0, game: 0, turn: 0, scores: [0, 0], left: [[], []], first: 0,
    over: false, forfeit: false, level: 0, snap: null, myShot: false, killed: [], nids: [], applying: false, shotId: null,
    settleWait: 0, aimAt: null, liveSc: 0, refs: [] };
  duelSave({ code, seat });
  const me = room.child('players/' + duelPid);
  const conn = db.ref('.info/connected');
  const onConn = conn.on('value', s => { if (s.val() && duel && duel.room === room) { me.onDisconnect().remove(); me.set({ seat, at: firebase.database.ServerValue.TIMESTAMP }); } });
  duel.refs.push([conn, 'value', onConn]);
  const watch = (path, fn) => { const r = room.child(path); const cb = r.on('value', s => { if (duel && duel.room === room) fn(s.val()); }); duel.refs.push([r, 'value', cb]); };
  watch('meta', m => { duel.meta = m; if (m && duel.seat === 1) duel.level = m.level || 0; if (!m && state === 'duel') { duelLeaveQuiet(); duelError('The room was closed.'); } });
  watch('players', p => duelPlayers(p || {}));
  watch('snap', duelOnSnap);
  watch('shot', duelOnShot);
  watch('aim', duelOnAim);
  watch('live', duelOnLive);
  watch('power', duelOnPower);
  duelUI = { screen: 'room', entry: '', msg: '', shake: 0 };
}
function duelLeaveQuiet() {
  if (!duel) return;
  for (const [r, ev, cb] of duel.refs) r.off(ev, cb);
  try { const me = duel.room.child('players/' + duelPid); me.onDisconnect().cancel(); me.remove(); } catch (e) { /* offline */ }
  duel = null;
}
function duelLeave() {
  duelLeaveQuiet(); duelSave(null);
  engine = null; state = 'menu';
}
function duelPlayers(p) {
  duel.players = p;
  const here = Object.values(p).some(x => x.seat !== duel.seat);
  if (here && !duel.oppHere && state === 'play') popups.push({ x: cam.x + viewW / 2, y: 300, text: 'Your friend is back!', life: 90, big: true });
  if (!here && duel.oppHere && state === 'play') sfx.tone('sine', 500, 300, 0.2, 0.08);
  duel.oppHere = here;
  if (here) duel.oppGone = 0;
}

// ---- starting and restarting games

const duelCatsOf = lv => LEVELS[lv].cats.slice();
function duelStart(first) {
  if (!duel) return;
  const g = (duel.snap && duel.snap.g || 0) + 1, lv = duel.level;
  duel.room.child('meta/level').set(lv);
  duel.room.child('snap').set({ g, level: lv, turn: 0, s0: 0, s1: 0, l0: duelCatsOf(lv).join(), l1: duelCatsOf(lv).join(), first: first || 0, over: false, b: '', gone: '' });
}
function duelRematch() {
  // whoever lost goes first next time; after a tie, the other player starts
  const [a, b] = duel.scores, loser = a === b ? 1 - duel.first : a < b ? 0 : 1;
  duelStart(loser);
}

// ---- network ids: every body gets the same id on both phones (the level builds in the same order everywhere)

function duelLevelLoaded() {
  duel.nids = [];
  bodies().forEach((b, i) => { b.nid = i; if (b.game) duel.nids.push(i); });
}
const duelCatNid = k => DUEL_CAT_NID + duel.turn * 4 + k;
function duelBody(nid) { for (const b of bodies()) if (b.nid === nid) return b; return null; }
const r1 = v => Math.round(v * 10) / 10, r2 = v => Math.round(v * 100) / 100, r3 = v => Math.round(v * 1000) / 1000;
function duelEncode(b) {
  const g = b.game, f = (g.on ? 1 : 0) | (g.blind ? 2 : 0);
  return [b.nid, r1(b.position.x), r1(b.position.y), r3(b.angle), r2(b.velocity.x), r2(b.velocity.y), r3(b.angularVelocity), g.hp === undefined ? -1 : r1(g.hp), f].join(',');
}
const duelDecode = s => s ? s.split(';').map(r => r.split(',').map(Number)) : [];

// ---- turns

const duelShooter = n => { let s = (duel.first + n) % 2; if (!duel.left[s].length) s = 1 - s; return s; };
function duelStartTurn() {
  dragging = false; pull = { x: 0, y: 0 }; flying = []; powerUsed = false; flyTimer = 0; bandSnapped = false; snapStrain = 0;
  duel.killed = []; duel.settleWait = 0; duel.aimAt = null; duel.liveSc = 0; duel.shotId = null; score = 0;
  if (duel.over) {
    phase = 'out'; current = null; queue = [];
    state = 'duelover';
    const won = duel.forfeit || duel.scores[duel.seat] > duel.scores[1 - duel.seat];
    if (won) { sfx.win(); music.duck(3.2); sfx.cat(CAT_SOUNDS.win, 0.55, 2.6); } else { sfx.lose(); music.duck(2.6); }
    return;
  }
  const s = duelShooter(duel.turn);
  duel.myShot = s === duel.seat;
  current = duel.left[s][0]; queue = duel.left[s].slice(1);
  phase = 'aim'; panIdle = 999;
  if (!(upBanner && upBanner.t < 0)) { upBanner = { type: current, t: 0 }; chatter = [{ type: current, who: 0, t: 8, life: CHATTER_LIFE, sym: '!' }]; }   // first turn: the level's own intro announces her
  if (duel.myShot && duel.turn > 0) sfx.ding();
}
function duelReadSnap(sn) {
  duel.game = sn.g; duel.level = sn.level; duel.turn = sn.turn; duel.first = sn.first || 0; duel.over = !!sn.over; duel.forfeit = false;
  duel.scores = [sn.s0 || 0, sn.s1 || 0];
  duel.left = [sn.l0 ? sn.l0.split(',') : [], sn.l1 ? sn.l1.split(',') : []];
}
// put every body where the snapshot says; anything not in it is gone
function duelApplyBodies(sn, quiet) {
  const gone = new Set(sn.gone ? sn.gone.split(',').map(Number) : []);
  for (const b of bodies()) {
    if (b.nid === undefined || !b.game) continue;
    if (b.nid >= DUEL_CAT_NID) { Composite.remove(engine.world, b); continue; }   // cats from the last shot
    if (!gone.has(b.nid) || b.game.dead) continue;
    if (quiet) { b.game.dead = true; Composite.remove(engine.world, b); if (b.game.rope) Composite.remove(engine.world, b.game.rope); }
    else { duel.applying = true; kill(b); duel.applying = false; }
  }
  for (const [nid, x, y, a, vx, vy, av, hp, f] of duelDecode(sn.b)) {
    const b = duelBody(nid); if (!b || b.game.dead) continue;
    Sleeping.set(b, false);
    Body.setPosition(b, { x, y }); Body.setAngle(b, a);
    Body.setVelocity(b, { x: vx, y: vy }); Body.setAngularVelocity(b, av);
    b.netErr = null;
    if (hp >= 0) b.game.hp = hp;
    if (f & 1) b.game.on = true;
    if (f & 2) b.game.blind = true;
  }
  flying = [];
}
function duelOnSnap(sn) {
  if (!sn) return;
  const fresh = duel.snap;
  duel.snap = sn;
  const inGame = state === 'play' || state === 'duelover';
  if (inGame && fresh && sn.g === duel.game && sn.turn === duel.turn) return;          // our own write coming back
  if (inGame && fresh && sn.g === duel.game && sn.turn === duel.turn + 1 && !duel.myShot && sn.fresh) {
    duelRestore(sn); duelRebuilt(); return;
  }
  if (inGame && fresh && sn.g === duel.game && sn.turn === duel.turn + 1 && !duel.myShot) {
    // the other phone's shot is over: snap to its result and pass the turn
    for (const c of flying) if (c.position.y < H + 200 && !c.game.boxed) poof(c.position, 6, c.game.r / 26);
    duelReadSnap(sn);
    duelApplyBodies(sn, false);
    duelStartTurn();
    return;
  }
  duelRestore(sn);
}
function duelRebuilt() {
  popups.push({ x: cam.x + viewW / 2, y: 260, text: 'Fort cleared! New fort', life: 110, big: true });
}
// build the level from scratch and lay the snapshot over it (new game, rejoin, or anything out of step)
function duelRestore(sn) {
  duelReadSnap(sn);
  loadLevel(sn.level);           // calls duelLevelLoaded through loadLevel's hook
  duelApplyBodies(sn, true);
  if (sn.turn > 0) { introTimer = 0; upBanner = null; chatter = []; settle = 0; }
  duelStartTurn();
}

// ---- the shooter's side

function duelShoot(type, p, snapped) {
  if (!duel || duel.applying) return;
  duel.shotId = Math.random().toString(36).slice(2, 8);
  duel.room.child('shot').set({ g: duel.game, n: duel.turn, seat: duel.seat, type, px: r1(p.x), py: r1(p.y), sn: snapped ? 1 : 0, id: duel.shotId });
}
function duelPower(c) {
  if (!duel || duel.applying) return;
  duel.room.child('power').set({ g: duel.game, n: duel.turn, seat: duel.seat, f: flyTimer, x: r1(c.position.x), y: r1(c.position.y), vx: r2(c.velocity.x), vy: r2(c.velocity.y) });
}
function duelKilled(b) { if (duel && duel.myShot && b.nid !== undefined) duel.killed.push(b.nid); }
function duelSendLive() {
  const moving = bodies().filter(b => b.nid !== undefined && b.game && !b.isStatic && !b.isSleeping && !b.game.dead && b.speed > 0.05);
  duel.room.child('live').set({ g: duel.game, n: duel.turn, seat: duel.seat, f: flyTimer, sc: score, k: duel.killed.join(), b: moving.map(duelEncode).join(';') });
}
function duelEndShot() {
  const s = duel.seat;
  for (const c of flying) { if (c.position.y < H + 200 && !c.game.boxed) poof(c.position, 6, c.game.r / 26); Composite.remove(engine.world, c); }
  flying = [];
  duel.scores[s] += score;
  duel.left[s] = queue.slice();
  duel.turn++;
  // the game lasts until both players are out of cats, so each gets the same number of shots;
  // a cleared fort is rebuilt fresh (a one-shot clear used to end the game before the friend's first turn)
  duel.over = !duel.left[0].length && !duel.left[1].length;
  const cleared = !duel.over && coonsAlive() === 0;
  const present = new Set(bodies().map(b => b.nid));
  const all = bodies().filter(b => b.nid !== undefined && b.game && !b.isStatic && !b.game.dead && b.nid < DUEL_CAT_NID);
  const sn = { g: duel.game, level: duel.level, turn: duel.turn, s0: duel.scores[0], s1: duel.scores[1], l0: duel.left[0].join(), l1: duel.left[1].join(),
    first: duel.first, over: duel.over, b: cleared ? '' : all.map(duelEncode).join(';'), gone: cleared ? '' : duel.nids.filter(n => !present.has(n)).join(), fresh: cleared };
  duel.snap = sn;
  duel.room.child('snap').set(sn);
  if (cleared) { duelRestore(sn); duelRebuilt(); } else duelStartTurn();
}

// ---- the watcher's side

function duelOnShot(sh) {
  if (!sh || sh.seat === duel.seat || sh.g !== duel.game || sh.n !== duel.turn || state !== 'play') return;
  if (sh.id === duel.shotId) return;
  if (phase === 'flying' && duel.snap) duelRestore(duel.snap);   // the shooter dropped out mid-shot and is shooting again
  if (phase !== 'aim') return;
  duel.shotId = sh.id;
  introTimer = 0; if (upBanner && upBanner.t < 0) upBanner.t = 0;
  duel.applying = true;
  current = sh.type; pull = { x: sh.px, y: sh.py }; bandSnapped = !!sh.sn;
  launch();
  duel.applying = false;
}
function duelOnAim(a) {
  if (!a || a.seat === duel.seat || a.g !== duel.game || a.n !== duel.turn) return;
  duel.aimAt = a.x === 0 && a.y === 0 ? null : { x: a.x, y: a.y };
}
function duelOnPower(p) {
  if (!p || p.seat === duel.seat || p.g !== duel.game || p.n !== duel.turn || phase !== 'flying' || powerUsed || !flying[0]) return;
  const c = flying[0];
  Body.setPosition(c, { x: p.x, y: p.y }); Body.setVelocity(c, { x: p.vx, y: p.vy });
  duel.applying = true; usePower(); duel.applying = false;
}
function duelOnLive(l) {
  if (!l || l.seat === duel.seat || l.g !== duel.game || l.n !== duel.turn || phase !== 'flying') return;
  duel.liveSc = l.sc || 0;
  // whatever broke on the shooter's phone breaks here too
  if (l.k) for (const nid of l.k.split(',').map(Number)) {
    const b = duelBody(nid);
    if (b && b.game && !b.game.dead) { duel.applying = true; kill(b); duel.applying = false; }
  }
  // blend toward the shooter's positions; they're a little old, so wind them back to this phone's moment
  const dt = Math.max(-30, Math.min(30, flyTimer - l.f));
  for (const [nid, x, y, a, vx, vy, av] of duelDecode(l.b)) {
    const b = duelBody(nid); if (!b || b.game.dead) continue;
    const tx = x + vx * dt, ty = y + vy * dt, ex = tx - b.position.x, ey = ty - b.position.y;
    let ea = a + av * dt - b.angle; ea = Math.atan2(Math.sin(ea), Math.cos(ea));
    Sleeping.set(b, false);
    if (Math.hypot(ex, ey) > 160) { Body.setPosition(b, { x: tx, y: ty }); Body.setAngle(b, a + av * dt); b.netErr = null; }
    else b.netErr = { x: ex / 6, y: ey / 6, a: ea / 6, n: 6 };
    Body.setVelocity(b, { x: (b.velocity.x + vx) / 2, y: (b.velocity.y + vy) / 2 });
    Body.setAngularVelocity(b, (b.angularVelocity + av) / 2);
  }
}

// ---- every frame (called from step())

function duelTick() {
  if (!duel) return;
  if (state === 'play' || state === 'duelover') {
    if (!duel.oppHere && !duel.over) {
      if (++duel.oppGone === DUEL_GONE_WAIT) {
        duel.over = true; duel.forfeit = true; flying = []; phase = 'out'; state = 'duelover'; sfx.win();
      }
    }
  }
  if (state !== 'play' || !engine) return;
  for (const b of bodies()) {
    const e = b.netErr; if (!e) continue;
    Body.translate(b, { x: e.x, y: e.y }); Body.rotate(b, e.a);
    if (--e.n <= 0) b.netErr = null;
  }
  if (duel.myShot) {
    if (phase === 'aim' && frame % DUEL_AIM_EVERY === 0) {
      const p = dragging ? { x: r1(pull.x), y: r1(pull.y) } : { x: 0, y: 0 };
      const k = p.x + ',' + p.y;
      if (k !== duel.aimSent) { duel.aimSent = k; duel.room.child('aim').set({ g: duel.game, n: duel.turn, seat: duel.seat, ...p }); }
    }
    if (phase === 'flying' && frame % DUEL_LIVE_EVERY === 0) duelSendLive();
  } else if (phase === 'aim' && current) {
    // show the friend's pull on the slingshot as they drag
    const t = duel.aimAt || { x: 0, y: 0 };
    pull = { x: pull.x + (t.x - pull.x) * 0.35, y: pull.y + (t.y - pull.y) * 0.35 };
    if (!duel.aimAt && Math.hypot(pull.x, pull.y) < 0.5) pull = { x: 0, y: 0 };
  }
}

// the duel's version of updatePhase(): no win/lose screens, just turns
function duelPhase() {
  if (phase !== 'flying') return;
  flyTimer++;
  let allDone = true;
  for (const c of flying) {
    const g = c.game;
    if (g.done) continue;
    g.rest = Vector.magnitude(c.velocity) < 0.4 ? g.rest + 1 : 0;
    if (g.rest > 50 || flyTimer > 60 * 10) g.done = true; else allDone = false;
  }
  if (allDone && hasFridge() && !shotRevealed) { shotRevealed = true; startReveal(10); return; }
  if (!allDone || reveal || !duel.myShot) return;
  // the cats are done: give the fort a moment to stop falling, then hand over
  const moving = bodies().some(b => b.game && !b.isStatic && !b.isSleeping && !b.game.dead && (b.game.kind === 'block' || b.game.kind === 'coon') &&
    b.game.mat !== 'robovac' && b.game.mat !== 'basket' && b.speed > 0.8);
  if (!moving || ++duel.settleWait > DUEL_SETTLE_MAX) duelEndShot();
}

// ---- drawing

const duelName = seat => seat === duel.seat ? 'You' : 'Friend';
function duelHUD() {
  const shooter = duel.over ? -1 : duelShooter(duel.turn);
  [0, 1].forEach((seat, i) => {
    const y = 46 + i * 52, live = seat === shooter && phase === 'flying' ? (duel.myShot ? score : duel.liveSc) : 0;
    const name = duelName(seat);
    if (seat === shooter) { ctx.fillStyle = DUEL_COLORS[seat]; ctx.beginPath(); ctx.arc(28, y, 9, 0, 7); ctx.fill(); }
    text(`${name} ${(duel.scores[seat] + live).toLocaleString()}`, 46, y, 38, '#fff', { align: 'left', stroke: DUEL_COLORS[seat], strokeW: 8 });
    ctx.font = `700 38px ${FONT}`;
    const w = ctx.measureText(`${name} ${(duel.scores[seat] + live).toLocaleString()}`).width;
    duel.left[seat].forEach((type, k) => drawCat(46 + w + 34 + k * 40, y, 15, 0, type, {}));
  });
  if (state === 'play') {
    iconButton('music', UW - 230, 56, () => music.toggle());
    iconButton('sound', UW - 145, 56, () => { sfx.on = !sfx.on; saveAudio(); });
    iconButton('back', UW - 60, 56, () => { if (confirm('Leave this game?')) duelLeave(); });
  }
  let hint = null;
  if (state === 'play' && !duel.oppHere) hint = `Your friend dropped out... ${Math.ceil((DUEL_GONE_WAIT - duel.oppGone) / 60)}`;
  else if (state === 'play' && phase === 'aim' && current && !dragging && introTimer === 0 && !(upBanner && upBanner.t >= 0))
    hint = duel.myShot ? 'Your shot!' : 'Your friend is aiming...';
  else if (state === 'play' && phase === 'aim' && dragging && current === 'cece') {
    const d = Math.hypot(pull.x, pull.y);
    hint = bandSnapped ? 'Oops! Let go and watch her plop...' : snapStrain > 0 ? "It's creaking! Ease off!" : d > SNAP_PULL * 0.85 ? 'Easy... she\'s really heavy!' : null;
  } else if (state === 'play' && phase === 'flying' && duel.myShot && !powerUsed && flying[0] && !flying[0].game.done) hint = CATS[flying[0].game.type].hint;
  if (hint) {
    ctx.font = `700 50px ${FONT}`;
    const w = ctx.measureText(hint).width + 90;
    ctx.fillStyle = 'rgba(24,14,48,0.82)'; rr(UW / 2 - w / 2, 126, w, 86, 43); ctx.fill();
    ctx.lineWidth = 5; ctx.strokeStyle = '#ffd23f'; ctx.stroke();
    text(hint, UW / 2, 171, 50, '#ffe14d', { stroke: '#120a26', strokeW: 10 });
  }
}

function drawDuelOver() {
  const mine = duel.scores[duel.seat], theirs = duel.scores[1 - duel.seat];
  const won = duel.forfeit || mine > theirs, tie = !duel.forfeit && mine === theirs;
  panel(W / 2, H / 2, 680, 470);
  resultCats(won || tie ? 'happy' : 'sad');
  text(LEVELS[duel.level].name, W / 2, 255, 28, '#8a6a9a', { weight: 500 });
  text(duel.forfeit ? 'Your friend left. You win!' : tie ? "It's a tie!" : won ? 'You win!' : 'Your friend wins!', W / 2, 310, duel.forfeit ? 44 : 60, won ? '#e8578f' : '#7a5a9a', { stroke: '#fff', strokeW: 6 });
  [duel.seat, 1 - duel.seat].forEach((seat, i) => {
    text(`${duelName(seat)}: ${duel.scores[seat].toLocaleString()}`, W / 2, 400 + i * 56, 40, DUEL_COLORS[seat], { stroke: '#fff', strokeW: 6 });
  });
  if (!duel.forfeit) button('Rematch', W / 2 + 110, 600, 200, 72, '#4caf6a', duelRematch);
  button('Leave', duel.forfeit ? W / 2 : W / 2 - 110, 600, 180, 72, '#8e7cc3', duelLeave);
}

function drawDuelLobby() {
  ctx.fillStyle = 'rgba(30,50,60,0.3)'; ctx.fillRect(-uiShift - 50, -500, UW + 100, H + 1000);
  text('Play a friend', W / 2, 110, 64, '#ffe9a8', { stroke: '#3a2160', strokeW: 12 });
  const sc = duelUI.screen;
  iconButton('back', 80 - uiShift + 20, 80, () => {
    if (sc === 'join' || sc === 'error') duelUI.screen = 'home';
    else if (sc === 'room') { duelLeave(); state = 'duel'; duelUI.screen = 'home'; }
    else state = 'menu';
  });
  const cx = W / 2, cy = H / 2 + 50;
  if (sc === 'home') {
    panel(cx, cy, 720, 480);
    text('Take turns shooting at the same fort.', cx, cy - 165, 30, '#5b3a1e', { weight: 500 });
    text('Whoever scores more wins!', cx, cy - 122, 30, '#5b3a1e', { weight: 500 });
    button('Make a room', cx, cy - 30, 380, 90, '#4caf6a', duelMake);
    button('Join a room', cx, cy + 85, 380, 90, '#f2994a', () => { duelUI.screen = 'join'; duelUI.entry = ''; });
    const saved = duelSaved();
    if (saved) button(`Back to room ${saved.code}`, cx, cy + 185, 380, 70, '#8e7cc3', () => duelJoin(saved.code));
  } else if (sc === 'loading') {
    panel(cx, cy, 560, 240);
    text('Connecting' + '.'.repeat(1 + Math.floor(frame / 20) % 3), cx, cy, 44, '#7a5a9a');
  } else if (sc === 'error') {
    panel(cx, cy, 680, 300);
    text(duelUI.msg, cx, cy - 50, 32, '#7a5a9a');
    button('OK', cx, cy + 60, 200, 72, '#8e7cc3', () => { duelUI.screen = 'home'; });
  } else if (sc === 'join') {
    const sh = duelUI.shake > 0 ? Math.sin(duelUI.shake * 1.5) * duelUI.shake * 0.8 : 0;
    if (duelUI.shake > 0) duelUI.shake--;
    panel(cx, cy, 460, 640);
    text('Enter the room code', cx, cy - 265, 30, '#7a5a9a');
    for (let k = 0; k < 4; k++) {
      const bx = cx + sh + (k - 1.5) * 70;
      ctx.fillStyle = '#ffffff'; rr(bx - 27, cy - 225, 54, 62, 12); ctx.fill();
      ctx.lineWidth = 3; ctx.strokeStyle = '#e8b06a'; ctx.stroke();
      if (duelUI.entry[k]) text(duelUI.entry[k], bx, cy - 192, 38, '#5b3a1e');
    }
    ['1', '2', '3', '4', '5', '6', '7', '8', '9', 'C', '0', '←'].forEach((d, k) => {
      const bx = cx + (k % 3 - 1) * 112, by = cy - 90 + Math.floor(k / 3) * 86;
      button(d, bx, by, 96, 72, d === 'C' ? '#c98a8a' : d === '←' ? '#8e7cc3' : '#f2994a', () => duelKey(d));
    });
  } else if (sc === 'room' && duel) {
    panel(cx, cy, 760, 520);
    text(`Room ${duel.code}`, cx, cy - 195, 64, '#e8578f', { stroke: '#fff', strokeW: 6 });
    text(duel.seat === 0 ? 'Tell your friend this code' : 'You\'re in!', cx, cy - 140, 26, '#9a8a7a', { weight: 500 });
    [0, 1].forEach(seat => {
      const here = seat === duel.seat || duel.oppHere, x = cx + (seat - 0.5) * 300, y = cy - 55;
      ctx.fillStyle = here ? DUEL_COLORS[seat] : '#e4dccd'; rr(x - 130, y - 36, 260, 72, 36); ctx.fill();
      text(seat === duel.seat ? 'You' : here ? 'Friend' : 'Waiting...', x, y + 2, 34, here ? '#fff' : '#9a8a7a');
    });
    const lv = duel.level;
    text(`Level ${lv + 1}: ${LEVELS[lv].name}`, cx, cy + 50, 34, '#5b3a1e');
    if (duel.seat === 0) {
      const step = d => () => { let i = duel.level; do { i = (i + d + LEVELS.length) % LEVELS.length; } while (!unlocked(i)); duel.level = i; duel.room.child('meta/level').set(i); };
      button('<', cx - 300, cy + 50, 72, 72, '#8e7cc3', step(-1));
      button('>', cx + 300, cy + 50, 72, 72, '#8e7cc3', step(1));
    }
    // either player can start (whoever presses shoots first), so the friend never waits on the host
    if (duel.oppHere) button('Start!', cx, cy + 165, 300, 90, '#4caf6a', () => duelStart(duel.seat));
    else text('Waiting for your friend to join...', cx, cy + 165, 30, '#9a8a7a', { weight: 500 });
    if (duel.meta && duel.meta.v && duel.meta.v !== GAME_VERSION) text('Your friend has a different version: both reload the game', cx, cy + 225, 22, '#c0392b');
  }
}
function duelKey(d) {
  if (d === 'C') { duelUI.entry = ''; return; }
  if (d === '←') { duelUI.entry = duelUI.entry.slice(0, -1); return; }
  if (duelUI.entry.length >= 4) return;
  duelUI.entry += d; sfx.tone('triangle', 900, 900, 0.05, 0.08);
  if (duelUI.entry.length === 4) duelJoin(duelUI.entry);
}
