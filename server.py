#!/usr/bin/env python3
"""
HUNTER×QUIZ 権威型オンライン対戦サーバー（Python 3 標準ライブラリのみ）
- HTTP REST API + SSE (Server-Sent Events) リアルタイム配信
- 時計ズレ補正 (/api/time)
- サーバー指定の未来時刻 (segmentShowAtMs) による全端末同時問題表示
- 450ms 早押し受付ウィンドウ：到着順ではなく各端末の計測時間 (reactionMs) の短い順で順位決定
- 不自然に速すぎる記録（120ms未満 / 表示前 / 整合性エラー）の無効化
- 1文字ごと制限時間リセット（デフォルト5秒）＋正誤・得点の完全サーバー権威判定
- 途中切断からの自動再接続
"""

import http.server
import json
import os
import queue
import random
import re
import socketserver
import threading
import time
import urllib.parse

BASE_DIR = os.path.dirname(os.path.abspath(__file__))

SPEED_MS = {
    'slow': 115,
    'normal': 72,
    'fast': 44,
    'ultra': 24,
}

CPU_PROFILES = [
    {'name': 'CPU キルア', 'minRatio': 0.42, 'maxRatio': 0.78, 'accuracy': 0.88, 'charDelay': 0.48},
    {'name': 'CPU クラピカ', 'minRatio': 0.48, 'maxRatio': 0.86, 'accuracy': 0.90, 'charDelay': 0.54},
    {'name': 'CPU レオリオ', 'minRatio': 0.62, 'maxRatio': 1.02, 'accuracy': 0.74, 'charDelay': 0.68},
]

DEFAULT_RULES = {
    'totalQuestions': 30,
    'correctPoints': 10,
    'speedBonus': False,
    'wrongPenalty': 10,
    'allowNegative': True,
    'maxMistakes': 0,
    'continueAfterWrong': True,
    'answerMode': 'panel',
    'textSpeed': 'normal',
    'charTimeSec': 5,
    'waitTimeSec': 5,
    'suddenDeath': True,
    # 3〜4人戦専用ルール（設定画面で変更可）
    'buzzTimeLimitSec': 10,
    'multiFirstCorrectPoints': 20,
    'multiOtherCorrectPoints': 10,
    'multiFirstWrongPenalty': 20,
    'multiOtherWrongPenalty': 10,
}

# 早押し公平判定・不正防止定数
BUZZ_WINDOW_MS = 450       # 全員分の早押しを待つ短い受付時間 (ms)
MIN_VALID_REACTION_MS = 120 # 人間の反応下限（これ未満は不自然に速すぎる記録として無効）
MAX_CLIENT_SLACK_MS = 320   # 時計補正誤差の許容幅 (ms)
MAX_LATE_ARRIVAL_MS = 3500  # 遅配許容上限 (ms)

HIRA_STD = 'あいうえおかきくけこさしすせそたちつてとなにぬねのはひふへほまみむめもやゆよらりるれろわをん'
HIRA_VOICED = 'がぎぐげござじずぜぞだぢづでどばびぶべぼぱぴぷぺぽ'
HIRA_SMALL = 'ゃゅょっぁぃぅぇぉ'
KATA_STD = 'アイウエオカキクケコサシスセソタチツテトナニヌネノハヒフヘホマミムメモヤユヨラリルレロワンー'
KATA_VOICED = 'ガギグゲゴザジズゼゾダヂヅデドバビブベボパピプペポヴ'
KATA_SMALL = 'ャュョッァィゥェォ'


def now_ms() -> int:
    return int(time.time() * 1000)


def normalize_reading(reading: str, fallback_answer: str = '') -> str:
    s = (reading or '').strip()
    if not s and fallback_answer:
        s = re.split(r'[（(]', fallback_answer)[0].strip()
    s = re.sub(r'[\s・＝=、。！？!?,.\-＿_「」『』（）()【】［］\[\]]', '', s)
    return s or 'ゴン'


def pick_pool_for_char(ch: str, full_reading: str) -> str:
    if ch in HIRA_SMALL:
        return HIRA_SMALL + 'やゆよつあいうえお'
    if ch in HIRA_VOICED:
        return HIRA_VOICED + HIRA_STD
    if ch in HIRA_STD:
        return HIRA_STD
    if ch in KATA_SMALL:
        return KATA_SMALL + 'ヤユヨツアイウエオ'
    if ch in KATA_VOICED:
        return KATA_VOICED + KATA_STD
    if ch == 'ー':
        return (HIRA_STD + 'ー') if re.search(r'[ぁ-ん]', full_reading) else KATA_STD
    if ch in KATA_STD:
        return KATA_STD
    return KATA_STD + HIRA_STD


def build_panel_steps(reading: str, fallback_answer: str = ''):
    clean = normalize_reading(reading, fallback_answer)
    steps = []
    for target in clean:
        pool = list(dict.fromkeys(c for c in pick_pool_for_char(target, clean) if c != target))
        random.shuffle(pool)
        decoys = pool[:3]
        while len(decoys) < 3:
            decoys.append(['ア', 'イ', 'ウ', 'エ'][len(decoys)])
        opts = [target] + decoys
        random.shuffle(opts)
        steps.append({'target': target, 'options': opts})
    return steps


def sanitize_rules(raw: dict) -> dict:
    r = dict(DEFAULT_RULES)
    if isinstance(raw, dict):
        r.update(raw)
    r['totalQuestions'] = max(1, min(100, int(r.get('totalQuestions') or 30)))
    r['correctPoints'] = max(1, min(200, int(r.get('correctPoints') or 10)))
    r['wrongPenalty'] = max(0, min(200, int(r.get('wrongPenalty') if r.get('wrongPenalty') is not None else 10)))
    r['maxMistakes'] = max(0, min(10, int(r.get('maxMistakes') or 0)))
    r['charTimeSec'] = max(2, min(20, int(r.get('charTimeSec') or 5)))
    r['waitTimeSec'] = max(2, min(20, int(r.get('waitTimeSec') or 5)))
    r['buzzTimeLimitSec'] = max(3, min(60, int(r.get('buzzTimeLimitSec') or 10)))
    r['multiFirstCorrectPoints'] = max(1, min(200, int(r.get('multiFirstCorrectPoints') or 20)))
    r['multiOtherCorrectPoints'] = max(1, min(200, int(r.get('multiOtherCorrectPoints') or 10)))
    r['multiFirstWrongPenalty'] = max(0, min(200, int(r.get('multiFirstWrongPenalty') if r.get('multiFirstWrongPenalty') is not None else 20)))
    r['multiOtherWrongPenalty'] = max(0, min(200, int(r.get('multiOtherWrongPenalty') if r.get('multiOtherWrongPenalty') is not None else 10)))
    r['speedBonus'] = bool(r.get('speedBonus', False))
    r['allowNegative'] = bool(r.get('allowNegative', True))
    r['continueAfterWrong'] = bool(r.get('continueAfterWrong', True))
    r['suddenDeath'] = bool(r.get('suddenDeath', True))
    r['answerMode'] = 'panel'
    if r.get('textSpeed') not in SPEED_MS:
        r['textSpeed'] = 'normal'
    return r


