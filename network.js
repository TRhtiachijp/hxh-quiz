// サーバー経由オンライン通信クライアント（HTTP REST + SSE）
// - 時計ズレ計測＆補正 (/api/time の複数回サンプル中央値)
// - サーバー指定時刻 (segmentShowAtMs) での同時表示サポート
// - 各端末での早押し計測時間 (reactionMs) 送信（テスト用任意遅延 ?delayMs=... 対応）
// - 途中切断からの自動再接続（SSE自動復旧＋画面復帰時再同期）

(function () {
  const SESSION_ROOM_KEY = 'hxh_quiz_active_room_v2';

  class QuizGameClient {
    constructor(callbacks) {
      this.cb = callbacks || {};
      this.mode = null; // 'host' | 'guest' | 'solo'
      this.roomCode = '';
      this.myToken = window.QuizStore.getPlayerToken();
      this.myId = this.myToken;
      this.myName = 'ハンター';

      // 時計ズレ補正（syncedServerNow = Date.now() + clockOffsetMs）
      this.clockOffsetMs = 0;
      this.estimatedRttMs = 0;
      this.clockSynced = false;

      // SSE接続と自動再接続
      this.eventSource = null;
      this.reconnectTimer = null;
      this.reconnectAttempts = 0;
      this.closedByUser = false;

      // テスト・検証用の送信遅延 (URL ?delayMs=300 で指定可能、通常は0)
      const params = new URLSearchParams(window.location.search);
      this.simulatedDelayMs = Math.max(0, Math.min(2000, Number(params.get('delayMs') || 0) || 0));

      this.roomState = null;
      this.snapshot = null;

      this._onVisibility = () => {
        if (document.visibilityState === 'visible' && this.roomCode && !this.closedByUser) {
          this.syncClock();
          if (!this.eventSource || this.eventSource.readyState === EventSource.CLOSED) {
            this.connectSSE();
          }
        }
      };
      document.addEventListener('visibilitychange', this._onVisibility);
    }

    syncedServerNow() {
      return Date.now() + this.clockOffsetMs;
    }

    // 対戦開始前・入室時にサーバーとの時計ズレを5回計測して最小RTT帯の中央値で補正
    async syncClock(samples = 5) {
      const results = [];
      for (let i = 0; i < samples; i++) {
        try {
          const t0 = Date.now();
          const res = await fetch('/api/time', { cache: 'no-store' });
          const t1 = Date.now();
          if (!res.ok) continue;
          const data = await res.json();
          const rtt = Math.max(0, t1 - t0);
          const offset = data.serverTimeMs - (t0 + rtt / 2);
          results.push({ rtt, offset });
        } catch (_) {}
      }
      if (results.length === 0) return false;
      results.sort((a, b) => a.rtt - b.rtt);
      const best = results.slice(0, Math.min(3, results.length));
      best.sort((a, b) => a.offset - b.offset);
      const mid = best[Math.floor(best.length / 2)];
      this.clockOffsetMs = Math.round(mid.offset);
      this.estimatedRttMs = Math.round(results[0].rtt);
      this.clockSynced = true;
      this.cb.onClockSync?.({ offsetMs: this.clockOffsetMs, rttMs: this.estimatedRttMs });
      return true;
    }

    async apiPost(path, body) {
      const res = await fetch(path, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body || {})
      });
      let data = {};
      try {
        data = await res.json();
      } catch (_) {}
      if (!res.ok) {
        const err = new Error(data.error || `サーバー通信エラー (${res.status})`);
        err.code = data.code || 'HTTP_ERROR';
        err.status = res.status;
        throw err;
      }
      return data;
    }

    saveActiveRoom(code, mode) {
      try {
        if (code) {
          sessionStorage.setItem(SESSION_ROOM_KEY, JSON.stringify({ code, mode }));
        } else {
          sessionStorage.removeItem(SESSION_ROOM_KEY);
        }
      } catch (_) {}
    }

    static getSavedRoom() {
      try {
        const raw = sessionStorage.getItem(SESSION_ROOM_KEY);
        return raw ? JSON.parse(raw) : null;
      } catch (_) {
        return null;
      }
    }

    destroy() {
      this.closedByUser = true;
      if (this.reconnectTimer) {
        clearTimeout(this.reconnectTimer);
        this.reconnectTimer = null;
      }
      if (this.eventSource) {
        try { this.eventSource.close(); } catch (_) {}
        this.eventSource = null;
      }
      document.removeEventListener('visibilitychange', this._onVisibility);
      this.saveActiveRoom('', '');
      this.roomCode = '';
      this.mode = null;
    }

    connectSSE() {
      if (!this.roomCode || this.closedByUser) return;
      if (this.eventSource) {
        try { this.eventSource.close(); } catch (_) {}
        this.eventSource = null;
      }

      const url = `/api/rooms/${encodeURIComponent(this.roomCode)}/events?token=${encodeURIComponent(this.myToken)}`;
      const es = new EventSource(url);
      this.eventSource = es;

      es.addEventListener('open', () => {
        if (this.reconnectAttempts > 0) {
          this.cb.onReconnected?.();
        }
        this.reconnectAttempts = 0;
      });

      es.addEventListener('room_state', (ev) => {
        try {
          const state = JSON.parse(ev.data);
          this.roomState = state;
          this.mode = state.mode;
          this.myId = state.myId || this.myToken;
          this.cb.onRoomState?.(state);
        } catch (_) {}
      });

      es.addEventListener('game_state', (ev) => {
        try {
          const snap = JSON.parse(ev.data);
          this.snapshot = snap;
          this.cb.onGameState?.(snap);
        } catch (_) {}
      });

      es.addEventListener('kicked', (ev) => {
        let reason = 'ルームから退出しました';
        try { reason = JSON.parse(ev.data).reason || reason; } catch (_) {}
        this.destroy();
        this.cb.onDisconnected?.(reason);
      });

      es.addEventListener('error', () => {
        if (this.closedByUser) return;
        try { es.close(); } catch (_) {}
        this.eventSource = null;
        this.reconnectAttempts++;
        if (this.reconnectAttempts === 1) {
          this.cb.onConnectionLost?.();
        }
        if (this.reconnectAttempts <= 12) {
          const waitMs = Math.min(4000, 500 * this.reconnectAttempts);
          this.reconnectTimer = setTimeout(() => {
            this.reconnectToRoom();
          }, waitMs);
        } else {
          this.destroy();
          this.cb.onDisconnected?.('サーバーとの接続が切断されました');
        }
      });
    }

    async reconnectToRoom() {
      if (!this.roomCode || this.closedByUser) return;
      try {
        await this.syncClock(3);
        const res = await this.apiPost(`/api/rooms/${encodeURIComponent(this.roomCode)}/join`, {
          token: this.myToken,
          name: this.myName
        });
        if (res.roomState) {
          this.roomState = res.roomState;
          this.cb.onRoomState?.(res.roomState);
        }
        if (res.gameState) {
          this.snapshot = res.gameState;
          this.cb.onGameState?.(res.gameState);
        }
        this.connectSSE();
      } catch (_) {
        if (!this.closedByUser && this.reconnectAttempts <= 12) {
          this.reconnectTimer = setTimeout(() => this.reconnectToRoom(), 1500);
        }
      }
    }

    // ===== ルーム作成・参加 =====
    async startSolo(nickname) {
      return this._createRoomInternal(nickname, true);
    }

    async createOnlineRoom(nickname) {
      return this._createRoomInternal(nickname, false);
    }

    async _createRoomInternal(nickname, solo) {
      this.closedByUser = false;
      this.myName = nickname || 'ホスト';
      const synced = await this.syncClock(5);
      if (!synced) {
        this.cb.onError?.('サーバーに接続できません。python server.py が起動しているか確認してください。');
        return;
      }

      try {
        const res = await this.apiPost('/api/rooms', {
          token: this.myToken,
          name: this.myName,
          solo,
          rules: window.QuizStore.getRules(),
          genres: window.QuizStore.getGenres(),
          questions: window.QuizStore.getQuestions(null),
          activeGenreIds: window.QuizStore.getActiveGenreIds()
        });
        this.roomCode = res.roomCode;
        this.mode = solo ? 'solo' : 'host';
        this.myId = res.playerId;
        this.roomState = res.roomState;
        this.saveActiveRoom(this.roomCode, this.mode);
        this.cb.onRoomReady?.(this.roomCode);
        this.cb.onRoomState?.(res.roomState);
        this.connectSSE();
      } catch (err) {
        this.cb.onError?.(err.message || 'ルーム作成に失敗しました');
      }
    }

    async joinOnlineRoom(code, nickname) {
      const cleanCode = String(code || '').trim().toUpperCase();
      if (!cleanCode) {
        this.cb.onError?.('ルームコードを入力してください');
        return;
      }
      this.closedByUser = false;
      this.myName = nickname || 'ゲスト';
      const synced = await this.syncClock(5);
      if (!synced) {
        this.cb.onError?.('サーバーに接続できません');
        return;
      }

      try {
        const res = await this.apiPost(`/api/rooms/${encodeURIComponent(cleanCode)}/join`, {
          token: this.myToken,
          name: this.myName
        });
        this.roomCode = res.roomCode;
        this.mode = res.roomState?.mode || 'guest';
        this.myId = res.playerId;
        this.roomState = res.roomState;
        this.saveActiveRoom(this.roomCode, this.mode);
        this.cb.onRoomReady?.(this.roomCode, !!res.reconnected);
        this.cb.onRoomState?.(res.roomState);
        if (res.gameState) {
          this.snapshot = res.gameState;
          this.cb.onGameState?.(res.gameState);
        }
        this.connectSSE();
      } catch (err) {
        this.cb.onError?.(err.message || 'ルームに参加できませんでした');
      }
    }

    // ===== ホスト操作 =====
    async addCpuPlayer() {
      if (!this.roomCode) return;
      try {
        await this.apiPost(`/api/rooms/${this.roomCode}/cpu`, { token: this.myToken });
      } catch (err) {
        this.cb.onError?.(err.message);
      }
    }

    async removePlayer(targetId) {
      if (!this.roomCode) return;
      try {
        await this.apiPost(`/api/rooms/${this.roomCode}/kick`, { token: this.myToken, targetId });
      } catch (err) {
        this.cb.onError?.(err.message);
      }
    }

    async updateRules(newRules) {
      const saved = window.QuizStore.saveRules(newRules);
      if (!this.roomCode) return;
      try {
        await this.apiPost(`/api/rooms/${this.roomCode}/config`, {
          token: this.myToken,
          rules: saved
        });
      } catch (err) {
        this.cb.onError?.(err.message);
      }
    }

    async updateActiveGenres(genreIds) {
      if (!Array.isArray(genreIds) || genreIds.length === 0) return;
      window.QuizStore.setActiveGenreIds(genreIds);
      if (!this.roomCode) return;
      try {
        await this.apiPost(`/api/rooms/${this.roomCode}/config`, {
          token: this.myToken,
          activeGenreIds: genreIds,
          genres: window.QuizStore.getGenres(),
          questions: window.QuizStore.getQuestions(null)
        });
      } catch (err) {
        this.cb.onError?.(err.message);
      }
    }

    async startMatch() {
      if (!this.roomCode) return;
      // 対戦開始直前に時計ズレを再測定して同期精度を最大化
      await this.syncClock(5);
      try {
        // 最新のローカル追加問題・ジャンルをサーバーへ同期してから開始
        await this.apiPost(`/api/rooms/${this.roomCode}/config`, {
          token: this.myToken,
          rules: window.QuizStore.getRules(),
          genres: window.QuizStore.getGenres(),
          questions: window.QuizStore.getQuestions(null),
          activeGenreIds: window.QuizStore.getActiveGenreIds()
        });
        await this.apiPost(`/api/rooms/${this.roomCode}/start`, { token: this.myToken });
      } catch (err) {
        this.cb.onError?.(err.message || '対戦を開始できませんでした');
      }
    }

    async returnToLobby() {
      if (!this.roomCode) return;
      try {
        await this.apiPost(`/api/rooms/${this.roomCode}/lobby`, { token: this.myToken });
      } catch (_) {}
    }

    async skipRevealOnHost() {
      if (!this.roomCode) return;
      try {
        await this.apiPost(`/api/rooms/${this.roomCode}/next`, { token: this.myToken });
      } catch (_) {}
    }

    // ===== 早押し＆1文字解答送信 =====
    async sendBuzz(questionSeq, segmentSeq, reactionMs) {
      if (!this.roomCode) return { ok: false };
      const delay = this.simulatedDelayMs || (window.__TEST_DELAY_MS__ || 0);
      if (delay > 0) {
        await new Promise((r) => setTimeout(r, delay));
      }
      try {
        return await this.apiPost(`/api/rooms/${this.roomCode}/buzz`, {
          token: this.myToken,
          questionSeq,
          segmentSeq,
          reactionMs: Math.round(reactionMs)
        });
      } catch (err) {
        this.cb.onBuzzRejected?.(err.code, err.message);
        return { ok: false, code: err.code, error: err.message };
      }
    }

    async sendAnswerChar(questionSeq, stepIndex, ch) {
      if (!this.roomCode) return;
      try {
        return await this.apiPost(`/api/rooms/${this.roomCode}/answer`, {
          token: this.myToken,
          questionSeq,
          stepIndex,
          char: ch
        });
      } catch (err) {
        this.cb.onError?.(err.message);
      }
    }
  }

  window.QuizGameClient = QuizGameClient;
})();
