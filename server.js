require('dotenv').config();
const express = require('express');
const http = require('http');
const { Server } = require('socket.io');
const { createClient } = require('@supabase/supabase-js');
const { createShoe, playBaccaratRound, calculatePayout } = require('./baccaratEngine');

const app = express();
const server = http.createServer(app);
const io = new Server(server);

const supabase = createClient(
  process.env.SUPABASE_URL,
  process.env.SUPABASE_SERVICE_ROLE_KEY
);

app.use(express.static('public'));

const rooms = new Map();

function cardVal(rank) {
  if (rank === 'A') return 1;
  if (['10', 'J', 'Q', 'K'].includes(rank)) return 0;
  return parseInt(rank, 10);
}

function sumCards(cards) {
  return cards.reduce((s, c) => s + cardVal(c.rank), 0) % 10;
}

// Build bankroll history curve & stats directly from point_ledger
async function fetchHistory(userId, currentPoints) {
  const { data: rows, error } = await supabase
    .from('point_ledger')
    .select('id, delta, reason, created_at')
    .eq('user_id', userId)
    .order('id', { ascending: false })
    .limit(60);

  if (error || !rows || rows.length === 0) {
    return {
      curve: [{ id: 0, balance: currentPoints, delta: 0, reason: 'start', created_at: new Date().toISOString() }],
      ledger: [],
      stats: { peak: currentPoints, totalWagered: 0, totalWon: 0, netGame: 0 }
    };
  }

  let running = currentPoints;
  const pointsRev = [];
  for (const r of rows) {
    pointsRev.push({
      id: r.id,
      balance: running,
      delta: r.delta,
      reason: r.reason,
      created_at: r.created_at
    });
    running -= r.delta;
  }

  pointsRev.push({
    id: 0,
    balance: Math.max(0, running),
    delta: 0,
    reason: 'start',
    created_at: rows[rows.length - 1].created_at
  });

  const curve = pointsRev.reverse();

  let peak = currentPoints;
  let totalWagered = 0;
  let totalWon = 0;

  for (const pt of curve) {
    if (pt.balance > peak) peak = pt.balance;
  }
  for (const r of rows) {
    if (r.reason.startsWith('bet_') || r.reason === 'rebet') totalWagered += Math.abs(r.delta);
    if (r.reason === 'payout') totalWon += r.delta;
  }

  return {
    curve,
    ledger: rows.slice(0, 25),
    stats: {
      peak,
      totalWagered,
      totalWon,
      netGame: totalWon - totalWagered
    }
  };
}

async function emitProfileAndHistory(socket) {
  const history = await fetchHistory(socket.user.id, socket.user.points);
  socket.emit('profile_sync', {
    id: socket.user.id,
    username: socket.user.username,
    points: socket.user.points,
    history
  });
}

function clearRoomTimers(room) {
  if (!room) return;
  if (room.activeRound?.timer) {
    clearTimeout(room.activeRound.timer);
    room.activeRound.timer = null;
  }
  if (room.nextPhaseTimer) {
    clearTimeout(room.nextPhaseTimer);
    room.nextPhaseTimer = null;
  }
}

function pickSqueezer(room, spot) {
  const seated = [...room.players.values()].sort((a, b) => a.seatIndex - b.seatIndex);
  if (seated.length === 0) return null;

  // 1. Highest bettor on that exact side (player or banker)
  let best = null;
  let bestAmt = 0;
  for (const p of seated) {
    const amt = p.bets?.[spot] || 0;
    if (amt > bestAmt) {
      bestAmt = amt;
      best = p;
    }
  }
  if (best) return best;

  // 2. Fallback: highest total bettor at the table
  for (const p of seated) {
    const tot = Object.values(p.bets || {}).reduce((s, v) => s + v, 0);
    if (tot > bestAmt) {
      bestAmt = tot;
      best = p;
    }
  }
  return best || seated[0];
}

