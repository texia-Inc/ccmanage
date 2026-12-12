# CC Projects

Claude Code のプロジェクトをまとめて管理・再開する Windows 用アプリ。
PC を再起動しても、アプリを開くだけで前回開いていたプロジェクトが `claude --continue` で再開されます。

## セットアップ

```powershell
npm install
powershell -ExecutionPolicy Bypass -File .\create-shortcut.ps1   # デスクトップにショートカット作成
```

`npm start` でも起動できます。Node.js と Claude Code (`claude` コマンド) が必要です。

## 機能

- プロジェクト（フォルダ）の登録。`~/.claude/projects` の履歴からの検出にも対応
- プロジェクトごとの内蔵ターミナルで claude を起動（続きから / 新規 / 過去の会話から選ぶ）
- 起動時に前回のセッションを自動再開、Windows 起動時の自動起動（任意）
- Ctrl+Tab で切替、Shift+Enter で改行、Ctrl+V / 右クリックで貼り付け、ファイルのドロップでパス入力
- プロジェクトごとに claude への追加オプションを設定可能

## 構成

- `main.js` — Electron メインプロセス（保存データ、pty、IPC）
- `preload.js` — レンダラーに公開する API
- `renderer/` — 画面（xterm.js）
