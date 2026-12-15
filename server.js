const express = require('express');
const http = require('http');
const path = require('path');
const { Server } = require('socket.io');

const app = express();
const server = http.createServer(app);

// 学校Wi-Fi等のファイアウォール環境でも安定接続できるよう polling と websocket の両方を許可
const io = new Server(server, {
  transports: ['polling', 'websocket'],
  pingTimeout: 30000,
  pingInterval: 10000,
  cors: {
    origin: '*',
    methods: ['GET', 'POST']
  }
});

app.use(express.static(path.join(__dirname, 'public')));

app.get('/health', (req, res) => {
  res.status(200).send('OK');
});

const PORT = process.env.PORT || 3000;

// 部屋管理ストア
const rooms = new Map();

// 定数定義
const SUITS = ['spade', 'heart', 'diamond', 'club'];
const SUIT_SYMBOL = {
  spade: '♠',
  heart: '♥',
  diamond: '♦',
  club: '♣',
  joker: '🃏'
};
const RANK_LABEL = {
  1: 'A',
  2: '2',
  3: '3',
  4: '4',
  5: '5',
  6: '6',
  7: '7',
  8: '8',
  9: '9',
  10: '10',
  11: 'J',
  12: 'Q',
  13: 'K',
  99: 'JOKER'
};

// 通常の強さ: 3(0) < 4(1) < ... < K(10) < A(11) < 2(12) < Joker(13)
function getBaseStrength(rank) {
  if (rank === 99) return 13;
  if (rank === 2) return 12;
  if (rank === 1) return 11;
  return rank - 3; // 3->0 ... 13->10
}

function getEffectiveStrength(rank, isRevolution) {
  if (rank === 99) return 13; // ジョーカーは革命時も最強
  const base = getBaseStrength(rank);
  return isRevolution ? (12 - base) : base;
}

// 階段用の連続値: 3(0) < 4(1) < ... < K(10) < A(11) < 2(12)
function getSequenceOrder(rank) {
  if (rank === 2) return 12;
  if (rank === 1) return 11;
  return rank - 3;
}

// 4桁のユニークな部屋コードを生成
function generateRoomCode() {
  let code;
  do {
    code = String(Math.floor(1000 + Math.random() * 9000));
  } while (rooms.has(code));
  return code;
}

// 54枚の山札生成・シャッフル
function createDeck() {
  const deck = [];
  let idCounter = 1;
  for (const suit of SUITS) {
    for (let rank = 1; rank <= 13; rank++) {
      deck.push({
        id: `c_${idCounter++}`,
        suit,
        rank,
        isJoker: false
      });
    }
  }
  deck.push({ id: `c_${idCounter++}`, suit: 'joker', rank: 99, isJoker: true });
  deck.push({ id: `c_${idCounter++}`, suit: 'joker', rank: 99, isJoker: true });

  // Fisher-Yates シャッフル
  for (let i = deck.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [deck[i], deck[j]] = [deck[j], deck[i]];
  }
  return deck;
}

// 手札を強さ順にソート
function sortHand(hand, isRevolution = false) {
  const suitOrder = { spade: 0, heart: 1, diamond: 2, club: 3, joker: 4 };
  return [...hand].sort((a, b) => {
    const sa = getEffectiveStrength(a.rank, isRevolution);
    const sb = getEffectiveStrength(b.rank, isRevolution);
    if (sa !== sb) return sa - sb;
    return suitOrder[a.suit] - suitOrder[b.suit];
  });
}

