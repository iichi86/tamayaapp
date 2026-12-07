# Google Play掲載用下書き

1.1.0の候補用。公開・提出・アカウント作成は未実施。

- 初回Google Play Consoleアカウントは未作成とのユーザー回答。
- Android packageは既存iOSの識別子と同じjp.oneeight.tamaya.membersを採用。日本語運営名はオンエイト。既存Expo/Firebase/Appleのtechnical IDsは変更しない。
- productionはAAB、previewは端末確認用APK。ネイティブ通知を含むため、Androidアプリ用google-services.jsonをEASファイル型環境変数GOOGLE_SERVICES_JSONへ設定する。管理者用鍵はアプリへ入れない。
- google-services.jsonのFirebaseアプリ設定と、EAS側のFCM v1配信資格情報は別物。両方の店舗・プロジェクト一致を確認し、Android実機への通知到達を試験する。
- 公開前に所有者の本人確認、現行の登録費・テスト条件、署名、FCM v1、Data safety、コンテンツ評価、プライバシーURL等を実画面で確認する。管理画面・規約の現在値は未確認。
- draft/の取り置き・決済・通知の説明は、実接続と実機受入後に掲載する。下書きファイルがあることを公開済みとしない。
- PAYCAS/Airペイの契約商品・オンラインAPI範囲は未確認。KOMOJU候補adapterのローカル成功を実加盟・入金確認と扱わない。
- Androidの実画面から掲載画像を用意する。以前のApp Store用iPhone枠画像をAndroidの実画面と称して流用しない。
