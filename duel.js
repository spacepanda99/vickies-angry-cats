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
let duelUI = { screen: 'lobby', entry: '', msg: '', shake: 0 };   // the lobby screens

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

// "Play a friend": type your name once (kept on the phone), then a lobby lists everyone who's in it. Tapping a
// name makes a private room behind the scenes, calls that player into it, and the game starts by itself: no codes,
// no accept/decline boxes. The lobby lives at vac/lobby/<pid> = { n: name, v, room } and vanishes on disconnect.
let duelPickLevel = 0;               // the level this phone will play when it taps a name
let duelLobby = null;                // { me, list, refs } while this phone is listed in the lobby
const duelMyName = () => { try { return localStorage.getItem('vacName') || ''; } catch (e) { return ''; } };

function openDuel() {
  state = 'duel';
  if (duel && duel.code) { duelUI = { screen: 'room', entry: '', msg: '', shake: 0 }; return; }
  if (!duelMyName()) { duelUI = { screen: 'name', entry: '', msg: '', shake: 0 }; return; }
  duelGoLobby();
}
function duelError(msg) { duelUI = { screen: 'lobby', entry: '', msg, shake: 0 }; }

// the name box is a real <input> over the canvas so the phone's own keyboard comes up
function duelNameBox(show) {
  let el = document.getElementById('duelNameBox');
  if (!show) { if (el) { el.blur(); el.remove(); } return; }
  if (!el) {
    el = document.createElement('input');
    el.id = 'duelNameBox'; el.maxLength = 12; el.placeholder = 'Your name'; el.autocomplete = 'off'; el.enterKeyHint = 'go';
    el.value = duelMyName();
    Object.assign(el.style, { position: 'fixed', left: '50%', transform: 'translate(-50%,-50%)', width: 'min(70vw,440px)', zIndex: 30,
      font: `700 26px ${FONT}`, padding: '10px 16px', borderRadius: '16px', border: '4px solid #e8b06a', textAlign: 'center',
      background: '#fff', color: '#5b3a1e', outline: 'none', boxSizing: 'border-box' });
    el.addEventListener('keydown', e => { e.stopPropagation(); if (e.key === 'Enter') duelNameDone(); });
    document.body.appendChild(el);
    setTimeout(() => el.focus(), 60);
  }
  el.style.top = ((H / 2 + 20 + uiOffY) * uiScale / dpr) + 'px';     // sits inside the canvas panel at y = H/2 + 20
}
function duelNameDone() {
  const el = document.getElementById('duelNameBox');
  const n = (el ? el.value : '').replace(/\s+/g, ' ').trim().slice(0, 12);
  if (!n) { if (el) el.focus(); return; }
  try { localStorage.setItem('vacName', n); } catch (e) { /* private mode: keep it for this visit only */ }
  duelNameBox(false);
  if (duelLobby) duelLobby.me.child('n').set(n);
  duelGoLobby();
}

async function duelGoLobby(msg) {
  state = 'duel';
  duelUI = { screen: duelLobby ? 'lobby' : 'loading', entry: '', msg: msg || '', shake: 0 };
  if (duelLobby) { duelLobby.me.child('room').set(''); return; }
  try {
    const db = await duelConnect();
    const me = db.ref('vac/lobby/' + duelPid), all = db.ref('vac/lobby').limitToLast(40), conn = db.ref('.info/connected');
    duelLobby = { me, list: [], refs: [] };
    const here = () => { me.onDisconnect().remove(); me.set({ n: duelMyName() || 'Player', v: GAME_VERSION, room: duel && duel.code || '' }); };
    const onConn = conn.on('value', s => { if (!duelLobby) return; duelLobby.online = !!s.val(); if (duelLobby.online) here(); });
    const onAll = all.on('value', s => {
      if (!duelLobby) return;
      const v = s.val() || {};
      // our own spot vanished (a reload's old connection closing can remove it late): put it back
      if (duelLobby.online && !v[duelPid]) here();
      duelLobby.list = Object.entries(v).filter(([k, p]) => k !== duelPid && p && p.n).map(([k, p]) => ({ pid: k, n: p.n, v: p.v, busy: !!p.room }))
        .sort((a, b) => a.busy - b.busy || a.n.localeCompare(b.n));
      const call = v[duelPid] && v[duelPid].call;
      if (call && call.room) { me.child('call').remove(); if (!duel) duelAnswer(call); }   // already in a game: ignore
    });
    duelLobby.refs.push([conn, 'value', onConn], [all, 'value', onAll]);
    // came back after the page closed mid-game: drop straight back into it
    const saved = duelSaved();
    if (saved) {
      // only if the other player is still in that game: an abandoned room used to drop you into a dead game
      const room = db.ref('vac/rooms/' + saved.code);
      const [sn, pl] = (await Promise.all([room.child('snap').get(), room.child('players').get()])).map(x => x.val());
      const otherHere = pl && Object.entries(pl).some(([k, p]) => k !== duelPid && p.seat !== saved.seat);
      if (sn && !sn.over && otherHere) { await duelJoin(saved.code); return; }
      duelSave(null);
    }
    if (duelUI.screen === 'loading') duelUI.screen = 'lobby';
  } catch (e) { console.warn(e); duelLobbyOff(); duelUI = { screen: 'lobby', entry: '', msg: 'No connection. Check the internet.', shake: 0 }; }
}
function duelLobbyOff() {
  if (!duelLobby) return;
  for (const [r, ev, cb] of duelLobby.refs) r.off(ev, cb);
  try { duelLobby.me.onDisconnect().cancel(); duelLobby.me.remove(); } catch (e) { /* offline */ }
  duelLobby = null;
}
// tap a name: make a room, tell them, and the game starts by itself when they arrive
async function duelChallenge(p) {
  if (p.busy || (p.v && p.v !== GAME_VERSION)) return;
  duelUI.screen = 'loading';
  const code = await duelMake();
  if (!code) return;
  duel.calling = { name: p.n, at: frame };
  duel.oppName = p.n;
  duelLobby.me.child('room').set(code);
  duelConnect().then(db => db.ref('vac/lobby/' + p.pid + '/call').set({ room: code, from: duelMyName() }));
}
async function duelAnswer(call) {
  if (duel) duelLeaveQuiet();
  await duelJoin(call.room);
  if (duel) { duel.oppName = call.from || ''; if (duelLobby) duelLobby.me.child('room').set(call.room); }
}