// Verify Supabase login token and load/create profile
io.use(async (socket, next) => {
  const token = socket.handshake.auth.token;
  if (!token) return next(new Error('Missing login token'));

  const { data: { user }, error } = await supabase.auth.getUser(token);
  if (error || !user) return next(new Error('Invalid login token'));

  let { data: profile, error: profErr } = await supabase
    .from('profiles')
    .select('username, points')
    .eq('id', user.id)
    .maybeSingle();

  if (profErr) {
    console.error('Supabase read error:', profErr);
    return next(new Error('DB Error: ' + profErr.message));
  }

  if (!profile) {
    const username = user.user_metadata?.username || 'Player_' + user.id.slice(0, 6);
    const { data: created, error: createErr } = await supabase
      .from('profiles')
      .insert({ id: user.id, username, points: 10000 })
      .select('username, points')
      .single();

    if (createErr) {
      console.error('Supabase create error:', createErr);
      return next(new Error('Create Error: ' + createErr.message));
    }
    profile = created;
  }

  socket.user = {
    id: user.id,
    username: profile.username,
    points: profile.points,
    avatar: '👑'
  };
  next();
});

io.on('connection', async (socket) => {
  await emitProfileAndHistory(socket);

  socket.on('set_avatar', (avatar) => {
    if (typeof avatar === 'string' && avatar.length <= 4) {
      socket.user.avatar = avatar;
    }
  });

  // Home screen +10k / -10k manual bankroll control
  socket.on('manual_adjust', async ({ delta }) => {
    if (delta !== 10000 && delta !== -10000) return;
    if (socket.roomCode) {
      return socket.emit('error_msg', 'Return to the Home Dashboard to adjust funds.');
    }

    const { data: prof } = await supabase
      .from('profiles')
      .select('points')
      .eq('id', socket.user.id)
      .single();

    const current = prof ? prof.points : socket.user.points;
    let actualDelta = delta;

    if (actualDelta < 0) {
      if (current <= 0) return socket.emit('error_msg', 'Bankroll is already at 0 pts.');
      actualDelta = -Math.min(10000, current);
    }

    const reason = actualDelta > 0 ? 'manual_add_10k' : 'manual_sub_10k';
    const { data: newBalance, error } = await supabase.rpc('adjust_points', {
      p_user_id: socket.user.id,
      p_delta: actualDelta,
      p_reason: reason
    });

    if (error) return socket.emit('error_msg', 'Could not update bankroll.');

    socket.user.points = newBalance;
    await emitProfileAndHistory(socket);
  });

  socket.on('create_room', async (options = {}) => {
    await leaveCurrentRoom(socket);

    const mode = options.mode === 'solo' ? 'solo' : 'multi';
    const rawMax = parseInt(options.maxPlayers, 10);
    const maxPlayers = mode === 'solo' ? 1 : Math.min(6, Math.max(2, isNaN(rawMax) ? 2 : rawMax));
    if (options.avatar) socket.user.avatar = options.avatar;

    const code = Math.random().toString(36).substring(2, 8).toUpperCase();
    rooms.set(code, {
      code,
      mode,
      maxPlayers,
      squeezeEnabled: true,
      shoe: createShoe(8),
      phase: 'BETTING',
      players: new Map(),
      activeRound: null,
      nextPhaseTimer: null
    });

    joinRoom(socket, code);
  });

  socket.on('join_room', async (payload) => {
    await leaveCurrentRoom(socket);
    const code = typeof payload === 'string' ? payload : payload?.code;
    if (payload?.avatar) socket.user.avatar = payload.avatar;
    joinRoom(socket, String(code || '').trim().toUpperCase());
  });

  socket.on('leave_room', async () => {
    await leaveCurrentRoom(socket);
    await emitProfileAndHistory(socket);
    socket.emit('left_room');
  });

  socket.on('toggle_squeeze', () => {
    const room = rooms.get(socket.roomCode);
    if (!room) return;
    room.squeezeEnabled = !room.squeezeEnabled;
    broadcastRoomState(room);
  });

  socket.on('place_bet', async ({ spot, amount }) => {
    const room = rooms.get(socket.roomCode);
    const validSpots = ['player', 'banker', 'tie', 'pPair', 'bPair'];
    if (!room || room.phase !== 'BETTING') return;
    if (!validSpots.includes(spot) || !Number.isInteger(amount) || amount <= 0) return;

    const p = room.players.get(socket.id);
    if (!p || p.ready) return;

    const { data: newBalance, error } = await supabase.rpc('adjust_points', {
      p_user_id: p.id,
      p_delta: -amount,
      p_reason: `bet_${spot}`
    });

    if (error) return socket.emit('error_msg', 'Not enough points for that chip');

    p.points = newBalance;
    socket.user.points = newBalance;
    p.bets[spot] = (p.bets[spot] || 0) + amount;
    broadcastRoomState(room);
  });

  socket.on('rebet', async () => {
    const room = rooms.get(socket.roomCode);
    if (!room || room.phase !== 'BETTING') return;
    const p = room.players.get(socket.id);
    if (!p || p.ready || !p.lastBets) return;

    const totalNeeded = Object.values(p.lastBets).reduce((s, v) => s + v, 0);
    if (totalNeeded <= 0) return;

    const { data: newBalance, error } = await supabase.rpc('adjust_points', {
      p_user_id: p.id,
      p_delta: -totalNeeded,
      p_reason: 'rebet'
    });

    if (error) return socket.emit('error_msg', 'Not enough points to rebet');

    p.points = newBalance;
    socket.user.points = newBalance;
    for (const [spot, amt] of Object.entries(p.lastBets)) {
      p.bets[spot] = (p.bets[spot] || 0) + amt;
    }
    broadcastRoomState(room);
  });

  socket.on('clear_bets', async () => {
    const room = rooms.get(socket.roomCode);
    if (!room || room.phase !== 'BETTING') return;
    const p = room.players.get(socket.id);
    if (!p || p.ready) return;

    const refund = Object.values(p.bets).reduce((sum, val) => sum + val, 0);
    if (refund <= 0) return;

    const { data: newBalance } = await supabase.rpc('adjust_points', {
      p_user_id: p.id,
      p_delta: refund,
      p_reason: 'bet_refund'
    });

    p.points = newBalance;
    socket.user.points = newBalance;
    p.bets = {};
    broadcastRoomState(room);
  });

  socket.on('refill_points', async () => {
    const room = socket.roomCode ? rooms.get(socket.roomCode) : null;
    const p = room ? room.players.get(socket.id) : null;
    const currentPts = p ? p.points : socket.user.points;
    if (currentPts >= 10) return;

    const { data: newBalance } = await supabase.rpc('adjust_points', {
      p_user_id: socket.user.id,
      p_delta: 10000,
      p_reason: 'free_refill'
    });

    socket.user.points = newBalance;
    if (p) {
      p.points = newBalance;
      broadcastRoomState(room);
    }
    await emitProfileAndHistory(socket);
  });

  socket.on('player_ready', () => {
    const room = rooms.get(socket.roomCode);
    if (!room || room.phase !== 'BETTING') return;
    const p = room.players.get(socket.id);
    if (!p || p.ready) return;

    p.ready = true;
    broadcastRoomState(room);

    const allReady = [...room.players.values()].every((pl) => pl.ready);
    if (allReady && room.players.size >= 1) {
      startRound(room);
    }
  });

  // Live synchronized Card Squeeze events
  socket.on('squeeze_progress', ({ progress, tilt }) => {
    const room = rooms.get(socket.roomCode);
    const sq = room?.activeRound?.currentSqueeze;
    if (!sq || sq.squeezerId !== socket.user.id) return;

    const safeProgress = Math.max(0, Math.min(1, Number(progress) || 0));
    const safeTilt = Math.max(-1, Math.min(1, Number(tilt) || 0));
    socket.to(room.code).emit('squeeze_update', { progress: safeProgress, tilt: safeTilt });
  });

  socket.on('squeeze_reveal', () => {
    const room = rooms.get(socket.roomCode);
    const sq = room?.activeRound?.currentSqueeze;
    if (!sq || sq.squeezerId !== socket.user.id) return;
    finishCurrentSqueeze(room);
  });

  socket.on('disconnect', async () => {
    await leaveCurrentRoom(socket);
  });
});