// 役判定ロジック
// 戻り値: { valid: boolean, reason?: string, pattern?: Object }
function evaluatePlay(cards, currentField, isRevolution) {
  if (!cards || cards.length === 0) {
    return { valid: false, reason: 'カードを選択してください。' };
  }

  const count = cards.length;
  const jokers = cards.filter(c => c.isJoker);
  const normals = cards.filter(c => !c.isJoker);

  let pattern = null;

  // 1. 単騎出し
  if (count === 1) {
    const c = cards[0];
    const isSpade3 = !c.isJoker && c.suit === 'spade' && c.rank === 3;
    pattern = {
      type: 'single',
      count: 1,
      strength: getEffectiveStrength(c.rank, isRevolution),
      isPureJoker: c.isJoker,
      isSpade3,
      hasEight: !c.isJoker && c.rank === 8,
      triggersRevolution: false,
      baseRank: c.rank
    };
  } else {
    // 2. 複数枚：まず「同数字（ペア・トリプル・フォーカード等）」か判定
    const uniqueRanks = new Set(normals.map(c => c.rank));
    if (normals.length === 0) {
      // ジョーカー2枚のみ（ペア扱い・最強）
      pattern = {
        type: 'group',
        count: 2,
        strength: 13,
        isPureJoker: true,
        isSpade3: false,
        hasEight: false,
        triggersRevolution: false,
        baseRank: 99
      };
    } else if (uniqueRanks.size === 1) {
      const targetRank = normals[0].rank;
      pattern = {
        type: 'group',
        count,
        strength: getEffectiveStrength(targetRank, isRevolution),
        isPureJoker: false,
        isSpade3: false,
        hasEight: targetRank === 8,
        triggersRevolution: count >= 4,
        baseRank: targetRank
      };
    } else if (count >= 3) {
      // 3. 階段判定（同じスートで3枚以上の連続数字、ジョーカーはワイルドカード可）
      const uniqueSuits = new Set(normals.map(c => c.suit));
      if (uniqueSuits.size === 1 && normals.length >= 1) {
        const orders = normals.map(c => getSequenceOrder(c.rank)).sort((a, b) => a - b);
        // 重複数字があれば階段不可
        let hasDup = false;
        for (let i = 1; i < orders.length; i++) {
          if (orders[i] === orders[i - 1]) {
            hasDup = true;
            break;
          }
        }
        if (!hasDup) {
          let neededJokers = 0;
          for (let i = 1; i < orders.length; i++) {
            neededJokers += (orders[i] - orders[i - 1] - 1);
          }
          if (neededJokers <= jokers.length) {
            const remainingJokers = jokers.length - neededJokers;
            const minOrder = orders[0];
            const maxOrder = orders[orders.length - 1];
            // 最も強くなるように余りジョーカーを配置（通常時は上側優先、革命時は下側優先）
            let startOrder, endOrder;
            if (!isRevolution) {
              const addTop = Math.min(remainingJokers, 12 - maxOrder);
              const addBottom = remainingJokers - addTop;
              startOrder = minOrder - addBottom;
              endOrder = maxOrder + addTop;
            } else {
              const addBottom = Math.min(remainingJokers, minOrder);
              const addTop = remainingJokers - addBottom;
              startOrder = minOrder - addBottom;
              endOrder = maxOrder + addTop;
            }

            if (startOrder >= 0 && endOrder <= 12) {
              // 階段全体の実際のランク列を再構築して8切り・強さを計算
              const fullOrders = [];
              for (let o = startOrder; o <= endOrder; o++) {
                fullOrders.push(o);
              }
              const fullRanks = fullOrders.map(o => (o === 12 ? 2 : o === 11 ? 1 : o + 3));
              const hasEight = fullRanks.includes(8);
              const strengths = fullRanks.map(r => getEffectiveStrength(r, isRevolution));
              // 場に出す際の比較用強さ：通常時は階段内の最大強さ、革命時も最大有効強さ（最も強いカード基準）
              const seqStrength = Math.max(...strengths);

              pattern = {
                type: 'sequence',
                count,
                strength: seqStrength,
                isPureJoker: false,
                isSpade3: false,
                hasEight,
                triggersRevolution: count >= 4,
                baseRank: fullRanks[0]
              };
            }
          }
        }
      }
    }
  }

  if (!pattern) {
    return { valid: false, reason: 'そのカードの組み合わせは出せません。' };
  }

  // 場にカードがある場合の比較チェック
  if (currentField && currentField.cards && currentField.cards.length > 0) {
    const fieldPat = currentField.pattern;

    // スペ3返しチェック（場がジョーカー単騎で、出すカードがスペードの3単騎）
    if (fieldPat.type === 'single' && fieldPat.isPureJoker && pattern.type === 'single' && pattern.isSpade3) {
      return { valid: true, pattern, isSpade3Return: true };
    }

    if (pattern.type !== fieldPat.type) {
      return { valid: false, reason: '場と同じ出し方（単騎・複数枚・階段）で出してください。' };
    }
    if (pattern.count !== fieldPat.count) {
      return { valid: false, reason: `場と同じ枚数（${fieldPat.count}枚）で出してください。` };
    }
    if (pattern.strength <= fieldPat.strength) {
      return { valid: false, reason: '場のカードより強いカードを出してください。' };
    }
  }

  return { valid: true, pattern, isSpade3Return: false };
}

// 上がりカードが反則上がりか判定
function checkFoulFinish(cards, isRevolution, rulesEnabled) {
  if (!rulesEnabled) return false;
  for (const c of cards) {
    if (c.isJoker) return true; // ジョーカー上がり禁止
    if (c.rank === 8) return true; // 8切り上がり禁止
    if (!isRevolution && c.rank === 2) return true; // 通常時の2上がり禁止
    if (isRevolution && c.rank === 3) return true; // 革命時の3上がり禁止
  }
  return false;
}

// 階級タイトル一覧取得
function getRankTitles(playerCount) {
  if (playerCount === 4) {
    return ['大富豪', '富豪', '貧民', '大貧民'];
  }
  return ['大富豪', '富豪', '平民', '貧民', '大貧民'];
}

// 階級ごとのポイント付与
function getRankPoints(rankTitle) {
  switch (rankTitle) {
    case '大富豪': return 4;
    case '富豪': return 3;
    case '平民': return 2;
    case '貧民': return 1;
    case '大貧民': return 0;
    default: return 0;
  }
}