class QuizRoom:
    def __init__(self, code: str, host_token: str, host_name: str, solo: bool,
                 rules: dict, genres: list, questions: list, active_genre_ids: list):
        self.code = code
        self.solo = bool(solo)
        self.created_at = now_ms()
        self.last_activity = self.created_at
        self.lock = threading.RLock()

        self.host_id = host_token
        self.players = [self._make_player(host_token, host_name, is_host=True, is_cpu=False)]
        self.subscribers = {}  # playerId -> queue.Queue

        self.rules = sanitize_rules(rules)
        self.genres = genres if isinstance(genres, list) and genres else []
        self.questions = questions if isinstance(questions, list) and questions else []
        valid_gids = {g.get('id') for g in self.genres if isinstance(g, dict)}
        self.active_genre_ids = [gid for gid in (active_genre_ids or []) if gid in valid_gids]
        if not self.active_genre_ids:
            self.active_genre_ids = [g['id'] for g in self.genres if isinstance(g, dict) and g.get('id')]

        # 対戦進行状態
        self.phase = 'LOBBY'  # LOBBY | COUNTDOWN | STREAMING | WAITING | BUZZED | WRONG_FLASH | REVEAL | FINISHED
        self.match_questions = []
        self.reserve_questions = []
        self.q_index = -1
        self.question_seq = 0
        self.segment_seq = 0
        self.is_sudden_death = False
        self.current_question = None

        # 同時表示・早押し状態
        self.countdown_start_ms = 0
        self.segment_show_at_ms = 0
        self.segment_base_revealed = 0
        self.char_interval_ms = 72
        self.locked_player_ids = []
        self.buzz_candidates = []
        self.buzz_collecting = False
        self.buzz_rankings = []
        self.buzzer_id = None
        self.panel_steps = []
        self.step_index = 0
        self.typed_chars = []
        self.char_reset_seq = 0
        self.char_deadline_ms = 0
        self.phase_duration_ms = 0
        self.phase_deadline_ms = 0
        self.last_resolution = None
        self.last_wrong = None

        # 3〜4人戦（制限時間内全員回答モード）用状態
        self.multi_mode = False
        self.multi_buzz_deadline_ms = 0
        self.multi_buzz_closed = False
        self.multi_sessions = {}  # playerId -> session dict

        self.timers = []

        if self.solo:
            self.add_cpu()
            self.add_cpu()

    def _make_player(self, pid: str, name: str, is_host: bool = False, is_cpu: bool = False, cpu_profile=None):
        return {
            'id': pid,
            'name': (name or 'ハンター').strip()[:12] or 'ハンター',
            'isHost': is_host,
            'isCpu': is_cpu,
            'cpuProfile': cpu_profile,
            'connected': True,
            'score': 0,
            'correctCount': 0,
            'wrongCount': 0,
            'disqualified': False,
        }

    def touch(self):
        self.last_activity = now_ms()

    def clear_timers(self):
        for t in self.timers:
            try:
                t.cancel()
            except Exception:
                pass
        self.timers.clear()
        for sess in self.multi_sessions.values():
            tm = sess.get('timer')
            if tm:
                try:
                    tm.cancel()
                except Exception:
                    pass
                sess['timer'] = None

    def schedule(self, delay_sec: float, fn):
        def wrapper():
            with self.lock:
                fn()
        t = threading.Timer(max(0.01, delay_sec), wrapper)
        t.daemon = True
        self.timers.append(t)
        t.start()
        return t

    def attach_sse(self, player_id: str) -> queue.Queue:
        with self.lock:
            self.touch()
            q = queue.Queue(maxsize=64)
            self.subscribers[player_id] = q
            p = self._find_player(player_id)
            if p and not p['isCpu']:
                p['connected'] = True
            # 接続直後に最新スナップショットを即送信（再接続復旧）
            self._push_to_queue(q, 'room_state', self.build_room_state(player_id))
            if self.phase != 'LOBBY':
                self._push_to_queue(q, 'game_state', self.build_game_snapshot(player_id))
            self.broadcast_room_state()
            return q

    def detach_sse(self, player_id: str, q: queue.Queue):
        with self.lock:
            if self.subscribers.get(player_id) is q:
                del self.subscribers[player_id]
                p = self._find_player(player_id)
                if p and not p['isCpu']:
                    p['connected'] = False
                    self.broadcast_room_state()

    def _push_to_queue(self, q: queue.Queue, event: str, data: dict):
        payload = f"event: {event}\ndata: {json.dumps(data, ensure_ascii=False)}\n\n"
        try:
            q.put_nowait(payload)
        except queue.Full:
            try:
                q.get_nowait()
                q.put_nowait(payload)
            except Exception:
                pass

    def send_private(self, player_id: str, event: str, data: dict):
        q = self.subscribers.get(player_id)
        if q:
            self._push_to_queue(q, event, data)

    def broadcast_room_state(self):
        for pid, q in list(self.subscribers.items()):
            self._push_to_queue(q, 'room_state', self.build_room_state(pid))

    def broadcast_game_state(self):
        for pid, q in list(self.subscribers.items()):
            self._push_to_queue(q, 'game_state', self.build_game_snapshot(pid))

    def _find_player(self, pid: str):
        for p in self.players:
            if p['id'] == pid:
                return p
        return None

    def _public_players(self):
        return [
            {
                'id': p['id'],
                'name': p['name'],
                'isHost': p['isHost'],
                'isCpu': p['isCpu'],
                'connected': p['connected'],
                'score': p['score'],
                'correctCount': p['correctCount'],
                'wrongCount': p['wrongCount'],
                'disqualified': p['disqualified'],
            }
            for p in self.players
        ]

    def _genre_summary(self):
        summary = []
        for g in self.genres:
            gid = g.get('id')
            cnt = sum(1 for q in self.questions if q.get('genreId') == gid)
            summary.append({
                'id': gid,
                'name': g.get('name', gid),
                'tag': g.get('tag', gid),
                'count': cnt,
            })
        return summary

    def _pool_questions(self):
        active_set = set(self.active_genre_ids)
        return [q for q in self.questions if q.get('genreId') in active_set]

    def build_room_state(self, viewer_id: str):
        return {
            'roomCode': self.code,
            'mode': 'solo' if self.solo else ('host' if viewer_id == self.host_id else 'guest'),
            'phase': self.phase,
            'myId': viewer_id,
            'isHost': viewer_id == self.host_id,
            'players': self._public_players(),
            'rules': self.rules,
            'activeGenreIds': list(self.active_genre_ids),
            'genreSummary': self._genre_summary(),
            'poolCount': len(self._pool_questions()),
            'serverTimeMs': now_ms(),
        }

    # ===== ロビー操作 =====
    def join_player(self, token: str, name: str):
        with self.lock:
            self.touch()
            existing = self._find_player(token)
            if existing and not existing['isCpu']:
                if self.phase == 'LOBBY' and name:
                    existing['name'] = name.strip()[:12] or existing['name']
                existing['connected'] = True
                self.broadcast_room_state()
                return True, True, None

            if self.phase != 'LOBBY':
                return False, False, 'すでに対戦が始まっています'
            if len(self.players) >= 4:
                return False, False, 'ルームが満員です（最大4人）'

            self.players.append(self._make_player(token, name, is_host=False, is_cpu=False))
            self.broadcast_room_state()
            return True, False, None

    def add_cpu(self):
        with self.lock:
            self.touch()
            if self.phase != 'LOBBY' or len(self.players) >= 4:
                return False
            used = {p['name'] for p in self.players}
            prof = next((pr for pr in CPU_PROFILES if pr['name'] not in used), CPU_PROFILES[len(self.players) % len(CPU_PROFILES)])
            cid = 'cpu_' + str(random.randint(10000, 99999))
            self.players.append(self._make_player(cid, prof['name'], is_host=False, is_cpu=True, cpu_profile=prof))
            self.broadcast_room_state()
            return True

    def kick_player(self, target_id: str):
        with self.lock:
            self.touch()
            if self.phase != 'LOBBY' or target_id == self.host_id:
                return False
            self.players = [p for p in self.players if p['id'] != target_id]
            self.send_private(target_id, 'kicked', {'reason': 'ルームから外されました'})
            self.subscribers.pop(target_id, None)
            self.broadcast_room_state()
            return True

    def update_config(self, rules=None, active_genre_ids=None, genres=None, questions=None):
        with self.lock:
            self.touch()
            if rules is not None:
                self.rules = sanitize_rules(rules)
            if isinstance(genres, list) and genres:
                self.genres = genres
            if isinstance(questions, list) and questions:
                self.questions = questions
            if isinstance(active_genre_ids, list) and active_genre_ids:
                valid = {g.get('id') for g in self.genres}
                filtered = [gid for gid in active_genre_ids if gid in valid]
                if filtered:
                    self.active_genre_ids = filtered
            self.broadcast_room_state()

    def return_to_lobby(self):
        with self.lock:
            self.touch()
            self.clear_timers()
            self.phase = 'LOBBY'
            self.broadcast_room_state()

    # ===== 対戦進行（サーバー権威） =====
    def start_match(self):
        with self.lock:
            self.touch()
            if len(self.players) < 2 or len(self.players) > 4:
                return False, '対戦は2〜4人で開始できます（1人テスト時は「＋CPU追加」を使用）'
            pool = self._pool_questions()
            if not pool:
                return False, '選択中のジャンルに問題がありません'

            self.clear_timers()
            for p in self.players:
                p['score'] = 0
                p['correctCount'] = 0
                p['wrongCount'] = 0
                p['disqualified'] = False

            target_count = self.rules['totalQuestions']
            shuffled = list(pool)
            random.shuffle(shuffled)
            self.match_questions = []
            while len(self.match_questions) < target_count:
                batch = shuffled if not self.match_questions else random.sample(pool, len(pool))
                for q in batch:
                    if len(self.match_questions) >= target_count:
                        break
                    self.match_questions.append(q)

            self.reserve_questions = list(pool)
            random.shuffle(self.reserve_questions)
            self.q_index = -1
            self.question_seq = 0
            self.is_sudden_death = False

            self._next_question()
            return True, None

    def _alive_players(self):
        return [p for p in self.players if not p['disqualified']]

    def _has_top_tie(self):
        alive = self._alive_players() or self.players
        if len(alive) < 2:
            return False
        s = sorted(alive, key=lambda p: p['score'], reverse=True)
        return s[0]['score'] == s[1]['score']

    def _next_question(self):
        self.clear_timers()
        self.q_index += 1

        if not self.is_sudden_death and self.q_index >= len(self.match_questions):
            if self.rules['suddenDeath'] and self._has_top_tie() and len(self._alive_players()) >= 2:
                self.is_sudden_death = True
            else:
                self._finish_match()
                return

        if self.is_sudden_death:
            if not self._has_top_tie() or len(self._alive_players()) < 2 or not self.reserve_questions:
                self._finish_match()
                return
            self.current_question = self.reserve_questions.pop(0)
        else:
            self.current_question = self.match_questions[self.q_index]

        if not self._alive_players():
            self._finish_match()
            return

        self.question_seq += 1
        self.segment_seq = 1
        self.locked_player_ids = []
        self.buzz_candidates = []
        self.buzz_collecting = False
        self.buzz_rankings = []
        self.buzzer_id = None
        self.panel_steps = []
        self.step_index = 0
        self.typed_chars = []
        self.char_reset_seq = 0
        self.last_resolution = None
        self.last_wrong = None
        self.char_interval_ms = SPEED_MS.get(self.rules['textSpeed'], 72)

        # 3人・4人対戦なら全員回答モード、2人対戦は既存ルールのまま
        self.multi_mode = len(self.players) >= 3
        self.multi_buzz_deadline_ms = 0
        self.multi_buzz_closed = False
        self.multi_sessions = {}

        # 出題前カウントダウン演出（3 → 2 → 1）＋少し先の同時表示時刻を予約
        t_now = now_ms()
        self.phase = 'COUNTDOWN'
        self.countdown_start_ms = t_now + 120
        self.segment_show_at_ms = t_now + 1850  # 3(500ms) -> 2(500ms) -> 1(500ms) + 同期マージン
        self.segment_base_revealed = 0
        self.phase_duration_ms = 1850
        self.phase_deadline_ms = self.segment_show_at_ms
        self.broadcast_game_state()

        # 表示時刻の900ms前に STREAMING イベントを全端末へ先行配信し、全端末で同時表示させる
        q_seq = self.question_seq
        self.schedule(0.95, lambda: self._begin_streaming_segment(q_seq, 1, 0, self.segment_show_at_ms))

    def _begin_streaming_segment(self, q_seq: int, seg_seq: int, base_revealed: int, show_at_ms: int):
        if self.question_seq != q_seq or not self.current_question:
            return
        self.clear_timers()
        self.segment_seq = seg_seq
        self.segment_base_revealed = base_revealed
        self.segment_show_at_ms = show_at_ms
        self.buzz_candidates = []
        self.buzz_collecting = False
        self.buzz_rankings = []

        q_len = len(self.current_question['q'])
        remain_chars = max(0, q_len - base_revealed)
        stream_ms = remain_chars * self.char_interval_ms
        wait_ms = self.rules['waitTimeSec'] * 1000

        if self.multi_mode:
            # 3〜4人戦: 押す制限時間（デフォルト10秒）の間、誰が押しても問題と残り時間は止めない
            buzz_limit_ms = self.rules['buzzTimeLimitSec'] * 1000
            self.multi_buzz_deadline_ms = show_at_ms + buzz_limit_ms
            self.multi_buzz_closed = False
            self.phase = 'STREAMING'
            self.phase_duration_ms = buzz_limit_ms
            self.phase_deadline_ms = self.multi_buzz_deadline_ms
            self.broadcast_game_state()

            lead_sec = max(0.0, (show_at_ms - now_ms()) / 1000.0)
            self._schedule_cpu_buzzes(q_seq, seg_seq, lead_sec)
            # 制限時間＋わずかな通信猶予（350ms）後に押下受付を締め切る
            self.schedule(lead_sec + (buzz_limit_ms + 350) / 1000.0,
                          lambda: self._close_multi_buzz_window(q_seq))
            return

        self.phase = 'STREAMING' if remain_chars > 0 else 'WAITING'
        self.phase_duration_ms = stream_ms if remain_chars > 0 else wait_ms
        self.phase_deadline_ms = show_at_ms + (stream_ms if remain_chars > 0 else wait_ms)
        self.broadcast_game_state()

        lead_sec = max(0.0, (show_at_ms - now_ms()) / 1000.0)
        self._schedule_cpu_buzzes(q_seq, seg_seq, lead_sec)

        # 全文表示後に WAITING へ移行
        if remain_chars > 0:
            self.schedule(lead_sec + stream_ms / 1000.0 + 0.03,
                          lambda: self._enter_waiting(q_seq, seg_seq, wait_ms))
        else:
            self.schedule(lead_sec + wait_ms / 1000.0 + 0.03,
                          lambda: self._handle_timeout_through(q_seq, seg_seq))

    def _enter_waiting(self, q_seq: int, seg_seq: int, wait_ms: int):
        if self.question_seq != q_seq or self.segment_seq != seg_seq or self.phase != 'STREAMING':
            return
        if self.buzz_collecting:
            return
        self.phase = 'WAITING'
        self.segment_base_revealed = len(self.current_question['q'])
        self.phase_duration_ms = wait_ms
        self.phase_deadline_ms = now_ms() + wait_ms
        self.broadcast_game_state()
        self.schedule(wait_ms / 1000.0 + 0.05, lambda: self._handle_timeout_through(q_seq, seg_seq))

    def _handle_timeout_through(self, q_seq: int, seg_seq: int):
        if self.question_seq != q_seq or self.segment_seq != seg_seq:
            return
        if self.phase not in ('STREAMING', 'WAITING') or self.buzz_collecting:
            return
        self._enter_reveal({
            'outcome': 'TIMEOUT',
            'message': '時間切れ（スルー）',
        })

    def _schedule_cpu_buzzes(self, q_seq: int, seg_seq: int, lead_sec: float):
        q_len = max(1, len(self.current_question['q']))
        base_rev = self.segment_base_revealed
        for cpu in self.players:
            if not cpu['isCpu'] or cpu['disqualified'] or cpu['id'] in self.locked_player_ids:
                continue
            prof = cpu['cpuProfile'] or CPU_PROFILES[0]
            target_ratio = random.uniform(prof['minRatio'], prof['maxRatio'])
            target_chars = int(q_len * target_ratio)
            if target_chars <= base_rev:
                reaction_ms = random.randint(450, 1200)
            else:
                reaction_ms = max(350, int((target_chars - base_rev) * self.char_interval_ms))
            cid = cpu['id']
            self.schedule(lead_sec + reaction_ms / 1000.0,
                          lambda c=cid, r=reaction_ms: self.submit_buzz(c, q_seq, seg_seq, r))

    # ===== 早押し受付・異常値検証・計測時間順の順位決定 =====
    def submit_buzz(self, player_id: str, q_seq: int, seg_seq: int, reaction_ms):
        with self.lock:
            self.touch()
            if self.phase not in ('STREAMING', 'WAITING'):
                return False, 'NOT_ACCEPTING', '現在は早押し受付中ではありません'
            if q_seq != self.question_seq or seg_seq != self.segment_seq:
                return False, 'STALE_SEGMENT', '前の問題の早押しです'

            player = self._find_player(player_id)
            if not player or player['disqualified'] or player_id in self.locked_player_ids:
                return False, 'LOCKED', 'この問題の解答権がありません'
            if any(c['playerId'] == player_id for c in self.buzz_candidates):
                return True, 'ALREADY_RECEIVED', None

            try:
                rec_ms = int(round(float(reaction_ms)))
            except (TypeError, ValueError):
                return False, 'INVALID_TIME', '早押し時間の形式が不正です'

            t_now = now_ms()
            server_elapsed = t_now - self.segment_show_at_ms

            # 不自然に速すぎる記録・改ざん疑いの無効化
            if rec_ms < MIN_VALID_REACTION_MS or server_elapsed < (MIN_VALID_REACTION_MS - 40):
                return False, 'TOO_FAST', f'不自然に速すぎる記録（{rec_ms}ms）のため無効になりました'
            if rec_ms > server_elapsed + MAX_CLIENT_SLACK_MS:
                return False, 'INVALID_TIME', '時計ズレ・計測時刻の整合性エラーのため無効になりました'
            if server_elapsed - rec_ms > MAX_LATE_ARRIVAL_MS:
                return False, 'TOO_LATE', '通信遅延が上限を超えたため無効になりました'

            # ===== 3人・4人対戦: 制限時間内なら押した全員に即座に独立した回答権を付与 =====
            if self.multi_mode:
                return self._handle_multi_buzz(player, q_seq, rec_ms, t_now)

            self.buzz_candidates.append({
                'playerId': player_id,
                'name': player['name'],
                'reactionMs': rec_ms,
                'arrivedAt': t_now,
            })

            # 最初の有効な早押しが到着したら、短い受付ウィンドウ (450ms) を開いて全員分を待つ
            if not self.buzz_collecting:
                self.buzz_collecting = True
                # 他のタイマー（スルー終了等）を止めて判定ウィンドウに集中
                self.clear_timers()
                self.schedule(BUZZ_WINDOW_MS / 1000.0,
                              lambda: self._resolve_buzz_window(q_seq, seg_seq))

            # 接続中の有効な人間プレイヤー全員がすでに押していたら即確定
            eligible_humans = [
                p['id'] for p in self.players
                if not p['isCpu'] and p['connected'] and not p['disqualified'] and p['id'] not in self.locked_player_ids
            ]
            submitted_ids = {c['playerId'] for c in self.buzz_candidates}
            if eligible_humans and all(pid in submitted_ids for pid in eligible_humans):
                self._resolve_buzz_window(q_seq, seg_seq)

            return True, 'ACCEPTED', None

    def _resolve_buzz_window(self, q_seq: int, seg_seq: int):
        if self.question_seq != q_seq or self.segment_seq != seg_seq:
            return
        if self.phase not in ('STREAMING', 'WAITING') or not self.buzz_candidates:
            return

        self.clear_timers()
        self.buzz_collecting = False

        # 到着順ではなく「各端末の計測時間 (reactionMs) の短い順」で順位決定！
        ranked = sorted(self.buzz_candidates, key=lambda c: (c['reactionMs'], c['arrivedAt']))
        self.buzz_rankings = [
            {
                'rank': idx + 1,
                'playerId': c['playerId'],
                'name': c['name'],
                'reactionMs': c['reactionMs'],
            }
            for idx, c in enumerate(ranked)
        ]

        winner = ranked[0]
        self.buzzer_id = winner['playerId']
        q_len = len(self.current_question['q'])
        added_chars = max(1, int(winner['reactionMs'] / max(15, self.char_interval_ms)))
        self.segment_base_revealed = min(q_len, self.segment_base_revealed + added_chars)

        # サーバー側で1文字ずつかな・カナ4択パネルを生成（正解文字はクライアントへ送らない！）
        self.panel_steps = build_panel_steps(
            self.current_question.get('reading', ''),
            self.current_question.get('answer', '')
        )
        self.step_index = 0
        self.typed_chars = []
        self.char_reset_seq = 1

        self.phase = 'BUZZED'
        self._start_char_timer(q_seq, self.buzzer_id, 0)
        self.broadcast_game_state()

        buzzer = self._find_player(self.buzzer_id)
        if buzzer and buzzer['isCpu']:
            self._schedule_cpu_answer(q_seq, buzzer)

    def _start_char_timer(self, q_seq: int, buzzer_id: str, step_idx: int):
        self.clear_timers()
        char_ms = self.rules['charTimeSec'] * 1000
        self.phase_duration_ms = char_ms
        self.char_deadline_ms = now_ms() + char_ms
        self.phase_deadline_ms = self.char_deadline_ms
        self.schedule(char_ms / 1000.0 + 0.12,
                      lambda: self._handle_char_timeout(q_seq, buzzer_id, step_idx))

    def _handle_char_timeout(self, q_seq: int, buzzer_id: str, step_idx: int):
        if self.phase != 'BUZZED' or self.question_seq != q_seq or self.buzzer_id != buzzer_id or self.step_index != step_idx:
            return
        self._handle_wrong_answer(buzzer_id, '時間切れ')

    def _schedule_cpu_answer(self, q_seq: int, cpu: dict):
        prof = cpu['cpuProfile'] or CPU_PROFILES[0]
        will_succeed = random.random() < prof['accuracy']
        fail_step = -1 if will_succeed else random.randint(0, max(0, len(self.panel_steps) - 1))

        def step_fn(idx: int):
            if self.phase != 'BUZZED' or self.question_seq != q_seq or self.buzzer_id != cpu['id'] or self.step_index != idx:
                return
            st = self.panel_steps[idx]
            if idx == fail_step:
                wrongs = [c for c in st['options'] if c != st['target']]
                pick = random.choice(wrongs) if wrongs else '×'
            else:
                pick = st['target']
            self.submit_answer_char(cpu['id'], q_seq, idx, pick)
            if self.phase == 'BUZZED' and self.buzzer_id == cpu['id']:
                nxt = self.step_index
                self.schedule(prof['charDelay'] + random.uniform(0.05, 0.2), lambda: step_fn(nxt))

        self.schedule(0.55 + random.uniform(0.05, 0.25), lambda: step_fn(0))

    # ===== 3〜4人戦: 独立回答・タイマー・一括集計 =====
    def _handle_multi_buzz(self, player: dict, q_seq: int, rec_ms: int, t_now: int):
        pid = player['id']
        if pid in self.multi_sessions:
            return True, 'ALREADY_BUZZED', None
        buzz_limit_ms = self.rules['buzzTimeLimitSec'] * 1000
        if self.multi_buzz_closed or rec_ms > buzz_limit_ms + 150:
            return False, 'BUZZ_EXPIRED', '押す制限時間を過ぎています'

        steps = build_panel_steps(
            self.current_question.get('reading', ''),
            self.current_question.get('answer', '')
        )
        char_ms = self.rules['charTimeSec'] * 1000
        sess = {
            'playerId': pid,
            'name': player['name'],
            'reactionMs': rec_ms,
            'arrivedAt': t_now,
            'status': 'ANSWERING',
            'entered': '',
            'stepIndex': 0,
            'typedChars': [],
            'charResetSeq': 1,
            'charDeadlineMs': t_now + char_ms,
            'panelSteps': steps,
            'timer': None,
        }
        self.multi_sessions[pid] = sess
        self._start_multi_char_timer(q_seq, pid, 0)

        # 全員が押し終わったか確認（まだ回答中なのでREVEALには行かないが、押下受付を締め切り可能にする）
        eligible = self._alive_players()
        if eligible and all(p['id'] in self.multi_sessions for p in eligible):
            self.multi_buzz_closed = True

        self.broadcast_game_state()

        if player['isCpu']:
            self._schedule_multi_cpu_answer(q_seq, player)
        return True, 'ACCEPTED', None

    def _start_multi_char_timer(self, q_seq: int, pid: str, step_idx: int):
        sess = self.multi_sessions.get(pid)
        if not sess:
            return
        old = sess.get('timer')
        if old:
            try:
                old.cancel()
            except Exception:
                pass
        char_ms = self.rules['charTimeSec'] * 1000
        sess['charDeadlineMs'] = now_ms() + char_ms

        def on_timeout():
            with self.lock:
                if self.question_seq != q_seq or not self.multi_mode:
                    return
                cur = self.multi_sessions.get(pid)
                if not cur or cur['status'] != 'ANSWERING' or cur['stepIndex'] != step_idx:
                    return
                cur['status'] = 'WRONG'
                cur['entered'] = '時間切れ'
                cur['timer'] = None
                self._check_multi_round_complete(q_seq)

        t = threading.Timer((char_ms + 120) / 1000.0, on_timeout)
        t.daemon = True
        sess['timer'] = t
        t.start()

    def _schedule_multi_cpu_answer(self, q_seq: int, cpu: dict):
        pid = cpu['id']
        sess = self.multi_sessions.get(pid)
        if not sess:
            return
        prof = cpu['cpuProfile'] or CPU_PROFILES[0]
        will_succeed = random.random() < prof['accuracy']
        fail_step = -1 if will_succeed else random.randint(0, max(0, len(sess['panelSteps']) - 1))

        def step_fn(idx: int):
            with self.lock:
                if self.question_seq != q_seq or not self.multi_mode:
                    return
                cur = self.multi_sessions.get(pid)
                if not cur or cur['status'] != 'ANSWERING' or cur['stepIndex'] != idx:
                    return
                st = cur['panelSteps'][idx]
                if idx == fail_step:
                    wrongs = [c for c in st['options'] if c != st['target']]
                    pick = random.choice(wrongs) if wrongs else '×'
                else:
                    pick = st['target']
            self.submit_answer_char(pid, q_seq, idx, pick)
            with self.lock:
                cur2 = self.multi_sessions.get(pid)
                if cur2 and cur2['status'] == 'ANSWERING' and self.question_seq == q_seq:
                    nxt = cur2['stepIndex']
                    self.schedule(prof['charDelay'] + random.uniform(0.05, 0.2), lambda: step_fn(nxt))

        self.schedule(0.55 + random.uniform(0.05, 0.25), lambda: step_fn(0))

    def _close_multi_buzz_window(self, q_seq: int):
        if self.question_seq != q_seq or not self.multi_mode or self.phase in ('REVEAL', 'FINISHED'):
            return
        self.multi_buzz_closed = True
        self._check_multi_round_complete(q_seq)

    def _check_multi_round_complete(self, q_seq: int):
        if self.question_seq != q_seq or not self.multi_mode or self.phase in ('REVEAL', 'FINISHED'):
            return
        eligible = self._alive_players()
        all_buzzed = bool(eligible) and all(p['id'] in self.multi_sessions for p in eligible)
        buzz_done = self.multi_buzz_closed or all_buzzed
        all_answered = all(s['status'] in ('CORRECT', 'WRONG') for s in self.multi_sessions.values())

        if buzz_done and all_answered:
            self._finalize_multi_question()
        else:
            self.broadcast_game_state()

    def _finalize_multi_question(self):
        self.clear_timers()
        # 押した順番は各端末で計測した reactionMs の短い順（同値は到着順）
        ordered = sorted(self.multi_sessions.values(), key=lambda s: (s['reactionMs'], s['arrivedAt']))
        rank_by_pid = {s['playerId']: idx + 1 for idx, s in enumerate(ordered)}
        overall_first_id = ordered[0]['playerId'] if ordered else None
        first_correct_id = next((s['playerId'] for s in ordered if s['status'] == 'CORRECT'), None)

        self.buzz_rankings = [
            {
                'rank': idx + 1,
                'playerId': s['playerId'],
                'name': s['name'],
                'reactionMs': s['reactionMs'],
            }
            for idx, s in enumerate(ordered)
        ]

        results = []
        # 表示順は「押した順」＋「押さなかった人」
        ordered_players = [self._find_player(s['playerId']) for s in ordered]
        ordered_players = [p for p in ordered_players if p is not None]
        no_buzz_players = [p for p in self.players if p['id'] not in self.multi_sessions]

        for p in ordered_players + no_buzz_players:
            pid = p['id']
            sess = self.multi_sessions.get(pid)
            if not sess:
                results.append({
                    'playerId': pid,
                    'name': p['name'],
                    'buzzRank': None,
                    'reactionMs': None,
                    'outcome': 'NO_BUZZ',
                    'pointsDelta': 0,
                })
                continue

            if sess['status'] == 'CORRECT':
                delta = self.rules['multiFirstCorrectPoints'] if pid == first_correct_id else self.rules['multiOtherCorrectPoints']
                p['score'] += delta
                p['correctCount'] += 1
                outcome = 'CORRECT'
            else:
                pen = self.rules['multiFirstWrongPenalty'] if pid == overall_first_id else self.rules['multiOtherWrongPenalty']
                delta = -pen
                p['score'] += delta  # 合計点はマイナスになってもよい
                p['wrongCount'] += 1
                if self.rules['maxMistakes'] > 0 and p['wrongCount'] >= self.rules['maxMistakes']:
                    p['disqualified'] = True
                outcome = 'WRONG'

            results.append({
                'playerId': pid,
                'name': p['name'],
                'buzzRank': rank_by_pid.get(pid),
                'reactionMs': sess['reactionMs'],
                'outcome': outcome,
                'entered': sess.get('entered', ''),
                'pointsDelta': delta,
            })

        any_correct = any(r['outcome'] == 'CORRECT' for r in results)
        self._enter_reveal({
            'outcome': 'MULTI_SUMMARY',
            'anyCorrect': any_correct,
            'multiResults': results,
        })

    # ===== 1文字ずつサーバー側正誤判定 & 5秒リセット =====
    def submit_answer_char(self, player_id: str, q_seq: int, step_idx: int, ch: str):
        with self.lock:
            self.touch()
            if self.multi_mode:
                if self.question_seq != q_seq or self.phase in ('REVEAL', 'FINISHED', 'LOBBY'):
                    return False, 'NOT_ACTIVE'
                sess = self.multi_sessions.get(player_id)
                if not sess or sess['status'] != 'ANSWERING':
                    return False, 'NOT_ANSWERING'
                if step_idx != sess['stepIndex']:
                    return False, 'STALE_STEP'
                if now_ms() > sess['charDeadlineMs'] + 300:
                    sess['status'] = 'WRONG'
                    sess['entered'] = '時間切れ'
                    if sess.get('timer'):
                        sess['timer'].cancel()
                        sess['timer'] = None
                    self._check_multi_round_complete(q_seq)
                    return True, 'TIMEOUT'

                step = sess['panelSteps'][step_idx]
                picked = str(ch or '').strip()[:2]
                if picked != step['target']:
                    sess['status'] = 'WRONG'
                    sess['entered'] = ''.join(sess['typedChars']) + picked
                    if sess.get('timer'):
                        sess['timer'].cancel()
                        sess['timer'] = None
                    self._check_multi_round_complete(q_seq)
                    return True, 'WRONG'

                sess['typedChars'].append(picked)
                sess['stepIndex'] += 1
                if sess['stepIndex'] >= len(sess['panelSteps']):
                    sess['status'] = 'CORRECT'
                    sess['entered'] = ''.join(sess['typedChars'])
                    if sess.get('timer'):
                        sess['timer'].cancel()
                        sess['timer'] = None
                    self._check_multi_round_complete(q_seq)
                    return True, 'CORRECT'

                sess['charResetSeq'] += 1
                self._start_multi_char_timer(q_seq, player_id, sess['stepIndex'])
                self.broadcast_game_state()
                return True, 'NEXT_CHAR'

            if self.phase != 'BUZZED' or self.question_seq != q_seq or self.buzzer_id != player_id:
                return False, 'NOT_YOUR_TURN'
            if step_idx != self.step_index:
                return False, 'STALE_STEP'
            if now_ms() > self.char_deadline_ms + 300:
                self._handle_wrong_answer(player_id, '時間切れ')
                return True, 'TIMEOUT'

            step = self.panel_steps[step_idx]
            picked = str(ch or '').strip()[:2]

            if picked != step['target']:
                entered = ''.join(self.typed_chars) + picked
                self._handle_wrong_answer(player_id, entered)
                return True, 'WRONG'

            # 正解の文字を選択！
            self.typed_chars.append(picked)
            self.step_index += 1

            # 最後の文字まで正解 → 正解確定！
            if self.step_index >= len(self.panel_steps):
                self._handle_correct_answer(player_id, ''.join(self.typed_chars))
                return True, 'CORRECT'

            # 途中文字正解 → 残り時間を charTimeSec (5秒) にリセットして次の文字パネルを配信
            self.char_reset_seq += 1
            self._start_char_timer(q_seq, player_id, self.step_index)
            self.broadcast_game_state()
            return True, 'NEXT_CHAR'

    def _handle_correct_answer(self, player_id: str, entered: str):
        self.clear_timers()
        player = self._find_player(player_id)
        if not player:
            return

        q_len = max(1, len(self.current_question['q']))
        ratio_left = max(0.0, 1.0 - self.segment_base_revealed / q_len)
        bonus = int(round(ratio_left * 5)) if self.rules['speedBonus'] else 0
        gained = self.rules['correctPoints'] + bonus

        player['score'] += gained
        player['correctCount'] += 1

        self._enter_reveal({
            'outcome': 'CORRECT',
            'playerId': player_id,
            'playerName': player['name'],
            'entered': entered,
            'pointsDelta': gained,
            'speedBonus': bonus,
        })

    def _handle_wrong_answer(self, player_id: str, entered: str):
        self.clear_timers()
        player = self._find_player(player_id)
        if not player:
            return

        penalty = self.rules['wrongPenalty']
        if self.rules['allowNegative']:
            player['score'] -= penalty
        else:
            player['score'] = max(0, player['score'] - penalty)
        player['wrongCount'] += 1

        if player_id not in self.locked_player_ids:
            self.locked_player_ids.append(player_id)

        newly_dq = False
        if self.rules['maxMistakes'] > 0 and player['wrongCount'] >= self.rules['maxMistakes']:
            player['disqualified'] = True
            newly_dq = True

        eligible_left = [
            p for p in self.players
            if not p['disqualified'] and p['id'] not in self.locked_player_ids
        ]

        if self.rules['continueAfterWrong'] and eligible_left and (not self.is_sudden_death or len(self._alive_players()) >= 2):
            self.phase = 'WRONG_FLASH'
            self.last_wrong = {
                'playerId': player_id,
                'playerName': player['name'],
                'entered': entered,
                'penalty': penalty,
                'newlyDisqualified': newly_dq,
            }
            self.phase_duration_ms = 1150
            self.phase_deadline_ms = now_ms() + 1150
            self.broadcast_game_state()

            q_seq = self.question_seq
            next_seg = self.segment_seq + 1
            resume_rev = self.segment_base_revealed
            # 1.15秒後に少し先(+500ms)の表示時刻で残りの問題文を全員同時再開
            self.schedule(0.70, lambda: self._begin_streaming_segment(q_seq, next_seg, resume_rev, now_ms() + 550))
        else:
            self._enter_reveal({
                'outcome': 'WRONG_END',
                'playerId': player_id,
                'playerName': player['name'],
                'entered': entered,
                'pointsDelta': -penalty,
                'newlyDisqualified': newly_dq,
            })

    def _enter_reveal(self, resolution: dict):
        self.clear_timers()
        self.phase = 'REVEAL'
        self.last_resolution = resolution
        self.segment_base_revealed = len(self.current_question['q'])
        reveal_ms = 3600
        self.phase_duration_ms = reveal_ms
        self.phase_deadline_ms = now_ms() + reveal_ms
        self.broadcast_game_state()

        q_seq = self.question_seq
        self.schedule(reveal_ms / 1000.0, lambda: self._auto_next_after_reveal(q_seq))

    def _auto_next_after_reveal(self, q_seq: int):
        if self.phase == 'REVEAL' and self.question_seq == q_seq:
            self._next_question()

    def skip_reveal(self):
        with self.lock:
            if self.phase == 'REVEAL':
                self._next_question()

    def _finish_match(self):
        self.clear_timers()
        self.phase = 'FINISHED'
        self.broadcast_game_state()

    def build_game_snapshot(self, viewer_id: str = ''):
        q = self.current_question
        genre_obj = next((g for g in self.genres if q and g.get('id') == q.get('genreId')), None)
        is_reveal_or_end = self.phase in ('REVEAL', 'FINISHED')
        t_now = now_ms()

        cur_step_opts = []
        my_multi_session = None
        multi_statuses = {}

        if self.multi_mode:
            # 他プレイヤーは「回答中 / 回答済み」の状態のみ公開（回答内容・正誤はREVEALまで完全秘匿）
            for p in self.players:
                pid = p['id']
                s = self.multi_sessions.get(pid)
                if not s:
                    multi_statuses[pid] = 'WAITING'
                elif s['status'] == 'ANSWERING':
                    multi_statuses[pid] = 'ANSWERING'
                else:
                    multi_statuses[pid] = 'FINISHED'

            own = self.multi_sessions.get(viewer_id)
            if own:
                own_opts = own['panelSteps'][own['stepIndex']]['options'] if (own['status'] == 'ANSWERING' and own['stepIndex'] < len(own['panelSteps'])) else []
                my_multi_session = {
                    'status': 'ANSWERING' if own['status'] == 'ANSWERING' else 'FINISHED',
                    'reactionMs': own['reactionMs'],
                    'stepIndex': own['stepIndex'],
                    'typedChars': list(own['typedChars']),
                    'charResetSeq': own['charResetSeq'],
                    'charDeadlineMs': own['charDeadlineMs'],
                    'answerLength': len(own['panelSteps']),
                    'currentStepOptions': own_opts,
                }
        else:
            if self.phase == 'BUZZED' and 0 <= self.step_index < len(self.panel_steps):
                cur_step_opts = self.panel_steps[self.step_index]['options']

        return {
            'roomCode': self.code,
            'serverTimeMs': t_now,
            'multiMode': self.multi_mode,
            'multiBuzzDeadlineMs': self.multi_buzz_deadline_ms,
            'multiBuzzClosed': self.multi_buzz_closed,
            'multiStatuses': multi_statuses,
            'myMultiSession': my_multi_session,
            'phase': self.phase,
            'questionSeq': self.question_seq,
            'segmentSeq': self.segment_seq,
            'qNumber': self.q_index + 1,
            'totalQuestions': self.rules['totalQuestions'],
            'isSuddenDeath': self.is_sudden_death,
            'rules': self.rules,
            'genreTag': genre_obj.get('tag', 'H×H') if genre_obj else 'H×H',
            'genreName': genre_obj.get('name', 'HUNTER×HUNTER') if genre_obj else 'HUNTER×HUNTER',
            'questionText': q['q'] if (q and self.phase != 'COUNTDOWN') else '',
            'countdownStartMs': self.countdown_start_ms,
            'segmentShowAtMs': self.segment_show_at_ms,
            'baseRevealed': self.segment_base_revealed,
            'charIntervalMs': self.char_interval_ms,
            'phaseDurationMs': self.phase_duration_ms,
            'phaseDeadlineMs': self.phase_deadline_ms,
            'remainingMs': max(0, self.phase_deadline_ms - t_now),
            'lockedPlayerIds': list(self.locked_player_ids),
            'buzzerId': self.buzzer_id,
            'buzzRankings': list(self.buzz_rankings),
            'stepIndex': self.step_index,
            'typedChars': list(self.typed_chars),
            'charResetSeq': self.char_reset_seq,
            'charDeadlineMs': self.char_deadline_ms,
            'answerLength': len(self.panel_steps),
            'currentStepOptions': cur_step_opts,
            'revealData': {
                'answer': q['answer'],
                'reading': normalize_reading(q.get('reading', ''), q.get('answer', '')),
                'note': q.get('note', ''),
            } if (is_reveal_or_end and q) else None,
            'resolution': self.last_resolution if self.phase == 'REVEAL' else None,
            'lastWrong': self.last_wrong if self.phase == 'WRONG_FLASH' else None,
            'players': self._public_players(),
        }