async function duelMake() {
  try {
    const db = await duelConnect();
    for (let tries = 0; tries < 8; tries++) {
      const code = String(1000 + Math.floor(Math.random() * 9000));
      const tx = await db.ref('vac/rooms/' + code + '/meta').transaction(cur => cur ? undefined :
        { host: duelPid, created: firebase.database.ServerValue.TIMESTAMP, level: duelPickLevel, v: GAME_VERSION });
      if (tx.committed) { await duelEnter(code, 0); duel.level = duelPickLevel; return code; }
    }
    duelError('Could not start a game. Try again?');
  } catch (e) { console.warn(e); duelError('No connection. Check the internet.'); }
  return null;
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
    over: false, forfeit: false, level: 0, snap: null, round: 1, tot: [0, 0], final: false, clr: -1, clr2: false, myShot: false, killed: [], nids: [], applying: false, shotId: null,
    settleWait: 0, aimAt: null, liveSc: 0, refs: [] };
  duelSave({ code, seat });
  const me = room.child('players/' + duelPid);
  const conn = db.ref('.info/connected');
  const onConn = conn.on('value', s => { if (s.val() && duel && duel.room === room) { me.onDisconnect().remove(); me.set({ seat, n: duelMyName(), at: firebase.database.ServerValue.TIMESTAMP }); } });
  duel.refs.push([conn, 'value', onConn]);
  const watch = (path, fn) => { const r = room.child(path); const cb = r.on('value', s => { if (duel && duel.room === room) fn(s.val()); }); duel.refs.push([r, 'value', cb]); };
  watch('meta', m => { duel.meta = m; if (m && duel.seat === 1) duel.level = m.level || 0; if (!m && state === 'duel') { duelLeaveQuiet(); duelError('The room was closed.'); } });
  watch('players', p => duelPlayers(p || {}));
  watch('snap', duelOnSnap);
  watch('shot', duelOnShot);
  watch('aim', duelOnAim);
  watch('live', duelOnLive);
  watch('power', duelOnPower);
  duelEmoUI.seen = null; duelFloods = [];
  watch('emo', duelOnEmo);
  const fxRef = room.child('fx'), onFx = fxRef.on('child_added', s => { if (duel && duel.room === room) duelOnFx(s.val()); });
  duel.refs.push([fxRef, 'child_added', onFx]);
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
  engine = null; duelGoLobby();
}
function duelPlayers(p) {
  duel.players = p;
  const opp = Object.values(p).find(x => x.seat !== duel.seat), here = !!opp;
  if (opp && opp.n) duel.oppName = opp.n;
  // the one who tapped the name starts the game as soon as the other phone is in the room
  if (here && duel.calling && !(duel.snap && duel.snap.g)) { duel.calling = null; duelStart(0); }
  if (here && !duel.oppHere && state === 'play') popups.push({ x: cam.x + viewW / 2, y: 300, text: `${duelOpp()} is back!`, life: 90, big: true });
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
  duel.room.child('snap').set({ g, level: lv, rd: 1, t0: 0, t1: 0, turn: 0, s0: 0, s1: 0, l0: duelCatsOf(lv).join(), l1: duelCatsOf(lv).join(), first: first || 0, over: false, b: '', b0: '', gone0: '', b1: '', gone1: '' });
}
// each level is one round; the next round is the next level, totals carry over and the other player starts
function duelNextRound() {
  const sn = duel && duel.snap; if (!sn || !sn.over) return;
  const lv = (sn.level + 1) % LEVELS.length, g = sn.g + 1;
  const next = { g, level: lv, rd: (sn.rd || 1) + 1, t0: (sn.t0 || 0) + (sn.s0 || 0), t1: (sn.t1 || 0) + (sn.s1 || 0), turn: 0, s0: 0, s1: 0,
    l0: duelCatsOf(lv).join(), l1: duelCatsOf(lv).join(), first: 1 - (sn.first || 0), over: false, b: '', b0: '', gone0: '', b1: '', gone1: '' };
  duel.room.child('meta/level').set(lv);
  duel.room.child('snap').transaction(cur => cur && cur.g >= g ? undefined : next, null, false);   // both tapping Next is fine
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
const duelSnapShooter = sn => { let s = ((sn.first || 0) + sn.turn) % 2; if (!sn['l' + s]) s = 1 - s; return s; };
function duelStartTurn() {
  dragging = false; pull = { x: 0, y: 0 }; flying = []; powerUsed = false; flyTimer = 0; bandSnapped = false; snapStrain = 0;
  duel.killed = []; duel.moved = false; duel.flagSent = -1; duel.flagTo = null; duel.settleWait = 0; duel.pendingPower = null; duel.aimAt = null; duel.liveSc = 0; duel.shotId = null; score = 0;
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
  duel.round = sn.rd || 1; duel.tot = [sn.t0 || 0, sn.t1 || 0];
  duel.final = !!sn.fin; duel.clr = sn.clr === undefined ? -1 : sn.clr; duel.clr2 = !!sn.clr2;
  duel.left = [sn.l0 ? sn.l0.split(',') : [], sn.l1 ? sn.l1.split(',') : []];
}
// put every body where the snapshot says; anything not in it is gone
function duelApplyBodies(sn, quiet) {
  const fs = duelSnapShooter(sn), sb = sn['b' + fs] || '', sg = sn['gone' + fs] || '';
  const gone = new Set(sg ? sg.split(',').map(Number) : []);
  for (const b of bodies()) {
    if (b.nid === undefined || !b.game) continue;
    if (b.nid >= DUEL_CAT_NID) { Composite.remove(engine.world, b); continue; }   // cats from the last shot
    if (!gone.has(b.nid) || b.game.dead) continue;
    if (quiet) { b.game.dead = true; Composite.remove(engine.world, b); if (b.game.rope) Composite.remove(engine.world, b.game.rope); }
    else { duel.applying = true; kill(b); duel.applying = false; }
  }
  for (const [nid, x, y, a, vx, vy, av, hp, f] of duelDecode(sb)) {
    const b = duelBody(nid); if (!b || b.game.dead) continue;
    Sleeping.set(b, false);
    duelGlide(b, x, y, a, quiet);
    Body.setVelocity(b, { x: vx, y: vy }); Body.setAngularVelocity(b, av);
    if (hp >= 0) b.game.hp = hp;
    if (f & 1) b.game.on = true;
    if (f & 2) b.game.blind = true;
  }
  flying = [];
}
// move a body to where the other phone has it: small differences slide over a few frames instead of jumping
function duelGlide(b, x, y, a, jump) {
  const ex = x - b.position.x, ey = y - b.position.y;
  let ea = a - b.angle; ea = Math.atan2(Math.sin(ea), Math.cos(ea));
  if (jump || Math.hypot(ex, ey) > 160) { Body.setPosition(b, { x, y }); Body.setAngle(b, a); b.netErr = null; }
  else if (Math.hypot(ex, ey) > 1 || Math.abs(ea) > 0.02) b.netErr = { x: ex / 12, y: ey / 12, a: ea / 12, n: 12 };
}
function duelOnSnap(sn) {
  if (!sn) return;
  const fresh = duel.snap;
  duel.snap = sn;
  const inGame = state === 'play' || state === 'duelover';
  if (inGame && fresh && sn.g === duel.game && sn.turn === duel.turn) return;          // our own write coming back
  if (inGame && fresh && sn.g === duel.game && sn.turn === duel.turn + 1 && !duel.myShot) {
    // the other phone's shot is over: snap to its result and pass the turn
    for (const c of flying) if (c.position.y < H + 200 && !c.game.boxed) poof(c.position, 6, c.game.r / 26);
    const was = duelShooter(duel.turn), wasFinal = duel.final;
    duelReadSnap(sn);
    if (duelSnapShooter(sn) !== was && !sn.over) { duelRestore(sn); duelSwapped(wasFinal); return; }   // the other player's own fort
    duelApplyBodies({ ...sn, turn: duel.turn - 1 }, false);
    duelStartTurn();
    return;
  }
  duelRestore(sn);
}
// the turn moved to the other player's fort: say whose it is (and, after a clear, that it's one shot to match)
function duelSwapped(wasFinal) {
  const text = duel.final && !wasFinal ? (duel.myShot ? 'Cleared! One shot to match it' : `Cleared! ${duelOpp()} gets one shot`)
    : duel.myShot ? 'Your fort' : `${duelOpp()}'s fort`;
  popups.push({ x: cam.x + viewW / 2, y: 260, text, life: 110, big: true });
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

// both phones start every shot from exactly the same numbers: the last turn's saved result
function duelFromSnap() {
  const sn = duel.snap;
  if (sn && sn.g === duel.game && sn.turn === duel.turn) duelApplyBodies(sn, true);
}
function duelShoot(type, p, snapped) {
  if (!duel || duel.applying) return;
  const shot = { g: duel.game, n: duel.turn, seat: duel.seat, type, px: r1(p.x), py: r1(p.y), sn: snapped ? 1 : 0 };
  if (duel.moved) Object.assign(shot, duelWorld()); else duelFromSnap();
  duel.shotId = shot.id = Math.random().toString(36).slice(2, 8);
  duel.room.child('shot').set(shot);
}
// the fort as it stands on this phone: every body left and the ones that are gone
function duelWorld() {
  const present = new Set(bodies().map(b => b.nid));
  const all = bodies().filter(b => b.nid !== undefined && b.game && !b.isStatic && !b.game.dead && b.nid < DUEL_CAT_NID);
  return { w: all.map(duelEncode).join(';'), gone: duel.nids.filter(n => !present.has(n)).join() };
}
// the toys in the room (cabinet, bong, bird, moon, flag, laser, portraits, petting, the mug): the shooter plays, the other phone copies
function duelFx(k, d) {
  if (!duel || !duel.myShot || duel.applying || !duel.room || state !== 'play') return;
  duel.room.child('fx').push({ g: duel.game, n: duel.turn, seat: duel.seat, k, ...(d || {}) });
}
function duelOnFx(f) {
  if (!f || f.seat === duel.seat || f.g !== duel.game || f.n !== duel.turn || state !== 'play' || duel.myShot) return;
  duel.applying = true;
  try {
    if (f.k === 'pet') { const sp = queueSpots()[f.i]; if (sp) { petCat(f.i, sp); petHold = { who: f.i, t: 0 }; } }
    else if (f.k === 'petUp') petHold = null;
    else if (f.k === 'heart') { const r = portraitRects()[f.i]; if (r) tapPortrait({ x: r.x + r.w / 2, y: r.y + r.h / 2 }); }
    else if (f.k === 'cab') { if (f.o) { if (!cabinet.open) cabinetCreak(); } else if (!stoned) cabinet.open = false; }
    else if (f.k === 'bong') hitBong();
    else if (f.k === 'bird') scareBird();
    else if (f.k === 'moon') moonTap();
    else if (f.k === 'lz') laser = { x: f.x, y: f.y, tx: f.tx, ty: f.ty, hop: 1e9, life: f.l, net: true };
    else if (f.k === 'lzc') { if (!laser) laser = { x: f.x, y: f.y }; catchLaser(); }
    else if (f.k === 'flag') {
      if (f.p < 0) duel.flagTo = null, flag.grab = null;
      else { duel.flagTo = f.p; if (!flag.grab) flag.grab = { dx: 0, dy: 0 }; flag.v = 0; }
    } else if (f.k === 'mug') {
      const m = duelBody(f.nid);
      if (m && !m.game.dead) { Sleeping.set(m, false); Body.setVelocity(m, { x: f.d * 6, y: -3 }); Body.setAngularVelocity(m, f.d * 0.2); m.game.swiped = true; }
    }
  } finally { duel.applying = false; }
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
  const s = duelShooter(duel.turn);
  for (const c of flying) { if (c.position.y < H + 200 && !c.game.boxed) poof(c.position, 6, c.game.r / 26); Composite.remove(engine.world, c); }
  flying = [];
  duel.scores[s] += score;
  duel.left[s] = queue.slice();
  duel.turn++;
  // each player shoots at their own copy of the fort. A round lasts until both are out of cats, or a fort is cleared:
  // whoever clears theirs first, if the other player has had fewer shots, the other gets one shot at their own fort to match it
  const L = duel.left, other = 1 - s, wiped = coonsAlive() === 0;
  const wasFinal = duel.final;
  if (duel.final) { duel.over = true; duel.clr2 = wiped; }
  else if (wiped) {
    duel.clr = s;
    if (L[other].length > L[s].length) duel.final = true; else duel.over = true;
  } else duel.over = !L[0].length && !L[1].length;
  const world = duelWorld();
  const sn = { g: duel.game, level: duel.level, turn: duel.turn, s0: duel.scores[0], s1: duel.scores[1], l0: duel.left[0].join(), l1: duel.left[1].join(),
    rd: duel.round, t0: duel.tot[0], t1: duel.tot[1], fin: duel.final, clr: duel.clr, clr2: duel.clr2,
    first: duel.first, over: duel.over, b: '', b0: (duel.snap && duel.snap.b0) || '', gone0: (duel.snap && duel.snap.gone0) || '', b1: (duel.snap && duel.snap.b1) || '', gone1: (duel.snap && duel.snap.gone1) || '' };
  sn['b' + s] = world.w; sn['gone' + s] = world.gone;
  duel.snap = sn;
  duel.room.child('fx').remove();
  const turn = sn.turn;
  duel.room.child('snap').transaction(cur => cur && cur.g === sn.g && cur.turn >= turn ? undefined : sn, (err, ok, got) => {
    const won = got && got.val();
    // the other phone wrote this turn's result first: take theirs so both agree
    if (!err && !ok && won && won.g === duel.game && won.turn === turn && duel.turn === turn) {
      duel.snap = won; duelReadSnap(won);
      duelRestore(won);
    }
  }, false);
  if (!sn.over && duelSnapShooter(sn) !== s) { duelRestore(sn); duelSwapped(wasFinal); } else duelStartTurn();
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
  if (sh.w !== undefined && duel.snap) { const fs = duelSnapShooter(duel.snap); duelApplyBodies({ ...duel.snap, ['b' + fs]: sh.w, ['gone' + fs]: sh.gone || '' }, true); }
  else duelFromSnap();
  launch();
  duel.applying = false;
}
function duelOnAim(a) {
  if (!a || a.seat === duel.seat || a.g !== duel.game || a.n !== duel.turn) return;
  duel.aimAt = a.x === 0 && a.y === 0 ? null : { x: a.x, y: a.y };
}
function duelOnPower(p) {
  if (!p || p.seat === duel.seat || p.g !== duel.game || p.n !== duel.turn || phase !== 'flying' || powerUsed || !flying[0]) return;
  if (flyTimer < p.f) { duel.pendingPower = p; return; }   // arrived early: use it on the frame it was tapped
  duel.pendingPower = null;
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
  // both phones run the same shot from the same numbers, so these only nudge away small drift;
  // an old update (a slow or sleeping phone) would drag things backwards, so it's skipped
  const dt = flyTimer - l.f;
  if (dt > 15 || dt < -15) return;
  for (const [nid, x, y, a, vx, vy, av] of duelDecode(l.b)) {
    const b = duelBody(nid); if (!b || b.game.dead) continue;
    const tx = x + vx * dt, ty = y + vy * dt;
    if (Math.hypot(tx - b.position.x, ty - b.position.y) < 4) continue;
    Sleeping.set(b, false);
    duelGlide(b, tx, ty, a + av * dt, false);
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
  if (!duel.myShot && duel.flagTo != null && flag.grab) { flag.phi += (duel.flagTo - flag.phi) * 0.3; flagCheer(flagSpot(flag.phi) || { x: 0, y: 0 }); }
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
    const fp = flag.grab ? r3(flag.phi) : -1;
    if (fp !== duel.flagSent && (fp < 0 || frame % 4 === 0)) { duel.flagSent = fp; duelFx('flag', { p: fp }); }
  } else if (phase === 'flying' && duel.pendingPower && flyTimer >= duel.pendingPower.f) {
    duelOnPower(duel.pendingPower);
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
  if (!allDone || reveal) return;
  if (!duel.myShot && ++duel.settleWait < 240) return;   // the shooter's phone normally reports; after 4 quiet seconds this one does
  // the cats are done: give the fort a moment to stop falling, then hand over
  const moving = bodies().some(b => b.game && !b.isStatic && !b.isSleeping && !b.game.dead && (b.game.kind === 'block' || b.game.kind === 'coon') &&
    b.game.mat !== 'robovac' && b.game.mat !== 'basket' && b.speed > 0.8);
  if (!moving || ++duel.settleWait > DUEL_SETTLE_MAX) duelEndShot();
}

// ---- drawing

const duelOpp = () => duel && duel.oppName || 'Your friend';
const duelName = seat => seat === duel.seat ? 'You' : duel.oppName || 'Friend';
function duelHUD() {
  const shooter = duel.over ? -1 : duelShooter(duel.turn);
  [0, 1].forEach((seat, i) => {
    const y = 46 + i * 52, live = seat === shooter && phase === 'flying' ? (duel.myShot ? score : duel.liveSc) : 0;
    const name = duelName(seat);
    if (seat === shooter) { ctx.fillStyle = DUEL_COLORS[seat]; ctx.beginPath(); ctx.arc(28, y, 9, 0, 7); ctx.fill(); }
    const label = `${name} ${(duel.tot[seat] + duel.scores[seat] + live).toLocaleString()}`;
    text(label, 46, y, 38, '#fff', { align: 'left', stroke: DUEL_COLORS[seat], strokeW: 8 });
    ctx.font = `700 38px ${FONT}`;
    const w = ctx.measureText(label).width;
    duel.left[seat].forEach((type, k) => drawCat(46 + w + 34 + k * 40, y, 15, 0, type, {}));
  });
  if (state === 'play') {
    duelEmoButton(UW - 315, 56);
    iconButton('music', UW - 230, 56, () => music.toggle());
    iconButton('sound', UW - 145, 56, () => { sfx.on = !sfx.on; saveAudio(); });
    iconButton('back', UW - 60, 56, () => { if (confirm('Leave this game?')) duelLeave(); });
  }
  let hint = null;
  if (state === 'play' && !duel.oppHere) hint = `${duelOpp()} dropped out... ${Math.ceil((DUEL_GONE_WAIT - duel.oppGone) / 60)}`;
  else if (state === 'play' && phase === 'aim' && current && !dragging && introTimer === 0 && !(upBanner && upBanner.t >= 0))
    hint = duel.final ? (duel.myShot ? 'One shot to clear it!' : `${duelOpp()}'s one shot to match...`)
      : duel.myShot ? 'Your shot!' : `${duelOpp()} is aiming...`;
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
  if (state === 'play') duelEmoTray();
  duelDrawFloods();
}

// ---- emoji reactions, the way a live stream does them: every tap sends a stream of them floating up the screen on both phones
const DUEL_EMO = ['❤️', '💚', '💜', '😍', '🔥', '😂', '😱', '👏', '😾', '💩'];   // hearts on the top row
const DUEL_EMO_HEART = e => e === '😍' || e === '❤️' || e === '💚' || e === '💜';
const duelEmoImgs = {};
let duelFloods = [], duelEmoUI = { open: false, idle: 0, c: 0, seen: null, last: 0 };
// each emoji drawn once into a little canvas, so a screen full of them stays cheap
function duelEmoImg(e) {
  if (!duelEmoImgs[e]) {
    const c = document.createElement('canvas'); c.width = c.height = 128;
    const g = c.getContext('2d');
    g.font = '100px "Apple Color Emoji","Segoe UI Emoji","Noto Color Emoji",sans-serif';
    g.textAlign = 'center'; g.textBaseline = 'middle'; g.fillText(e, 64, 72);
    duelEmoImgs[e] = c;
  }
  return duelEmoImgs[e];
}
function duelEmoButton(x, y) {
  const r = 34, open = duelEmoUI.open;
  ctx.fillStyle = 'rgba(0,0,0,0.3)'; ctx.beginPath(); ctx.arc(x, y + 4, r, 0, 7); ctx.fill();
  ctx.fillStyle = open ? '#ffd23f' : '#fff6e6'; ctx.beginPath(); ctx.arc(x, y, r, 0, 7); ctx.fill();
  ctx.lineWidth = 3; ctx.strokeStyle = '#c9a77a'; ctx.stroke();
  const s = 46 + (open ? 0 : Math.max(0, Math.sin(frame * 0.05)) ** 8 * 8);   // a little heartbeat now and then, so it gets noticed
  ctx.drawImage(duelEmoImg('😍'), x - s / 2, y - s / 2, s, s);
  uiButtons.push({ x: x + uiShift, y, w: r * 2.3, h: r * 2.3, action: () => { duelEmoUI.open = !duelEmoUI.open; duelEmoUI.idle = 0; } });
}
function duelEmoTray() {
  const u = duelEmoUI;
  if (!u.open) return;
  if (++u.idle > 60 * 7) { u.open = false; return; }   // tucks itself away when it's not being used
  const cols = 5, cell = 76, w = cols * cell + 24, x0 = UW - 24 - w, y0 = 104;
  ctx.fillStyle = 'rgba(24,14,48,0.82)'; rr(x0, y0, w, cell * 2 + 24, 30); ctx.fill();
  ctx.lineWidth = 4; ctx.strokeStyle = '#ffd23f'; ctx.stroke();
  DUEL_EMO.forEach((e, i) => {
    const cx = x0 + 12 + cell * (i % cols) + cell / 2, cy = y0 + 12 + cell * Math.floor(i / cols) + cell / 2;
    const s = 58 * (u.last === i && u.pop > 0 ? 1 + u.pop * 0.03 : 1);
    ctx.drawImage(duelEmoImg(e), cx - s / 2, cy - s / 2, s, s);
    uiButtons.push({ x: cx + uiShift, y: cy, w: cell, h: cell, action: () => duelSendEmo(i) });
  });
  if (u.pop > 0) u.pop--;
}
function duelSendEmo(i) {
  const u = duelEmoUI;
  u.idle = 0; u.last = i; u.pop = 10; u.c++;
  duelFlood(i, true);
  if (duel && duel.room) duel.room.child('emo/' + duel.seat).set({ i, c: u.c, g: duel.game || 0 });
}
function duelOnEmo(all) {
  if (!duel) return;
  const seat = 1 - duel.seat, u = duelEmoUI, e = all && all[seat];
  if (!u.seen) { u.seen = [0, 0]; u.seen[seat] = e ? e.c : 0; return; }   // the first answer is what was there before we joined, which isn't news
  if (!e) return;
  if (e.c < u.seen[seat]) { u.seen[seat] = e.c; return; }
  const n = Math.min(3, e.c - u.seen[seat]);
  u.seen[seat] = e.c;
  for (let k = 0; k < n; k++) duelFlood(e.i, false);
}
// one tap: a stream of seven, mine up the right side, my friend's up the left
function duelFlood(i, mine) {
  const e = DUEL_EMO[i], side = mine ? UW - 190 : 190;
  for (let k = 0; k < 7; k++) {
    duelFloods.push({ e, i, x: side + (Math.random() - 0.5) * 240, y: H + 70 + Math.random() * 40, d: k * 4 + Math.random() * 5, t: 0,
      life: 140 + Math.random() * 70, s: 0.65 + Math.random() * 0.75, sw: 25 + Math.random() * 45, ph: Math.random() * 7,
      vy: (e === '🔥' ? 7.5 : 5.5) + Math.random() * 2.5, dir: mine ? -1 : 1 });
  }
  if (duelFloods.length > 180) duelFloods.splice(0, duelFloods.length - 180);
  sfx.tone('sine', 900 + i * 40, 1500 + i * 40, 0.07, 0.05);   // a soft pop
}
const duelBack = u => { const c = 1.70158; u -= 1; return 1 + (c + 1) * u * u * u + c * u * u; };   // overshoots, then settles
function duelDrawFloods() {
  for (let n = duelFloods.length - 1; n >= 0; n--) {
    const f = duelFloods[n];
    if (f.d > 0) { f.d--; continue; }
    const u = ++f.t / f.life;
    if (u >= 1) { duelFloods.splice(n, 1); continue; }
    f.y -= f.vy * (1 - u * 0.45);
    let x = f.x + Math.sin(f.t * 0.055 + f.ph) * f.sw + f.dir * f.t * 0.35, y = f.y, rot = Math.sin(f.t * 0.05 + f.ph) * 0.18, k = 1;
    const e = f.e;
    if (f.mini) k = 1;
    else if (DUEL_EMO_HEART(e)) k = 1 + 0.22 * Math.max(0, Math.sin(f.t * 0.22 + f.ph)) ** 6;          // hearts beat
    if (e === '😍' && !f.mini && f.t % 9 === 0) duelFloods.push({ e: '❤️', i: 0, mini: true, x, y: y - 20, d: 0, t: 0, life: 45, s: 0.28, sw: 10, ph: f.ph, vy: 2.5, dir: f.dir });   // heart eyes leave little hearts behind
    if (e === '😂') rot = Math.sin(f.t * 0.45) * 0.35;                                                      // shaking with laughter
    if (e === '😱' || e === '😾') { x += (Math.random() - 0.5) * 7; y += (Math.random() - 0.5) * 5; }          // trembling
    if (e === '🔥') { k = 1 + 0.1 * Math.sin(f.t * 0.9) + 0.06 * Math.sin(f.t * 1.7); rot *= 0.4; }          // flickering flames
    if (e === '👏') k = 1 + 0.25 * Math.abs(Math.sin(f.t * 0.35));                                          // clapping
    if (e === '💩') y -= Math.abs(Math.sin(f.t * 0.12)) * 28;                                               // bouncing
    const pop = f.mini ? 1 : f.t < 14 ? duelBack(f.t / 14) : 1;
    const size = 110 * f.s * pop * k;
    ctx.globalAlpha = u > 0.62 ? (1 - u) / 0.38 : 1;
    ctx.save(); ctx.translate(x, y); ctx.rotate(rot);
    ctx.drawImage(duelEmoImg(f.e), -size / 2, -size / 2, size, size);
    ctx.restore();
  }
  ctx.globalAlpha = 1;
}

function drawDuelOver() {
  const me = duel.seat, them = 1 - me, sc = duel.scores, tot = [duel.tot[0] + sc[0], duel.tot[1] + sc[1]];
  const won = duel.forfeit || sc[me] > sc[them], tie = !duel.forfeit && sc[me] === sc[them];
  panel(W / 2, H / 2, 780, 500);
  resultCats(won || tie ? 'happy' : 'sad');
  text(`Round ${duel.round}: ${LEVELS[duel.level].name}`, W / 2, 240, 28, '#8a6a9a', { weight: 500 });
  if (duel.forfeit) {
    text(`${duelOpp()} left. You win!`, W / 2, 310, 44, '#e8578f', { stroke: '#fff', strokeW: 6 });
    button('Leave', W / 2, 600, 180, 72, '#8e7cc3', duelLeave);
    return;
  }
  text(tie ? 'Tied round!' : won ? 'You win the round!' : `${duelOpp()} wins the round!`, W / 2, 290, 50, won ? '#e8578f' : '#7a5a9a', { stroke: '#fff', strokeW: 6 });
  // what happened, in a line or two
  const who = seat => seat === me ? 'You' : duelOpp();
  let l1 = 'Nobody cleared the fort.', l2 = '';
  if (duel.clr >= 0) {
    const k = LEVELS[duel.level].cats.length - duel.left[duel.clr].length;
    l1 = `${who(duel.clr)} cleared their fort in ${k} shot${k === 1 ? '' : 's'}!`;
    if (duel.final) l2 = duel.clr2 ? `${who(1 - duel.clr)} matched it with one shot!` : `${who(1 - duel.clr)} had one shot to match it, and missed.`;
  }
  text(l1, W / 2, 345, 28, '#5b3a1e', { weight: 500 });
  if (l2) text(l2, W / 2, 380, 28, '#5b3a1e', { weight: 500 });
  [me, them].forEach((seat, i) => {
    text(`${duelName(seat)}: +${sc[seat].toLocaleString()}  (total ${tot[seat].toLocaleString()})`, W / 2, 440 + i * 50, 34, DUEL_COLORS[seat], { stroke: '#fff', strokeW: 6 });
  });
  button('Next level', W / 2 + 120, 600, 230, 72, '#4caf6a', duelNextRound);
  button('Leave', W / 2 - 130, 600, 180, 72, '#8e7cc3', duelLeave);
}


function drawDuelLobby() {
  ctx.fillStyle = 'rgba(30,50,60,0.3)'; ctx.fillRect(-uiShift - 50, -500, UW + 100, H + 1000);
  text('Play a friend', W / 2, 110, 64, '#ffe9a8', { stroke: '#3a2160', strokeW: 12 });
  const sc = duelUI.screen;
  iconButton('back', 80 - uiShift + 20, 80, () => {
    if (sc === 'name') { duelNameBox(false); if (duelMyName() && duelLobby) duelUI.screen = 'lobby'; else { duelLobbyOff(); state = 'menu'; } }
    else if (sc === 'room') { duelLeaveQuiet(); duelSave(null); duelGoLobby(); }
    else { duelLobbyOff(); state = 'menu'; }
  });
  if (sc !== 'name') duelNameBox(false);
  const cx = W / 2, cy = H / 2 + 50;
  if (sc === 'name') {
    panel(cx, cy, 640, 380);
    text("What's your name?", cx, cy - 110, 44, '#7a5a9a');
    duelNameBox(true);                   // the <input> sits at cy - 30
    button('Go!', cx, cy + 100, 240, 84, '#4caf6a', duelNameDone);
  } else if (sc === 'loading') {
    panel(cx, cy, 560, 240);
    text('Connecting' + '.'.repeat(1 + Math.floor(frame / 20) % 3), cx, cy, 44, '#7a5a9a');
  } else if (sc === 'lobby') {
    panel(cx, cy, 900, 620);
    text(`You're ${duelMyName() || 'Player'}`, cx - 60, cy - 255, 34, '#5b3a1e');
    button('Change', cx + 250, cy - 255, 150, 56, '#c9a27a', () => { duelUI.screen = 'name'; });
    // the level you'll play when you tap someone
    let lv = duelPickLevel; if (!unlocked(lv)) lv = duelPickLevel = 0;
    const step = d => () => { let i = duelPickLevel; do { i = (i + d + LEVELS.length) % LEVELS.length; } while (!unlocked(i)); duelPickLevel = i; };
    text(`Level ${lv + 1}: ${LEVELS[lv].name}`, cx, cy - 170, 30, '#7a5a9a');
    button('<', cx - 340, cy - 170, 64, 64, '#8e7cc3', step(-1));
    button('>', cx + 340, cy - 170, 64, 64, '#8e7cc3', step(1));
    const list = duelLobby ? duelLobby.list : [];
    if (!list.length) {
      text('Nobody else is here yet.', cx, cy - 20, 34, '#9a8a7a', { weight: 500 });
      text('When a friend taps Play a friend, their name shows up here.', cx, cy + 30, 24, '#9a8a7a', { weight: 500 });
    } else {
      text('Tap a name to play', cx, cy - 105, 26, '#9a8a7a', { weight: 500 });
      list.slice(0, 8).forEach((p, i) => {
        const x = cx + (i % 2 - 0.5) * 400, y = cy - 30 + Math.floor(i / 2) * 92;
        const old = p.v && p.v !== GAME_VERSION;
        const label = p.busy ? `${p.n} (playing)` : old ? `${p.n} (update)` : p.n;
        button(label, x, y, 370, 76, p.busy || old ? '#c8bcae' : DUEL_COLORS[i % 2], () => duelChallenge(p));
      });
    }
    if (duelUI.msg) text(duelUI.msg, cx, cy + 285, 26, '#c0392b', { weight: 500 });
  } else if (sc === 'room' && duel) {
    panel(cx, cy, 680, 320);
    const who = duel.oppName || 'your friend';
    if (duel.calling && frame - duel.calling.at > 60 * 15 && !duel.oppHere) {   // they never came: back to the list, no box
      const n = duel.calling.name; duelLeaveQuiet(); duelSave(null); duelGoLobby(`${n} didn't answer. Try again?`); return;
    }
    text((duel.calling ? `Calling ${who}` : `Joining ${who}`) + '.'.repeat(1 + Math.floor(frame / 20) % 3), cx, cy - 40, 44, '#7a5a9a');
    text(`Level ${duel.level + 1}: ${LEVELS[duel.level].name}`, cx, cy + 30, 28, '#9a8a7a', { weight: 500 });
    if (duel.oppHere && !duel.calling) button('Start!', cx, cy + 105, 260, 80, '#4caf6a', () => duelStart(duel.seat));   // fallback if the auto start is lost
    if (duel.meta && duel.meta.v && duel.meta.v !== GAME_VERSION) text('Different versions: both reload the game', cx, cy + 175, 22, '#c0392b');
  }
}