// 全プレイヤーへの状態ブロードキャスト（各プレイヤーの手札は本人にのみ送信）
function broadcastRoomState(room) {
  for (const p of room.players) {
    if (p.isBot || !p.socketId) continue;
    const targetSocket = io.sockets.sockets.get(p.socketId);
    if (!targetSocket) continue;

    const sanitizedPlayers = room.players.map(pl => ({
      id: pl.id,
      name: pl.name,
      isBot: pl.isBot,
      isHost: pl.id === room.hostId,
      connected: pl.connected,
      handCount: pl.hand.length,
      hand: pl.id === p.id ? pl.hand : [],
      rankTitle: pl.rankTitle,
      prevRankTitle: pl.prevRankTitle,
      score: pl.score,
      finishedOrder: pl.finishedOrder,
      isFoul: pl.isFoul,
      isMiyakoOchi: pl.isMiyakoOchi
    }));

    const pendingExchangeForMe = room.exchangeState
      ? room.exchangeState.pending.find(item => item.giverId === p.id && !item.completed)
      : null;

    targetSocket.emit('room_state', {
      code: room.code,
      phase: room.phase, // 'lobby' | 'exchange' | 'playing' | 'round_end'
      round: room.round,
      rules: room.rules,
      hostId: room.hostId,
      myId: p.id,
      players: sanitizedPlayers,
      turnIndex: room.turnIndex,
      isRevolution: room.isRevolution,
      field: room.field,
      passCount: room.passCount,
      lastPlayPlayerId: room.lastPlayPlayerId,
      pendingExchange: pendingExchangeForMe
        ? {
            requiredCount: pendingExchangeForMe.count,
            receiverName: room.players.find(x => x.id === pendingExchangeForMe.receiverId)?.name || '',
            reasonText: pendingExchangeForMe.reasonText
          }
        : null,
      exchangeWaitingNames: room.exchangeState
        ? room.exchangeState.pending
            .filter(item => !item.completed)
            .map(item => room.players.find(x => x.id === item.giverId)?.name || '')
        : []
    });
  }
}

function sendToastToRoom(room, text, type = 'info', sound = null) {
  io.to(room.code).emit('game_event', { text, type, sound });
}

// 次の手番プレイヤーインデックスを取得（手札が残っているプレイヤー）
function getNextActiveTurnIndex(room, fromIndex) {
  const n = room.players.length;
  for (let step = 1; step <= n; step++) {
    const idx = (fromIndex + step) % n;
    if (room.players[idx].hand.length > 0) {
      return idx;
    }
  }
  return -1;
}

// ラウンド終了処理と階級・ポイント精算
function finalizeRound(room) {
  if (room.botTimer) {
    clearTimeout(room.botTimer);
    room.botTimer = null;
  }

  const n = room.players.length;
  const titles = getRankTitles(n);

  // 未上がりの残りプレイヤーを処理
  const remaining = room.players.filter(p => p.finishedOrder === null && !p.isFoul);
  for (const p of remaining) {
    p.hand = [];
    p.finishedOrder = room.nextFinishOrder++;
  }

  // 正常上がり順（finishedOrder昇順）
  const normalFinishers = room.players
    .filter(p => !p.isFoul)
    .sort((a, b) => a.finishedOrder - b.finishedOrder);

  // 反則上がり・都落ちプレイヤー（最下位グループ：遅く反則した人ほど下位）
  const foulFinishers = room.players
    .filter(p => p.isFoul)
    .sort((a, b) => a.foulOrder - b.foulOrder);

  const finalRanking = [...normalFinishers, ...foulFinishers];

  finalRanking.forEach((p, idx) => {
    const title = titles[idx];
    p.rankTitle = title;
    p.prevRankTitle = title;
    p.score += getRankPoints(title);
  });

  room.phase = 'round_end';
  room.field = null;
  sendToastToRoom(room, `第${room.round}ラウンド終了！結果を確認してください。`, 'win', 'win');
  broadcastRoomState(room);
}

