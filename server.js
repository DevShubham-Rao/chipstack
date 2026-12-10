'use strict';
// Chipstack server — zero dependencies. Realtime via Server-Sent Events, actions via POST.
const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const PORT = process.env.PORT || 3000;
const INDEX = path.join(__dirname, 'public', 'index.html');
const ALPHA = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789'; // no 0/O/1/I
const MAX_PLAYERS = 10;
const MAX_ROOMS = 1000;
const rooms = new Map();

/* ---------- cards ---------- */
const RANKS = '23456789TJQKA';
const SUITS = 'shdc';
const DECK = []; for (const r of RANKS) for (const su of SUITS) DECK.push(r + su);
const PLURAL = ['', '', 'Twos', 'Threes', 'Fours', 'Fives', 'Sixes', 'Sevens', 'Eights', 'Nines', 'Tens', 'Jacks', 'Queens', 'Kings', 'Aces'];
const SINGLE = ['', '', 'Two', 'Three', 'Four', 'Five', 'Six', 'Seven', 'Eight', 'Nine', 'Ten', 'Jack', 'Queen', 'King', 'Ace'];
function shuffled() { const d = DECK.slice(); for (let i = d.length - 1; i > 0; i--) { const j = crypto.randomInt(i + 1); [d[i], d[j]] = [d[j], d[i]]; } return d; }
const rk = c => RANKS.indexOf(c[0]) + 2;
function eval5(cs) {
  const r = cs.map(rk).sort((a, b) => b - a), cnt = {};
  r.forEach(x => { cnt[x] = (cnt[x] || 0) + 1; });
  const g = Object.entries(cnt).map(([k, v]) => [v, +k]).sort((a, b) => b[0] - a[0] || b[1] - a[1]);
  const full = cs.length === 5, flush = full && cs.every(c => c[1] === cs[0][1]);
  let sh = 0;
  if (full && g.length === 5) { if (r[0] - r[4] === 4) sh = r[0]; else if (r.join() === '14,5,4,3,2') sh = 5; }
  const tb = g.map(x => x[1]);
  if (sh && flush) return [8, sh];
  if (g[0][0] === 4) return [7, ...tb];
  if (g[0][0] === 3 && g[1] && g[1][0] === 2) return [6, ...tb];
  if (flush) return [5, ...r];
  if (sh) return [4, sh];
  if (g[0][0] === 3) return [3, ...tb];
  if (g[0][0] === 2 && g[1] && g[1][0] === 2) return [2, ...tb];
  if (g[0][0] === 2) return [1, ...tb];
  return [0, ...tb];
}
const cmp = (a, b) => { for (let i = 0; i < Math.max(a.length, b.length); i++) { const d = (a[i] || 0) - (b[i] || 0); if (d) return d; } return 0; };
function bestHand(cards) {
  if (cards.length <= 5) return eval5(cards);
  let best = null; const n = cards.length;
  const pick = (start, chosen) => {
    if (chosen.length === 5) { const sc = eval5(chosen); if (!best || cmp(sc, best) > 0) best = sc; return; }
    for (let i = start; i < n; i++) { chosen.push(cards[i]); pick(i + 1, chosen); chosen.pop(); }
  };
  pick(0, []);
  return best;
}
function handInfo(sc) {
  const c = sc[0];
  const names = ['High card ' + SINGLE[sc[1]], 'Pair of ' + PLURAL[sc[1]], 'Two pair, ' + PLURAL[sc[1]] + ' and ' + PLURAL[sc[2]], 'Three ' + PLURAL[sc[1]], 'Straight, ' + SINGLE[sc[1]] + ' high', 'Flush, ' + SINGLE[sc[1]] + ' high', 'Full house, ' + PLURAL[sc[1]] + ' over ' + PLURAL[sc[2]], 'Four ' + PLURAL[sc[1]], sc[1] === 14 ? 'Royal flush' : 'Straight flush, ' + SINGLE[sc[1]] + ' high'];
  return { name: names[c], cat: c, royal: c === 8 && sc[1] === 14 };
}

