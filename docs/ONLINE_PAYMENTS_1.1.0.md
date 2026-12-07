# 取り置き先払いの接続条件

2026年12月7日。**実決済は未接続。既定のgatewayは無効**です。店頭の決済契約を、オンラインAPI利用が確認できた契約として扱いません。

## 現在の確認範囲

- 採用方針は**Airペイを継続し、外部の決済ページへ画面遷移する方式**です。ユーザーの2026年12月7日の指定です。既存の画面も埋め込みではなく、外部URLを開く設計です。
- 「埋め込み不可」という案内の正式な商品名・原文は未特定です。その後、ユーザーからAirペイのサポート自動応答とFAQリンクが提示されました。オンライン先払いとアプリへの入金連携の可否は、下記の確認状況として扱います。
- 店舗から回答されたサービス名はPAYCAS・Airペイです。正式な契約商品名、オンライン先払いの利用権限、API／Webhook提供範囲は未確認です。
- PAYCAS・Airペイの公式サイトは、この実行環境からの通信が制限され本文を取得できませんでした。「利用不可」と断定した調査ではありません。
- KOMOJUのコードは試験済みの**未採用候補**として残します。今回Airペイから切り替える方針ではありません。契約・加盟審査・料金・振込条件は確認／実施していません。
- 候補adapterの試験は注入したtransportによるローカル試験です。実加盟店、3Dセキュア、PayPayアプリ復帰、実入金の試験ではありません。

### 提示された自動応答の扱い

- 自動応答は「オンライン決済機能で、メール・SNSを通じたカード・PayPay等の先払いが可能」と述べています。これはユーザーが提示した回答内容として確認した事実であり、現在の加盟店契約で利用できることを公式仕様で検証したものではありません。
- 自動応答の「Airレジ等への自動連携は確認できなかった」という回答は、玉屋の独自アプリ向けAPI／Webhookの有無を回答したものとは扱いません。
- 案内された[AirレジのQRコード決済による会計FAQ](https://faq.airregi.jp/hc/ja/articles/360043277533)と[AirペイQRのコード自動識別FAQ](https://faq.mp.airregi.jp/hc/ja/articles/360042024154)は、提示された題名だけではオンライン先払いの裏付けになりません。前者への直接取得は環境プロキシのCONNECT 403で本文を取得できず、記事内の「Airペイとは」にオンライン決済の説明があるかも未確認です。問い合わせ追跡用のURLパラメーターは保存しません。
- 自動応答を理由に利用可能／利用不可のいずれも断定せず、Airペイ方針と無効状態を維持します。

有人サポートで確認する内容：現在の加盟店契約でメール・SNS向け決済リンクのオンライン先払いを利用できるか、正式サービス名と公式案内、カード／PayPayの対象範囲と追加契約の要否、予約ID・金額に対応した決済の発行方法、独自アプリのサーバーで入金を確認できるAPI／Webhook等の有無と仕様資料。

## 実装した境界

1. 店舗が取り置きを承認してから先払いを開始します。
2. 金額とJPYは注文DBの商品snapshotから算出し、お客様の申告額を信用しません。
3. カード番号は当アプリ／APIへ入力せず、決済事業者のHosted Pageへ移動します。
4. 決済画面から戻ったこと、支払済みボタン、店頭用QRや支払い画面の画像を、入金確認に使いません。
5. raw bodyのHMAC署名に加え、加盟店の秘密APIキーによる正規Session取得を行います。Session完了だけでは足りず、Paymentがcapturedであること、金額・通貨・注文・店舗・試行・支払い方法の一致が必要です。
6. DB側でも保存したSession・注文・金額と照合し、イベントの再送を一度だけ反映します。署名検証と外部通信はDBトランザクションの外で行います。

## 設定と安全な停止

disabledPaymentGateway()を既定にします。`PAYMENT_PROVIDER=airpay` は希望する接続先の指定であり、Airペイ用アダプター・オンライン契約仕様が未確認の現時点では決済を有効にしません。他社の鍵が残っていても自動で別サービスへ切り替えません。未指定・`disabled`も無効です。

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

Airペイの確認では、注文ID・金額に対応する決済URLの発行、契約で利用可能なカード／PayPay、外部画面からの戻り先、入金結果の取得方法（署名付き通知またはサーバー照会）を特定します。単なる固定リンク、ブラウザー復帰、お客様の自己申告だけでは支払済みにしません。自動照合の手段が提供されない場合は、店舗が加盟店画面で入金を確認する運用への変更について別途合意が必要です。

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
