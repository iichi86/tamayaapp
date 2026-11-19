# 玉屋アプリ 1.0.1 の公開手順・引き継ぎ

利用者から公開までの依頼を受けた更新。固定会員QR・起動時通信改善・桜色デザインをまとめて配信する。GitHubへのコード反映、Render配置、EASビルド、Appleアップロード、審査、一般公開を別の状態として記録する。

## 今回の対象

- `app.json`の表示バージョン：`1.0.1`。内部ビルド番号はEASの既存`autoIncrement`を利用。
- Bundle ID：`jp.oneeight.tamaya.members`。EAS所有者・プロジェクト・App Store Connectの登録先は変更しない。
- 特典条件・顧客データ・DBスキーマ・料金プランは変更しない。
- 旧アプリの期限付きv1 QRと新アプリの固定v2 QRをサーバーが両方受け付ける。**サーバーを先に更新する。**

## 接続の確認結果

Git経由での読み書きは利用でき、専用ブランチをGitHubへ保存済み。GitHub API・Render・Expo・公開APIへの接続は実行環境のHTTP許可設定で拒否された。コマンド環境のネットワーク許可は取得できたが、上位の宛先制限は解除されなかった。実行環境の該当設定欄を利用者が見つけられなかったため、既に使っていたWindows PCのログインを使う手順へ切り替えた。

クラウド側のExpo・Renderトークンは未設定。値をチャットで受け取らない。Appleの証明書・App Store ConnectキーはEAS保存済みのものを先に利用する。

## 1. GitHub本番ブランチ

検証済み差分を`main`へ通常のfast-forward pushで反映する。非fast-forward・保護ルールで拒否された場合は強制上書きしない。原本のローカル`/workspace/tamayaapp`は保持する。

## 2. 既存のRenderサービスを更新

Windows PCでRenderにログインし、公開URLが **`tamayaapp.onrender.com`** の既存サービスを開く。

`Manual Deploy` → `Deploy latest commit` を実行し、完了を待つ。

新規サービスやBlueprintの再作成は行わず、現在の`QR_SIGNING_SECRET`、DB接続情報、Firebaseの秘密ファイルを維持する。署名キーが変わると全会員の固定QRが変わる。

## 3. PCの既存設定でビルド・Appleアップロードを予約

新規の **`scripts/publish-ios-update.mjs`** を使う。案内した固定コミットのスクリプトをダウンロードし、既存の玉屋フォルダーをカレントディレクトリーにして`--ref`に同じ40桁のコミットを渡す。具体的なコマンドは担当者の最終案内を使用する。

処理は次の順序。

1. Node.js 24.3.0以上、元のアプリ・本番設定を確認。元のソースと`.env`は上書きしない。
2. 指定コミットのソースを一時フォルダーへ取得。店舗・EASプロジェクト・バージョンを照合。
3. 公開APIのヘルス、正式文面、v2対応のルート検証を確認。未更新ならビルド前に停止。
4. 日本のApp Storeで現在の公開バージョンを確認。未公開・同じか新しい版が公開済みの場合は自動で推測せず停止。
5. 一時フォルダー内で依存関係を導入し、配布前チェック。PCの既存Expoログインを確認し、必要な場合は公式ブラウザーログインを開く。
6. EASプロジェクトID・所有者を照合し、既存の署名情報を固定してiOSビルドとAppleアップロードを予約。

EASは`--freeze-credentials --non-interactive --no-wait --json`を使用。署名の再作成・有料プランの契約を自動で行わない。元フォルダーの無視対象`.env.tamaya-update-1.0.1.json`に要求履歴を保存し、再実行しても新しいビルドを作らない。結果不明時も履歴を残すため、手動削除して再送せずEAS履歴を確認する。

**ここでの成功はビルド・アップロードの予約であり、App Review提出・一般公開の完了ではない。** クラウドの完了状態は別途確認する。

## 4. TestFlight・掲載情報・審査・公開

- 署名付きビルドとApple処理完了を確認し、TestFlightで新バージョンを起動する。
- 桜色の4画面、会員ログインの引き継ぎ、固定QRの表示とスタッフ端末での実読取、スタンプ・特典処理、実回線での起動と通信復帰を確認する。
- 更新用掲載設定は`deployment/store.update-1.0.1.json`、EAS提出プロファイルは`update`。`metadata:lint --profile update --json`はローカルで成功済み。
- この設定の`releaseNotes`同期は`eas metadata:push --profile update`またはApp Store Connectで別途行う。EAS自動アップロードだけでは掲載情報は同期されない。
- 既存の価格・公開地域・プライバシー回答・審査用アカウントを確認して継承し、必要なビルドを選択してApp Reviewへ提出する。
- Appleの承認と実際の公開状態を確認した時点で、一般公開完了と報告する。審査中を公開済みと扱わない。

## 旧コマンドとの区別

`prepare-ios-build.mjs`・`repair-ios-permissions.mjs`は初回1.0.0向けの固定ファイルを取得するため、今回の更新には使わない。`prepare-store-metadata.mjs`・`prepare-review-account.mjs`も初回1.0.0向け。審査用会員・パスワード・権限を再作成しない。

旧版用の`deployment/store.config.json`は履歴と検証のため1.0.0のまま残している。今回の更新用JSONと混同しない。

## 検証・残る確認

- 準備スクリプトのNodeテスト：149件成功（新しい更新用14件を含む）。
- TypeScript型チェック、サーバーのビルド、既存本番設定を利用した配布前チェック：成功。
- 固定QR・API・実PostgreSQLの242件、画面操作9シナリオ、桜色UIの小画面・拡大表示、iOS向け書き出しは前段で確認済み。各実施範囲は`IMPROVEMENTS_2026-11-18.md`と`DESIGN_SAKURA_2026-11-18.md`を参照。
- 更新用コマンドの分岐はLinux上の模擬I/Oで検証。Windowsでの展開・実際のEAS要求はまだ実行していない。
- Renderの配置、公開ホストの起動時間、署名付き1.0.1、TestFlight、App Review・一般公開は接続先・PCでの実行結果を受けて確認する。

v2配布後に戻す必要がある場合も、サーバーのv1/v2両方の読取対応は保持する。今回DB移行はない。
