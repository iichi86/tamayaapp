# 玉屋のWebアプリ版

公開先は https://tamayaapp.onrender.com/app/ 。既存のRenderサービスから、iPhone版と同じReact Native画面をWeb用に書き出して配信する。Google Play、別の開発者アカウント、別のホスティング契約は不要。既存サービスの料金プランを変更したり、新しいサービスを作成したりしない。

## 共通になる機能

同じFirebase・API・データベースを使う。同じメールアドレスでログインすると、会員番号・会員QR・スタンプ・登録100円引きチケット・誕生日特典・生菓子特典・取り置き・チャットを引き継ぐ。Web版のための会員登録や特典の再発行は行わない。

ホーム、会員証、メニューリスト、特典、お店の5項目、分類ごとの商品表示、カレンダー、お知らせ、各欄の最初へ戻るボタン、店舗管理の画面も同じソースを使う。Webの店舗画面では、HTTPSとカメラ許可があれば端末内で会員QRを読み取れる。カメラを使用できない場合は、既存の会員番号・ニックネーム検索を利用する。音声を取得せず、映像や写真を保存・送信しない。

通知の種類、受信設定、取り置きの再通知・自動キャンセル、本人だけの端末テスト、スタッフ権限も共通。Webではブラウザ用の購読を登録し、既存の通知キューからWeb Pushで配信する。iPhoneアプリのExpo通知・既存の資格情報は維持する。通知に氏名・電話番号・備考・チャット本文を載せない。

## ブラウザによる違い

Web版は通知とカメラの許可をブラウザごとに設定する。Androidでは対応するChrome等で開き、メニューの「ホーム画面に追加」または「アプリをインストール」を選べる。アプリ内の設定からも追加方法を確認できる。

iPhoneのWeb通知は、対応するiOS（16.4以降）でSafariの共有メニューから「ホーム画面に追加」し、追加されたアイコンから開いて設定する。通常のSafariタブではWeb通知を利用できない。古いOSや未対応のブラウザでは画面内で予約やチャットを確認する。OS・ブラウザにより、通知の表示やバックグラウンド動作はネイティブ版と異なる。実際の到着は対象端末で確認する。

会員QR、特典、予約、チャット、認証・API応答をオフライン用に保存しない。通信できない場合は一般的なオフライン案内を表示し、古いQRや会員情報を代わりに表示しない。ブラウザ自身のログイン保持と、既存の公開店舗情報キャッシュはそれぞれの目的の範囲で継続する。

## 本番への反映

1. 既存DBの新しいバックアップを取得し、読み取り確認を完了する。
2. [所有者用SQL](../deployment/tamaya-web-database.sql)をSupabase SQL Editorの新しい画面で実行する。更新1〜9、1〜10、1〜11まで適用済みのDBに対応し、必要な10・11・12を1つのトランザクションで準備する。既に使用済みのチケット、分類、スタンプ、予約、ネイティブ通知の登録を保持する。結果の `applied_updates` が1〜12、`signup_rewards_ready` と `web_push_schema_ready` がtrue、`privacy_version` が2026-12-25-1であることを確認する。
3. 検証済みコミットの `scripts/prepare-web-push-settings.mjs` を所有者PCで実行する。元のプロジェクトを `--project` で指定し、`--open` で設定ファイルを開ける。VAPID設定はユーザーのローカルプロフィール内の `Tamaya/WebPush/tamaya-web-notifications.env` に一度だけ保存し、再実行時は同じ設定を再利用する。秘密設定をソースフォルダー・GitHub・チャットへ送らない。
4. Renderの既存の `tamayaapp` サービスのEnvironmentへ、ファイルにある4項目を登録する。`WEB_PUSH_ENABLED=1`、VAPIDの公開鍵・秘密鍵、`WEB_PUSH_VAPID_SUBJECT`。保存してデプロイする。既存の `PUSH_ENABLED`、Expo通知の秘密値、Firebase管理者ファイル、DB設定は維持する。
5. 同じ補助スクリプトを `--project 元のフォルダー --verify` で実行する。Web公開物、限定したService Workerの範囲、DB・通知機能、登録した公開鍵の一致を読み取りで確認する。通知そのものは送信しない。
6. 対象スマートフォンで公開URLを開き、既存会員でログインする。会員QR・チケット・予約・チャットを確認し、必要ならホーム画面へ追加する。通知をオンにした本人の端末から、取り置き・タイムセール・お知らせの端末宛てテストを確認する。店舗とお客様のチャット確認には異なる会員アカウントを使う。

Google Playへの提出や、App Storeの新しいビルドの作成は、このWeb版の公開には不要。元のiPhone版とWeb版は共用のAPIで動作する。

## 実装と検証

Dockerの専用ビルド段階で `npm run build:web:production` を実行する。読み込むのは `deployment/eas-production.env` の指定された公開クライアント設定のみ。サーバーのDB接続、管理者ファイル、Expoアクセストークン、VAPID秘密鍵、任意の `EXPO_PUBLIC_*` はWebビルドの子プロセスへ渡さない。ネイティブビルドは従来の設定読み込みを維持する。

`/app/` の静的ファイルはビルドの許可リストだけを配信し、Service Workerの範囲を `/app/` に限定する。Web HTMLには専用CSP、API・規約ページには従来の制限を適用する。HTML・Worker・Manifestはキャッシュさせず、ハッシュ付きの静的ファイルのみ長期キャッシュを許可する。

プライバシーポリシー2026-12-25-1には、ブラウザ購読情報、端末内の通知識別子と受信設定、Google・Apple・Mozilla・Microsoft等のブラウザ配信サービスを追記した。会員の入力項目や、既存の退会・保存期限は増やしていない。通知の識別子は会員切替時に解除・更新し、古い会員宛ての遅延した通知を表示しない。

主な検証コマンド：

```sh
npm run typecheck
npm test
node --test tests/*.test.mjs
npm --prefix server run typecheck
npm run test:server:postgres
node scripts/test-web-camera-ui.mjs
node scripts/test-web-push-ui.mjs
npm run test:production:browser
npm run build:web:production
npx playwright test --config web-app.playwright.config.ts
```

最後のテストは本番向けに書き出したWebアプリを実際のCSP下で開き、通信をローカルFirebaseエミュレーターと使い捨てPostgreSQLにだけ接続して、共通会員・QR・登録チケット・ログイン維持を確認する。本番への登録や通知送信は行わない。
