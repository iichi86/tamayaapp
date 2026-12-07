# Google Play掲載用下書き

1.1.0の候補用。公開・提出・アカウント作成は未実施。

- 初回Google Play Consoleアカウントは未作成とのユーザー回答。
- Android packageは既存iOSの識別子と同じjp.oneeight.tamaya.membersを採用。日本語運営名はオンエイト。既存Expo/Firebase/Appleのtechnical IDsは変更しない。
- productionはAAB、previewは端末確認用APK。ネイティブ通知を含むため、Androidアプリ用google-services.jsonをEASファイル型環境変数GOOGLE_SERVICES_JSONへ設定する。管理者用鍵はアプリへ入れない。
- google-services.jsonのFirebaseアプリ設定と、EAS側のFCM v1配信資格情報は別物。両方の店舗・プロジェクト一致を確認し、Android実機への通知到達を試験する。
- 公開前に所有者の本人確認、現行の登録費・テスト条件、署名、FCM v1、Data safety、コンテンツ評価、プライバシーURL等を実画面で確認する。管理画面・規約の現在値は未確認。
- 取り置きは名前・電話番号を入力し、店舗の承認で確定。支払いは商品受取時に店頭で行う。オンライン決済の契約・APIキーは今回の公開条件に含めない。
- 予約ごとのチャットを申込本人と店舗スタッフだけに提供する。メッセージの送信だけで承認・数量・受取日時を変更しない。006のチャットDBが未準備の場合はチャットを開始しない。
- draft/の取り置き・チャット・通知の説明は、対応サーバー・DBと実機受入の確認後に掲載する。下書きファイルがあることを公開済みとしない。
- Data safetyでは、名前・電話番号に加えてメッセージ内容の収集目的・利用範囲・削除方針を実装とプライバシーポリシーに合わせて申告する。電話番号の入力を本人確認済みとして扱わない。
- Androidの実画面から掲載画像を用意する。以前のApp Store用iPhone枠画像をAndroidの実画面と称して流用しない。