function joinRoom(socket, code) {
  const room = rooms.get(code);
  if (!room) return socket.emit('error_msg', 'Room not found. Check the code.');
  if (room.players.size >= room.maxPlayers) {
    return socket.emit('error_msg', `Table is full (${room.maxPlayers}/${room.maxPlayers} players).`);
  }

  const takenSeats = new Set([...room.players.values()].map((pl) => pl.seatIndex));
  let seatIndex = 0;
  while (takenSeats.has(seatIndex)) seatIndex++;

  socket.join(code);
  socket.roomCode = code;
  room.players.set(socket.id, {
    id: socket.user.id,
    username: socket.user.username,
    avatar: socket.user.avatar,
    points: socket.user.points,
    seatIndex,
    bets: {},
    lastBets: null,
    ready: false
  });

  socket.emit('joined_room', {
    code,
    mode: room.mode,
    maxPlayers: room.maxPlayers,
    userId: socket.user.id
  });
  broadcastRoomState(room);
}

async function leaveCurrentRoom(socket) {
  if (!socket.roomCode) return;
  const room = rooms.get(socket.roomCode);
  if (room) {
    const p = room.players.get(socket.id);
    if (p && room.phase === 'BETTING') {
      const refund = Object.values(p.bets).reduce((s, v) => s + v, 0);
      if (refund > 0) {
        const { data: newBalance } = await supabase.rpc('adjust_points', {
          p_user_id: p.id,
          p_delta: refund,
          p_reason: 'leave_refund'
        });
        if (typeof newBalance === 'number') socket.user.points = newBalance;
      }
    }

    const wasCurrentSqueezer = room.activeRound?.currentSqueeze?.squeezerId === socket.user.id;
    room.players.delete(socket.id);

    if (room.players.size === 0) {
      clearRoomTimers(room);
      rooms.delete(room.code);
    } else {
      broadcastRoomState(room);
      if (wasCurrentSqueezer) {
        finishCurrentSqueeze(room);
      } else if (room.phase === 'BETTING') {
        const allReady = [...room.players.values()].every((pl) => pl.ready);
        if (allReady) startRound(room);
      }
    }
  }
  socket.leave(socket.roomCode);
  socket.roomCode = null;
}

