# Nagi AppView を外部から使うときの方針

Nagi AppView（`did:web:nagi-api.suibari.com`）は、Nagi クライアントのために作っています。Nagi 以外のクライアントやツールから呼ぶこともできますが、外部向けの公開APIとしての保証はしていません。この文書では、その前提と、使う場合のお願いをまとめます。エンドポイントの一覧は [nagi-api.md](nagi-api.md)（自動生成）をご覧ください。

## 互換性は保証しません

Nagi は立ち上げ期で、AppView を頻繁に更新しています。エンドポイントの追加・変更・廃止や、応答の項目・挙動の変更を予告なく行います。Nagi クライアントと同時に直すことを前提にしているため、外部のクライアントだけが動かなくなることがあります。

引数と応答の型は、公開済みの lexicon（`com.suibari.nagi.*`）を正とします。lexicon の無いエンドポイントは Nagi クライアント専用です。

## データの種類ごとの扱い

| 種類 | 例 | 外部からの利用 |
| --- | --- | --- |
| 利用者の公開レコード | `com.suibari.nagi.post`、`com.suibari.nagi.reaction` | ATProto の公開データです。AppView を通さず、PDS や firehose から自由に読めます |
| 認証不要・認証任意の取得 | 公開タイムライン、スレッド、絵文字の検索 | 呼んでかまいません。ただし、上記のとおり変わることがあります |
| 認証必須のAPI | 通知、下書き、ミュート、ブックマーク | 本人が自分のデータを扱う用途に限ります。Nagi クライアント向けの仕様で、変わることがあります |
| 作者専用・運用目的のAPI | `getReactionSenders`（通報の送り手選択）、`createReport` | 外部での表示や集計には使わないでください。本来の目的に合わせて、表示用の上限やミュートの除外をかけていません |

## 利用手順

AT Protocol の仕組みそのものは公式ドキュメントに任せ、ここでは Nagi に固有の値と手順だけを書きます。

### Nagi AppView の識別子

| 項目 | 値 |
| --- | --- |
| サービスの DID | `did:web:nagi-api.suibari.com` |
| サービスの ID | `#nagi_appview`（type `NagiAppView`） |
| エンドポイント | `https://nagi-api.suibari.com` |
| permission set | `com.suibari.nagi.appviewAccess` |

DID ドキュメントは `https://nagi-api.suibari.com/.well-known/did.json` で確認できます。

### 認証が要らないAPIを呼ぶ

[nagi-api.md](nagi-api.md) で認証が「不要」または「任意」のAPIは、エンドポイントへ直接 `GET https://nagi-api.suibari.com/xrpc/<NSID>` を送れます。「任意」のAPIを認証なしで呼ぶと、閲覧者に合わせない結果が返ります。

ブラウザから AppView を直接呼べるのは、CORS により Nagi クライアントの origin だけです。外部のブラウザアプリからは、サーバー側から呼ぶか、下の手順で PDS 経由で呼んでください。

### 認証が要るAPIを呼ぶ

