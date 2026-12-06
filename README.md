# PLaMo 翻訳（ブラウザ内・非公式 fork）

選択したテキストやページ全体を、翻訳モデル [PLaMo 3 Translate](https://huggingface.co/pfnet/plamo-3-translate-0.8b-GGUF)（Preferred Networks）で翻訳する Chrome 拡張です。翻訳は自分の PC の中で行い、文章を外部に送りません。Built with PLaMo。

Preferred Networks とは関係のない非公式のツールです。[maguro02/plamo-translate-extension](https://github.com/maguro02/plamo-translate-extension)（MIT）の fork で、元の作者による配布物でもありません。

## 元のリポジトリとの違い

- 翻訳サーバーとネイティブメッセージングをなくし、ブラウザ内だけで翻訳します（標準は 2B）。
- 全サイトに常駐せず、ショートカットや右クリックメニューで使ったタブでだけ動きます。「訳」ボタンはありません。
- 翻訳履歴は標準では保存しません。
- 翻訳モデルのコミットを固定し、SHA-256 が一致したものだけを使います。
- 拡張の ID を元の拡張と分けています。

## 機能

- **選択範囲の翻訳**: 右クリックメニューかショートカット（`Alt+Shift+T`）で訳します。翻訳ウインドウはドラッグで動かせ、訳文は生成しながら表示します。設定でオンにしたときだけ、直近50件の履歴を残します。
- **ページ全体の翻訳**: 原文の下に訳文を出す対訳表示と、原文を訳文に置き換える表示を選べます。画面内とその少し先だけを訳し、続きはスクロールに合わせて訳します。訳文にも元のリンクを付け、リンクを正しく戻せない段落は、置き換え表示でも原文を残して下に訳文を出します。
- **翻訳エンジン**: Chrome の中（WebGPU）で 2B か 0.8B のモデルを動かします。
- 日本語⇔英語を自動で判定し、日本語に訳すときの文体（です・ます / だ・である）を選べます。

## 使い方

1. このリポジトリを clone します。
2. Chrome で `chrome://extensions` を開き、デベロッパー モードをオンにして、`chrome-extension` フォルダを読み込みます。

Chrome は clone したフォルダを直接読むので、フォルダを移動・削除しないでください。使い方は [`chrome-extension/README.md`](chrome-extension/README.md) にあります。

### 自動で更新する

拡張のフォルダをスクリプトなどで新しい版に置き換えて使う場合は、そのフォルダに `build.json` を置きます。

```json
{ "build": "<版を表す文字列。commit の SHA など>" }
```

拡張は起動したときの値を覚え、1 分ごとに読み直します。値が変わっていれば、自分を読み込み直します。最初の読み込み（上の手順 2）だけは手で行います。正規の Chrome は起動オプション `--load-extension` を受け付けず、Web Store に無い拡張をポリシーで入れるには MDM への登録が要るためです。

- 翻訳やモデルのダウンロードの途中では読み込み直さず、終わってからにします
- 読み込み直すと、訳したページの「元に戻す」は効かなくなります。ページを再読み込みしてください
- 置き換えは、別の名前のフォルダに用意してから名前の変更で入れ替えてください。書きかけのフォルダを読み込まずに済みます
- 前に読み込んでいた拡張を外さずに別のフォルダを読み込むと、ID が同じなので置き換わり、設定とダウンロードしたモデルは残ります。外してから読み込むと、どちらも消えます
- `build.json` が無いとき（clone したフォルダを直接読み込んだとき）は、読み込み直しはしません

## 構成

| パス | 内容 |
|---|---|
| `chrome-extension/` | Chrome 拡張（Manifest V3）。`vendor/wllama/` にブラウザ用の推論エンジン（llama.cpp の WebAssembly 版） |
| `scripts/` | 配布用 zip の作成、wllama の取り込み、拡張 ID の計算 |
| `tests/` | Playwright で拡張を読み込んで動かすテスト |

## 仕組み

- **ブラウザ内の翻訳**: 拡張の offscreen document で [wllama](https://github.com/ngxson/wllama) を動かし、WebGPU と WebAssembly のマルチスレッドを使います。モデル（公式 GGUF の Q4_K_M）は初回に Hugging Face から取得し、ブラウザ内（OPFS）に保存します。
- **プロンプト**: PLaMo の PFML3 形式で、ページのタイトル・サイト名・前後の段落を参考文脈として渡します。
- **閲覧中のページとの分離**: 翻訳ウインドウなどの UI は closed な Shadow DOM に描画し、ページのスクリプトから中身（翻訳履歴を含む）を読めないようにしています。ボタンはユーザーの操作（`isTrusted`）にだけ反応します。

## ソースからのビルド

必要なもの: Docker（wllama のビルド）、Python 3、`zip`、`curl`、Node.js（テスト）。

### wllama

PLaMo 3 のトークナイザに対応した llama.cpp を含む wllama をソースからビルドし、拡張に取り込みます。`chrome-extension/vendor/wllama/` にはビルド済みのものが入っていて、取り込んだ版は `VERSION` に記録しています。

```sh
git clone https://github.com/ngxson/wllama && cd wllama && git submodule update --init
npm ci && npm run build:wasm && npm run build
<このリポジトリ>/scripts/update-wllama.sh .
```

### 配布用 zip

```sh
scripts/package-extension.sh   # dist/plamo-translate-extension-<version>.zip（拡張だけ）
```

### 拡張の ID

`chrome-extension/manifest.json` の `key`（公開鍵）で拡張の ID を固定しています。ID は `scripts/extension-id.sh` で計算できます。秘密鍵は保存していません。

## テスト

```sh
npm install
npx playwright install chromium
npm run test:e2e        # ブラウザ内 0.8B で選択範囲とページを翻訳する（初回はモデルを取得）
npm run test:stream     # 最初の文字が出るまでと訳し終えるまでの時間
npm run test:links      # 訳文にリンクが残るか（モデルの出力は固定）
npm run test:lists      # リストや記事の短い文を訳すか（モデルの出力は固定）
npm run test:reload     # build.json が変わったら自分を読み込み直すか
npm run test:sha256     # モデルの照合に使う SHA-256 の単体テスト
```

2B で試すときは `node tests/e2e.mjs chrome-extension browser-2b`。Playwright 同梱以外の Chromium を使うときは `CHROME_BIN` にパスを指定します。

## ライセンス

- このリポジトリのコード: [MIT License](LICENSE)
- 翻訳モデル PLaMo 3 Translate: [PLaMo Community License](https://huggingface.co/pfnet/plamo-3-translate-2b-GGUF)。モデルはこのリポジトリにも配布物にも含まず、利用者の環境で Hugging Face の公式リポジトリからダウンロードします。業務で使う場合は、ライセンスの商用利用の条件を確認してください。
- wllama: MIT License（`chrome-extension/vendor/wllama/LICENSE`）
- llama.cpp: MIT License（`wllama.wasm` に含まれる）

PLaMo は Preferred Networks の商標です。
