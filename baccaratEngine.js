const crypto = require('crypto');

const SUITS = ['♠', '♥', '♦', '♣'];
const RANKS = ['A', '2', '3', '4', '5', '6', '7', '8', '9', '10', 'J', 'Q', 'K'];

function cardValue(rank) {
  if (rank === 'A') return 1;
  if (['10', 'J', 'Q', 'K'].includes(rank)) return 0;
  return parseInt(rank, 10);
}

function handTotal(cards) {
  return cards.reduce((sum, c) => sum + cardValue(c.rank), 0) % 10;
}

function createShoe(decks = 8) {
  const shoe = [];
  for (let d = 0; d < decks; d++) {
    for (const suit of SUITS) {
      for (const rank of RANKS) {
        shoe.push({ suit, rank });
      }
    }
  }
  // Cryptographically secure Fisher-Yates shuffle
  for (let i = shoe.length - 1; i > 0; i--) {
    const j = crypto.randomInt(0, i + 1);
    [shoe[i], shoe[j]] = [shoe[j], shoe[i]];
  }
  return shoe;
}

function playBaccaratRound(shoe) {
  let reshuffled = false;
  if (shoe.length < 30) {
    const fresh = createShoe(8);
    shoe.splice(0, shoe.length, ...fresh);
    reshuffled = true;
  }

  const playerCards = [shoe.pop(), shoe.pop()];
  const bankerCards = [shoe.pop(), shoe.pop()];

  let pTotal = handTotal(playerCards);
  let bTotal = handTotal(bankerCards);
  const natural = pTotal >= 8 || bTotal >= 8;

  if (!natural) {
    let playerThirdVal = null;

    // Player third-card rule
    if (pTotal <= 5) {
      const p3 = shoe.pop();
      playerCards.push(p3);
      playerThirdVal = cardValue(p3.rank);
      pTotal = handTotal(playerCards);
    }

    // Banker third-card rule
    let bankerDraws = false;
    if (playerThirdVal === null) {
      bankerDraws = bTotal <= 5;
    } else if (bTotal <= 2) {
      bankerDraws = true;
    } else if (bTotal === 3) {
      bankerDraws = playerThirdVal !== 8;
    } else if (bTotal === 4) {
      bankerDraws = playerThirdVal >= 2 && playerThirdVal <= 7;
    } else if (bTotal === 5) {
      bankerDraws = playerThirdVal >= 4 && playerThirdVal <= 7;
    } else if (bTotal === 6) {
      bankerDraws = playerThirdVal === 6 || playerThirdVal === 7;
    }

    if (bankerDraws) {
      bankerCards.push(shoe.pop());
      bTotal = handTotal(bankerCards);
    }
  }

  let outcome = 'tie';
  if (pTotal > bTotal) outcome = 'player';
  else if (bTotal > pTotal) outcome = 'banker';

  return {
    playerCards,
    bankerCards,
    playerTotal: pTotal,
    bankerTotal: bTotal,
    outcome,
    natural,
    playerPair: playerCards[0].rank === playerCards[1].rank,
    bankerPair: bankerCards[0].rank === bankerCards[1].rank,
    reshuffled,
    cardsLeft: shoe.length
  };
}

// Returns total points to credit back (original stake + winnings)
function calculatePayout(bets, hand) {
  let totalReturn = 0;

  if (hand.outcome === 'player' && bets.player) {
    totalReturn += bets.player * 2;
  } else if (hand.outcome === 'banker' && bets.banker) {
    totalReturn += Math.round(bets.banker * 1.95); // 5% commission on Banker win
  } else if (hand.outcome === 'tie') {
    if (bets.tie) totalReturn += bets.tie * 9; // 8:1 + stake
    if (bets.player) totalReturn += bets.player; // Push
    if (bets.banker) totalReturn += bets.banker; // Push
  }

  if (hand.playerPair && bets.pPair) totalReturn += bets.pPair * 12; // 11:1 + stake
  if (hand.bankerPair && bets.bPair) totalReturn += bets.bPair * 12; // 11:1 + stake

  return totalReturn;
}

module.exports = { createShoe, playBaccaratRound, calculatePayout };