// プレイヤーがカードを出し切った時の上がり処理
function handlePlayerEmptyHand(room, player, playedCards) {
  const isFoul = checkFoulFinish(playedCards, room.isRevolution, room.rules.foulFinish);

  if (isFoul) {
    player.isFoul = true;
    player.foulOrder = room.nextFoulOrder++;
    sendToastToRoom(
      room,
      `⚠️ ${player.name}さんが反則上がり！大貧民確定です！`,
      'alert',
      'foul'
    );
  } else {
    player.finishedOrder = room.nextFinishOrder++;
    const currentNormalCount = room.players.filter(p => !p.isFoul && p.finishedOrder !== null).length;

    // 都落ち判定：前回大富豪だったプレイヤーが1位（currentNormalCount === 1）を逃した瞬間
    if (room.rules.miyakoOchi && room.round >= 2 && currentNormalCount === 1) {
      const prevDaifugo = room.players.find(p => p.prevRankTitle === '大富豪');
      if (prevDaifugo && prevDaifugo.id !== player.id && prevDaifugo.finishedOrder === null && !prevDaifugo.isFoul) {
        prevDaifugo.hand = [];
        prevDaifugo.isFoul = true;
        prevDaifugo.isMiyakoOchi = true;
        prevDaifugo.foulOrder = room.nextFoulOrder++;
        sendToastToRoom(
          room,
          `😱 都落ち発生！前回大富豪の${prevDaifugo.name}さんが大貧民に転落！`,
          'alert',
          'foul'
        );
      }
    }

    if (!player.isMiyakoOchi) {
      sendToastToRoom(room, `🎉 ${player.name}さんが${currentNormalCount}位で上がりました！`, 'success', 'win');
    }
  }

  // 残り手札ありプレイヤーが1人以下になったらラウンド終了
  const activePlayers = room.players.filter(p => p.hand.length > 0);
  if (activePlayers.length <= 1) {
    finalizeRound(room);
    return true;
  }
  return false;
}

// 場が流れる処理
function clearField(room, nextPlayerIndex, reasonText) {
  room.field = null;
  room.passCount = 0;
  room.lastPlayPlayerId = null;
  room.turnIndex = nextPlayerIndex;
  if (reasonText) {
    sendToastToRoom(room, reasonText, 'info', 'cut');
  }
}

// ラウンド開始処理（カード配布・必要ならカード交換フェーズへ）
function startRound(room) {
  if (room.botTimer) {
    clearTimeout(room.botTimer);
    room.botTimer = null;
  }

  room.round += 1;
  room.isRevolution = false;
  room.field = null;
  room.passCount = 0;
  room.lastPlayPlayerId = null;
  room.nextFinishOrder = 1;
  room.nextFoulOrder = 1;

  for (const p of room.players) {
    p.hand = [];
    p.rankTitle = null;
    p.finishedOrder = null;
    p.isFoul = false;
    p.foulOrder = 0;
    p.isMiyakoOchi = false;
  }

  const deck = createDeck();
  const n = room.players.length;
  deck.forEach((card, idx) => {
    room.players[idx % n].hand.push(card);
  });

  for (const p of room.players) {
    p.hand = sortHand(p.hand, false);
  }

  // 第2ラウンド以降はカード交換を実施
  if (room.round >= 2) {
    const daifugo = room.players.find(p => p.prevRankTitle === '大富豪');
    const fugo = room.players.find(p => p.prevRankTitle === '富豪');
    const hinmin = room.players.find(p => p.prevRankTitle === '貧民');
    const daihinmin = room.players.find(p => p.prevRankTitle === '大貧民');

    if (daifugo && daihinmin && fugo && hinmin) {
      // 大貧民と貧民は自動で最強カードを献上
      const daihinminSorted = sortHand(daihinmin.hand, false);
      const giftFromDaihinmin = daihinminSorted.slice(-2);
      daihinmin.hand = daihinmin.hand.filter(c => !giftFromDaihinmin.some(g => g.id === c.id));

      const hinminSorted = sortHand(hinmin.hand, false);
      const giftFromHinmin = hinminSorted.slice(-1);
      hinmin.hand = hinmin.hand.filter(c => !giftFromHinmin.some(g => g.id === c.id));

      room.phase = 'exchange';
      room.exchangeState = {
        autoGifts: [
          { receiverId: daifugo.id, cards: giftFromDaihinmin },
          { receiverId: fugo.id, cards: giftFromHinmin }
        ],
        pending: [
          {
            giverId: daifugo.id,
            receiverId: daihinmin.id,
            count: 2,
            completed: false,
            chosenCards: [],
            reasonText: `大貧民（${daihinmin.name}さん）に渡す不要なカードを2枚選んでください`
          },
          {
            giverId: fugo.id,
            receiverId: hinmin.id,
            count: 1,
            completed: false,
            chosenCards: [],
            reasonText: `貧民（${hinmin.name}さん）に渡す不要なカードを1枚選んでください`
          }
        ]
      };

      sendToastToRoom(
        room,
        `第${room.round}ラウンド開始！カード交換を行います（大貧民・貧民の最強カードは自動献上されました）。`,
        'info',
        'play'
      );

      // CPUボットが大富豪・富豪の場合は自動で最弱カードを選択
      processBotExchanges(room);
      broadcastRoomState(room);
      return;
    }
  }

  // 第1ラウンドまたは交換不要時：ダイヤの3を持つ人から開始（なければ0番目）
  beginPlayingPhase(room);
}

