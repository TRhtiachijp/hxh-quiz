// UIコントローラ・サーバー時刻同期・1文字5秒リセット・演出連携

(function () {
  const $ = (id) => document.getElementById(id);

  let client = null;
  let roomState = null;
  let gameSnap = null;

  // クライアント側フレーム・同期タイマー用
  let rafId = null;
  let localSegmentShowPerf = 0;
  let localCharDeadlinePerf = 0;
  let localPhaseDeadlinePerf = 0;
  let localMultiBuzzDeadlinePerf = 0;
  let lastCharResetSeq = 0;
  let lastMultiStatus = '';
  let lastCountdownNum = null;
  let buzzSentForSegKey = '';
  let myBuzzStop = null; // 自分が押した瞬間の問題文の表示文字数 { key, count }
  let charTapLockedStep = -1;
  let lastBeepSec = null;
  let wakeLock = null;

  // 得点・順位アニメーション用の前回状態
  let prevScores = new Map();
  let prevRanks = new Map();

  // AI一括取り込みの確認用ドラフト一覧
  let aiDraftItems = [];

  // ===== トースト表示 =====
  let toastTimer = null;
  function showToast(msg) {
    const el = $('toast');
    if (!el) return;
    el.textContent = msg;
    el.classList.remove('hidden');
    if (toastTimer) clearTimeout(toastTimer);
    toastTimer = setTimeout(() => el.classList.add('hidden'), 2800);
  }

  // ===== 画面切替 =====
  function showView(viewId) {
    for (const sec of document.querySelectorAll('.view')) {
      sec.classList.toggle('active', sec.id === viewId);
    }
    if (viewId === 'view-home') {
      refreshHomeStats();
    }
  }

  async function requestWakeLock() {
    try {
      if ('wakeLock' in navigator && !wakeLock) {
        wakeLock = await navigator.wakeLock.request('screen');
        wakeLock.addEventListener('release', () => { wakeLock = null; });
      }
    } catch (_) {}
  }

  function getCleanNickname() {
    const val = ($('input-nickname').value || '').trim().slice(0, 12);
    const name = val || 'ハンター';
    window.QuizStore.setNickname(name);
    $('input-nickname').value = name;
    return name;
  }

  function refreshHomeStats() {
    const genres = window.QuizStore.getGenres();
    const qs = window.QuizStore.getQuestions(null);
    const el = $('home-stats');
    if (el) el.textContent = `収録: ${genres.length}ジャンル / 全${qs.length}問`;
  }

  function syncMuteButtons() {
    const muted = window.SoundFX.muted;
    const icon = muted ? '🔇' : '🔊';
    if ($('btn-toggle-mute')) $('btn-toggle-mute').textContent = icon;
    if ($('btn-home-mute')) $('btn-home-mute').textContent = muted ? '🔇 効果音 OFF' : '🔊 効果音 ON';
  }

  // ===== クライアント初期化 =====
  function ensureClient() {
    if (client) client.destroy();
    client = new window.QuizGameClient({
      onClockSync({ rttMs }) {
        const syncEl = $('lobby-sync-badge');
        if (syncEl) syncEl.textContent = `時刻同期済 (${rttMs}ms)`;
      },
      onRoomReady(code, reconnected) {
        if (reconnected) {
          showToast(`ルーム ${code} に再接続しました`);
        } else if (!String(code).startsWith('S')) {
          showToast(`ルーム ${code} に接続しました`);
        }
      },
      onRoomState(state) {
        roomState = state;
        if (state.phase === 'LOBBY') {
          stopGameLoop();
          prevScores.clear();
          prevRanks.clear();
          renderLobby(state);
          showView('view-lobby');
        }
      },
      onGameState(snap) {
        handleIncomingGameState(snap);
      },
      onConnectionLost() {
        showToast('通信が切れました。自動で再接続しています…');
      },
      onReconnected() {
        showToast('再接続しました！続きから参加します');
      },
      onBuzzRejected(code, message) {
        showToast(message || '早押しが無効になりました');
        buzzSentForSegKey = '';
        myBuzzStop = null;
      },
      onDisconnected(reason) {
        stopGameLoop();
        showToast(reason || '切断されました');
        showView('view-home');
      },
      onError(errMsg) {
        showToast(errMsg);
      }
    });
    return client;
  }

  // ===== ロビー描画 =====
  function renderLobby(state) {
    const isHost = state.isHost;
    const isSolo = state.mode === 'solo';
    $('lobby-room-code').textContent = isSolo ? 'SOLO' : state.roomCode;
    $('btn-share-room').classList.toggle('hidden', isSolo);
    $('lobby-player-count').textContent = `${state.players.length} / 4`;

    $('btn-add-cpu').classList.toggle('hidden', !isHost || state.players.length >= 4);
    $('btn-open-rules').textContent = isHost ? '変更' : '確認';
    $('btn-toggle-all-genres').classList.toggle('hidden', !isHost);
    $('btn-start-match').classList.toggle('hidden', !isHost);
    $('lobby-wait-msg').classList.toggle('hidden', isHost);
    $('btn-start-match').disabled = state.players.length < 2;
    $('btn-start-match').textContent = state.players.length < 2
      ? '2人以上でスタート（またはCPU追加）'
      : `対戦スタート（${state.rules.totalQuestions}問）`;

    const slotsEl = $('lobby-players');
    slotsEl.innerHTML = '';
    for (let i = 0; i < 4; i++) {
      const p = state.players[i];
      const div = document.createElement('div');
      if (p) {
        div.className = `slot-item filled p-color-${i}` + (p.id === state.myId ? ' me' : '');
        const left = document.createElement('div');
        left.className = 'slot-name-wrap';

        const dot = document.createElement('span');
        dot.className = 'slot-dot' + (p.isCpu ? ' cpu' : '') + (!p.connected ? ' offline' : '');
        const nameSpan = document.createElement('span');
        nameSpan.className = 'slot-name';
        nameSpan.textContent = p.name;
        left.append(dot, nameSpan);
        div.appendChild(left);

        if (p.isHost) {
          const badge = document.createElement('span');
          badge.className = 'slot-badge';
          badge.textContent = 'HOST';
          div.appendChild(badge);
        } else if (isHost) {
          const rm = document.createElement('button');
          rm.className = 'slot-remove';
          rm.textContent = '✕';
          rm.title = '外す';
          rm.addEventListener('click', () => client.removePlayer(p.id));
          div.appendChild(rm);
        }
      } else {
        div.className = 'slot-item';
        const empty = document.createElement('span');
        empty.className = 'slot-empty';
        empty.textContent = `空き枠 ${i + 1}`;
        div.appendChild(empty);
      }
      slotsEl.appendChild(div);
    }

    const r = state.rules;
    const speedMap = { slow: 'ゆっくり', normal: '標準', fast: '速い', ultra: '超速' };
    const isMultiCount = state.players.length >= 3;
    const chips = [
      `${r.totalQuestions}問`,
      isMultiCount
        ? `3〜4人全員回答（${r.buzzTimeLimitSec || 10}秒）`
        : `2人早押し（先着1名）`,
      isMultiCount
        ? `正解 +${r.multiFirstCorrectPoints || 20}/+${r.multiOtherCorrectPoints || 10}pt`
        : `正解 +${r.correctPoints}pt`,
      isMultiCount
        ? `誤答 −${r.multiFirstWrongPenalty ?? 20}/−${r.multiOtherWrongPenalty ?? 10}pt`
        : `誤答 −${r.wrongPenalty}pt`,
      `1文字 ${r.charTimeSec || 5}秒`,
      `速度: ${speedMap[r.textSpeed] || '標準'}`
    ];
    if (!isMultiCount && r.speedBonus) chips.push('速度ボーナス有');
    if (r.maxMistakes > 0) chips.push(`${r.maxMistakes}回誤答で失格`);
    if (!isMultiCount && !r.continueAfterWrong) chips.push('誤答時スルー');

    const rulesEl = $('lobby-rule-chips');
    rulesEl.innerHTML = '';
    for (const label of chips) {
      const sp = document.createElement('span');
      sp.className = 'rule-pill';
      sp.textContent = label;
      rulesEl.appendChild(sp);
    }

    $('lobby-pool-count').textContent = `（対象 ${state.poolCount}問）`;
    const genresEl = $('lobby-genres');
    genresEl.innerHTML = '';
    const activeSet = new Set(state.activeGenreIds);
    for (const g of state.genreSummary) {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'genre-pill' + (activeSet.has(g.id) ? ' active' : '') + (!isHost ? ' readonly' : '');
      btn.textContent = `${g.tag} (${g.count})`;
      if (isHost) {
        btn.addEventListener('click', () => {
          const next = activeSet.has(g.id)
            ? state.activeGenreIds.filter((id) => id !== g.id)
            : [...state.activeGenreIds, g.id];
          if (next.length === 0) {
            showToast('最低1つのジャンルを選択してください');
            return;
          }
          client.updateActiveGenres(next);
        });
      }
      genresEl.appendChild(btn);
    }
  }

  // ===== ルール設定シート =====
  function openRulesModal() {
    if (!roomState) return;
    const r = roomState.rules;
    const isHost = roomState.isHost;

    $('rule-total-q').value = r.totalQuestions;
    $('rule-correct-pt').value = r.correctPoints;
    $('rule-wrong-pt').value = r.wrongPenalty;
    $('rule-char-sec').value = r.charTimeSec || 5;
    $('rule-text-speed').value = r.textSpeed;
    $('rule-wait-sec').value = String(r.waitTimeSec);
    $('rule-max-mistakes').value = String(r.maxMistakes);
    $('rule-speed-bonus').checked = !!r.speedBonus;
    $('rule-continue-wrong').checked = !!r.continueAfterWrong;
    $('rule-allow-negative').checked = !!r.allowNegative;
    $('rule-sudden-death').checked = !!r.suddenDeath;
    $('rule-buzz-limit-sec').value = r.buzzTimeLimitSec || 10;
    $('rule-multi-first-ok').value = r.multiFirstCorrectPoints || 20;
    $('rule-multi-other-ok').value = r.multiOtherCorrectPoints || 10;
    $('rule-multi-first-ng').value = r.multiFirstWrongPenalty ?? 20;
    $('rule-multi-other-ng').value = r.multiOtherWrongPenalty ?? 10;

    for (const input of $('modal-rules').querySelectorAll('input, select')) {
      input.disabled = !isHost;
    }
    $('btn-reset-rules').classList.toggle('hidden', !isHost);
    $('modal-rules').classList.remove('hidden');
  }

  function saveAndCloseRulesModal() {
    $('modal-rules').classList.add('hidden');
    if (!roomState || !roomState.isHost || !client) return;
    client.updateRules({
      totalQuestions: Number($('rule-total-q').value) || 30,
      correctPoints: Number($('rule-correct-pt').value) || 10,
      wrongPenalty: Number($('rule-wrong-pt').value) ?? 10,
      answerMode: 'panel',
      charTimeSec: Number($('rule-char-sec').value) || 5,
      textSpeed: $('rule-text-speed').value,
      waitTimeSec: Number($('rule-wait-sec').value) || 5,
      maxMistakes: Number($('rule-max-mistakes').value) || 0,
      speedBonus: $('rule-speed-bonus').checked,
      continueAfterWrong: $('rule-continue-wrong').checked,
      allowNegative: $('rule-allow-negative').checked,
      suddenDeath: $('rule-sudden-death').checked,
      buzzTimeLimitSec: Number($('rule-buzz-limit-sec').value) || 10,
      multiFirstCorrectPoints: Number($('rule-multi-first-ok').value) || 20,
      multiOtherCorrectPoints: Number($('rule-multi-other-ok').value) || 10,
      multiFirstWrongPenalty: Number($('rule-multi-first-ng').value) ?? 20,
      multiOtherWrongPenalty: Number($('rule-multi-other-ng').value) ?? 10
    });
  }

  // ===== サーバー時刻ベースの状態遷移と描画 =====
  function handleIncomingGameState(snap) {
    const prevPhase = gameSnap?.phase;
    const prevBuzzer = gameSnap?.buzzerId;
    const prevQSeq = gameSnap?.questionSeq;
    const prevSegSeq = gameSnap?.segmentSeq;
    gameSnap = snap;

    const syncedNow = client ? client.syncedServerNow() : Date.now();
    const perfNow = performance.now();

    if (snap.phase === 'FINISHED') {
      stopGameLoop();
      window.SoundFX.finish();
      renderResult(snap);
      showView('view-result');
      if (window.QuizEffects?.confetti) window.QuizEffects.confetti(90);
      return;
    }

    showView('view-game');
    requestWakeLock();

    // 同時表示時刻・各締切時刻をクライアントの単調時計 (performance.now) へ変換
    if (snap.segmentShowAtMs) {
      localSegmentShowPerf = perfNow + (snap.segmentShowAtMs - syncedNow);
    }
    if (snap.phaseDeadlineMs) {
      localPhaseDeadlinePerf = perfNow + (snap.phaseDeadlineMs - syncedNow);
    }
    if (snap.multiBuzzDeadlineMs) {
      localMultiBuzzDeadlinePerf = perfNow + (snap.multiBuzzDeadlineMs - syncedNow);
    }
    if (snap.multiMode && snap.myMultiSession?.charDeadlineMs) {
      localCharDeadlinePerf = perfNow + (snap.myMultiSession.charDeadlineMs - syncedNow);
    } else if (snap.charDeadlineMs) {
      localCharDeadlinePerf = perfNow + (snap.charDeadlineMs - syncedNow);
    }

    // セグメント切替時に早押し送信ロックを解除
    if (snap.questionSeq !== prevQSeq || snap.segmentSeq !== prevSegSeq) {
      buzzSentForSegKey = '';
      lastCountdownNum = null;
      lastMultiStatus = '';
      lastCharResetSeq = 0;
      charTapLockedStep = -1;
    }

    // 新しい問題・再開時は問題文の停止を解除
    if (snap.phase === 'COUNTDOWN' || snap.questionSeq !== prevQSeq || snap.segmentSeq !== prevSegSeq) {
      myBuzzStop = null;
    }

    // 効果音 & 演出トリガ
    if (snap.multiMode) {
      const mySess = snap.myMultiSession;
      const curSt = mySess?.status || '';
      if (curSt === 'ANSWERING' && lastMultiStatus !== 'ANSWERING') {
        window.SoundFX.buzz();
        lastCharResetSeq = mySess.charResetSeq || 1;
        charTapLockedStep = -1;
        lastBeepSec = null;
      } else if (curSt === 'ANSWERING' && (mySess.charResetSeq || 0) > lastCharResetSeq) {
        lastCharResetSeq = mySess.charResetSeq;
        charTapLockedStep = -1;
        lastBeepSec = null;
        flashCharGaugeReset();
      }
      lastMultiStatus = curSt;

      if (snap.phase === 'REVEAL' && prevPhase !== 'REVEAL') {
        const myRes = (snap.resolution?.multiResults || []).find((r) => r.playerId === client?.myId);
        if (myRes?.outcome === 'CORRECT') {
          window.SoundFX.correct();
          if (window.QuizEffects?.confetti) window.QuizEffects.confetti(55);
        } else if (myRes?.outcome === 'WRONG') {
          window.SoundFX.wrong();
          triggerScreenShake();
        } else if (snap.resolution?.anyCorrect) {
          window.SoundFX.correct();
        }
      }
    } else if (snap.phase === 'BUZZED' && (prevPhase !== 'BUZZED' || prevBuzzer !== snap.buzzerId)) {
      window.SoundFX.buzz();
      lastCharResetSeq = snap.charResetSeq || 1;
      charTapLockedStep = -1;
      lastBeepSec = null;
    } else if (snap.phase === 'BUZZED' && (snap.charResetSeq || 0) > lastCharResetSeq) {
      lastCharResetSeq = snap.charResetSeq;
      charTapLockedStep = -1;
      lastBeepSec = null;
      flashCharGaugeReset();
    } else if (snap.phase === 'WRONG_FLASH' && prevPhase !== 'WRONG_FLASH') {
      window.SoundFX.wrong();
      triggerScreenShake();
    } else if (snap.phase === 'REVEAL' && prevPhase !== 'REVEAL') {
      if (snap.resolution?.outcome === 'CORRECT') {
        window.SoundFX.correct();
        if (window.QuizEffects?.confetti) window.QuizEffects.confetti(55);
      } else if (snap.resolution?.outcome === 'WRONG_END') {
        window.SoundFX.wrong();
        triggerScreenShake();
      }
    }

    renderGameStatic(snap);
    updateFrame();
    startGameLoop();
  }

  function triggerScreenShake() {
    const shell = $('app');
    if (!shell) return;
    shell.classList.remove('screen-shake');
    void shell.offsetWidth;
    shell.classList.add('screen-shake');
    setTimeout(() => shell.classList.remove('screen-shake'), 420);
  }

  function computeRanks(players) {
    const sorted = players.slice().sort((a, b) => {
      if (a.disqualified !== b.disqualified) return a.disqualified ? 1 : -1;
      return b.score - a.score;
    });
    const rankMap = new Map();
    let r = 1;
    sorted.forEach((p, idx) => {
      if (idx > 0 && (p.score !== sorted[idx - 1].score || p.disqualified !== sorted[idx - 1].disqualified)) {
        r = idx + 1;
      }
      rankMap.set(p.id, r);
    });
    return { sorted, rankMap };
  }

  function renderGameStatic(snap) {
    const myId = client?.myId;
    const isHost = client?.mode === 'host' || client?.mode === 'solo';

    const qBadge = $('game-q-badge');
    if (snap.isSuddenDeath) {
      qBadge.textContent = 'サドンデス';
      qBadge.classList.add('sudden');
    } else {
      qBadge.textContent = `Q.${Math.min(snap.qNumber, snap.totalQuestions)} / ${snap.totalQuestions}`;
      qBadge.classList.remove('sudden');
    }
    $('game-genre-badge').textContent = snap.genreTag;
    syncMuteButtons();

    // スコアボード（順位順に表示＋得点増減ポップ＋順位アップ演出）
    const { sorted, rankMap } = computeRanks(snap.players);
    const sb = $('game-scoreboard');
    sb.innerHTML = '';

    sorted.forEach((p, idx) => {
      const rank = rankMap.get(p.id) || (idx + 1);
      const oldScore = prevScores.has(p.id) ? prevScores.get(p.id) : p.score;
      const delta = p.score - oldScore;
      const oldRank = prevRanks.has(p.id) ? prevRanks.get(p.id) : rank;
      const rankUp = rank < oldRank;

      const mSt = snap.multiMode ? (snap.multiStatuses?.[p.id] || 'WAITING') : '';
      const isBuzzing = snap.multiMode
        ? (snap.phase !== 'REVEAL' && mSt === 'ANSWERING')
        : (snap.phase === 'BUZZED' && snap.buzzerId === p.id);
      const isLocked = snap.multiMode
        ? p.disqualified
        : (p.disqualified || snap.lockedPlayerIds.includes(p.id));

      const card = document.createElement('div');
      card.className = `score-card rank-${rank}`
        + (p.id === myId ? ' me' : '')
        + (isBuzzing ? ' buzzing' : '')
        + (isLocked && !isBuzzing ? ' locked' : '')
        + (rankUp ? ' rank-up' : '');

      const topRow = document.createElement('div');
      topRow.className = 'score-top-row';
      const rkBadge = document.createElement('span');
      rkBadge.className = 'score-rank-tag';
      rkBadge.textContent = p.disqualified ? '失格' : `${rank}位`;
      const nameEl = document.createElement('div');
      nameEl.className = 'score-name';
      nameEl.textContent = p.name;
      topRow.append(rkBadge, nameEl);

      const ptsEl = document.createElement('div');
      ptsEl.className = 'score-pts' + (delta > 0 ? ' score-pop-up' : delta < 0 ? ' score-pop-down' : '');
      ptsEl.textContent = `${p.score}`;

      const subEl = document.createElement('div');
      subEl.className = 'score-sub';
      if (p.disqualified) {
        subEl.textContent = '失格';
      } else if (snap.multiMode && snap.phase !== 'REVEAL' && snap.phase !== 'COUNTDOWN') {
        if (mSt === 'ANSWERING') subEl.textContent = '回答中';
        else if (mSt === 'FINISHED') subEl.textContent = '回答済み';
        else if (!p.connected && !p.isCpu) subEl.textContent = '再接続待';
      } else if (isBuzzing) {
        subEl.textContent = '解答中!';
      } else if (!p.connected && !p.isCpu) {
        subEl.textContent = '再接続待';
      } else if (snap.lockedPlayerIds.includes(p.id)) {
        subEl.textContent = '誤答済';
      } else if (snap.rules.maxMistakes > 0 && p.wrongCount > 0) {
        subEl.textContent = `×${p.wrongCount}`;
      }

      if (delta !== 0) {
        const floatBadge = document.createElement('span');
        floatBadge.className = 'score-delta-float ' + (delta > 0 ? 'plus' : 'minus');
        floatBadge.textContent = delta > 0 ? `+${delta}` : `${delta}`;
        card.appendChild(floatBadge);
      }

      card.append(topRow, ptsEl, subEl);
      sb.appendChild(card);

      prevScores.set(p.id, p.score);
      prevRanks.set(p.id, rank);
    });

    // ステータスバナー
    const banner = $('game-status-banner');
    if (snap.multiMode) {
      if (snap.phase === 'STREAMING' && snap.multiBuzzClosed) {
        banner.className = 'status-banner buzz';
        banner.textContent = '早押し締切！回答中のメンバーを待っています…';
        banner.classList.remove('hidden');
      } else {
        banner.classList.add('hidden');
      }
    } else if (snap.phase === 'BUZZED') {
      const bz = snap.players.find((p) => p.id === snap.buzzerId);
      const rankSummary = (snap.buzzRankings || []).slice(0, 2)
        .map((r) => `${r.rank}位:${r.name} ${(r.reactionMs / 1000).toFixed(2)}秒`)
        .join(' / ');
      banner.className = 'status-banner buzz';
      banner.textContent = rankSummary || `${bz ? bz.name : 'プレイヤー'} が早押し！`;
      banner.classList.remove('hidden');
    } else if (snap.phase === 'WRONG_FLASH' && snap.lastWrong) {
      const lw = snap.lastWrong;
      banner.className = 'status-banner wrong';
      banner.textContent = `✕ ${lw.playerName}「${lw.entered}」(−${lw.penalty}pt${lw.newlyDisqualified ? '・失格' : ''})`;
      banner.classList.remove('hidden');
    } else {
      banner.classList.add('hidden');
    }

    // 正解・解説カード
    const revCard = $('game-reveal-card');
    const multiListEl = $('reveal-multi-list');
    if (snap.phase === 'REVEAL' && snap.revealData) {
      revCard.classList.remove('hidden');
      const outEl = $('reveal-outcome');
      const res = snap.resolution;

      if (res?.outcome === 'MULTI_SUMMARY' && Array.isArray(res.multiResults)) {
        outEl.className = 'reveal-outcome ' + (res.anyCorrect ? 'ok' : 'ng');
        outEl.textContent = res.anyCorrect ? '全員の回答結果' : '全員不正解 / 未回答';
        multiListEl.innerHTML = '';
        for (const r of res.multiResults) {
          const row = document.createElement('div');
          row.className = 'reveal-multi-row';

          const left = document.createElement('div');
          left.className = 'reveal-multi-left';
          const ord = document.createElement('span');
          ord.className = 'reveal-order-tag' + (r.buzzRank ? '' : ' none');
          ord.textContent = r.buzzRank ? `${r.buzzRank}番 (${(r.reactionMs / 1000).toFixed(2)}s)` : '押さず';
          const nm = document.createElement('span');
          nm.textContent = r.name;
          left.append(ord, nm);

          const right = document.createElement('span');
          if (r.outcome === 'CORRECT') {
            right.className = 'reveal-delta-ok';
            right.textContent = `◯ +${r.pointsDelta}pt`;
          } else if (r.outcome === 'WRONG') {
            right.className = 'reveal-delta-ng';
            right.textContent = `✕ ${r.pointsDelta}pt`;
          } else {
            right.className = 'reveal-delta-zero';
            right.textContent = '− 0pt';
          }
          row.append(left, right);
          multiListEl.appendChild(row);
        }
        multiListEl.classList.remove('hidden');
      } else {
        multiListEl.classList.add('hidden');
        if (res?.outcome === 'CORRECT') {
          const bonusTxt = res.speedBonus > 0 ? `（速度+${res.speedBonus}）` : '';
          outEl.className = 'reveal-outcome ok';
          outEl.textContent = `🎉 ${res.playerName} 正解！ +${res.pointsDelta}pt ${bonusTxt}`;
        } else if (res?.outcome === 'WRONG_END') {
          outEl.className = 'reveal-outcome ng';
          outEl.textContent = `✕ ${res.playerName}「${res.entered}」(${res.pointsDelta}pt)`;
        } else {
          outEl.className = 'reveal-outcome ng';
          outEl.textContent = res?.message || '時間切れ（スルー）';
        }
      }
      $('reveal-answer').textContent = snap.revealData.answer;
      $('reveal-note').textContent = snap.revealData.note;
      $('reveal-note').classList.toggle('hidden', !snap.revealData.note);
    } else {
      revCard.classList.add('hidden');
      multiListEl?.classList.add('hidden');
    }

    // 下部アクションゾーン切替
    const isReveal = snap.phase === 'REVEAL';
    let iAmAnswering = false;
    let showWatching = false;

    if (snap.multiMode) {
      const mySess = snap.myMultiSession;
      iAmAnswering = !isReveal && snap.phase !== 'COUNTDOWN' && mySess?.status === 'ANSWERING';
      showWatching = !isReveal && snap.phase !== 'COUNTDOWN' && mySess?.status === 'FINISHED';
    } else {
      iAmAnswering = snap.phase === 'BUZZED' && snap.buzzerId === myId;
      showWatching = snap.phase === 'BUZZED' && snap.buzzerId !== myId;
    }

    $('zone-buzzer').classList.toggle('hidden', iAmAnswering || showWatching || isReveal);
    $('zone-answer').classList.toggle('hidden', !iAmAnswering);
    $('zone-watching').classList.toggle('hidden', !showWatching);
    $('zone-next').classList.toggle('hidden', !isReveal);

    if (iAmAnswering) {
      renderMyAnswerUI(snap);
    } else if (showWatching) {
      renderWatchingUI(snap);
    } else if (isReveal) {
      $('btn-next-question').classList.toggle('hidden', !isHost);
      $('next-auto-msg').classList.toggle('hidden', isHost);
    }
  }

  function renderMyAnswerUI(snap) {
    const src = snap.multiMode ? (snap.myMultiSession || {}) : snap;
    const totalLen = src.answerLength || 0;
    const typed = src.typedChars || [];
    const curStep = src.stepIndex || 0;

    const slotsEl = $('typed-slots');
    slotsEl.innerHTML = '';
    for (let i = 0; i < totalLen; i++) {
      const sp = document.createElement('span');
      const ch = typed[i];
      sp.className = 'char-slot' + (ch ? ' filled' : '') + (i === curStep ? ' current' : '');
      sp.textContent = ch || '？';
      slotsEl.appendChild(sp);
    }

    const grid = $('panel-grid');
    grid.innerHTML = '';
    const options = src.currentStepOptions || [];
    for (const ch of options) {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'panel-tile';
      btn.textContent = ch;
      btn.addEventListener('pointerdown', (e) => {
        e.preventDefault();
        if (charTapLockedStep === curStep) return;
        charTapLockedStep = curStep;
        window.SoundFX.tap();
        btn.classList.add('tapped');
        client.sendAnswerChar(snap.questionSeq, curStep, ch);
      });
      grid.appendChild(btn);
    }
  }

  function renderWatchingUI(snap) {
    const slotsEl = $('watching-slots');
    slotsEl.innerHTML = '';
    if (snap.multiMode) {
      $('watching-label').textContent = '回答済み！他のメンバーの回答終了を待っています…';
      return;
    }
    const bz = snap.players.find((p) => p.id === snap.buzzerId);
    $('watching-label').textContent = `${bz ? bz.name : '相手'} が1文字ずつ解答中…`;
    const total = snap.answerLength || 0;
    for (let i = 0; i < total; i++) {
      const sp = document.createElement('span');
      const ch = snap.typedChars?.[i];
      sp.className = 'char-slot' + (ch ? ' filled' : '');
      sp.textContent = ch || '？';
      slotsEl.appendChild(sp);
    }
  }

  let resetBadgeTimer = null;
  function flashCharGaugeReset() {
    const fill = $('char-gauge-fill');
    const badge = $('char-reset-badge');
    if (fill) {
      fill.style.transition = 'none';
      fill.style.width = '100%';
      fill.classList.remove('urgent');
      fill.classList.add('reset-flash');
      void fill.offsetWidth;
      fill.style.transition = '';
    }
    if (badge) {
      const sec = gameSnap?.rules?.charTimeSec || 5;
      badge.textContent = `${sec}秒リセット!`;
      badge.classList.remove('hidden');
      if (resetBadgeTimer) clearTimeout(resetBadgeTimer);
      resetBadgeTimer = setTimeout(() => {
        badge.classList.add('hidden');
        fill?.classList.remove('reset-flash');
      }, 700);
    }
  }

  // ===== 60fps 同期カウントダウン・同時出題・ゲージ更新ループ =====
  function startGameLoop() {
    if (rafId) cancelAnimationFrame(rafId);
    const tick = () => {
      updateFrame();
      rafId = requestAnimationFrame(tick);
    };
    rafId = requestAnimationFrame(tick);
  }

  function stopGameLoop() {
    if (rafId) {
      cancelAnimationFrame(rafId);
      rafId = null;
    }
  }

  // 問題表示からの経過時間に応じた表示文字数
  function revealedCountAt(elapsedMs) {
    const len = (gameSnap.questionText || '').length;
    if (gameSnap.phase === 'WAITING') return len;
    const step = Math.max(15, gameSnap.charIntervalMs);
    return Math.min(len, gameSnap.baseRevealed + Math.floor(Math.max(0, elapsedMs) / step) + 1);
  }

  // 自分が早押し済みなら、問題文を止める文字数を返す（未押下なら null）
  function getMyStoppedCount() {
    const key = `${gameSnap.questionSeq}_${gameSnap.segmentSeq}`;
    if (myBuzzStop && myBuzzStop.key === key) return myBuzzStop.count;
    // 再接続・再読み込み後は、サーバーが保持する押下時間から復元
    const reactionMs = gameSnap.multiMode ? gameSnap.myMultiSession?.reactionMs : null;
    return reactionMs == null ? null : revealedCountAt(reactionMs);
  }

  function updateFrame() {
    if (!gameSnap) return;
    const perfNow = performance.now();
    const myId = client?.myId;
    const me = gameSnap.players.find((p) => p.id === myId);
    const qText = gameSnap.questionText || '';
    const stoppedCount = getMyStoppedCount();

    const untilShowMs = localSegmentShowPerf - perfNow;
    const isPreShowCountdown = gameSnap.phase === 'COUNTDOWN'
      || ((gameSnap.phase === 'STREAMING' || gameSnap.phase === 'WAITING') && untilShowMs > 0 && gameSnap.segmentSeq === 1);
    const isResumeWait = (gameSnap.phase === 'STREAMING' || gameSnap.phase === 'WAITING') && untilShowMs > 0 && gameSnap.segmentSeq > 1;

    // カウントダウン演出 (3 -> 2 -> 1 -> 問題！)
    $('game-intro-overlay').classList.toggle('hidden', !isPreShowCountdown);
    $('game-question-box').classList.toggle('hidden', isPreShowCountdown);

    if (isPreShowCountdown) {
      $('intro-q-label').textContent = gameSnap.isSuddenDeath ? 'サドンデス！' : `第 ${gameSnap.qNumber} 問`;
      $('intro-genre-label').textContent = gameSnap.genreName;
      const cdEl = $('intro-countdown-num');
      if (cdEl) {
        const countNum = Math.max(1, Math.min(3, Math.ceil(untilShowMs / 500)));
        if (lastCountdownNum !== countNum) {
          lastCountdownNum = countNum;
          cdEl.textContent = String(countNum);
          cdEl.classList.remove('cd-pop');
          void cdEl.offsetWidth;
          cdEl.classList.add('cd-pop');
          window.SoundFX.countdownTick?.();
        }
      }
    } else if (gameSnap.phase === 'STREAMING') {
      if (lastCountdownNum !== 0 && gameSnap.segmentSeq === 1) {
        lastCountdownNum = 0;
        window.SoundFX.countdownGo?.();
      }
      const elapsedShow = Math.max(0, perfNow - localSegmentShowPerf);
      const revealed = isResumeWait
        ? gameSnap.baseRevealed
        : revealedCountAt(elapsedShow);

      // 押した本人の画面だけ、押した時点で問題文を止める
      $('game-question-text').textContent = qText.slice(0, stoppedCount ?? revealed);
      if (stoppedCount === null) {
        const cursor = document.createElement('span');
        cursor.className = 'stream-cursor';
        $('game-question-text').appendChild(cursor);
      }
    } else if (gameSnap.phase === 'WAITING' && stoppedCount !== null) {
      $('game-question-text').textContent = qText.slice(0, stoppedCount);
    } else if (gameSnap.phase === 'WAITING' || gameSnap.phase === 'REVEAL') {
      $('game-question-text').textContent = qText;
    } else if (gameSnap.phase === 'BUZZED' || gameSnap.phase === 'WRONG_FLASH') {
      const cut = (gameSnap.buzzerId === myId && stoppedCount !== null)
        ? stoppedCount
        : Math.min(qText.length, gameSnap.baseRevealed);
      $('game-question-text').textContent = qText.slice(0, cut);
    }

    // 早押しボタンの有効/無効（同時表示時刻を過ぎてから有効化）
    const segKey = `${gameSnap.questionSeq}_${gameSnap.segmentSeq}`;
    const multiBuzzExpired = gameSnap.multiMode && (gameSnap.multiBuzzClosed || perfNow >= localMultiBuzzDeadlinePerf);
    const alreadyInMulti = gameSnap.multiMode && !!gameSnap.myMultiSession;
    const canBuzzNow = (gameSnap.phase === 'STREAMING' || gameSnap.phase === 'WAITING')
      && untilShowMs <= 0
      && me && !me.disqualified
      && !gameSnap.lockedPlayerIds.includes(myId)
      && !multiBuzzExpired
      && !alreadyInMulti
      && buzzSentForSegKey !== segKey;

    const buzzBtn = $('btn-buzz');
    buzzBtn.disabled = !canBuzzNow;
    if (me?.disqualified) {
      $('buzz-sub').textContent = '失格';
    } else if (multiBuzzExpired) {
      $('buzz-sub').textContent = '時間切れ（0pt）';
    } else if (gameSnap.lockedPlayerIds.includes(myId)) {
      $('buzz-sub').textContent = 'この問題は解答済';
    } else if (isPreShowCountdown || isResumeWait) {
      $('buzz-sub').textContent = 'もうすぐ出題…';
    } else if (buzzSentForSegKey === segKey) {
      $('buzz-sub').textContent = '判定中…';
    } else if (gameSnap.multiMode) {
      const remBuzzSec = Math.max(0, (localMultiBuzzDeadlinePerf - perfNow) / 1000);
      $('buzz-sub').textContent = `残り ${remBuzzSec.toFixed(1)}秒`;
    } else {
      $('buzz-sub').textContent = '早押し解答！';
    }

    // タイマーゲージ更新
    const bar = $('game-timer-bar');
    const isAnsweringChar = gameSnap.multiMode
      ? (gameSnap.phase !== 'REVEAL' && gameSnap.myMultiSession?.status === 'ANSWERING')
      : (gameSnap.phase === 'BUZZED');

    if (gameSnap.multiMode && gameSnap.phase === 'STREAMING' && !isPreShowCountdown) {
      // 上部バーは常に問題ごとの早押し制限時間（デフォルト10秒）を止めずに表示
      const remBuzz = Math.max(0, localMultiBuzzDeadlinePerf - perfNow);
      const durBuzz = Math.max(1000, (gameSnap.rules.buzzTimeLimitSec || 10) * 1000);
      const pctBuzz = Math.max(0, Math.min(100, (remBuzz / durBuzz) * 100));
      bar.style.width = `${pctBuzz}%`;
      bar.classList.toggle('urgent', remBuzz <= 3000);
    } else if (gameSnap.phase === 'BUZZED') {
      const rem = Math.max(0, localCharDeadlinePerf - perfNow);
      const dur = Math.max(1000, (gameSnap.rules.charTimeSec || 5) * 1000);
      const pct = Math.max(0, Math.min(100, (rem / dur) * 100));
      bar.style.width = `${pct}%`;
      bar.classList.toggle('urgent', rem <= 2000);
    } else if (gameSnap.phase === 'WAITING') {
      const rem = Math.max(0, localPhaseDeadlinePerf - perfNow);
      const dur = Math.max(1, gameSnap.phaseDurationMs);
      const pct = Math.max(0, Math.min(100, (rem / dur) * 100));
      bar.style.width = `${pct}%`;
      bar.classList.toggle('urgent', rem <= 2000);
    } else if (gameSnap.phase === 'STREAMING' && !isPreShowCountdown) {
      const elapsedShow = Math.max(0, perfNow - localSegmentShowPerf);
      const rev = Math.min(qText.length, gameSnap.baseRevealed + Math.floor(elapsedShow / Math.max(15, gameSnap.charIntervalMs)) + 1);
      bar.style.width = qText.length > 0 ? `${(rev / qText.length) * 100}%` : '0%';
      bar.classList.remove('urgent');
    } else {
      bar.style.width = '100%';
      bar.classList.remove('urgent');
    }

    // 自分の1文字あたり5秒リセット専用ゲージ更新（2人戦・3〜4人戦共通）
    if (isAnsweringChar) {
      const rem = Math.max(0, localCharDeadlinePerf - perfNow);
      const dur = Math.max(1000, (gameSnap.rules.charTimeSec || 5) * 1000);
      const pct = Math.max(0, Math.min(100, (rem / dur) * 100));
      $('answer-sec-left').textContent = `${(rem / 1000).toFixed(1)}秒`;
      const cFill = $('char-gauge-fill');
      if (cFill) {
        cFill.style.width = `${pct}%`;
        cFill.classList.toggle('urgent', rem <= 2000);
      }
      const secCeil = Math.ceil(rem / 1000);
      const myTurn = gameSnap.multiMode || gameSnap.buzzerId === myId;
      if (myTurn && secCeil <= 2 && secCeil >= 1 && secCeil !== lastBeepSec) {
        lastBeepSec = secCeil;
        window.SoundFX.tick();
      }
    }
  }

  // ===== 表彰台形式の結果発表描画 =====
  function renderResult(snap) {
    const isHost = client?.mode === 'host' || client?.mode === 'solo';
    const sorted = snap.players.slice().sort((a, b) => {
      if (a.disqualified !== b.disqualified) return a.disqualified ? 1 : -1;
      if (b.score !== a.score) return b.score - a.score;
      if (b.correctCount !== a.correctCount) return b.correctCount - a.correctCount;
      return a.wrongCount - b.wrongCount;
    });

    const topScore = sorted[0]?.score;
    const winners = sorted.filter((p) => !p.disqualified && p.score === topScore);
    const winNames = (winners.length > 0 ? winners : [sorted[0]]).filter(Boolean).map((p) => p.name).join('・');
    $('result-winner-name').textContent = `🏆 優勝：${winNames}`;

    // 表彰台（2位 - 1位 - 3位）
    const podiumEl = $('result-podium');
    if (podiumEl) {
      podiumEl.innerHTML = '';
      const order = [1, 0, 2]; // 左=2位, 中央=1位, 右=3位
      for (const idx of order) {
        const p = sorted[idx];
        const col = document.createElement('div');
        col.className = `podium-col place-${idx + 1}`;
        if (p) {
          col.innerHTML = `
            <div class="podium-crown">${idx === 0 ? '👑' : idx === 1 ? '🥈' : '🥉'}</div>
            <div class="podium-player-name">${escapeHtml(p.name)}</div>
            <div class="podium-player-score">${p.score} pt</div>
            <div class="podium-block">${idx + 1}</div>
          `;
        } else {
          col.classList.add('empty');
        }
        podiumEl.appendChild(col);
      }
    }

    // 詳細順位リスト
    const listEl = $('result-ranking');
    listEl.innerHTML = '';
    let currentRank = 1;
    sorted.forEach((p, idx) => {
      if (idx > 0) {
        const prev = sorted[idx - 1];
        if (p.score !== prev.score || p.disqualified !== prev.disqualified) {
          currentRank = idx + 1;
        }
      }
      const row = document.createElement('div');
      row.className = 'rank-row' + (currentRank === 1 && !p.disqualified ? ' first' : '');

      const left = document.createElement('div');
      left.className = 'rank-left';

      const num = document.createElement('div');
      num.className = 'rank-num';
      num.textContent = p.disqualified ? '失格' : `${currentRank}位`;

      const info = document.createElement('div');
      const nm = document.createElement('div');
      nm.className = 'rank-name';
      nm.textContent = p.name;
      const dt = document.createElement('div');
      dt.className = 'rank-detail';
      dt.textContent = `正解 ${p.correctCount} / 誤答 ${p.wrongCount}`;
      info.append(nm, dt);

      left.append(num, info);

      const sc = document.createElement('div');
      sc.className = 'rank-score';
      sc.textContent = `${p.score} pt`;

      row.append(left, sc);
      listEl.appendChild(row);
    });

    $('btn-rematch').classList.toggle('hidden', !isHost);
    $('btn-back-lobby').textContent = isHost ? 'ロビーに戻る' : 'ホームへ戻る（ホスト操作待ち）';
  }

  // ===== 問題・ジャンル管理画面 =====
  function renderManageScreen() {
    const genres = window.QuizStore.getGenres();
    const filterVal = $('manage-filter-genre').value;

    const qSel = $('q-genre-select');
    const fSel = $('manage-filter-genre');
    const prevQGenre = qSel.value;
    qSel.innerHTML = '';
    fSel.innerHTML = '<option value="ALL">すべてのジャンル</option>';

    for (const g of genres) {
      const opt1 = document.createElement('option');
      opt1.value = g.id;
      opt1.textContent = g.name;
      qSel.appendChild(opt1);

      const opt2 = document.createElement('option');
      opt2.value = g.id;
      opt2.textContent = g.tag;
      fSel.appendChild(opt2);
    }
    if (prevQGenre && genres.some((g) => g.id === prevQGenre)) qSel.value = prevQGenre;
    if (filterVal && (filterVal === 'ALL' || genres.some((g) => g.id === filterVal))) {
      fSel.value = filterVal;
    }

    renderManageQuestionList();
    renderManageGenreList();
    renderAiGenreDatalist();
    updateAiPromptPreview();
  }

  function renderAiGenreDatalist() {
    const dl = $('ai-genre-datalist');
    if (!dl) return;
    dl.innerHTML = '';
    for (const g of window.QuizStore.getGenres()) {
      const opt = document.createElement('option');
      opt.value = g.name;
      dl.appendChild(opt);
    }
  }

  function updateAiPromptPreview() {
    const el = $('ai-prompt-preview');
    if (!el) return;
    el.value = window.QuizStore.buildAiPrompt({
      theme: $('ai-theme-input')?.value,
      genre: $('ai-genre-input')?.value,
      count: $('ai-count-input')?.value,
      difficulty: $('ai-diff-select')?.value
    });
  }

  function renderAiReviewList() {
    const card = $('ai-review-card');
    if (!card) return;
    if (aiDraftItems.length === 0) {
      card.classList.add('hidden');
      return;
    }
    card.classList.remove('hidden');

    const { items, newGenres } = window.QuizStore.validateAiDraftItems(aiDraftItems);
    aiDraftItems = items;

    const validSelected = items.filter((it) => it.valid && it.selected).length;
    const errorCount = items.filter((it) => !it.valid).length;
    $('ai-review-summary').textContent = `取込予定 ${validSelected}問 / 警告 ${errorCount}件`;

    // 存在しないジャンルの新規追加確認ボックス
    const ngBox = $('ai-new-genre-box');
    if (newGenres.length > 0) {
      ngBox.classList.remove('hidden');
      $('ai-new-genre-text').textContent = `未登録ジャンルを検出：${newGenres.join('、')}`;
    } else {
      ngBox.classList.add('hidden');
    }

    const listEl = $('ai-review-list');
    listEl.innerHTML = '';

    items.forEach((item, idx) => {
      const box = document.createElement('div');
      box.className = 'ai-review-item' + (!item.valid ? ' has-error' : '');

      const head = document.createElement('div');
      head.className = 'ai-review-head';

      const chkWrap = document.createElement('label');
      chkWrap.className = 'ai-review-check';
      const chk = document.createElement('input');
      chk.type = 'checkbox';
      chk.className = 'toggle-check';
      chk.checked = item.valid && item.selected;
      chk.disabled = !item.valid;
      chk.addEventListener('change', () => {
        aiDraftItems[idx].selected = chk.checked;
        renderAiReviewList();
      });
      const numLabel = document.createElement('span');
      numLabel.textContent = `#${idx + 1}`;
      const pill = document.createElement('span');
      if (!item.valid) {
        pill.className = 'ai-status-pill err';
        pill.textContent = '警告';
      } else if (item.isNewGenre) {
        pill.className = 'ai-status-pill new-genre';
        pill.textContent = '新規ジャンル';
      } else {
        pill.className = 'ai-status-pill ok';
        pill.textContent = 'OK';
      }
      chkWrap.append(chk, numLabel, pill);

      const delBtn = document.createElement('button');
      delBtn.type = 'button';
      delBtn.className = 'mini-link-btn danger';
      delBtn.textContent = '削除';
      delBtn.addEventListener('click', () => {
        aiDraftItems.splice(idx, 1);
        renderAiReviewList();
      });

      head.append(chkWrap, delBtn);
      box.appendChild(head);

      if (!item.valid) {
        const errEl = document.createElement('p');
        errEl.className = 'ai-error-reasons';
        errEl.textContent = '⚠ ' + item.errors.join(' ／ ');
        box.appendChild(errEl);
      }

      const row1 = document.createElement('div');
      row1.className = 'form-grid-2';
      const inGenre = document.createElement('input');
      inGenre.className = 'ai-edit-input';
      inGenre.placeholder = 'ジャンル';
      inGenre.value = item.genre;
      inGenre.addEventListener('change', () => {
        aiDraftItems[idx].genre = inGenre.value.trim();
        aiDraftItems[idx].formatError = '';
        aiDraftItems[idx].selected = true;
        renderAiReviewList();
      });

      const inReading = document.createElement('input');
      inReading.className = 'ai-edit-input';
      inReading.placeholder = '答えの読み（かな・カナ）';
      inReading.value = item.reading;
      inReading.addEventListener('change', () => {
        aiDraftItems[idx].reading = inReading.value.trim();
        aiDraftItems[idx].formatError = '';
        aiDraftItems[idx].selected = true;
        renderAiReviewList();
      });
      row1.append(inGenre, inReading);

      const inQ = document.createElement('input');
      inQ.className = 'ai-edit-input';
      inQ.placeholder = '問題文';
      inQ.value = item.q;
      inQ.addEventListener('change', () => {
        aiDraftItems[idx].q = inQ.value.trim();
        aiDraftItems[idx].formatError = '';
        aiDraftItems[idx].selected = true;
        renderAiReviewList();
      });

      const inAns = document.createElement('input');
      inAns.className = 'ai-edit-input';
      inAns.placeholder = '答え';
      inAns.value = item.answer;
      inAns.addEventListener('change', () => {
        aiDraftItems[idx].answer = inAns.value.trim();
        aiDraftItems[idx].formatError = '';
        aiDraftItems[idx].selected = true;
        renderAiReviewList();
      });

      box.append(row1, inQ, inAns);
      listEl.appendChild(box);
    });

    const commitBtn = $('btn-commit-ai-import');
    commitBtn.disabled = validSelected === 0;
    commitBtn.textContent = validSelected > 0
      ? `選択した ${validSelected}問 を取り込む`
      : '取り込める問題がありません';
  }

  function renderManageQuestionList() {
    const genres = window.QuizStore.getGenres();
    const genreMap = new Map(genres.map((g) => [g.id, g]));
    const filterId = $('manage-filter-genre').value;
    const keyword = ($('manage-search').value || '').trim().toLowerCase();

    let qs = window.QuizStore.getQuestions(filterId && filterId !== 'ALL' ? [filterId] : null);
    if (keyword) {
      qs = qs.filter((q) =>
        q.q.toLowerCase().includes(keyword) ||
        q.answer.toLowerCase().includes(keyword) ||
        (q.reading || '').toLowerCase().includes(keyword)
      );
    }

    $('manage-q-count').textContent = `（${qs.length}問）`;
    const listEl = $('manage-question-list');
    listEl.innerHTML = '';

    for (const q of qs) {
      const item = document.createElement('div');
      item.className = 'q-item';

      const top = document.createElement('div');
      top.className = 'q-item-top';

      const ans = document.createElement('span');
      ans.className = 'q-item-ans';
      const gTag = genreMap.get(q.genreId)?.tag || '';
      ans.textContent = `[${gTag}] ${q.answer}（${window.PanelGen.normalizeReading(q.reading, q.answer)}）`;

      const acts = document.createElement('div');
      acts.className = 'q-item-actions';

      const editBtn = document.createElement('button');
      editBtn.className = 'mini-link-btn';
      editBtn.textContent = '編集';
      editBtn.addEventListener('click', () => loadQuestionIntoForm(q));

      const delBtn = document.createElement('button');
      delBtn.className = 'mini-link-btn danger';
      delBtn.textContent = '削除';
      delBtn.addEventListener('click', () => {
        window.QuizStore.deleteQuestion(q.id);
        renderManageScreen();
        showToast('問題を削除しました');
      });

      acts.append(editBtn, delBtn);
      top.append(ans, acts);

      const body = document.createElement('p');
      body.className = 'q-item-text';
      body.textContent = q.q;

      item.append(top, body);
      listEl.appendChild(item);
    }
  }

  function loadQuestionIntoForm(q) {
    $('q-form-title').textContent = '問題を編集';
    $('q-edit-id').value = q.id;
    $('q-genre-select').value = q.genreId;
    $('q-text-input').value = q.q;
    $('q-answer-input').value = q.answer;
    $('q-reading-input').value = q.reading || '';
    $('q-choices-input').value = Array.isArray(q.choices) ? q.choices.join(', ') : '';
    $('q-note-input').value = q.note || '';
    $('btn-cancel-edit').classList.remove('hidden');
    $('view-manage').querySelector('.scroll-body').scrollTo({ top: 0, behavior: 'smooth' });
  }

  function clearQuestionForm() {
    $('q-form-title').textContent = '新しい問題を追加';
    $('q-edit-id').value = '';
    $('q-text-input').value = '';
    $('q-answer-input').value = '';
    $('q-reading-input').value = '';
    $('q-choices-input').value = '';
    $('q-note-input').value = '';
    $('btn-cancel-edit').classList.add('hidden');
  }

  function renderManageGenreList() {
    const genres = window.QuizStore.getGenres();
    const allQs = window.QuizStore.getQuestions(null);
    const listEl = $('manage-genre-list');
    listEl.innerHTML = '';

    for (const g of genres) {
      const cnt = allQs.filter((q) => q.genreId === g.id).length;
      const row = document.createElement('div');
      row.className = 'g-item';

      const info = document.createElement('div');
      info.innerHTML = `<strong style="font-size:13px">${escapeHtml(g.name)}</strong> <span style="font-size:11px;color:var(--text-muted)">(${cnt}問)</span>`;

      const delBtn = document.createElement('button');
      delBtn.className = 'mini-link-btn danger';
      delBtn.textContent = '削除';
      delBtn.addEventListener('click', () => {
        if (genres.length <= 1) {
          showToast('最低1つのジャンルが必要です');
          return;
        }
        window.QuizStore.deleteGenre(g.id);
        renderManageScreen();
        showToast(`「${g.name}」を削除しました`);
      });

      row.append(info, delBtn);
      listEl.appendChild(row);
    }
  }

  function escapeHtml(str) {
    return String(str)
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;');
  }

  // ===== イベント登録 =====
  function bindEvents() {
    document.addEventListener('pointerdown', () => window.SoundFX.unlock(), { once: true });

    $('input-nickname').value = window.QuizStore.getNickname();
    syncMuteButtons();

    const params = new URLSearchParams(window.location.search);
    const invitedRoom = params.get('room');
    if (invitedRoom && /^[A-Za-z0-9]{4}$/.test(invitedRoom)) {
      $('input-room-code').value = invitedRoom;
    }

    $('btn-create-room').addEventListener('click', () => {
      const name = getCleanNickname();
      showToast('サーバーへ接続＆時計同期中…');
      ensureClient().createOnlineRoom(name);
    });

    $('btn-join-room').addEventListener('click', () => {
      const name = getCleanNickname();
      const code = $('input-room-code').value.trim();
      showToast(`ルーム ${code} に接続中…`);
      ensureClient().joinOnlineRoom(code, name);
    });

    $('input-room-code').addEventListener('keydown', (e) => {
      if (e.key === 'Enter') $('btn-join-room').click();
    });

    $('btn-solo-play').addEventListener('click', () => {
      const name = getCleanNickname();
      ensureClient().startSolo(name);
    });

    $('btn-home-mute')?.addEventListener('click', () => {
      window.SoundFX.setMuted(!window.SoundFX.muted);
      syncMuteButtons();
      if (!window.SoundFX.muted) window.SoundFX.tap();
    });

    $('btn-open-manage').addEventListener('click', () => {
      clearQuestionForm();
      renderManageScreen();
      showView('view-manage');
    });

    $('btn-close-manage').addEventListener('click', () => showView('view-home'));

    // ロビー操作
    $('btn-leave-lobby').addEventListener('click', () => {
      if (client) client.destroy();
      showView('view-home');
    });

    $('btn-share-room').addEventListener('click', async () => {
      if (!roomState) return;
      const shareUrl = `${window.location.origin}${window.location.pathname}?room=${roomState.roomCode}`;
      const shareText = `早押しクイズに参加しよう！\nルームコード: ${roomState.roomCode}`;
      if (navigator.share) {
        try {
          await navigator.share({ title: 'HUNTER×QUIZ', text: shareText, url: shareUrl });
          return;
        } catch (_) {}
      }
      try {
        await navigator.clipboard.writeText(`${shareText}\n${shareUrl}`);
        showToast('招待リンクをコピーしました');
      } catch (_) {
        showToast(`ルームコード: ${roomState.roomCode}`);
      }
    });

    $('btn-add-cpu').addEventListener('click', () => client?.addCpuPlayer());
    $('btn-open-rules').addEventListener('click', openRulesModal);
    $('btn-close-rules').addEventListener('click', saveAndCloseRulesModal);

    $('modal-rules').addEventListener('click', (e) => {
      if (e.target === $('modal-rules')) saveAndCloseRulesModal();
    });

    $('btn-reset-rules').addEventListener('click', () => {
      const d = window.QuizStore.DEFAULT_RULES;
      $('rule-total-q').value = d.totalQuestions;
      $('rule-correct-pt').value = d.correctPoints;
      $('rule-wrong-pt').value = d.wrongPenalty;
      $('rule-char-sec').value = d.charTimeSec;
      $('rule-text-speed').value = d.textSpeed;
      $('rule-wait-sec').value = String(d.waitTimeSec);
      $('rule-max-mistakes').value = String(d.maxMistakes);
      $('rule-speed-bonus').checked = d.speedBonus;
      $('rule-continue-wrong').checked = d.continueAfterWrong;
      $('rule-allow-negative').checked = d.allowNegative;
      $('rule-sudden-death').checked = d.suddenDeath;
      $('rule-buzz-limit-sec').value = d.buzzTimeLimitSec;
      $('rule-multi-first-ok').value = d.multiFirstCorrectPoints;
      $('rule-multi-other-ok').value = d.multiOtherCorrectPoints;
      $('rule-multi-first-ng').value = d.multiFirstWrongPenalty;
      $('rule-multi-other-ng').value = d.multiOtherWrongPenalty;
      showToast('標準ルールに戻しました');
    });

    $('btn-toggle-all-genres').addEventListener('click', () => {
      if (!roomState || !roomState.isHost) return;
      const allIds = roomState.genreSummary.map((g) => g.id);
      if (roomState.activeGenreIds.length === allIds.length) {
        client.updateActiveGenres([allIds[0]]);
      } else {
        client.updateActiveGenres(allIds);
      }
    });

    $('btn-start-match').addEventListener('click', () => {
      window.SoundFX.unlock();
      client?.startMatch();
    });

    // 立体早押しボタン（押し込みアニメ＋即座の計測時間送信）
    const buzzBtn = $('btn-buzz');
    buzzBtn.addEventListener('pointerdown', (e) => {
      e.preventDefault();
      if (buzzBtn.disabled || !client || !gameSnap) return;
      window.SoundFX.unlock();
      window.SoundFX.buttonPress?.();
      buzzBtn.classList.add('pressed');
      setTimeout(() => buzzBtn.classList.remove('pressed'), 160);

      const segKey = `${gameSnap.questionSeq}_${gameSnap.segmentSeq}`;
      const reactionMs = Math.max(0, Math.round(performance.now() - localSegmentShowPerf));
      buzzSentForSegKey = segKey;
      myBuzzStop = { key: segKey, count: revealedCountAt(reactionMs) };
      buzzBtn.disabled = true;
      client.sendBuzz(gameSnap.questionSeq, gameSnap.segmentSeq, reactionMs);
    });

    $('btn-next-question').addEventListener('click', () => client?.skipRevealOnHost());

    $('btn-toggle-mute').addEventListener('click', () => {
      window.SoundFX.setMuted(!window.SoundFX.muted);
      syncMuteButtons();
    });

    $('btn-quit-game').addEventListener('click', () => {
      stopGameLoop();
      if (client?.mode === 'host' || client?.mode === 'solo') {
        client.returnToLobby();
      } else {
        client?.destroy();
        showView('view-home');
      }
    });

    $('btn-rematch').addEventListener('click', () => client?.startMatch());

    $('btn-back-lobby').addEventListener('click', () => {
      if (client?.mode === 'host' || client?.mode === 'solo') {
        client.returnToLobby();
      } else {
        client?.destroy();
        showView('view-home');
      }
    });

    // 問題・ジャンル管理タブ切替
    for (const tabBtn of document.querySelectorAll('.tab-btn')) {
      tabBtn.addEventListener('click', () => {
        for (const b of document.querySelectorAll('.tab-btn')) {
          b.classList.toggle('active', b === tabBtn);
        }
        const target = tabBtn.dataset.tab;
        $('manage-tab-questions').classList.toggle('hidden', target !== 'questions');
        $('manage-tab-genres').classList.toggle('hidden', target !== 'genres');
        $('manage-tab-import').classList.toggle('hidden', target !== 'import');
      });
    }

    $('btn-save-question').addEventListener('click', () => {
      try {
        const choicesRaw = $('q-choices-input').value;
        const choices = choicesRaw ? choicesRaw.split(/[,、]/).map((s) => s.trim()).filter(Boolean) : [];
        const saved = window.QuizStore.saveQuestion({
          id: $('q-edit-id').value || undefined,
          genreId: $('q-genre-select').value,
          q: $('q-text-input').value,
          answer: $('q-answer-input').value,
          reading: $('q-reading-input').value,
          choices,
          note: $('q-note-input').value
        });
        clearQuestionForm();
        renderManageScreen();
        showToast(`保存しました（パネル: ${saved.reading}）`);
      } catch (err) {
        showToast(err.message || '保存できませんでした');
      }
    });

    $('btn-cancel-edit').addEventListener('click', clearQuestionForm);
    $('manage-filter-genre').addEventListener('change', renderManageQuestionList);
    $('manage-search').addEventListener('input', renderManageQuestionList);

    $('btn-add-genre').addEventListener('click', () => {
      try {
        const g = window.QuizStore.addGenre($('g-name-input').value, $('g-tag-input').value);
        $('g-name-input').value = '';
        $('g-tag-input').value = '';
        renderManageScreen();
        showToast(`ジャンル「${g.name}」を追加しました`);
      } catch (err) {
        showToast(err.message);
      }
    });

    // AI依頼文作成・コピー
    for (const id of ['ai-theme-input', 'ai-genre-input', 'ai-count-input', 'ai-diff-select']) {
      $(id)?.addEventListener('input', updateAiPromptPreview);
      $(id)?.addEventListener('change', updateAiPromptPreview);
    }

    $('btn-copy-ai-prompt')?.addEventListener('click', async () => {
      updateAiPromptPreview();
      const text = $('ai-prompt-preview').value;
      try {
        await navigator.clipboard.writeText(text);
        showToast('AIへの依頼文をコピーしました');
      } catch (_) {
        $('ai-prompt-preview').select();
        showToast('依頼文を選択しました（コピーしてください）');
      }
    });

    // AI出力の読み込み＆確認一覧作成（ここでは保存しない）
    $('btn-parse-ai-import')?.addEventListener('click', () => {
      const raw = $('ai-paste-input').value;
      const parsed = window.QuizStore.parseAiImportText(raw);
      if (parsed.length === 0) {
        showToast('読み込める問題行が見つかりませんでした');
        return;
      }
      aiDraftItems = parsed;
      $('ai-confirm-new-genres').checked = false;
      renderAiReviewList();
      showToast(`${parsed.length}行を読み込みました。内容を確認してください`);
    });

    $('btn-commit-ai-import')?.addEventListener('click', () => {
      try {
        const allowNew = $('ai-confirm-new-genres').checked;
        const res = window.QuizStore.commitAiDraftItems(aiDraftItems, allowNew);
        aiDraftItems = [];
        $('ai-paste-input').value = '';
        renderAiReviewList();
        renderManageScreen();
        const ngMsg = res.createdGenres.length > 0 ? `（新ジャンル: ${res.createdGenres.join('・')}）` : '';
        showToast(`${res.savedCount}問を取り込み保存しました${ngMsg}`);
      } catch (err) {
        showToast(err.message || '取り込みできませんでした');
      }
    });

    $('btn-clear-ai-review')?.addEventListener('click', () => {
      aiDraftItems = [];
      renderAiReviewList();
    });

    $('btn-export-json').addEventListener('click', async () => {
      const json = window.QuizStore.exportCustomPack();
      $('ai-paste-input').value = json;
      try {
        await navigator.clipboard.writeText(json);
        showToast('追加データ(JSON)をコピーしました');
      } catch (_) {
        showToast('テキスト欄にJSONを出力しました');
      }
    });

    $('btn-reset-custom').addEventListener('click', () => {
      window.QuizStore.resetCustomizations();
      renderManageScreen();
      showToast('初期収録データ（8ジャンル・105問）に戻しました');
    });

    refreshHomeStats();

    // ページリロード時の自動再接続チェック
    const savedRoom = window.QuizGameClient.getSavedRoom();
    if (savedRoom && savedRoom.code && !invitedRoom) {
      const nick = window.QuizStore.getNickname() || 'ハンター';
      ensureClient().joinOnlineRoom(savedRoom.code, nick);
    }
  }

  document.addEventListener('DOMContentLoaded', bindEvents);
})();