1. **OAuth でサインインします。** 自分のクライアントの client_id で、利用者の PDS（認可サーバー）から認可を得ます。App Password でもセッションは作れますが、権限を絞れないため OAuth をおすすめします。
   参考：[AT Protocol — OAuth](https://atproto.com/specs/oauth)、[OAuth の実装パターン](https://atproto.com/guides/oauth-patterns)、TypeScript のクライアントライブラリ（[ブラウザ向け](https://github.com/bluesky-social/atproto/tree/main/packages/oauth/oauth-client-browser)・[サーバー向け](https://github.com/bluesky-social/atproto/tree/main/packages/oauth/oauth-client-node)）
2. **scope に Nagi の permission set を含めます。** `include:com.suibari.nagi.appviewAccess` を要求してください。permission set に含まれないRPC（[nagi-api.md](nagi-api.md) の PS 列が空のもの）は、`rpc:<NSID>?aud=*` を個別に要求します。client metadata の `scope` にも、サインイン時に要求するものをすべて書いてください。

   ```text
   atproto include:com.suibari.nagi.appviewAccess
   ```

   permission set に含まれないRPC（例：認証が任意の `searchNews`）を、認証付きで呼ぶ場合の例です。

   ```text
   atproto include:com.suibari.nagi.appviewAccess rpc:com.suibari.nagi.searchNews?aud=*
   ```

   参考：[AT Protocol — Permissions（permission set）](https://atproto.com/specs/permission#permission-sets)
3. **利用者の PDS へ `atproto-proxy` ヘッダーを付けて送ります。** 送り先は AppView ではなく利用者の PDS です。

   ```http
   GET /xrpc/com.suibari.nagi.getNotifications HTTP/1.1
   Host: <利用者の PDS>
   Authorization: DPoP <アクセストークン>
   DPoP: <DPoP proof>
   atproto-proxy: did:web:nagi-api.suibari.com#nagi_appview
   ```

   PDS がトークンと scope を確かめ、利用者として署名したサービス認証の JWT を付けて AppView へ中継します。
   参考：[AT Protocol — XRPC（Service Proxying）](https://atproto.com/specs/xrpc#service-proxying)、[サービス間認証の JWT](https://atproto.com/specs/xrpc#inter-service-authentication-jwt)

`@atproto/api` を使う場合は、OAuth のセッションから作った `Agent` にプロキシ先を指定するだけで済みます。

```ts
const agent = new Agent(oauthSession);
const nagi = agent.withProxy("nagi_appview", "did:web:nagi-api.suibari.com");
const res = await nagi.call("com.suibari.nagi.getNotifications", { limit: 30 });
```

### `aud=*` にしている理由

Nagi の permission set と個別の rpc scope は、`aud` を `*` にしています。PDS の実装によっては、中継時に JWT の `aud` へサービス ID（`#nagi_appview`）を付けず DID だけを入れるため、特定の `aud` に絞ると認可が通らないことがあるからです（[XRPC の Service Proxying](https://atproto.com/specs/xrpc#service-proxying) に経緯があります）。

### レート制限

AppView は、次の単位でリクエストを数えています。数値は目安です。予告なく変えることがあり、正確な値はコード（`apps/nagi_appview/src/config.ts`）を正とします。

- **API 全体の枠**：認証付きは利用者（DID）ごと、認証なしは IP ごとに数えます。目安は、認証付きが1分に120回、認証なしが1分に60回です。PDS 経由で呼んでも、同じ PDS の他の利用者と枠を共有することはありません。
- **絵文字の読み取り**（`getEmoji`、意味検索でない `searchEmojis`）：全体の枠とは別の、より大きな枠を持ちます。
- **認証の失敗**：検証できない `Authorization: Bearer` は、IP ごとに数えます。検証できたリクエストは数えません。失敗が続いた IP からの Bearer 付きリクエストは、正しいトークンであっても検証の前に 429 になることがあります。同時に送ったリクエストも、検証が終わるのを待たずに数に入ります。
- **個別の枠**：外部への問い合わせを伴う API や、未サインイン向けの API（`resolveLexicon`、`createGuestAffirmation`、`drawGuestCard`、`drawGuestOmikuji` など）は、全体の枠に加えて、より小さな枠を持ちます。`drawGuestOmikuji` は、解説を待つ呼び直しは数えず、新しく引いた回数だけを数えます。
- **機能ごとの回数制限**：翻訳、ポストおたすけ（`generatePostAssist`）、3行日記の「botたんに相談」（`generateTrilinesAssist`）、通報、ニュースの投稿は、機能の側で回数を数えます。翻訳は、まだ訳していない投稿の件数だけを数えます（訳済みの投稿は数えません）。ポストおたすけと「botたんに相談」は、1人につき同時に1本までです。

制限にかかると、429 が返ります。待つべき秒数は、`Retry-After` ヘッダーと、本文の `retryAfterSeconds` の両方に入っています。ヘッダーは CORS で公開していますが、PDS 経由などで読めないときは本文を使ってください。

- 枠による 429 の本文のエラーコードは `RateLimitExceeded` です。`RateLimit` / `RateLimit-Policy` ヘッダー（IETF draft-8 形式）が付きます。
- 機能ごとの回数制限による 429 の本文のエラーコードは、`rate_limited`、`news_daily_limit` などです。ニュースの投稿は日本時間の日付で数えるので、待つ秒数は次の 0 時までの秒数になります。
- 一括翻訳の `translatePosts` は、一部の投稿が制限にかかっても 200 を返し、その投稿を `failures` に `rate_limited` として入れます。時間をおいて、その投稿だけを送り直してください。

示された時間が過ぎるまで、送り直さないでください。短い間隔で自動的に再試行を繰り返すと、制限が続きます。

## 守っていただきたいこと

Nagi は「数を見せない」「ミュートした相手を見せない」「運営が非表示にしたものを見せない」ことを体験の前提にしています。技術的に強制はできないため、外部で Nagi のデータを表示するときのお願いとして書いておきます。

- いいね数・リアクション数・フォロワー数のような、人と比べる数を表示しないでください。
- 利用者がミュートした相手の内容を表示しないでください。認証付きの応答はミュートを反映しているので、加工して元に戻さないでください。
- 公開レコードを直接読む場合も、AppView が返さないもの（運営の措置で非表示になったもの）は表示しないでください。

## ご相談

連携したい用途がある場合は、作る前にご相談ください。外部に開くより、Nagi 側の機能として用意した方がよい場合があります。