// ================= ROUND & SQUEEZE STATE MACHINE =================
function startRound(room) {
  clearRoomTimers(room);
  room.phase = 'DEALING';

  const hand = playBaccaratRound(room.shoe);
  const playerSqueezer = pickSqueezer(room, 'player');
  const bankerSqueezer = pickSqueezer(room, 'banker');

  // Snapshot bets for payout settlement; keep visible on felt during the round
  const roundBets = new Map();
  for (const [, p] of room.players.entries()) {
    const totalBet = Object.values(p.bets).reduce((s, v) => s + v, 0);
    if (totalBet > 0) p.lastBets = { ...p.bets };
    roundBets.set(p.id, { ...p.bets });
    p.ready = false;
  }

  broadcastRoomState(room);

  // FAST 3D FLIP MODE (Squeeze OFF)
  if (!room.squeezeEnabled) {
    room.activeRound = { hand, roundBets, settled: false, timer: null };
    io.to(room.code).emit('deal_flip_only', { hand });

    const totalCards = hand.playerCards.length + hand.bankerCards.length;
    const waitMs = totalCards * 540 + 650;
    room.activeRound.timer = setTimeout(() => settleRound(room), waitMs);
    return;
  }

  // VIP INTERACTIVE SQUEEZE MODE (Squeeze ON)
  const hasThird = hand.playerCards.length > 2 || hand.bankerCards.length > 2;
  const squeezeQueue = [];
  const revealedP = [];
  const revealedB = [];
  let initialFlips = [];
  let faceDownSlots = [];

  if (!hasThird) {
    // 4-card hand: flip P1 & B1 in 3D, then squeeze P2 & B2
    revealedP.push(hand.playerCards[0]);
    revealedB.push(hand.bankerCards[0]);
    initialFlips = [
      { side: 'player', index: 0, card: hand.playerCards[0] },
      { side: 'banker', index: 0, card: hand.bankerCards[0] }
    ];
    faceDownSlots = [
      { side: 'player', index: 1 },
      { side: 'banker', index: 1 }
    ];
    squeezeQueue.push({
      side: 'player',
      cardIndex: 1,
      card: hand.playerCards[1],
      isThird: false,
      label: "PLAYER'S 2ND CARD",
      squeezerId: playerSqueezer.id,
      squeezerName: playerSqueezer.username,
      squeezerAvatar: playerSqueezer.avatar
    });
    squeezeQueue.push({
      side: 'banker',
      cardIndex: 1,
      card: hand.bankerCards[1],
      isThird: false,
      label: "BANKER'S 2ND CARD",
      squeezerId: bankerSqueezer.id,
      squeezerName: bankerSqueezer.username,
      squeezerAvatar: bankerSqueezer.avatar
    });
  } else {
    // 5- or 6-card hand: flip first 4 cards to establish tension, then squeeze 3rd card(s)
    revealedP.push(hand.playerCards[0], hand.playerCards[1]);
    revealedB.push(hand.bankerCards[0], hand.bankerCards[1]);
    initialFlips = [
      { side: 'player', index: 0, card: hand.playerCards[0] },
      { side: 'banker', index: 0, card: hand.bankerCards[0] },
      { side: 'player', index: 1, card: hand.playerCards[1] },
      { side: 'banker', index: 1, card: hand.bankerCards[1] }
    ];
    if (hand.playerCards[2]) {
      squeezeQueue.push({
        side: 'player',
        cardIndex: 2,
        card: hand.playerCards[2],
        isThird: true,
        label: "PLAYER'S 3RD CARD",
        squeezerId: playerSqueezer.id,
        squeezerName: playerSqueezer.username,
        squeezerAvatar: playerSqueezer.avatar
      });
    }
    if (hand.bankerCards[2]) {
      squeezeQueue.push({
        side: 'banker',
        cardIndex: 2,
        card: hand.bankerCards[2],
        isThird: true,
        label: "BANKER'S 3RD CARD",
        squeezerId: bankerSqueezer.id,
        squeezerName: bankerSqueezer.username,
        squeezerAvatar: bankerSqueezer.avatar
      });
    }
  }

  room.activeRound = {
    hand,
    roundBets,
    queue: squeezeQueue,
    revealedP,
    revealedB,
    currentSqueeze: null,
    settled: false,
    timer: null
  };

  io.to(room.code).emit('deal_initial', {
    cardsLeft: hand.cardsLeft,
    reshuffled: hand.reshuffled,
    initialFlips,
    faceDownSlots
  });

  const initialDelay = hasThird ? 2350 : 1650;
  room.activeRound.timer = setTimeout(() => startNextSqueeze(room), initialDelay);
}