class RoomManager:
    def __init__(self):
        self.lock = threading.Lock()
        self.rooms = {}  # code -> QuizRoom

    def create_room(self, body: dict):
        with self.lock:
            self._cleanup_stale()
            solo = bool(body.get('solo'))
            if solo:
                code = 'S' + str(random.randint(100, 999))
                while code in self.rooms:
                    code = 'S' + str(random.randint(100, 999))
            else:
                code = str(random.randint(1000, 9999))
                while code in self.rooms:
                    code = str(random.randint(1000, 9999))

            room = QuizRoom(
                code=code,
                host_token=str(body.get('token') or f'h_{random.randint(10000,99999)}'),
                host_name=str(body.get('name') or 'ホスト'),
                solo=solo,
                rules=body.get('rules') or {},
                genres=body.get('genres') or [],
                questions=body.get('questions') or [],
                active_genre_ids=body.get('activeGenreIds') or [],
            )
            self.rooms[code] = room
            return room

    def get_room(self, code: str):
        with self.lock:
            return self.rooms.get(code)

    def _cleanup_stale(self):
        cutoff = now_ms() - 3 * 60 * 60 * 1000  # 3時間未使用で自動解放
        stale = [c for c, r in self.rooms.items() if r.last_activity < cutoff]
        for c in stale:
            self.rooms[c].clear_timers()
            del self.rooms[c]


