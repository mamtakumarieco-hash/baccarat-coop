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

// Verify Supabase login token before letting a player connect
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

  // Auto-create the profile if it is missing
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

  socket.user = { id: user.id, username: profile.username, points: profile.points };
  next();
});
io.on('connection', (socket) => {
  console.log(`Connected: ${socket.user.username}`);

  socket.on('create_room', () => {
    leaveCurrentRoom(socket);
    const code = Math.random().toString(36).substring(2, 8).toUpperCase();
    rooms.set(code, {
      code,
      shoe: createShoe(8),
      phase: 'BETTING',
      players: new Map()
    });
    joinRoom(socket, code);
  });

  socket.on('join_room', (code) => {
    leaveCurrentRoom(socket);
    joinRoom(socket, String(code || '').trim().toUpperCase());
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
    p.bets[spot] = (p.bets[spot] || 0) + amount;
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
    p.bets = {};
    broadcastRoomState(room);
  });

  socket.on('refill_points', async () => {
    const room = rooms.get(socket.roomCode);
    const p = room ? room.players.get(socket.id) : null;
    if (!p || p.points > 0) return;

    const { data: newBalance } = await supabase.rpc('adjust_points', {
      p_user_id: p.id,
      p_delta: 10000,
      p_reason: 'free_refill'
    });

    p.points = newBalance;
    broadcastRoomState(room);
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

  socket.on('disconnect', () => {
    leaveCurrentRoom(socket);
  });
});

function joinRoom(socket, code) {
  const room = rooms.get(code);
  if (!room) return socket.emit('error_msg', 'Room not found. Check the code.');
  if (room.players.size >= 2) return socket.emit('error_msg', 'Table is full (max 2 players).');

  socket.join(code);
  socket.roomCode = code;
  room.players.set(socket.id, {
    id: socket.user.id,
    username: socket.user.username,
    points: socket.user.points,
    bets: {},
    ready: false
  });

  socket.emit('joined_room', { code, userId: socket.user.id });
  broadcastRoomState(room);
}

function leaveCurrentRoom(socket) {
  if (!socket.roomCode) return;
  const room = rooms.get(socket.roomCode);
  if (room) {
    room.players.delete(socket.id);
    if (room.players.size === 0) rooms.delete(room.code);
    else broadcastRoomState(room);
  }
  socket.leave(socket.roomCode);
  socket.roomCode = null;
}

async function runRound(room) {
  room.phase = 'DEALING';
  broadcastRoomState(room);

  const hand = playBaccaratRound(room.shoe);
  const payouts = {};

  for (const [, p] of room.players.entries()) {
    const totalBet = Object.values(p.bets).reduce((s, v) => s + v, 0);
    const winReturn = calculatePayout(p.bets, hand);

    if (winReturn > 0) {
      const { data: newBalance } = await supabase.rpc('adjust_points', {
        p_user_id: p.id,
        p_delta: winReturn,
        p_reason: 'payout'
      });
      p.points = newBalance;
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
    room.phase = 'BETTING';
    broadcastRoomState(room);
  }, 5500);
}

function broadcastRoomState(room) {
  io.to(room.code).emit('room_state', {
    code: room.code,
    phase: room.phase,
    cardsLeft: room.shoe.length,
    players: [...room.players.values()]
  });
}

const PORT = process.env.PORT || 3000;
server.listen(PORT, () => {
  console.log(`Baccarat server running at http://localhost:${PORT}`);
});