function startNextSqueeze(room) {
  if (!rooms.has(room.code) || !room.activeRound) return;

  if (room.activeRound.queue.length === 0) {
    settleRound(room);
    return;
  }

  const sq = room.activeRound.queue.shift();

  // If the original squeezer left the table, reassign to a seated player
  const stillHere = [...room.players.values()].some((p) => p.id === sq.squeezerId);
  if (!stillHere) {
    const fallback = pickSqueezer(room, sq.side);
    if (!fallback) return;
    sq.squeezerId = fallback.id;
    sq.squeezerName = fallback.username;
    sq.squeezerAvatar = fallback.avatar;
  }

  room.phase = 'SQUEEZING';
  room.activeRound.currentSqueeze = sq;

  const durationMs = 9500;
  io.to(room.code).emit('squeeze_start', {
    side: sq.side,
    cardIndex: sq.cardIndex,
    card: sq.card,
    isThird: sq.isThird,
    label: sq.label,
    squeezerId: sq.squeezerId,
    squeezerName: sq.squeezerName,
    squeezerAvatar: sq.squeezerAvatar,
    durationMs,
    visibleScores: {
      player: sumCards(room.activeRound.revealedP),
      banker: sumCards(room.activeRound.revealedB)
    }
  });

  room.activeRound.timer = setTimeout(() => finishCurrentSqueeze(room), durationMs);
}