const rid = n => crypto.randomBytes(n).toString('hex');
const clamp = (v, lo, hi) => Math.max(lo, Math.min(hi, v));
const int = v => { const n = Math.floor(Number(v)); return Number.isFinite(n) ? n : NaN; };
const fail = (msg, status = 400) => { const e = new Error(msg); e.status = status; return e; };
const cleanName = n => String(n || '').replace(/[^\p{L}\p{N} _.\-']/gu, '').trim().slice(0, 14);

function newCode() {
  for (let i = 0; i < 60; i++) {
    let c = '';
    for (let j = 0; j < 4; j++) c += ALPHA[crypto.randomInt(ALPHA.length)];
    if (!rooms.has(c)) return c;
  }
  return null;
}

function makePlayer(name, stack) {
  return { id: rid(3), token: rid(12), name, stack, connected: false, sitOut: false, inHand: false,
    folded: false, allIn: false, bet: 0, contrib: 0, acted: false, leaving: false, hole: [], shown: false, handName: '' };
}

function parseSettings(o, base) {
  const s = Object.assign({}, base);
  if (o.startStack !== undefined) { const v = int(o.startStack); if (!(v >= 10 && v <= 10000000)) throw fail('Starting stack must be 10 – 10,000,000'); s.startStack = v; }
  const bb = o.bb !== undefined ? int(o.bb) : s.bb;
  const sb = o.sb !== undefined ? int(o.sb) : s.sb;
  if (!(bb >= 0 && sb >= 0) || bb > s.startStack || sb > bb) throw fail('Blinds must satisfy 0 ≤ small ≤ big ≤ stack');
  s.bb = bb; s.sb = sb;
  if (o.dealCards !== undefined) s.dealCards = !!o.dealCards;
  return s;
}

function createRoom(hostName, opts) {
  if (rooms.size >= MAX_ROOMS) throw fail('Server is full, try again later', 503);
  const settings = parseSettings(opts || {}, { startStack: 1000, sb: 5, bb: 10, dealCards: true });
  const code = newCode();
  if (!code) throw fail('Could not allocate a room code', 503);
  const host = makePlayer(hostName, settings.startStack);
  const room = { code, settings, players: [host], hostId: host.id, dealerIdx: -1, phase: 'lobby', street: null,
    turnId: null, currentBet: 0, lastRaise: 1, handNo: 0, sd: null, roles: {}, log: [], lastResult: '',
    clients: new Set(), lastActive: Date.now(), deck: [], board: [], boardN: 0, showAll: false, lastWinners: [], timer: null };
  rooms.set(code, room);
  addLog(room, `${host.name} opened the room`);
  return { room, player: host };
}

/* ---------- helpers ---------- */
const addLog = (room, text) => { room.log.push({ t: Date.now(), text }); if (room.log.length > 80) room.log.shift(); };
const idxOf = (room, id) => room.players.findIndex(p => p.id === id);
const getP = (room, id) => room.players.find(p => p.id === id);
const canAct = p => p.inHand && !p.folded && !p.allIn && p.stack > 0;
const live = room => room.players.filter(p => p.inHand && !p.folded);
const totalPot = room => room.players.reduce((s, p) => s + p.contrib, 0);
const needsAct = (room, p) => canAct(p) && (!p.acted || p.bet < room.currentBet);
const fmt = n => n.toLocaleString('en-US');

function put(p, x) {
  x = Math.max(0, Math.min(x, p.stack));
  p.stack -= x; p.bet += x; p.contrib += x;
  if (p.stack === 0) p.allIn = true;
  return x;
}

function nextToAct(room, fromIdx) {
  const n = room.players.length;
  for (let k = 1; k <= n; k++) {
    const p = room.players[(fromIdx + k + n) % n];
    if (needsAct(room, p)) return p;
  }
  return null;
}

function roundComplete(room) {
  const act = room.players.filter(canAct);
  if (act.length === 0) return true;
  if (act.every(p => p.acted && p.bet === room.currentBet)) return true;
  if (act.length === 1 && act[0].bet >= room.currentBet) return true;
  return false;
}

/* ---------- hand flow ---------- */
function startHand(room) {
  const ps = room.players;
  const el = ps.filter(p => p.stack > 0 && !p.sitOut && !p.leaving);
  if (el.length < 2) throw fail('Need at least 2 players with chips');
  ps.forEach(p => { p.bet = 0; p.contrib = 0; p.folded = false; p.allIn = false; p.acted = false; p.inHand = el.includes(p); p.hole = []; p.shown = false; p.handName = ''; });
  room.handNo++; room.sd = null; room.lastResult = ''; room.lastWinners = []; room.board = []; room.boardN = 0; room.showAll = false;
  if (room.settings.dealCards) {
    room.deck = shuffled();
    el.forEach(p => { p.hole = [room.deck.pop(), room.deck.pop()]; });
    room.board = [room.deck.pop(), room.deck.pop(), room.deck.pop(), room.deck.pop(), room.deck.pop()];
  }
  const n = ps.length;
  let d = room.dealerIdx;
  do { d = (d + 1) % n; } while (!ps[d].inHand);
  room.dealerIdx = d;
  const nextIn = i => { let j = i; do { j = (j + 1) % n; } while (!ps[j].inHand); return j; };
  const { sb, bb } = room.settings;
  room.street = 'preflop'; room.phase = 'betting'; room.currentBet = 0; room.lastRaise = Math.max(bb, 1);
  room.roles = { dealer: ps[d].id };
  let from = d;
  if (bb > 0) {
    const hu = el.length === 2;
    const sbI = hu ? d : nextIn(d), bbI = nextIn(sbI);
    put(ps[sbI], sb); put(ps[bbI], bb);
    room.currentBet = bb;
    room.roles.sb = ps[sbI].id; room.roles.bb = ps[bbI].id;
    addLog(room, `— Hand #${room.handNo} — ${ps[sbI].name} posts ${fmt(ps[sbI].bet)}, ${ps[bbI].name} posts ${fmt(ps[bbI].bet)}`);
    from = bbI;
  } else {
    addLog(room, `— Hand #${room.handNo} — dealer is ${ps[d].name}`);
  }
  progress(room, from);
}

function progress(room, fromIdx) {
  const lv = live(room);
  if (lv.length === 1) return winUncontested(room, lv[0]);
  for (let guard = 0; guard < 8; guard++) {
    if (roundComplete(room)) {
      if (room.street === 'river') return startShowdown(room);
      if (room.settings.dealCards && room.players.filter(canAct).length <= 1) return beginRunout(room);
      advanceStreet(room);
      fromIdx = room.dealerIdx;
      continue;
    }
    const p = nextToAct(room, fromIdx);
    room.turnId = p ? p.id : null;
    return;
  }
}

function beginRunout(room) {
  room.phase = 'runout'; room.turnId = null; room.showAll = true;
  live(room).forEach(p => { p.shown = true; });
  addLog(room, 'All-in — dealing out the board');
  room.timer = setTimeout(() => runoutStep(room), 1400);
}
function runoutStep(room) {
  room.timer = null;
  if (room.phase !== 'runout') return;
  if (room.street === 'river') startShowdown(room); else advanceStreet(room);
  if (room.phase === 'runout') room.timer = setTimeout(() => runoutStep(room), 1600);
  broadcast(room);
}

function advanceStreet(room) {
  const order = ['preflop', 'flop', 'turn', 'river'];
  room.street = order[order.indexOf(room.street) + 1];
  room.boardN = { flop: 3, turn: 4, river: 5 }[room.street];
  room.players.forEach(p => { p.bet = 0; p.acted = false; });
  room.currentBet = 0; room.lastRaise = Math.max(room.settings.bb, 1);
  room.turnId = null;
  addLog(room, `${room.street[0].toUpperCase() + room.street.slice(1)} — pot ${fmt(totalPot(room))}`);
}

function computePots(room) {
  const ps = room.players.filter(p => p.contrib > 0);
  const levels = [...new Set(ps.map(p => p.contrib))].sort((a, b) => a - b);
  const pots = []; let prev = 0, carry = 0;
  for (const L of levels) {
    let amount = carry; carry = 0;
    for (const p of ps) amount += Math.max(0, Math.min(p.contrib, L) - Math.min(p.contrib, prev));
    prev = L;
    const elig = ps.filter(p => !p.folded && p.contrib >= L).map(p => p.id);
    if (!elig.length) { if (pots.length) pots[pots.length - 1].amount += amount; else carry = amount; continue; }
    const last = pots[pots.length - 1];
    if (last && last.eligible.length === elig.length && last.eligible.every(id => elig.includes(id))) last.amount += amount;
    else pots.push({ amount, eligible: elig, winners: [] });
  }
  pots.forEach(p => { if (p.eligible.length === 1) p.winners = [p.eligible[0]]; });
  return pots;
}

function startShowdown(room) {
  room.phase = 'showdown'; room.street = 'showdown'; room.turnId = null;
  room.sd = computePots(room);
  addLog(room, `Showdown — pot ${fmt(totalPot(room))}`);
  if (!room.settings.dealCards) return;
  room.boardN = 5; room.showAll = true;
  const sc = new Map();
  live(room).forEach(p => { p.shown = true; const s = bestHand([...p.hole, ...room.board]); sc.set(p.id, s); p.handName = handInfo(s).name; });
  room.sd.forEach(pot => {
    let best = null, w = [];
    pot.eligible.forEach(id => { const s = sc.get(id), c = best ? cmp(s, best) : 1; if (c > 0) { best = s; w = [id]; } else if (c === 0) w.push(id); });
    pot.winners = w;
  });
  awardPots(room);
}

function winUncontested(room, w) {
  const total = totalPot(room);
  w.stack += total;
  room.lastResult = `${w.name} wins ${fmt(total)} — everyone else folded`; room.lastWinners = [w.id];
  addLog(room, room.lastResult);
  endHand(room);
}

function awardPots(room) {
  const ps = room.players, n = ps.length;
  const won = new Map();
  room.sd.forEach((pot, i) => {
    const order = pot.winners.map(id => idxOf(room, id)).sort((a, b) => ((a - room.dealerIdx - 1 + n) % n) - ((b - room.dealerIdx - 1 + n) % n));
    const share = Math.floor(pot.amount / order.length), rem = pot.amount - share * order.length;
    order.forEach((pi, k) => { const amt = share + (k < rem ? 1 : 0); ps[pi].stack += amt; won.set(ps[pi].id, (won.get(ps[pi].id) || 0) + amt); });
  });
  const parts = [...won].map(([id, amt]) => { const w = getP(room, id); return `${w.name} wins ${fmt(amt)}${w.handName ? ' with ' + w.handName : ''}`; });
  room.lastResult = parts.join(' · '); room.lastWinners = [...won.keys()];
  addLog(room, room.lastResult);
  endHand(room);
}

function endHand(room) {
  if (room.timer) { clearTimeout(room.timer); room.timer = null; }
  room.phase = 'lobby'; room.street = null; room.turnId = null; room.currentBet = 0; room.sd = null; room.roles = {};
  room.players.forEach(p => { p.bet = 0; p.contrib = 0; p.folded = false; p.allIn = false; p.acted = false; p.inHand = false; });
  room.players.filter(p => p.leaving).forEach(p => removePlayer(room, p.id));
}

function removePlayer(room, id) {
  const i = idxOf(room, id);
  if (i < 0) return;
  room.players.splice(i, 1);
  if (i <= room.dealerIdx) room.dealerIdx--;
  if (room.hostId === id) {
    const nh = room.players.find(p => p.connected) || room.players[0];
    room.hostId = nh ? nh.id : null;
    if (nh) addLog(room, `${nh.name} is now the host`);
  }
  if (!room.players.length) rooms.delete(room.code);
}

/* ---------- actions ---------- */
function turnGuard(room, p) {
  if (room.phase !== 'betting') throw fail('No hand in progress');
  if (room.turnId !== p.id) throw fail("It's not your turn");
}
const hostGuard = (room, p) => { if (room.hostId !== p.id) throw fail('Only the host can do that', 403); };

function foldPlayer(room, p) {
  p.folded = true;
  addLog(room, `${p.name} folds`);
  const wasTurn = room.turnId === p.id;
  const n = room.players.length;
  const cur = room.turnId && !wasTurn ? (idxOf(room, room.turnId) - 1 + n) % n : idxOf(room, p.id);
  progress(room, cur);
}

function act(room, p, m) {
  const ps = room.players;
  switch (m.type) {
    case 'fold': turnGuard(room, p); return foldPlayer(room, p);
    case 'check': {
      turnGuard(room, p);
      if (room.currentBet > p.bet) throw fail('You must call or fold');
      p.acted = true; addLog(room, `${p.name} checks`);
      return progress(room, idxOf(room, p.id));
    }
    case 'call': case 'allin': case 'raise': {
      turnGuard(room, p);
      const toCall = room.currentBet - p.bet;
      let to;
      if (m.type === 'call') {
        if (toCall <= 0) { p.acted = true; addLog(room, `${p.name} checks`); return progress(room, idxOf(room, p.id)); }
        const x = put(p, toCall); p.acted = true;
        addLog(room, `${p.name} calls ${fmt(x)}${p.allIn ? ' (all-in)' : ''}`);
        return progress(room, idxOf(room, p.id));
      }
      to = m.type === 'allin' ? p.bet + p.stack : int(m.to);
      if (m.type === 'allin' && p.stack <= toCall) return act(room, p, { type: 'call' });
      if (!(to > room.currentBet)) throw fail(`Raise must be above ${fmt(room.currentBet)}`);
      const need = to - p.bet;
      if (need > p.stack) throw fail('Not enough chips');
      const isAll = need === p.stack, size = to - room.currentBet;
      if (size < room.lastRaise && !isAll) throw fail(`Minimum is ${fmt(room.currentBet + room.lastRaise)}`);
      const verb = room.currentBet === 0 ? 'bets' : 'raises to';
      put(p, need);
      if (size >= room.lastRaise) { room.lastRaise = size; ps.forEach(q => { if (q !== p) q.acted = false; }); }
      room.currentBet = to; p.acted = true;
      addLog(room, `${p.name} ${verb} ${fmt(to)}${p.allIn ? ' (all-in)' : ''}`);
      return progress(room, idxOf(room, p.id));
    }
    case 'sitOut': p.sitOut = !!m.value; return;
    case 'rebuy': {
      if (p.inHand) throw fail("Can't rebuy during a hand");
      if (p.stack > 0) throw fail('You still have chips');
      p.stack = room.settings.startStack; p.sitOut = false;
      addLog(room, `${p.name} rebuys ${fmt(p.stack)}`); return;
    }
    case 'leave': {
      if (p.inHand && room.phase !== 'lobby') {
        p.leaving = true;
        if (!p.folded && room.phase === 'betting') foldPlayer(room, p);
        return;
      }
      addLog(room, `${p.name} left`); removePlayer(room, p.id); return;
    }
    case 'deal': hostGuard(room, p); if (room.phase !== 'lobby') throw fail('A hand is already running'); return startHand(room);
    case 'pickWinner': {
      hostGuard(room, p);
      if (room.phase !== 'showdown') throw fail('Not at showdown');
      const pot = room.sd[int(m.pot)]; const id = String(m.player);
      if (!pot || !pot.eligible.includes(id)) throw fail('Invalid pick');
      pot.winners = pot.winners.includes(id) ? pot.winners.filter(x => x !== id) : [...pot.winners, id];
      return;
    }
    case 'award': {
      hostGuard(room, p);
      if (room.phase !== 'showdown') throw fail('Not at showdown');
      if (room.sd.some(x => !x.winners.length)) throw fail('Pick a winner for every pot');
      return awardPots(room);
    }
    case 'cancelHand': {
      hostGuard(room, p);
      if (room.phase === 'lobby') throw fail('No hand to cancel');
      ps.forEach(q => { q.stack += q.contrib; });
      addLog(room, 'Hand cancelled — chips returned'); room.lastResult = 'Hand cancelled — chips returned';
      return endHand(room);
    }
    case 'forceFold': {
      hostGuard(room, p);
      const t = getP(room, String(m.player));
      if (!t || room.phase !== 'betting' || !t.inHand || t.folded) throw fail("Can't fold that player");
      return foldPlayer(room, t);
    }
    case 'settings': hostGuard(room, p); room.settings = parseSettings(m, room.settings); addLog(room, `Blinds set to ${room.settings.sb}/${room.settings.bb}`); return;
    case 'addChips': {
      hostGuard(room, p);
      if (room.phase !== 'lobby') throw fail('Add chips between hands');
      const t = getP(room, String(m.player)); const amt = int(m.amount);
      if (!t || !(amt >= 1 && amt <= 10000000)) throw fail('Invalid amount');
      t.stack += amt; addLog(room, `${t.name} gets +${fmt(amt)} chips`); return;
    }
    case 'kick': {
      hostGuard(room, p);
      if (room.phase !== 'lobby') throw fail('Kick between hands');
      const t = getP(room, String(m.player));
      if (!t || t.id === p.id) throw fail("Can't kick that player");
      addLog(room, `${t.name} was removed`); t.kicked = true; removePlayer(room, t.id); return;
    }
    case 'makeHost': {
      hostGuard(room, p);
      const t = getP(room, String(m.player)); if (!t) throw fail('Unknown player');
      room.hostId = t.id; addLog(room, `${t.name} is now the host`); return;
    }
    default: throw fail('Unknown action');
  }
}

function join(room, name, token) {
  if (token) { const ex = room.players.find(p => p.token === token); if (ex) return ex; }
  if (!name) throw fail('Enter a name');
  if (room.players.length >= MAX_PLAYERS) throw fail('Room is full (10 max)');
  if (room.players.some(p => p.name.toLowerCase() === name.toLowerCase())) throw fail('That name is taken in this room');
  const p = makePlayer(name, room.settings.startStack);
  room.players.push(p);
  addLog(room, `${p.name} joined`);
  return p;
}

/* ---------- views & broadcast ---------- */
function view(room, viewerId) {
  const pot = totalPot(room), bets = room.players.reduce((s, p) => s + p.bet, 0);
  const me = getP(room, viewerId);
  const turn = getP(room, room.turnId);
  const out = {
    code: room.code, you: viewerId, hostId: room.hostId, phase: room.phase, street: room.street, handNo: room.handNo,
    dealerId: room.roles.dealer || null, sbId: room.roles.sb || null, bbId: room.roles.bb || null,
    turnId: room.turnId, currentBet: room.currentBet, pot, bets, settings: room.settings, lastResult: room.lastResult,
    board: room.board.slice(0, room.boardN), winners: room.lastWinners,
    turnToCall: turn ? Math.min(room.currentBet - turn.bet, turn.stack) : 0,
    players: room.players.map(p => ({ id: p.id, name: p.name, stack: p.stack, bet: p.bet, contrib: p.contrib, folded: p.folded,
      allIn: p.allIn, sitOut: p.sitOut, connected: p.connected, inHand: p.inHand, leaving: p.leaving,
      cards: p.id === viewerId ? (p.hole.length ? p.hole : null) : (p.shown ? p.hole : null),
      hasCards: p.hole.length > 0 && p.inHand && !p.folded && !p.shown,
      handName: p.shown && p.hole.length ? handInfo(bestHand([...p.hole, ...room.board.slice(0, room.boardN)])).name : '' })),
    sd: room.sd ? room.sd.map(x => ({ amount: x.amount, eligible: x.eligible, winners: x.winners })) : null,
    log: room.log.slice(-40).map(l => l.text),
  };
  if (room.settings.dealCards) {
    const shown = room.board.slice(0, room.boardN);
    out.known = [...new Set([...(me ? me.hole : []), ...shown, ...room.players.filter(p => p.shown).flatMap(p => p.hole)])];
    if (me && me.hole.length) out.myHand = handInfo(bestHand([...me.hole, ...shown]));
  }
  if (me && room.phase === 'betting' && me.inHand && !me.folded) {
    const maxTo = me.bet + me.stack;
    out.me = { toCall: Math.min(room.currentBet - me.bet, me.stack), maxTo, minTo: Math.min(room.currentBet + room.lastRaise, maxTo),
      canRaise: me.stack > room.currentBet - me.bet };
  }
  return out;
}

function broadcast(room) {
  for (const c of room.clients) {
    try { c.res.write(`data: ${JSON.stringify(view(room, c.pid))}\n\n`); } catch (_) {}
  }
}

/* ---------- http ---------- */
function readBody(req) {
  return new Promise((resolve, reject) => {
    let s = '';
    req.on('data', d => { s += d; if (s.length > 10000) { reject(fail('Body too large', 413)); req.destroy(); } });
    req.on('end', () => { try { resolve(s ? JSON.parse(s) : {}); } catch { reject(fail('Bad JSON')); } });
    req.on('error', reject);
  });
}
const send = (res, code, obj) => { res.writeHead(code, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' }); res.end(JSON.stringify(obj)); };
const roomOf = code => { const r = rooms.get(String(code || '').toUpperCase().trim()); if (!r) throw fail('No room with that code', 404); return r; };
const playerOf = (room, token) => { const p = room.players.find(x => x.token === String(token || '')); if (!p) throw fail('You are not in this room', 403); return p; };

const server = http.createServer(async (req, res) => {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  const url = new URL(req.url, 'http://x');
  try {
    if (req.method === 'GET' && (url.pathname === '/' || url.pathname === '/index.html')) {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-cache' });
      return fs.createReadStream(INDEX).pipe(res);
    }
    if (req.method === 'GET' && url.pathname === '/api/check') { // always 200, so a stale saved room doesn't log a 404
      const r = rooms.get(String(url.searchParams.get('code') || '').toUpperCase());
      return send(res, 200, { ok: !!(r && r.players.some(p => p.token === url.searchParams.get('token'))) });
    }
    if (req.method === 'GET' && url.pathname === '/healthz') return send(res, 200, { ok: true, rooms: rooms.size });

    if (req.method === 'GET' && url.pathname === '/api/events') {
      const room = roomOf(url.searchParams.get('code'));
      const p = playerOf(room, url.searchParams.get('token'));
      res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache, no-transform', Connection: 'keep-alive', 'X-Accel-Buffering': 'no' });
      res.write('retry: 2000\n\n');
      const client = { res, pid: p.id };
      room.clients.add(client); p.connected = true; room.lastActive = Date.now();
      broadcast(room);
      req.on('close', () => {
        room.clients.delete(client);
        const still = [...room.clients].some(c => c.pid === p.id);
        if (!still) { p.connected = false; broadcast(room); }
      });
      return;
    }

    if (req.method === 'POST' && url.pathname === '/api/create') {
      const b = await readBody(req);
      const name = cleanName(b.name); if (!name) throw fail('Enter a name');
      const { room, player } = createRoom(name, { startStack: b.startStack, sb: b.sb, bb: b.bb, dealCards: b.dealCards });
      return send(res, 200, { code: room.code, token: player.token });
    }
    if (req.method === 'POST' && url.pathname === '/api/join') {
      const b = await readBody(req);
      const room = roomOf(b.code);
      const p = join(room, cleanName(b.name), b.token);
      room.lastActive = Date.now(); broadcast(room);
      return send(res, 200, { code: room.code, token: p.token });
    }
    if (req.method === 'POST' && url.pathname === '/api/act') {
      const b = await readBody(req);
      const room = roomOf(b.code), p = playerOf(room, b.token);
      act(room, p, b);
      room.lastActive = Date.now(); broadcast(room);
      if (b.type === 'kick') for (const c of [...room.clients]) if (!getP(room, c.pid)) { try { c.res.end(); } catch (_) {} room.clients.delete(c); }
      return send(res, 200, { ok: true });
    }
    send(res, 404, { error: 'Not found' });
  } catch (e) {
    if (!res.headersSent) send(res, e.status || 500, { error: e.status ? e.message : 'Server error' });
    if (!e.status) console.error(e);
  }
});

setInterval(() => { for (const r of rooms.values()) for (const c of r.clients) { try { c.res.write(': ping\n\n'); } catch (_) {} } }, 20000).unref();
setInterval(() => {
  const now = Date.now();
  for (const [code, r] of rooms) if (!r.clients.size && now - r.lastActive > 6 * 3600 * 1000) rooms.delete(code);
}, 600000).unref();

if (require.main === module) server.listen(PORT, () => console.log(`Chipstack running on http://localhost:${PORT}`));
module.exports = { server, bestHand, handInfo, cmp };