function beginPlayingPhase(room) {
  room.phase = 'playing';
  room.exchangeState = null;

  let startIdx = 0;
  if (room.round === 1) {
    const d3Idx = room.players.findIndex(p => p.hand.some(c => !c.isJoker && c.suit === 'diamond' && c.rank === 3));
    if (d3Idx !== -1) startIdx = d3Idx;
  } else {
    const daihinminIdx = room.players.findIndex(p => p.prevRankTitle === '大貧民');
    if (daihinminIdx !== -1) startIdx = daihinminIdx;
  }

  room.turnIndex = startIdx;
  sendToastToRoom(
    room,
    `第${room.round}ラウンド対局開始！${room.players[startIdx].name}さんのターンです。`,
    'info',
    'play'
  );
  broadcastRoomState(room);
  scheduleBotTurnIfNeeded(room);
}

function processBotExchanges(room) {
  if (!room.exchangeState) return;
  for (const item of room.exchangeState.pending) {
    if (item.completed) continue;
    const giver = room.players.find(p => p.id === item.giverId);
    if (giver && giver.isBot) {
      const sorted = sortHand(giver.hand, false);
      const chosen = sorted.slice(0, item.count);
      giver.hand = giver.hand.filter(c => !chosen.some(x => x.id === c.id));
      item.chosenCards = chosen;
      item.completed = true;
    }
  }
  checkAllExchangesCompleted(room);
}

function checkAllExchangesCompleted(room) {
  if (!room.exchangeState) return;
  const allDone = room.exchangeState.pending.every(item => item.completed);
  if (!allDone) return;

  // 献上カードと返却カードをそれぞれ付与
  for (const gift of room.exchangeState.autoGifts) {
    const receiver = room.players.find(p => p.id === gift.receiverId);
    if (receiver) {
      receiver.hand = sortHand([...receiver.hand, ...gift.cards], false);
    }
  }
  for (const item of room.exchangeState.pending) {
    const receiver = room.players.find(p => p.id === item.receiverId);
    if (receiver) {
      receiver.hand = sortHand([...receiver.hand, ...item.chosenCards], false);
    }
  }

  sendToastToRoom(room, 'カード交換が完了しました！', 'success', 'play');
  beginPlayingPhase(room);
}

// プレイヤーのカード提出処理（人間・CPU共通）
function executePlayCards(room, playerId, cardIds) {
  if (room.phase !== 'playing') return { ok: false, reason: '現在はプレイ中ではありません。' };

  const currentPlayer = room.players[room.turnIndex];
  if (!currentPlayer || currentPlayer.id !== playerId) {
    return { ok: false, reason: 'あなたのターンではありません。' };
  }

  // 重複ID排除・手札所持チェック
  const uniqueIds = [...new Set(cardIds)];
  if (uniqueIds.length !== cardIds.length) {
    return { ok: false, reason: '不正なカード選択です。' };
  }

  const selectedCards = [];
  for (const cid of uniqueIds) {
    const found = currentPlayer.hand.find(c => c.id === cid);
    if (!found) {
      return { ok: false, reason: '手札にないカードが含まれています。' };
    }
    selectedCards.push(found);
  }

  const evalRes = evaluatePlay(selectedCards, room.field, room.isRevolution);
  if (!evalRes.valid) {
    return { ok: false, reason: evalRes.reason };
  }

  // 手札から削除
  currentPlayer.hand = currentPlayer.hand.filter(c => !uniqueIds.includes(c.id));

  // 場にセット
  room.field = {
    cards: selectedCards,
    pattern: evalRes.pattern,
    playerId: currentPlayer.id,
    playerName: currentPlayer.name
  };
  room.lastPlayPlayerId = currentPlayer.id;
  room.passCount = 0;

  // 革命チェック
  let triggeredRev = false;
  if (room.rules.revolution && evalRes.pattern.triggersRevolution) {
    room.isRevolution = !room.isRevolution;
    triggeredRev = true;
    for (const p of room.players) {
      p.hand = sortHand(p.hand, room.isRevolution);
    }
    io.to(room.code).emit('revolution_banner', { isRevolution: room.isRevolution });
    sendToastToRoom(
      room,
      room.isRevolution ? '🔥 革命発生！カードの強さが逆転しました！' : '🔄 革命返し！カードの強さが元に戻りました！',
      'revolution',
      'revolution'
    );
  } else {
    io.to(room.code).emit('play_sound', { sound: 'play' });
  }

  // 上がり判定
  if (currentPlayer.hand.length === 0) {
    const roundEnded = handlePlayerEmptyHand(room, currentPlayer, selectedCards);
    if (roundEnded) {
      return { ok: true };
    }
    // 上がったプレイヤーの次の人にターンを渡す（場が流れるか判定）
    const nextIdx = getNextActiveTurnIndex(room, room.turnIndex);
    // 8切りやスペ3返しで上がった場合でも、上がった人の次の人が親になる
    clearField(room, nextIdx, `${currentPlayer.name}さんが上がったため場が流れました。`);
    broadcastRoomState(room);
    scheduleBotTurnIfNeeded(room);
    return { ok: true };
  }

  // スペ3返し発動時は即座に場が流れて出した人のターン
  if (evalRes.isSpade3Return) {
    clearField(room, room.turnIndex, `⚔️ ${currentPlayer.name}さんのスペ3返し！場が流れました！`);
    broadcastRoomState(room);
    scheduleBotTurnIfNeeded(room);
    return { ok: true };
  }

  // 8切り発動時は即座に場が流れて出した人のターン
  if (room.rules.eightCut && evalRes.pattern.hasEight) {
    clearField(room, room.turnIndex, `✂️ ${currentPlayer.name}さんの8切り！場が流れました！`);
    broadcastRoomState(room);
    scheduleBotTurnIfNeeded(room);
    return { ok: true };
  }

  // 通常のターン進行
  const nextIdx = getNextActiveTurnIndex(room, room.turnIndex);
  room.turnIndex = nextIdx;
  broadcastRoomState(room);
  scheduleBotTurnIfNeeded(room);
  return { ok: true };
}