function finishCurrentSqueeze(room) {
  if (!rooms.has(room.code) || !room.activeRound || !room.activeRound.currentSqueeze) return;

  if (room.activeRound.timer) {
    clearTimeout(room.activeRound.timer);
    room.activeRound.timer = null;
  }

  const sq = room.activeRound.currentSqueeze;
  room.activeRound.currentSqueeze = null;

  if (sq.side === 'player') room.activeRound.revealedP.push(sq.card);
  else room.activeRound.revealedB.push(sq.card);

  io.to(room.code).emit('squeeze_done', {
    side: sq.side,
    cardIndex: sq.cardIndex,
    card: sq.card,
    isThird: sq.isThird,
    newScore: sq.side === 'player'
      ? sumCards(room.activeRound.revealedP)
      : sumCards(room.activeRound.revealedB)
  });

  room.activeRound.timer = setTimeout(() => startNextSqueeze(room), 1150);
}

async function settleRound(room) {
  if (!rooms.has(room.code) || !room.activeRound || room.activeRound.settled) return;
  room.activeRound.settled = true;
  room.phase = 'SETTLING';

  const { hand, roundBets } = room.activeRound;
  const payouts = {};

  for (const [sockId, p] of room.players.entries()) {
    const bets = roundBets.get(p.id) || {};
    const totalBet = Object.values(bets).reduce((s, v) => s + v, 0);
    const winReturn = calculatePayout(bets, hand);

    if (winReturn > 0) {
      const { data: newBalance } = await supabase.rpc('adjust_points', {
        p_user_id: p.id,
        p_delta: winReturn,
        p_reason: 'payout'
      });
      if (typeof newBalance === 'number') {
        p.points = newBalance;
        const sock = io.sockets.sockets.get(sockId);
        if (sock) sock.user.points = newBalance;
      }
    }

    payouts[p.id] = {
      bet: totalBet,
      returned: winReturn,
      net: winReturn - totalBet,
      newBalance: p.points
    };
  }

  io.to(room.code).emit('round_settled', { hand, payouts });
  broadcastRoomState(room);

  room.nextPhaseTimer = setTimeout(() => {
    if (!rooms.has(room.code)) return;
    for (const [, p] of room.players.entries()) {
      p.bets = {};
      p.ready = false;
    }
    room.phase = 'BETTING';
    room.activeRound = null;
    broadcastRoomState(room);
  }, 3800);
}

function broadcastRoomState(room) {
  const sortedPlayers = [...room.players.values()].sort((a, b) => a.seatIndex - b.seatIndex);
  io.to(room.code).emit('room_state', {
    code: room.code,
    mode: room.mode,
    maxPlayers: room.maxPlayers,
    squeezeEnabled: room.squeezeEnabled,
    phase: room.phase,
    cardsLeft: room.shoe.length,
    players: sortedPlayers
  });
}

const PORT = process.env.PORT || 3000;
server.listen(PORT, () => {
  console.log(`Baccarat server running at http://localhost:${PORT}`);
});
