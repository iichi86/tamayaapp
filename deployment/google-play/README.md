# Google Play掲載用下書き（1.8.0）

`draft/ja-JP/` は現在の1.8.0の機能に合わせた日本語の掲載文案。Play Consoleへの入力、アカウント登録、Androidビルド、審査提出、公開の完了を示すものではない。

- アプリ名：むさしの玉屋
- Android package：`jp.oneeight.tamaya.members`
- 会員サービス運営者：オンエイト
- Firebase：`tamayaapp`
- 既存のExpo・Firebase・iOSの識別子を引き継ぐ。Google Playの開発者アカウント種別や法的な登録主体は、所有者が実際の事業形態に合わせて選ぶ。

[公開手順](../../docs/GOOGLE_PLAY_RELEASE.md)と[データセーフティの下書き](../../docs/GOOGLE_PLAY_DATA_SAFETY.md)を使用する。登録費、本人確認、対象API、必要なテスト人数・期間、提出画面の現在値は、所有者のPlay ConsoleとGoogle公式案内で確認する。

productionはAAB、previewは実機確認用APK。Androidアプリ用の `google-services.json` を、EASのファイル型環境変数 `GOOGLE_SERVICES_JSON` として設定する。FCM v1のサーバー配信資格情報はこれと別の設定であり、管理者用サービスアカウントJSONをアプリの設定ファイルとして入れない。

1.8.0の会員登録特典にはDB更新11までの準備が必要。iOSとAndroidは同じ配布済みチケットを参照するため、Androidだけの追加配布やDB更新は行わない。既存DB・サーバーの対応とAndroid実機の動作・通知到達を確認してから、掲載文に記載した機能を公開する。

画像の準備状況：

- `assets/app-icon.png` は既存アプリアイコンの元データ。Play用画像の書き出しと現在の仕様への適合確認は別に行う。
- Android実機またはAndroidエミュレーターから、実際の1.8.0画面を撮影する。
- 既存のブラウザー検証画像やiPhone枠付き画像を、Androidの実画面として提出しない。
- 会員番号・QR・電話番号・チャット等は、掲載専用の架空データを使用する。実在会員の個人情報を使わない。

取り置きの支払いは受取時に店頭で行う。アプリ内オンライン決済は提供しない。予約ごとのチャットは申込本人と店舗スタッフに限定される。現在のGoogle Playのユーザー生成コンテンツに関する要件を、チャットの用途・利用範囲と照合する。Googleの承認が済んでいるとは扱わない。
