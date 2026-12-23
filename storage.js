// クイズ・ジャンル管理ストレージ、文字パネル生成、Web Audio効果音

(function () {
  const KEYS = {
    NICKNAME: 'hxh_quiz_nickname_v1',
    RULES: 'hxh_quiz_rules_v1',
    CUSTOM_GENRES: 'hxh_quiz_custom_genres_v1',
    CUSTOM_QUESTIONS: 'hxh_quiz_custom_questions_v1',
    DELETED_GENRES: 'hxh_quiz_deleted_genres_v1',
    DELETED_QUESTIONS: 'hxh_quiz_deleted_questions_v1',
    ACTIVE_GENRES: 'hxh_quiz_active_genres_v1',
    MUTED: 'hxh_quiz_muted_v1',
    PLAYER_TOKEN: 'hxh_quiz_player_token_v1'
  };

  const DEFAULT_RULES = {
    totalQuestions: 30,
    correctPoints: 10,
    speedBonus: false,
    wrongPenalty: 10,
    allowNegative: true,
    maxMistakes: 0, // 0: なし, 3: 3回で失格, 5: 5回で失格
    continueAfterWrong: true,
    answerMode: 'panel', // 1文字ずつかな・カナ4択入力方式
    textSpeed: 'normal', // 'slow' | 'normal' | 'fast' | 'ultra'
    charTimeSec: 5, // 1文字あたりの制限時間（秒・正解文字ごとにリセット）
    waitTimeSec: 5,
    suddenDeath: true,
    // 3〜4人戦ルール設定
    buzzTimeLimitSec: 10,
    multiFirstCorrectPoints: 20,
    multiOtherCorrectPoints: 10,
    multiFirstWrongPenalty: 20,
    multiOtherWrongPenalty: 10
  };

  function loadJSON(key, fallback) {
    try {
      const raw = localStorage.getItem(key);
      return raw ? JSON.parse(raw) : fallback;
    } catch (_) {
      return fallback;
    }
  }

  function saveJSON(key, value) {
    try {
      localStorage.setItem(key, JSON.stringify(value));
    } catch (_) {}
  }

  function normalizeReading(str, fallbackAnswer) {
    let s = (str || '').trim();
    if (!s && fallbackAnswer) {
      // 括弧以前を取り出す
      s = fallbackAnswer.split(/[（(]/)[0].trim();
    }
    // 全角英数を半角へ変換
    s = s.replace(/[Ａ-Ｚａ-ｚ０-９]/g, (ch) =>
      String.fromCharCode(ch.charCodeAt(0) - 0xFEE0)
    );
    s = s.toUpperCase();
    // 記号・空白を除去（長音「ー」は残す）
    s = s.replace(/[\s・＝=、。！？!?,.\-＿_「」『』（）()【】［］\[\]]/g, '');
    return s || 'ゴン';
  }

  const QuizStore = {
    DEFAULT_RULES,

    getPlayerToken() {
      let token = sessionStorage.getItem(KEYS.PLAYER_TOKEN);
      if (!token) {
        token = 'p_' + Math.random().toString(36).slice(2, 10) + Date.now().toString(36).slice(-4);
        sessionStorage.setItem(KEYS.PLAYER_TOKEN, token);
      }
      return token;
    },

    getNickname() {
      return localStorage.getItem(KEYS.NICKNAME) || '';
    },

    setNickname(name) {
      localStorage.setItem(KEYS.NICKNAME, (name || '').trim().slice(0, 12));
    },

    getRules() {
      return Object.assign({}, DEFAULT_RULES, loadJSON(KEYS.RULES, {}));
    },

    saveRules(rules) {
      const merged = Object.assign({}, DEFAULT_RULES, rules);
      merged.totalQuestions = Math.max(1, Math.min(100, Number(merged.totalQuestions) || 30));
      merged.correctPoints = Math.max(1, Math.min(200, Number(merged.correctPoints) || 10));
      merged.wrongPenalty = Math.max(0, Math.min(200, Number(merged.wrongPenalty) ?? 10));
      merged.maxMistakes = Number(merged.maxMistakes) || 0;
      merged.charTimeSec = Math.max(2, Math.min(20, Number(merged.charTimeSec) || 5));
      merged.waitTimeSec = Math.max(2, Math.min(20, Number(merged.waitTimeSec) || 5));
      merged.buzzTimeLimitSec = Math.max(3, Math.min(60, Number(merged.buzzTimeLimitSec) || 10));
      merged.multiFirstCorrectPoints = Math.max(1, Math.min(200, Number(merged.multiFirstCorrectPoints) || 20));
      merged.multiOtherCorrectPoints = Math.max(1, Math.min(200, Number(merged.multiOtherCorrectPoints) || 10));
      merged.multiFirstWrongPenalty = Math.max(0, Math.min(200, Number(merged.multiFirstWrongPenalty) ?? 20));
      merged.multiOtherWrongPenalty = Math.max(0, Math.min(200, Number(merged.multiOtherWrongPenalty) ?? 10));
      merged.answerMode = 'panel';
      saveJSON(KEYS.RULES, merged);
      return merged;
    },

    getGenres() {
      const deleted = new Set(loadJSON(KEYS.DELETED_GENRES, []));
      const custom = loadJSON(KEYS.CUSTOM_GENRES, []);
      const base = (window.DEFAULT_GENRES || []).filter((g) => !deleted.has(g.id));
      return [...base, ...custom.map((g) => Object.assign({}, g, { custom: true }))];
    },

    getActiveGenreIds() {
      const allIds = this.getGenres().map((g) => g.id);
      const saved = loadJSON(KEYS.ACTIVE_GENRES, null);
      if (!Array.isArray(saved) || saved.length === 0) return allIds;
      const valid = saved.filter((id) => allIds.includes(id));
      return valid.length > 0 ? valid : allIds;
    },

    setActiveGenreIds(ids) {
      saveJSON(KEYS.ACTIVE_GENRES, ids);
    },

    addGenre(name, tag) {
      const cleanName = (name || '').trim();
      if (!cleanName) throw new Error('ジャンル名を入力してください');
      const cleanTag = ((tag || '').trim() || cleanName.slice(0, 6));
      const custom = loadJSON(KEYS.CUSTOM_GENRES, []);
      const id = 'cg_' + Date.now().toString(36) + '_' + Math.random().toString(36).slice(2, 5);
      const genre = { id, name: cleanName, tag: cleanTag, custom: true };
      custom.push(genre);
      saveJSON(KEYS.CUSTOM_GENRES, custom);

      // アクティブジャンルにも自動追加
      const active = this.getActiveGenreIds();
      if (!active.includes(id)) {
        active.push(id);
        this.setActiveGenreIds(active);
      }
      return genre;
    },

    deleteGenre(genreId) {
      const custom = loadJSON(KEYS.CUSTOM_GENRES, []);
      const idx = custom.findIndex((g) => g.id === genreId);
      if (idx >= 0) {
        custom.splice(idx, 1);
        saveJSON(KEYS.CUSTOM_GENRES, custom);
      } else {
        const deleted = loadJSON(KEYS.DELETED_GENRES, []);
        if (!deleted.includes(genreId)) {
          deleted.push(genreId);
          saveJSON(KEYS.DELETED_GENRES, deleted);
        }
      }
      // 紐づくカスタム問題も整理
      const cq = loadJSON(KEYS.CUSTOM_QUESTIONS, []).filter((q) => q.genreId !== genreId);
      saveJSON(KEYS.CUSTOM_QUESTIONS, cq);
    },

    getQuestions(filterGenreIds) {
      const deleted = new Set(loadJSON(KEYS.DELETED_QUESTIONS, []));
      const custom = loadJSON(KEYS.CUSTOM_QUESTIONS, []);
      const customMap = new Map(custom.map((q) => [q.id, Object.assign({}, q, { custom: true })]));

      const merged = [];
      for (const dq of (window.DEFAULT_QUESTIONS || [])) {
        if (deleted.has(dq.id)) continue;
        if (customMap.has(dq.id)) {
          merged.push(customMap.get(dq.id));
          customMap.delete(dq.id);
        } else {
          merged.push(dq);
        }
      }
      for (const cq of customMap.values()) {
        if (!deleted.has(cq.id)) merged.push(cq);
      }

      const validGenreIds = new Set(this.getGenres().map((g) => g.id));
      const allowed = filterGenreIds ? new Set(filterGenreIds) : validGenreIds;
      return merged.filter((q) => validGenreIds.has(q.genreId) && allowed.has(q.genreId));
    },

    saveQuestion(input) {
      const qText = (input.q || '').trim();
      const answer = (input.answer || '').trim();
      const genreId = (input.genreId || '').trim();
      if (!genreId) throw new Error('ジャンルを選択してください');
      if (!qText) throw new Error('問題文を入力してください');
      if (!answer) throw new Error('正解を入力してください');

      const reading = normalizeReading(input.reading, answer);
      const choices = Array.isArray(input.choices)
        ? input.choices.map((c) => (c || '').trim()).filter(Boolean).slice(0, 3)
        : [];
      const note = (input.note || '').trim();

      const custom = loadJSON(KEYS.CUSTOM_QUESTIONS, []);
      const id = input.id || ('cq_' + Date.now().toString(36) + '_' + Math.random().toString(36).slice(2, 5));
      const record = { id, genreId, q: qText, answer, reading, choices, note, custom: true };

      const existingIdx = custom.findIndex((item) => item.id === id);
      if (existingIdx >= 0) {
        custom[existingIdx] = record;
      } else {
        custom.unshift(record);
      }
      saveJSON(KEYS.CUSTOM_QUESTIONS, custom);
      return record;
    },

    deleteQuestion(qId) {
      const custom = loadJSON(KEYS.CUSTOM_QUESTIONS, []);
      const idx = custom.findIndex((q) => q.id === qId);
      if (idx >= 0) {
        custom.splice(idx, 1);
        saveJSON(KEYS.CUSTOM_QUESTIONS, custom);
      }
      const isDefault = (window.DEFAULT_QUESTIONS || []).some((q) => q.id === qId);
      if (isDefault) {
        const deleted = loadJSON(KEYS.DELETED_QUESTIONS, []);
        if (!deleted.includes(qId)) {
          deleted.push(qId);
          saveJSON(KEYS.DELETED_QUESTIONS, deleted);
        }
      }
    },

    resetCustomizations() {
      localStorage.removeItem(KEYS.CUSTOM_GENRES);
      localStorage.removeItem(KEYS.CUSTOM_QUESTIONS);
      localStorage.removeItem(KEYS.DELETED_GENRES);
      localStorage.removeItem(KEYS.DELETED_QUESTIONS);
      localStorage.removeItem(KEYS.ACTIVE_GENRES);
    },

    exportCustomPack() {
      return JSON.stringify({
        version: 1,
        exportedAt: new Date().toISOString(),
        genres: loadJSON(KEYS.CUSTOM_GENRES, []),
        questions: loadJSON(KEYS.CUSTOM_QUESTIONS, [])
      }, null, 2);
    },

    importPackOrCSV(rawText) {
      const text = (rawText || '').trim();
      if (!text) throw new Error('取り込むデータが空です');

      // JSON形式の判定
      if (text.startsWith('{') || text.startsWith('[')) {
        const parsed = JSON.parse(text);
        const genresToAdd = Array.isArray(parsed.genres) ? parsed.genres : [];
        const questionsToAdd = Array.isArray(parsed) ? parsed : (parsed.questions || []);
        const genreIdMap = new Map();

        const existingGenres = this.getGenres();
        for (const g of genresToAdd) {
          if (!g || !g.name) continue;
          const found = existingGenres.find((eg) => eg.name === g.name || eg.id === g.id);
          if (found) {
            genreIdMap.set(g.id, found.id);
          } else {
            const created = this.addGenre(g.name, g.tag);
            genreIdMap.set(g.id, created.id);
            existingGenres.push(created);
          }
        }

        let addedCount = 0;
        const fallbackGenreId = this.getGenres()[0]?.id || 'nen';
        for (const q of questionsToAdd) {
          if (!q || !q.q || !q.answer) continue;
          const targetGenreId = genreIdMap.get(q.genreId)
            || (this.getGenres().some((g) => g.id === q.genreId) ? q.genreId : fallbackGenreId);
          this.saveQuestion({
            genreId: targetGenreId,
            q: q.q,
            answer: q.answer,
            reading: q.reading,
            choices: q.choices,
            note: q.note
          });
          addedCount++;
        }
        return { addedCount };
      }

      // CSV / TSV（1行1問: ジャンル名, 問題文, 正解, よみがな, 解説）
      const lines = text.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
      let addedCount = 0;
      for (const line of lines) {
        if (line.startsWith('#') || line.startsWith('ジャンル')) continue;
        const delim = line.includes('\t') ? '\t' : ',';
        const parts = line.split(delim).map((p) => p.trim());
        if (parts.length < 3) continue;
        const [genreName, qText, answer, reading, note] = parts;
        let genre = this.getGenres().find((g) => g.name === genreName || g.tag === genreName || g.id === genreName);
        if (!genre) {
          genre = this.addGenre(genreName, genreName.slice(0, 6));
        }
        this.saveQuestion({
          genreId: genre.id,
          q: qText,
          answer,
          reading: reading || '',
          note: note || ''
        });
        addedCount++;
      }
      if (addedCount === 0) {
        throw new Error('有効な問題行が見つかりませんでした（「ジャンル名, 問題文, 正解, よみがな, 解説」形式で入力してください）');
      }
      return { addedCount };
    },

    // ===== AI作成問題の一括取り込み（ジャンル|問題文|答え|答えの読み） =====
    isPureKana(str) {
      return /^[ぁ-んァ-ヴー]+$/.test((str || '').trim());
    },

    normalizeQuestionForDup(qText) {
      return String(qText || '')
        .trim()
        .replace(/[\s　]/g, '')
        .replace(/[？?！!。．.、,]/g, '')
        .toLowerCase();
    },

    buildAiPrompt({ theme, genre, count, difficulty }) {
      const th = (theme || 'ハンターハンター').trim() || 'ハンターハンター';
      const gn = (genre || 'キャラクター').trim() || 'キャラクター';
      const cnt = Math.max(1, Math.min(50, Number(count) || 10));
      const diff = (difficulty || 'ふつう').trim() || 'ふつう';
      return [
        `「${th}」をテーマにした早押しクイズを${cnt}問作成してください。`,
        `ジャンル: ${gn}`,
        `難易度: ${diff}`,
        '',
        '【出力形式】',
        '1行に1問、次の形式で出力してください。',
        'ジャンル|問題文|答え|答えの読み',
        '例: キャラクター|主人公の少年の名前は?|ゴン|ゴン',
        '',
        '【必須条件】',
        '・問題の行だけを出力し、前後の説明文や番号（1. など）は一切付けない',
        '・「答えの読み」はひらがなまたはカタカナ（長音「ー」含む）だけにし、漢字・英数字・記号は使わない',
        '・答えが一つに決まる問題にする',
        '・事実に自信がない問題やあいまいな問題は作らない',
        '・問題文や答えの中に「|」（縦棒）を使わない',
        '・同じ問題や似た問題を重複させない'
      ].join('\n');
    },

    parseAiImportText(rawText) {
      const rawLines = String(rawText || '').split(/\r?\n/);
      // コードブロック記号・空行を除去
      const cleaned = [];
      for (const raw of rawLines) {
        const line = raw.trim();
        if (!line) continue;
        if (/^```/.test(line)) continue;
        cleaned.push(line);
      }
      if (cleaned.length === 0) return [];

      // 全角「｜」「│」も区切りとして扱う
      const normPipe = (s) => s.replace(/[｜│]/g, '|');
      const firstPipeIdx = cleaned.findIndex((l) => normPipe(l).includes('|'));
      const lastPipeIdx = (() => {
        for (let i = cleaned.length - 1; i >= 0; i--) {
          if (normPipe(cleaned[i]).includes('|')) return i;
        }
        return -1;
      })();

      // 前後の余計な説明文を無視（ただし|が1行もなければ全行を形式エラー対象として確認一覧へ出す）
      const targetLines = (firstPipeIdx >= 0 && lastPipeIdx >= firstPipeIdx)
        ? cleaned.slice(firstPipeIdx, lastPipeIdx + 1)
        : cleaned;

      return targetLines.map((line, idx) => {
        const normalized = normPipe(line);
        const parts = normalized.split('|').map((p) => p.trim());
        const exactFour = parts.length === 4;
        return {
          uid: 'aid_' + Date.now().toString(36) + '_' + idx + '_' + Math.random().toString(36).slice(2, 5),
          rawLine: line,
          formatError: exactFour ? '' : `形式が違います（区切り「|」で4項目にしてください：現在${parts.length}項目）`,
          genre: parts[0] || '',
          q: parts[1] || '',
          answer: parts[2] || '',
          reading: parts[3] || '',
          selected: true
        };
      });
    },

    validateAiDraftItems(items) {
      const existingGenres = this.getGenres();
      const existingQuestions = this.getQuestions(null);
      const existingQSet = new Set(existingQuestions.map((q) => this.normalizeQuestionForDup(q.q)));
      const seenBatchQ = new Set();

      const findGenre = (name) => {
        const key = (name || '').trim();
        if (!key) return null;
        return existingGenres.find((g) => g.name === key || g.tag === key || g.id === key) || null;
      };

      const validated = items.map((item) => {
        const errors = [];
        const genre = (item.genre || '').trim();
        const q = (item.q || '').trim();
        const answer = (item.answer || '').trim();
        const reading = (item.reading || '').trim();

        if (item.formatError) {
          errors.push(item.formatError);
        }

        const blanks = [];
        if (!genre) blanks.push('ジャンル');
        if (!q) blanks.push('問題文');
        if (!answer) blanks.push('答え');
        if (!reading) blanks.push('答えの読み');
        if (blanks.length > 0 && !item.formatError) {
          errors.push(`空欄があります（${blanks.join('・')}）`);
        }

        if (reading && !this.isPureKana(reading)) {
          errors.push('「答えの読み」にひらがな・カタカナ以外の文字が含まれています');
        }

        const dupKey = this.normalizeQuestionForDup(q);
        if (dupKey) {
          if (existingQSet.has(dupKey)) {
            errors.push('登録済みの問題と重複しています');
          } else if (seenBatchQ.has(dupKey)) {
            errors.push('貼り付けデータ内で問題が重複しています');
          } else {
            seenBatchQ.add(dupKey);
          }
        }

        const matchedGenre = genre ? findGenre(genre) : null;
        const isNewGenre = Boolean(genre && !matchedGenre);
        const valid = errors.length === 0;

        return Object.assign({}, item, {
          genre,
          q,
          answer,
          reading,
          errors,
          valid,
          isNewGenre,
          matchedGenreId: matchedGenre ? matchedGenre.id : null,
          selected: valid ? (item.selected !== false) : false
        });
      });

      const newGenres = Array.from(new Set(
        validated.filter((it) => it.valid && it.selected && it.isNewGenre).map((it) => it.genre)
      ));

      return { items: validated, newGenres };
    },

    commitAiDraftItems(items, allowNewGenres = true) {
      const { items: validated, newGenres } = this.validateAiDraftItems(items);
      const targets = validated.filter((it) => it.valid && it.selected);
      if (targets.length === 0) {
        throw new Error('取り込める有効な問題が選択されていません');
      }
      if (newGenres.length > 0 && !allowNewGenres) {
        throw new Error('新しいジャンルの追加を確認（チェック）してください');
      }

      const createdGenres = [];
      const genreMap = new Map();
      for (const g of this.getGenres()) {
        genreMap.set(g.name, g.id);
        genreMap.set(g.tag, g.id);
        genreMap.set(g.id, g.id);
      }

      let savedCount = 0;
      for (const it of targets) {
        let gid = genreMap.get(it.genre);
        if (!gid) {
          const created = this.addGenre(it.genre, it.genre.slice(0, 6));
          gid = created.id;
          genreMap.set(created.name, gid);
          genreMap.set(created.tag, gid);
          createdGenres.push(created.name);
        }
        this.saveQuestion({
          genreId: gid,
          q: it.q,
          answer: it.answer,
          reading: it.reading,
          choices: [],
          note: ''
        });
        savedCount++;
      }

      return { savedCount, createdGenres };
    }
  };

  // ===== みんはや式 4文字パネル & 4択ジェネレータ =====
  const HIRA_STD = 'あいうえおかきくけこさしすせそたちつてとなにぬねのはひふへほまみむめもやゆよらりるれろわをん';
  const HIRA_VOICED = 'がぎぐげござじずぜぞだぢづでどばびぶべぼぱぴぷぺぽ';
  const HIRA_SMALL = 'ゃゅょっぁぃぅぇぉ';

  const KATA_STD = 'アイウエオカキクケコサシスセソタチツテトナニヌネノハヒフヘホマミムメモヤユヨラリルレロワンー';
  const KATA_VOICED = 'ガギグゲゴザジズゼゾダヂヅデドバビブベボパピプペポヴ';
  const KATA_SMALL = 'ャュョッァィゥェォ';

  const DIGITS = '0123456789';
  const ALPHA = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ';

  function shuffle(arr) {
    const a = arr.slice();
    for (let i = a.length - 1; i > 0; i--) {
      const j = Math.floor(Math.random() * (i + 1));
      [a[i], a[j]] = [a[j], a[i]];
    }
    return a;
  }

  function pickPoolForChar(ch, fullReading) {
    if (DIGITS.includes(ch)) return DIGITS;
    if (ALPHA.includes(ch)) return ALPHA;
    if (HIRA_SMALL.includes(ch)) return HIRA_SMALL + 'やゆよつあいうえお';
    if (HIRA_VOICED.includes(ch)) return HIRA_VOICED + HIRA_STD;
    if (HIRA_STD.includes(ch)) return HIRA_STD;
    if (KATA_SMALL.includes(ch)) return KATA_SMALL + 'ヤユヨツアイウエオ';
    if (KATA_VOICED.includes(ch)) return KATA_VOICED + KATA_STD;
    if (ch === 'ー') {
      const hasHira = /[ぁ-ん]/.test(fullReading);
      return hasHira ? (HIRA_STD + 'ー') : KATA_STD;
    }
    if (KATA_STD.includes(ch)) return KATA_STD;
    return KATA_STD + HIRA_STD;
  }

  const PanelGen = {
    normalizeReading,

    buildSteps(reading) {
      const clean = normalizeReading(reading);
      const chars = Array.from(clean);
      return chars.map((target) => {
        const pool = Array.from(new Set(Array.from(pickPoolForChar(target, clean)).filter((c) => c !== target)));
        const decoys = shuffle(pool).slice(0, 3);
        while (decoys.length < 3) {
          decoys.push(['ア', 'イ', 'ウ', 'エ'][decoys.length]);
        }
        return {
          target,
          options: shuffle([target, ...decoys])
        };
      });
    },

    buildChoices(question, poolQuestions) {
      const cleanAns = question.answer.split(/[（(]/)[0].trim() || question.answer;
      const decoys = [];
      const seen = new Set([cleanAns, question.answer]);

      if (Array.isArray(question.choices)) {
        for (const c of question.choices) {
          const trimmed = (c || '').trim();
          if (trimmed && !seen.has(trimmed)) {
            decoys.push(trimmed);
            seen.add(trimmed);
          }
        }
      }

      if (decoys.length < 3 && Array.isArray(poolQuestions)) {
        const sameGenre = shuffle(poolQuestions.filter((q) => q.id !== question.id && q.genreId === question.genreId));
        const others = shuffle(poolQuestions.filter((q) => q.id !== question.id && q.genreId !== question.genreId));
        for (const cand of [...sameGenre, ...others]) {
          if (decoys.length >= 3) break;
          const label = cand.answer.split(/[（(]/)[0].trim() || cand.answer;
          if (label && !seen.has(label)) {
            decoys.push(label);
            seen.add(label);
          }
        }
      }

      const fallbacks = ['ゴン', 'キルア', 'クラピカ', 'ヒソカ'];
      for (const fb of fallbacks) {
        if (decoys.length >= 3) break;
        if (!seen.has(fb)) {
          decoys.push(fb);
          seen.add(fb);
        }
      }

      return {
        correctOption: cleanAns,
        options: shuffle([cleanAns, ...decoys.slice(0, 3)])
      };
    }
  };

  // ===== Web Audio シンセ効果音（iOS Safari対応） =====
  const SoundFX = {
    ctx: null,
    muted: localStorage.getItem(KEYS.MUTED) === '1',

    unlock() {
      if (this.muted) return;
      try {
        if (!this.ctx) {
          const AC = window.AudioContext || window.webkitAudioContext;
          if (AC) this.ctx = new AC();
        }
        if (this.ctx && this.ctx.state === 'suspended') {
          this.ctx.resume();
        }
      } catch (_) {}
    },

    setMuted(flag) {
      this.muted = !!flag;
      localStorage.setItem(KEYS.MUTED, this.muted ? '1' : '0');
      if (!this.muted) this.unlock();
    },

    tone(freq, duration, type = 'sine', gainVal = 0.14, delay = 0) {
      if (this.muted) return;
      try {
        this.unlock();
        if (!this.ctx) return;
        const now = this.ctx.currentTime + delay;
        const osc = this.ctx.createOscillator();
        const gain = this.ctx.createGain();
        osc.type = type;
        osc.frequency.setValueAtTime(freq, now);
        gain.gain.setValueAtTime(gainVal, now);
        gain.gain.exponentialRampToValueAtTime(0.001, now + duration);
        osc.connect(gain);
        gain.connect(this.ctx.destination);
        osc.start(now);
        osc.stop(now + duration + 0.02);
      } catch (_) {}
    },

    buttonPress() {
      this.tone(420, 0.05, 'triangle', 0.22, 0);
      this.tone(760, 0.09, 'sine', 0.16, 0.03);
    },

    countdownTick() {
      this.tone(587.33, 0.07, 'triangle', 0.12, 0);
    },

    countdownGo() {
      this.tone(880, 0.14, 'triangle', 0.18, 0);
    },

    buzz() {
      this.tone(880, 0.08, 'triangle', 0.22, 0);
      this.tone(1320, 0.18, 'triangle', 0.24, 0.06);
    },

    tap() {
      this.tone(660, 0.045, 'sine', 0.11, 0);
    },

    correct() {
      this.tone(783.99, 0.11, 'triangle', 0.22, 0);
      this.tone(1046.5, 0.28, 'triangle', 0.24, 0.11);
    },

    wrong() {
      this.tone(195, 0.15, 'sawtooth', 0.15, 0);
      this.tone(155, 0.26, 'sawtooth', 0.15, 0.14);
    },

    tick() {
      this.tone(1050, 0.035, 'sine', 0.07, 0);
    },

    finish() {
      this.tone(523.25, 0.11, 'triangle', 0.18, 0);
      this.tone(659.25, 0.11, 'triangle', 0.18, 0.11);
      this.tone(783.99, 0.13, 'triangle', 0.2, 0.22);
      this.tone(1046.5, 0.38, 'triangle', 0.24, 0.35);
    }
  };

  // ===== 軽量・非ブロッキング紙吹雪エフェクト =====
  const QuizEffects = {
    raf: null,
    particles: [],
    confetti(count = 60) {
      const canvas = document.getElementById('confetti-canvas');
      if (!canvas) return;
      const ctx = canvas.getContext('2d');
      if (!ctx) return;

      const dpr = Math.min(2, window.devicePixelRatio || 1);
      const w = window.innerWidth;
      const h = window.innerHeight;
      canvas.width = Math.floor(w * dpr);
      canvas.height = Math.floor(h * dpr);
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);

      const colors = ['#2563eb', '#f59e0b', '#ef4444', '#10b981', '#ec4899', '#8b5cf6', '#06b6d4'];
      for (let i = 0; i < count; i++) {
        this.particles.push({
          x: w * (0.15 + Math.random() * 0.7),
          y: -15 - Math.random() * 80,
          vx: (Math.random() - 0.5) * 6.5,
          vy: 2.8 + Math.random() * 4.5,
          size: 6 + Math.random() * 6,
          rot: Math.random() * Math.PI * 2,
          vrot: (Math.random() - 0.5) * 0.22,
          color: colors[i % colors.length],
          life: 1.0
        });
      }

      if (this.raf) return;
      const step = () => {
        ctx.clearRect(0, 0, w, h);
        const next = [];
        for (const p of this.particles) {
          p.x += p.vx;
          p.y += p.vy;
          p.vy += 0.11;
          p.vx *= 0.99;
          p.rot += p.vrot;
          if (p.y > h * 0.78) p.life -= 0.04;
          if (p.y < h + 30 && p.life > 0) {
            ctx.save();
            ctx.globalAlpha = Math.max(0, p.life);
            ctx.translate(p.x, p.y);
            ctx.rotate(p.rot);
            ctx.fillStyle = p.color;
            ctx.fillRect(-p.size / 2, -p.size / 3, p.size, p.size * 0.6);
            ctx.restore();
            next.push(p);
          }
        }
        this.particles = next;
        if (this.particles.length > 0) {
          this.raf = requestAnimationFrame(step);
        } else {
          this.raf = null;
          ctx.clearRect(0, 0, w, h);
        }
      };
      this.raf = requestAnimationFrame(step);
    }
  };

  window.QuizStore = QuizStore;
  window.PanelGen = PanelGen;
  window.SoundFX = SoundFX;
  window.QuizEffects = QuizEffects;
})();
