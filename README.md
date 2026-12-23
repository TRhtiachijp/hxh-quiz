# HUNTER×QUIZ — オンライン早押しクイズ（2〜4人 / iPhone PWA対応）

iPhoneのSafari（および「ホーム画面に追加」によるフルスクリーンアプリ）で、友達と2〜4人でオンライン対戦できるオリジナルデザインの早押しクイズゲームです。

## 主な機能・ルール
- **サーバー経由の公平なオンライン対戦（2〜4人）**:
  - 入室・開始前に各端末とサーバーの時計ズレを自動計測・補正します。
  - サーバーが少し先の表示時刻を全員に送り、全端末で同時に問題を表示します。
  - 早押し時間は各端末で計測して送信し、サーバーが450msの受付時間で全員分を待ったうえで、**到着順ではなく計測時間の短い順**で順位を決定します（120ms未満など不自然に速すぎる記録は自動無効化）。
  - 正誤と得点の最終判定はすべてサーバー側で行い、途中で通信が切れても自動再接続して続きから参加できます。
- **1文字ごと5秒リセットの入力方式**:
  - 早押し後、正解の文字を含む4つのかな・カナボタンから1文字ずつ選びます。
  - 1文字正解するたびに残り時間が5秒（設定変更可）へリセットされ、専用ゲージとバッジでリセットが視覚的にわかります。
  - 誤答または時間切れで不正解、最後の文字まで正解で得点加算。
- **カスタマイズ＆問題追加**:
  - 30問制・最高得点者が優勝（問題数・配点・1文字あたりの秒数・速度・サドンデス等を自由設定）。
  - 8ジャンル・105問収録に加え、新ジャンル追加・問題追加・CSV/JSON一括入出力が可能。
- **明るく楽しいクイズ番組風UI**:
  - 立体的な赤い早押しボタン、出題前カウントダウン、正解時の紙吹雪、不正解時の画面揺れ、得点・順位入れ替わりアニメ、表彰台形式の結果発表、効果音ON/OFF切替を搭載（原作の画像・ロゴ・音源は不使用のオリジナルデザイン）。

---

## 1. Windows PCでのローカル起動（テスト用）

PowerShell で以下を実行します（Python 3 標準ライブラリのみで動作し、追加インストール不要です）：

```powershell
cd "C:\Users\trhit\.gemini\antigravity\scratch\hxh-quiz"
python server.py
```

ブラウザで `http://localhost:8080` を開きます。2つ〜4つのタブ（またはシークレットウィンドウ）を開くと、複数人対戦をその場で試せます。

---

## 2. 初心者向け：友達とiPhoneでオンライン対戦するための無料公開手順（GitHub + Render）

> **なぜ Render を使うのか？**  
> 本アプリは「サーバー側で450ms待って計測時間順に早押し順位を決め、正誤・得点を最終判定する」本格的なサーバー権威型です。Firebase で同じサーバー判定を行うには Cloud Functions（クレジットカード登録必須の Blaze 従量プラン + Node.js）が必要になりますが、**Render の無料プラン**ならクレジットカード不要で Python サーバー（`server.py`）をそのまま無料公開できます。

### 手順A：GitHub にコードをアップロードする
1. [GitHub](https://github.com/) にログインし、右上の **「+」→「New repository」** をクリック
2. Repository name に `hxh-quiz` と入力し、**「Create repository」** をクリック
3. PowerShell で以下のコマンドを実行（`<ユーザー名>` を自分の GitHub ID に変更）：

```powershell
cd "C:\Users\trhit\.gemini\antigravity\scratch\hxh-quiz"
git init
git add .
git commit -m "HxH online quiz authoritative server"
git branch -M main
git remote add origin https://github.com/<ユーザー名>/hxh-quiz.git
git push -u origin main
```

### 手順B：Render で無料サーバーを立ち上げる（クレカ不要・約3分）
1. [Render](https://render.com/) にアクセスし、**「Get Started for Free」→「GitHub でサインアップ」**
2. ダッシュボード右上の **「+ New」→「Web Service」** をクリック
3. 先ほど作成した `hxh-quiz` リポジトリを選択し、以下を設定（`render.yaml` があるため自動入力されます）：
   - **Runtime**: `Python 3`
   - **Build Command**: （空欄でOK）
   - **Start Command**: `python server.py`
   - **Instance Type**: `Free`
4. 一番下の **「Create Web Service」** をクリックし、1〜2分待つと `https://hxh-quiz-xxxx.onrender.com` のようなURLが発行されます。

### 手順C：iPhoneで友達と遊ぶ
1. 発行されたURLをiPhoneの **Safari** で開きます（※無料プランは15分無アクセスでスリープするため、初回アクセス時だけ起動に30秒ほどかかることがあります）。
2. Safari下部の共有ボタン（□↑）→ **「ホーム画面に追加」** を押すとアプリとして全画面起動できます。
3. ホストが **「ルームを作成して友達を誘う」** → **「招待する」** でLINE等にリンクを送り、2〜4人で対戦スタート！