// パス処理（人間・CPU共通）
function executePass(room, playerId) {
  if (room.phase !== 'playing') return { ok: false, reason: '現在はプレイ中ではありません。' };

  const currentPlayer = room.players[room.turnIndex];
  if (!currentPlayer || currentPlayer.id !== playerId) {
    return { ok: false, reason: 'あなたのターンではありません。' };
  }

  if (!room.field) {
    return { ok: false, reason: '場にカードがないためパスできません。' };
  }

  io.to(room.code).emit('play_sound', { sound: 'pass' });

  const activeCount = room.players.filter(p => p.hand.length > 0).length;
  // 最後に出した人がまだ手札を持っている場合は (activeCount - 1) 人がパスで流れる
  // 最後に出した人が既に上がっている場合は activeCount 全員がパスで流れる
  const lastPlayer = room.players.find(p => p.id === room.lastPlayPlayerId);
  const lastPlayerStillActive = lastPlayer && lastPlayer.hand.length > 0;
  const requiredPasses = lastPlayerStillActive ? (activeCount - 1) : activeCount;

  room.passCount += 1;

  if (room.passCount >= requiredPasses) {
    let nextLeaderIdx;
    if (lastPlayerStillActive) {
      nextLeaderIdx = room.players.findIndex(p => p.id === lastPlayer.id);
    } else {
      nextLeaderIdx = getNextActiveTurnIndex(room, room.turnIndex);
    }
    const leaderName = room.players[nextLeaderIdx]?.name || '';
    clearField(room, nextLeaderIdx, `全員パス！場が流れて${leaderName}さんの親番です。`);
  } else {
    room.turnIndex = getNextActiveTurnIndex(room, room.turnIndex);
  }

  broadcastRoomState(room);
  scheduleBotTurnIfNeeded(room);
  return { ok: true };
}

// CPUボットの思考ロジック（ソロテスト用）
function scheduleBotTurnIfNeeded(room) {
  if (room.botTimer) {
    clearTimeout(room.botTimer);
    room.botTimer = null;
  }
  if (room.phase !== 'playing') return;

  const current = room.players[room.turnIndex];
  if (!current || !current.isBot) return;

  room.botTimer = setTimeout(() => {
    if (room.phase !== 'playing') return;
    const bot = room.players[room.turnIndex];
    if (!bot || !bot.isBot) return;

    const move = chooseBotMove(bot.hand, room.field, room.isRevolution, room.rules.foulFinish);
    if (move) {
      executePlayCards(room, bot.id, move.map(c => c.id));
    } else {
      executePass(room, bot.id);
    }
  }, 950);
}

function chooseBotMove(hand, field, isRevolution, foulFinishEnabled) {
  const sorted = sortHand(hand, isRevolution);

  // 候補手を生成（単騎・ペア・トリプル・4枚組）
  const candidates = [];

  // 単騎
  for (const c of sorted) {
    candidates.push([c]);
  }

  // 同数字グループ
  const byRank = new Map();
  for (const c of sorted) {
    if (c.isJoker) continue;
    if (!byRank.has(c.rank)) byRank.set(c.rank, []);
    byRank.get(c.rank).push(c);
  }
  for (const [, group] of byRank.entries()) {
    for (let len = 2; len <= group.length; len++) {
      candidates.push(group.slice(0, len));
    }
  }

  // 有効かつ可能なら反則上がりを避ける手を抽出
  const validMoves = [];
  for (const cand of candidates) {
    const res = evaluatePlay(cand, field, isRevolution);
    if (res.valid) {
      const willEmpty = cand.length === hand.length;
      const isFoul = willEmpty && checkFoulFinish(cand, isRevolution, foulFinishEnabled);
      validMoves.push({ cards: cand, strength: res.pattern.strength, isFoul });
    }
  }

  if (validMoves.length === 0) return null;

  // 反則にならない手を優先し、弱いカードから出す
  const safeMoves = validMoves.filter(m => !m.isFoul);
  const pool = safeMoves.length > 0 ? safeMoves : validMoves;
  pool.sort((a, b) => a.strength - b.strength);
  return pool[0].cards;
}