ROOM_MANAGER = RoomManager()

STATIC_MIME = {
    '.html': 'text/html; charset=utf-8',
    '.css': 'text/css; charset=utf-8',
    '.js': 'application/javascript; charset=utf-8',
    '.json': 'application/json; charset=utf-8',
    '.svg': 'image/svg+xml',
    '.png': 'image/png',
    '.ico': 'image/x-icon',
}


class QuizHTTPHandler(http.server.BaseHTTPRequestHandler):
    protocol_version = 'HTTP/1.1'

    def log_message(self, format, *args):
        pass

    def _send_json(self, status: int, data: dict):
        body = json.dumps(data, ensure_ascii=False).encode('utf-8')
        self.send_response(status)
        self.send_header('Content-Type', 'application/json; charset=utf-8')
        self.send_header('Content-Length', str(len(body)))
        self.send_header('Cache-Control', 'no-store')
        self.send_header('Connection', 'close')
        self.send_header('Access-Control-Allow-Origin', '*')
        self.end_headers()
        self.wfile.write(body)
        self.close_connection = True

    def _read_json(self) -> dict:
        length = int(self.headers.get('Content-Length', '0') or '0')
        if length <= 0 or length > 4 * 1024 * 1024:
            return {}
        raw = self.rfile.read(length)
        try:
            return json.loads(raw.decode('utf-8'))
        except Exception:
            return {}

    def do_OPTIONS(self):
        self.send_response(204)
        self.send_header('Access-Control-Allow-Origin', '*')
        self.send_header('Access-Control-Allow-Methods', 'GET, POST, OPTIONS')
        self.send_header('Access-Control-Allow-Headers', 'Content-Type')
        self.send_header('Content-Length', '0')
        self.end_headers()

    def do_GET(self):
        parsed = urllib.parse.urlparse(self.path)
        path = parsed.path

        if path == '/api/time':
            self._send_json(200, {'serverTimeMs': now_ms()})
            return

        if path == '/api/health':
            self._send_json(200, {'ok': True, 'serverTimeMs': now_ms()})
            return

        # SSE ストリーム: /api/rooms/{code}/events?token=...
        m = re.fullmatch(r'/api/rooms/([A-Za-z0-9]+)/events', path)
        if m:
            code = m.group(1)
            qs = urllib.parse.parse_qs(parsed.query)
            token = (qs.get('token') or [''])[0]
            room = ROOM_MANAGER.get_room(code)
            if not room or not token:
                self._send_json(404, {'ok': False, 'error': 'ルームが見つかりません'})
                return

            self.send_response(200)
            self.send_header('Content-Type', 'text/event-stream; charset=utf-8')
            self.send_header('Cache-Control', 'no-cache, no-transform')
            self.send_header('Connection', 'keep-alive')
            self.send_header('X-Accel-Buffering', 'no')
            self.send_header('Access-Control-Allow-Origin', '*')
            self.end_headers()

            q = room.attach_sse(token)
            try:
                while True:
                    try:
                        msg = q.get(timeout=12.0)
                        self.wfile.write(msg.encode('utf-8'))
                        self.wfile.flush()
                    except queue.Empty:
                        self.wfile.write(b': keepalive\n\n')
                        self.wfile.flush()
            except (BrokenPipeError, ConnectionResetError, ConnectionAbortedError, OSError):
                pass
            finally:
                room.detach_sse(token, q)
            return

        # 静的ファイル配信
        rel = 'index.html' if path in ('/', '') else path.lstrip('/')
        if '..' in rel or '/' in rel or '\\' in rel:
            self.send_error(404)
            return
        full_path = os.path.join(BASE_DIR, rel)
        if not os.path.isfile(full_path):
            self.send_error(404)
            return

        ext = os.path.splitext(full_path)[1].lower()
        mime = STATIC_MIME.get(ext, 'application/octet-stream')
        with open(full_path, 'rb') as f:
            content = f.read()
        self.send_response(200)
        self.send_header('Content-Type', mime)
        self.send_header('Content-Length', str(len(content)))
        self.send_header('Cache-Control', 'no-cache')
        self.send_header('Connection', 'close')
        self.end_headers()
        self.wfile.write(content)
        self.close_connection = True

    def do_POST(self):
        parsed = urllib.parse.urlparse(self.path)
        path = parsed.path
        body = self._read_json()

        if path == '/api/rooms':
            room = ROOM_MANAGER.create_room(body)
            token = room.host_id
            self._send_json(200, {
                'ok': True,
                'roomCode': room.code,
                'playerId': token,
                'roomState': room.build_room_state(token),
            })
            return

        m = re.fullmatch(r'/api/rooms/([A-Za-z0-9]+)/([a-z-]+)', path)
        if not m:
            self._send_json(404, {'ok': False, 'error': 'Unknown API endpoint'})
            return

        code, action = m.group(1), m.group(2)
        room = ROOM_MANAGER.get_room(code)
        if not room:
            self._send_json(404, {'ok': False, 'error': f'ルーム「{code}」が見つかりません'})
            return

        token = str(body.get('token') or '')

        if action == 'join':
            ok, reconnected, err = room.join_player(token, str(body.get('name') or 'ゲスト'))
            if not ok:
                self._send_json(409, {'ok': False, 'error': err})
                return
            resp = {
                'ok': True,
                'reconnected': reconnected,
                'roomCode': room.code,
                'playerId': token,
                'roomState': room.build_room_state(token),
            }
            if room.phase != 'LOBBY':
                resp['gameState'] = room.build_game_snapshot(token)
            self._send_json(200, resp)
            return

        if action == 'buzz':
            ok, res_code, err = room.submit_buzz(
                token,
                int(body.get('questionSeq') or 0),
                int(body.get('segmentSeq') or 0),
                body.get('reactionMs'),
            )
            self._send_json(200 if ok else 400, {'ok': ok, 'code': res_code, 'error': err})
            return

        if action == 'answer':
            ok, res_code = room.submit_answer_char(
                token,
                int(body.get('questionSeq') or 0),
                int(body.get('stepIndex') if body.get('stepIndex') is not None else -1),
                str(body.get('char') or ''),
            )
            self._send_json(200 if ok else 400, {'ok': ok, 'code': res_code})
            return

        # 以下はホスト専用操作
        if token != room.host_id:
            self._send_json(403, {'ok': False, 'error': 'ホストのみ実行できます'})
            return

        if action == 'config':
            room.update_config(
                rules=body.get('rules'),
                active_genre_ids=body.get('activeGenreIds'),
                genres=body.get('genres'),
                questions=body.get('questions'),
            )
            self._send_json(200, {'ok': True})
        elif action == 'cpu':
            ok = room.add_cpu()
            self._send_json(200, {'ok': ok})
        elif action == 'kick':
            ok = room.kick_player(str(body.get('targetId') or ''))
            self._send_json(200, {'ok': ok})
        elif action == 'start':
            ok, err = room.start_match()
            self._send_json(200 if ok else 400, {'ok': ok, 'error': err})
        elif action == 'lobby':
            room.return_to_lobby()
            self._send_json(200, {'ok': True})
        elif action == 'next':
            room.skip_reveal()
            self._send_json(200, {'ok': True})
        else:
            self._send_json(404, {'ok': False, 'error': 'Unknown action'})


class ReusableThreadingHTTPServer(socketserver.ThreadingMixIn, http.server.HTTPServer):
    daemon_threads = True
    allow_reuse_address = True

    def handle_error(self, request, client_address):
        # ブラウザのkeep-alive切断等による通常の切断ノイズを抑制
        import sys
        exc = sys.exc_info()[1]
        if isinstance(exc, (ConnectionResetError, ConnectionAbortedError, BrokenPipeError)):
            return
        super().handle_error(request, client_address)


def main():
    port = int(os.environ.get('PORT', '8080'))
    host = os.environ.get('HOST', '0.0.0.0')
    server = ReusableThreadingHTTPServer((host, port), QuizHTTPHandler)
    print(f"HUNTERxQUIZ Authoritative Server running on http://{host}:{port}", flush=True)
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        pass
    finally:
        server.server_close()


if __name__ == '__main__':
    main()
