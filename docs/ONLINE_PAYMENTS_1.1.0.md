# 取り置き先払いの接続条件

2026年12月7日。**実決済は未接続。既定のgatewayは無効**です。店頭の決済契約を、オンラインAPI利用が確認できた契約として扱いません。

## 現在の確認範囲

- 採用方針は**Airペイを継続し、外部の決済ページへ画面遷移する方式**です。ユーザーの2026年12月7日の指定です。既存の画面も埋め込みではなく、外部URLを開く設計です。
- 対象は**Airペイ オンライン決済の都度決済**です。ユーザーから正式FAQのURLと本文が提示され、管理画面で決済リンクを作成・共有する利用方法を確認しました。API／Webhook等による自動連携は未確認です。
- ユーザーは**自動連携の確認が取れるまで先払いを待つ**ことを選択しました。手動のリンク登録・支払確認モードは採用／実装しません。Airペイ以外への自動切替も行いません。
- 店舗から回答された既存サービスはPAYCAS・Airペイです。オンライン管理画面の実利用、利用できる決済手段と審査状態、実取引はまだ確認していません。
- PAYCAS・Airペイの公式サイトは、この実行環境からの通信が制限され本文を取得できませんでした。「利用不可」と断定した調査ではありません。
- KOMOJUのコードは試験済みの**未採用候補**として残します。今回Airペイから切り替える方針ではありません。契約・加盟審査・料金・振込条件は確認／実施していません。
- 候補adapterの試験は注入したtransportによるローカル試験です。実加盟店、3Dセキュア、PayPayアプリ復帰、実入金の試験ではありません。

### FAQ本文で確認できたことと未確認事項

