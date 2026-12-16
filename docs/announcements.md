# お知らせ（Nagi）

Nagiのお知らせは、本文をクライアント（nagi_client）に同梱する。書き方と公開の手順はクライアントの `docs/announcements.md`、振る舞いの要件は OpenSpec の UI-19〜21・NOTIFY-13 にある。AppView が持つのは次の3つだけ。

- 閉じた記録：`nagi.announcement_closures`。`getPreferences` / `putPreferences` の `announcementsClosed` で読み書きする。足すだけで、1人200件を超えた古い分は捨てる。
- リアクションの取得：`getAnnouncementReactions`。リアクション自体は投稿と同じ経路で `nagi.reactions` に入る。お知らせのレコードは索引しないので、送り手は運営者にも見えず、運営者への通知も作られない。
- Push：`scripts/pushAnnouncement.ts`。送信済みの印は `nagi.announcement_pushes` に残る。

## Push の送り方

重要なお知らせだけを送れる。送った Push は取り消せない。

**全員へ送るのはオーナーだけ。** エージェントは `--send` を実行しない。文面の承認（クライアントの `docs/announcements.md`、UI-22）と、Push を送る指示は別で、どちらも要る。

1. クライアントのデプロイを確かめる（文面は公開中の `/announcements.json` から読む）。
2. `pnpm --filter nagi-appview announcement:push <id>` で文面と対象の端末数を見る。何も送らない。
3. `pnpm --filter nagi-appview announcement:push <id> --only <自分のDID>` で自分の端末に送って確かめる。
4. `pnpm --filter nagi-appview announcement:push <id> --send` で全員へ送る。表示された文面を読み、id を打ち込むと送られる。端末が要るので、コンテナの中で動かすときは `docker exec -it` を使う。

- 通知設定の「Nagiからのお知らせ」を切った人には送らない。未設定は送る。
- 同じ端末を複数のアカウントが購読していても1通だけ送る。
- 送信済みの印は送り始める前に付ける。途中で落ちたときに残りへ送り直す手段は無い（二重に送らないことを優先する）。
- 送信には `NODE_ENV=production`（または `ALLOW_DEV_APPVIEW_NOTIFICATIONS=true`）と VAPID の鍵が要る。

## 反映の順序

1. `packages/database` のスキーマ（`0121_announcements.sql`）と AppView。
2. lexicon の公開。`announcement`・`getAnnouncementReactions` の追加と、permission-set `appviewAccess` の更新。
3. クライアント。

2 が済むまで、ログイン中の人のリアクション取得は公開の取得に落ち、自分の付けたリアクションに印が付かない。