// Socket.io イベントハンドラ
io.on('connection', (socket) => {
  // 部屋作成
  socket.on('create_room', ({ nickname, rules }, callback) => {
    const cleanName = (nickname || '').trim().slice(0, 10) || 'プレイヤー1';
    const code = generateRoomCode();
    const playerId = `p_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`;

    const room = {
      code,
      hostId: playerId,
      phase: 'lobby',
      round: 0,
      rules: {
        eightCut: rules?.eightCut !== undefined ? Boolean(rules.eightCut) : true,
        revolution: rules?.revolution !== undefined ? Boolean(rules.revolution) : true,
        miyakoOchi: rules?.miyakoOchi !== undefined ? Boolean(rules.miyakoOchi) : true,
        foulFinish: rules?.foulFinish !== undefined ? Boolean(rules.foulFinish) : true
      },
      players: [
        {
          id: playerId,
          socketId: socket.id,
          name: cleanName,
          isBot: false,
          connected: true,
          hand: [],
          rankTitle: null,
          prevRankTitle: null,
          score: 0,
          finishedOrder: null,
          isFoul: false,
          foulOrder: 0,
          isMiyakoOchi: false
        }
      ],
      turnIndex: 0,
      isRevolution: false,
      field: null,
      passCount: 0,
      lastPlayPlayerId: null,
      exchangeState: null,
      botTimer: null,
      nextFinishOrder: 1,
      nextFoulOrder: 1
    };

    rooms.set(code, room);
    socket.join(code);
    socket.data.roomCode = code;
    socket.data.playerId = playerId;

    if (typeof callback === 'function') {
      callback({ ok: true, code, playerId });
    }
    broadcastRoomState(room);
  });

  // 部屋参加
  socket.on('join_room', ({ code, nickname }, callback) => {
    const cleanCode = String(code || '').trim();
    const cleanName = (nickname || '').trim().slice(0, 10) || 'ゲスト';
    const room = rooms.get(cleanCode);

    if (!room) {
      if (typeof callback === 'function') {
        callback({ ok: false, reason: '指定された部屋番号が見つかりません。' });
      }
      return;
    }

    if (room.phase !== 'lobby') {
      if (typeof callback === 'function') {
        callback({ ok: false, reason: 'この部屋はすでにゲームが開始されています。' });
      }
      return;
    }

    if (room.players.length >= 5) {
      if (typeof callback === 'function') {
        callback({ ok: false, reason: 'この部屋は満員（最大5人）です。' });
      }
      return;
    }

    const playerId = `p_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`;
    room.players.push({
      id: playerId,
      socketId: socket.id,
      name: cleanName,
      isBot: false,
      connected: true,
      hand: [],
      rankTitle: null,
      prevRankTitle: null,
      score: 0,
      finishedOrder: null,
      isFoul: false,
      foulOrder: 0,
      isMiyakoOchi: false
    });

    socket.join(cleanCode);
    socket.data.roomCode = cleanCode;
    socket.data.playerId = playerId;

    if (typeof callback === 'function') {
      callback({ ok: true, code: cleanCode, playerId });
    }
    sendToastToRoom(room, `${cleanName}さんが入室しました。`, 'info', 'play');
    broadcastRoomState(room);
  });

  // ローカルルール切り替え（ホストのみ）
  socket.on('update_rules', ({ rules }) => {
    const room = rooms.get(socket.data.roomCode);
    if (!room || room.phase !== 'lobby') return;
    if (room.hostId !== socket.data.playerId) return;

    room.rules = {
      eightCut: Boolean(rules.eightCut),
      revolution: Boolean(rules.revolution),
      miyakoOchi: Boolean(rules.miyakoOchi),
      foulFinish: Boolean(rules.foulFinish)
    };
    broadcastRoomState(room);
  });

  // CPUボット補充・解除トグル（ホストのみ）
  socket.on('toggle_bots', () => {
    const room = rooms.get(socket.data.roomCode);
    if (!room || room.phase !== 'lobby') return;
    if (room.hostId !== socket.data.playerId) return;

    const hasBots = room.players.some(p => p.isBot);
    if (hasBots) {
      room.players = room.players.filter(p => !p.isBot);
    } else {
      const botNames = ['CPUタロウ', 'CPUハナコ', 'CPUケンジ', 'CPUサクラ'];
      let botIdx = 0;
      while (room.players.length < 4) {
        const bName = botNames[botIdx % botNames.length];
        botIdx++;
        room.players.push({
          id: `bot_${Date.now()}_${botIdx}`,
          socketId: null,
          name: bName,
          isBot: true,
          connected: true,
          hand: [],
          rankTitle: null,
          prevRankTitle: null,
          score: 0,
          finishedOrder: null,
          isFoul: false,
          foulOrder: 0,
          isMiyakoOchi: false
        });
      }
    }
    broadcastRoomState(room);
  });

  // ゲーム開始 / 次のラウンドへ（ホストのみ）
  socket.on('start_game', ({ resetScores }, callback) => {
    const room = rooms.get(socket.data.roomCode);
    if (!room) return;
    if (room.hostId !== socket.data.playerId) return;

    if (room.players.length < 4 || room.players.length > 5) {
      if (typeof callback === 'function') {
        callback({ ok: false, reason: '4人または5人で開始してください（CPU追加ボタンも使えます）。' });
      }
      return;
    }

    if (resetScores) {
      room.round = 0;
      for (const p of room.players) {
        p.score = 0;
        p.prevRankTitle = null;
        p.rankTitle = null;
      }
    }

    if (typeof callback === 'function') {
      callback({ ok: true });
    }
    startRound(room);
  });

  // カード交換の選択提出（大富豪・富豪）
  socket.on('submit_exchange', ({ cardIds }, callback) => {
    const room = rooms.get(socket.data.roomCode);
    if (!room || room.phase !== 'exchange' || !room.exchangeState) return;

    const playerId = socket.data.playerId;
    const item = room.exchangeState.pending.find(x => x.giverId === playerId && !x.completed);
    if (!item) {
      if (typeof callback === 'function') {
        callback({ ok: false, reason: '現在カード交換の対象ではありません。' });
      }
      return;
    }

    const uniqueIds = [...new Set(cardIds || [])];
    if (uniqueIds.length !== item.count) {
      if (typeof callback === 'function') {
        callback({ ok: false, reason: `カードをちょうど${item.count}枚選択してください。` });
      }
      return;
    }

    const player = room.players.find(p => p.id === playerId);
    const chosen = [];
    for (const cid of uniqueIds) {
      const card = player.hand.find(c => c.id === cid);
      if (!card) {
        if (typeof callback === 'function') {
          callback({ ok: false, reason: '手札のカードを選択してください。' });
        }
        return;
      }
      chosen.push(card);
    }

    player.hand = player.hand.filter(c => !uniqueIds.includes(c.id));
    item.chosenCards = chosen;
    item.completed = true;

    if (typeof callback === 'function') {
      callback({ ok: true });
    }

    checkAllExchangesCompleted(room);
    if (room.phase === 'exchange') {
      broadcastRoomState(room);
    }
  });

  // カード提出
  socket.on('play_cards', ({ cardIds }, callback) => {
    const room = rooms.get(socket.data.roomCode);
    if (!room) return;
    const res = executePlayCards(room, socket.data.playerId, cardIds || []);
    if (typeof callback === 'function') {
      callback(res);
    }
  });

  // パス
  socket.on('pass_turn', (callback) => {
    const room = rooms.get(socket.data.roomCode);
    if (!room) return;
    const res = executePass(room, socket.data.playerId);
    if (typeof callback === 'function') {
      callback(res);
    }
  });

  // 切断処理
  socket.on('disconnect', () => {
    const code = socket.data.roomCode;
    const playerId = socket.data.playerId;
    if (!code || !rooms.has(code)) return;

    const room = rooms.get(code);
    const idx = room.players.findIndex(p => p.id === playerId);
    if (idx === -1) return;

    if (room.phase === 'lobby') {
      const leftName = room.players[idx].name;
      room.players.splice(idx, 1);
      const humanPlayers = room.players.filter(p => !p.isBot);
      if (humanPlayers.length === 0) {
        if (room.botTimer) clearTimeout(room.botTimer);
        rooms.delete(code);
        return;
      }
      if (room.hostId === playerId) {
        room.hostId = humanPlayers[0].id;
      }
      sendToastToRoom(room, `${leftName}さんが退室しました。`, 'info');
      broadcastRoomState(room);
    } else {
      // 対局中の切断は自動的にCPU代理操作へ切り替え、進行が止まらないようにする
      const p = room.players[idx];
      p.connected = false;
      p.isBot = true;
      p.name = `${p.name}(CPU代打)`;
      const humanPlayers = room.players.filter(pl => !pl.isBot && pl.connected);
      if (humanPlayers.length === 0) {
        if (room.botTimer) clearTimeout(room.botTimer);
        rooms.delete(code);
        return;
      }
      if (room.hostId === playerId) {
        room.hostId = humanPlayers[0].id;
      }
      sendToastToRoom(room, `${p.name}に切り替わりました。`, 'alert');
      if (room.phase === 'exchange') {
        processBotExchanges(room);
      }
      broadcastRoomState(room);
      scheduleBotTurnIfNeeded(room);
    }
  });
});

server.listen(PORT, () => {
  console.log(`大富豪サーバー起動完了: ポート ${PORT}`);
});