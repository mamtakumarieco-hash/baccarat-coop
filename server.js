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

io.on('connection', (socket) => {
  // Send fresh profile to Home Dashboard on connect
  socket.emit('profile_sync', {
    id: socket.user.id,
    username: socket.user.username,
    points: socket.user.points
  });

  // Update chosen avatar icon
  socket.on('set_avatar', (avatar) => {
    if (typeof avatar === 'string' && avatar.length <= 4) {
      socket.user.avatar = avatar;
    }
  });

  // Create Solo (1 player) or Multiplayer (2 to 6 players) room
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
      shoe: createShoe(8),
      phase: 'BETTING',
      players: new Map()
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
    socket.emit('left_room', { points: socket.user.points });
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

    if (error) return socket.emit('error_msg', 'Not enough points for that bet');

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
    // Allow refill from either Home Dashboard or inside a room when at 0 points
    const room = socket.roomCode ? rooms.get(socket.roomCode) : null;
    const p = room ? room.players.get(socket.id) : null;
    const currentPts = p ? p.points : socket.user.points;
    if (currentPts > 0) return;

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
    socket.emit('profile_sync', {
      id: socket.user.id,
      username: socket.user.username,
      points: newBalance
    });
  });

  socket.on('player_ready', async () => {
    const room = rooms.get(socket.roomCode);
    if (!room || room.phase !== 'BETTING') return;
    const p = room.players.get(socket.id);
    if (!p) return;

    p.ready = true;
    broadcastRoomState(room);

    const allReady = [...room.players.values()].every((pl) => pl.ready);
    if (allReady && room.players.size >= 1) {
      await runRound(room);
    }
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

  // Assign the lowest open seat index (0 to maxPlayers - 1)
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
    // Refund any active un-dealt bets if leaving during BETTING phase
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
    room.players.delete(socket.id);
    if (room.players.size === 0) {
      rooms.delete(room.code);
    } else {
      broadcastRoomState(room);
    }
  }
  socket.leave(socket.roomCode);
  socket.roomCode = null;
}

async function runRound(room) {
  room.phase = 'DEALING';
  broadcastRoomState(room);

  const hand = playBaccaratRound(room.shoe);
  const payouts = {};

  for (const [sockId, p] of room.players.entries()) {
    const totalBet = Object.values(p.bets).reduce((s, v) => s + v, 0);
    const winReturn = calculatePayout(p.bets, hand);

    if (totalBet > 0) {
      p.lastBets = { ...p.bets };
    }

    if (winReturn > 0) {
      const { data: newBalance } = await supabase.rpc('adjust_points', {
        p_user_id: p.id,
        p_delta: winReturn,
        p_reason: 'payout'
      });
      p.points = newBalance;
      const sock = io.sockets.sockets.get(sockId);
      if (sock) sock.user.points = newBalance;
    }

    payouts[p.id] = {
      bet: totalBet,
      returned: winReturn,
      net: winReturn - totalBet,
      newBalance: p.points
    };
    p.bets = {};
    p.ready = false;
  }

  io.to(room.code).emit('round_result', { hand, payouts });

  setTimeout(() => {
    if (!rooms.has(room.code)) return;
    room.phase = 'BETTING';
    broadcastRoomState(room);
  }, 5000);
}

function broadcastRoomState(room) {
  const sortedPlayers = [...room.players.values()].sort((a, b) => a.seatIndex - b.seatIndex);
  io.to(room.code).emit('room_state', {
    code: room.code,
    mode: room.mode,
    maxPlayers: room.maxPlayers,
    phase: room.phase,
    cardsLeft: room.shoe.length,
    players: sortedPlayers
  });
}

const PORT = process.env.PORT || 3000;
server.listen(PORT, () => {
  console.log(`Baccarat server running at http://localhost:${PORT}`);
});