出典：[Airペイ オンライン決済とは](https://faq.airpayment.jp/hc/ja/articles/39962068948249)。2026年12月7日にユーザーが提示した本文を確認したもので、この環境から公式本文を取得したものではありません。直接取得は環境プロキシのCONNECT 403で不可でした。

| 提示本文で確認できたこと | 確認の範囲・残る事項 |
| --- | --- |
| 定期決済と都度決済があり、都度はオンライン販売等に使用 | 玉屋の単発の取り置きには都度決済を検討。定期決済は今回対象外 |
| 管理画面でリンクを作り、QR／URLを共有する | 予約ごとの金額・識別情報・期限の設定、自動発行API、リンク再利用・停止仕様は本文にない |
| 既存Airペイ利用者は新たな申込・審査不要との一般案内 | 店舗での利用開始と各決済手段の審査結果は実確認が必要。新しい契約操作を行った事実はない |
| オンライン専用の取引履歴を管理画面で確認できる | 玉屋アプリ向けのAPI／Webhook・入金照合の仕様は本文にない。APIが存在しないとは判断しない |
| 店頭Airペイ等とは振込サイクルが異なる | 振込予定やまとめた入金額を、個別予約の支払い成功の根拠にしない |

この本文には、対応するカードブランドやPayPay対応の一覧がありません。先のチャットボットによるPayPay対応の案内を、正式な対応確認として採用しません。また、Airレジとの連携と、独自の玉屋アプリへの入金通知は別に確認します。

関連する一次資料の所在は提示済みです。[決済リンクの作り方](https://faq.airpayment.jp/hc/ja/articles/39962356965145)、[お客様のお支払い方法](https://faq.airpayment.jp/hc/ja/articles/43137077247769)、[取引履歴の確認](https://faq.airpayment.jp/hc/ja/articles/43110638917017)。これらの本文は未取得・未確認です。

有人サポートへの残る確認：Airペイ オンライン決済の都度決済について、独自アプリの予約ID・金額に対応した決済リンクをサーバーから自動作成できるか、支払い完了・取消・返金を認証済みAPI／Webhook等で自動照合できるか、その仕様資料と対象契約・対応決済手段。自動連携の方法が確認できた後に、正式仕様に基づくAirペイ用アダプターを実装・試験します。

## 実装した境界

1. 店舗が取り置きを承認してから先払いを開始します。
2. 金額とJPYは注文DBの商品snapshotから算出し、お客様の申告額を信用しません。
3. カード番号は当アプリ／APIへ入力せず、決済事業者のHosted Pageへ移動します。
4. 決済画面から戻ったこと、支払済みボタン、店頭用QRや支払い画面の画像を、入金確認に使いません。
5. 未採用のKOMOJU候補では、raw bodyのHMAC署名に加え、加盟店の秘密APIキーによる正規Session取得を行います。Session完了だけでは足りず、Paymentがcapturedであること、金額・通貨・注文・店舗・試行・支払い方法の一致が必要です。Airペイの確認方法は正式仕様の確認後に実装します。
6. DB側でも保存したSession・注文・金額と照合し、イベントの再送を一度だけ反映します。署名検証と外部通信はDBトランザクションの外で行います。

## 設定と安全な停止

disabledPaymentGateway()を既定にします。`PAYMENT_PROVIDER=airpay` は希望する接続先の指定であり、Airペイ用アダプター・自動連携仕様が未確認の現時点では決済を有効にしません。他社の鍵が残っていても自動で別サービスへ切り替えません。未指定・`disabled`も無効です。

試験用候補createKomojuPaymentGateway()は、`PAYMENT_PROVIDER=komoju`の明示選択に加え、オンライン加盟と手段承認を確認したフラグ、秘密キー、Webhook秘密値、APIのHTTPS戻り先、承認済み支払い方法がそろわなければ無効です。今回のAirペイ方針では選択しません。

readyは明示された接続設定ゲートの結果であり、加盟審査や実入金試験の合格を自動証明するものではありません。実公開前の加盟店確認・キーのモード確認・実機／実決済検証を省略しません。

実接続が決まった後に使用するサーバー設定は `server/.env.production.example` に集約しています。既定は `RESERVATIONS_ENABLED=0` と `PUSH_ENABLED=0` です。秘密値はRender等のサーバー設定へ保存し、Expoの公開変数・GitHubのソース・チャットには入れません。

| 接続対象 | 使用する設定／確認先 |
| --- | --- |
| 今回の希望決済先 | `PAYMENT_PROVIDER=airpay`。外部画面遷移を採用し、Airペイ接続仕様の確認まで受付を有効化しない |
| 取り置きDB | `server/supabase/004_commerce.sql`。追加前に既存DBのバックアップを用意。今回は本番未適用 |
| 候補KOMOJU | `KOMOJU_SECRET_KEY`、`KOMOJU_WEBHOOK_SECRET`、`KOMOJU_APPROVED_METHODS=card,paypay`のうち実際に承認された方法のみ |
| 本番加盟確認 | 加盟店画面で本番キー・契約・売上先・返品条件等を確認してから `KOMOJU_LIVE_APPROVED=1`。設定だけでは入金検証の代わりにならない |
| 候補用決済通知URL | `https://tamayaapp.onrender.com/v1/stores/tamaya/commerce/payments/webhook`。現在の実装はKOMOJU候補の署名形式であり、Airペイ対応済みとは扱わない。選定サービスの仕様に合わせて接続・試験する |
| 画面の受付状況 | `GET /v1/stores/tamaya/commerce/capabilities`。申込はDB・加盟店接続・受付有効化が揃った場合のみ |
| プッシュ送信 | `PUSH_ENABLED=1` とサーバー専用 `EXPO_PUSH_ACCESS_TOKEN`。Expoプロジェクト側でアクセストークン保護を設定 |
| iPhone通知 | APNsの配信資格情報に加え、Push Notifications権限を含む署名プロファイルでネイティブ再ビルド。既存の署名情報が対応済みかは未確認 |
| Android通知 | 一致するAndroidアプリ用 `google-services.json` と、EAS側のFCM v1配信資格情報は別々に必要。管理者JSONをアプリへ渡さない |

アプリの起動や会員情報取得は、この接続確認・決済照会・通知送信の完了を待ちません。サーバーは004未適用でも従来機能を継続し、新しい取り置き・通知処理だけを停止します。

Airペイの確認では、注文ID・金額に対応する決済URLの発行、契約で利用可能なカード／PayPay、外部画面からの戻り先、入金結果の取得方法（署名付き通知またはサーバー照会）を特定します。単なる固定リンク、ブラウザー復帰、お客様の自己申告だけでは支払済みにしません。自動照合の手段が確認できない間は、ユーザーの選択どおり先払いを保留します。手動の支払確認に切り替えません。現行コードでは予約受付も決済gatewayの準備完了が条件のため、先払いを待つ間に取り置き受付を開始したとは扱いません。

- 公式WooCommerce実装のテスト判定に基づき、sk_test_で始まる鍵はliveApprovedが誤って有効でも本番候補gatewayで拒否します。テストのcaptured通知を実入金へ取り込む経路は開きません。
- canonical Session／Paymentの公式モデルにlive／is_test等の本番判別項目は確認できませんでした。Session.modeはpayment／customer等の処理種類であり、本番／テストの区別ではありません。旧形式鍵の本番性まで自動証明するものではなく、加盟店画面等での確認を接続条件に残します。
- KOMOJU公式原本でproviderのidempotency headerを確認できなかったため、未確認のヘッダーを発明して送信しません。
- Session作成POSTは自動再試行しません。不明結果はPAYMENT_RESULT_UNKNOWNとして、DBの永続checkout試行を確認待ちにします。
- 同じ予約では、別の支払い方法を含めて並行した有効Sessionを作らない必要があります。既存試行の確認・終了なしで新しい請求経路へ切り替えません。
- 遅れて入金された注文や期限切れ後の入金は、取り置き確定として表示せず、DB側のrefund_required等で店舗の対応を明示します。
- 候補adapterには自動返金API呼出しを実装していません。全額返金の通知と一部返金を区別し、一部返金は確認が必要な状態として止めます。
- これらを「オンライン決済・返金まで本番で全自動完成」と説明しません。

## 確認できた公式原本

- [KOMOJU Node SDK](https://github.com/komoju/komoju-node-sdk/tree/9cfb08fdf4167fc4d09e601ec894e83d247f77aa)：Hosted Session、正規Session取得、Webhookのraw body HMAC。API基点はhttps://komoju.com/api/v1。
- [KOMOJU Ruby SDK](https://github.com/komoju/komoju-ruby-sdk)：Sessionのpayment_types、metadata、expires_in_seconds、payment_data、credit_card／paypay、Paymentのcaptured／authorized等のモデル。
- [公式WooCommerce署名検証](https://github.com/komoju/komoju-woocommerce/blob/5f0df6c659cfd6779a71d52c6989ad2e0845fb0e/includes/class-wc-gateway-komoju-ipn-handler.php)：X-Komoju-Signatureはraw bodyに対するSHA-256 HMACのhex表記。
- [公式WooCommerceテスト鍵判定](https://github.com/komoju/komoju-woocommerce/blob/5f0df6c659cfd6779a71d52c6989ad2e0845fb0e/class-wc-gateway-komoju.php#L309-L316)：sk_test_をテスト鍵として扱います。

既存契約の確認先：[PAYCAS](https://www.paycas.jp/)、[Airペイ](https://airregi.jp/payment/)。今回は本文未取得のため、確認済みAPI仕様の根拠には使っていません。
