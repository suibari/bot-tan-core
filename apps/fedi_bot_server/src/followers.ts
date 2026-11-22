import { acctOf, fediUserId } from "./config.js";
import { decideFollowBack } from "./filters.js";
import type { MisskeyApi } from "./misskey/api.js";
import type { MisskeyUserDetailed, MisskeyUserLite } from "./misskey/types.js";
import type { SendQueue } from "./sendQueue.js";

export interface FollowerStore {
  upsert(userId: string, acct: string): Promise<void>;
  delete(userId: string): Promise<void>;
  listIds(): Promise<string[]>;
}

export interface FollowerManagerDeps {
  api: Pick<MisskeyApi, "showUser" | "listAllFollowers" | "follow" | "unfollow">;
  queue: Pick<SendQueue, "enqueue">;
  store: FollowerStore;
  host: string;
  botUserId: string;
}

/**
 * フォロワーの管理。フォローされたらフォローを返して `fedi_followers` に入れる。
 *
 * Misskey のストリーミングは「フォローを外された」ことを知らせないので、外された分は
 * 定期同期（`sync`）でしか拾えない。外された人への返信は、同期までの最長1時間だけ続きうる。
 * ただし外した人の投稿はホームタイムラインに流れ続ける（こちらがフォローしたまま）ので、
 * 同期で必ずフォローも外す。
 */
export class FollowerManager {
  /** Misskey のユーザーID（接頭辞なし）。返信判定でホットに引くのでメモリに持つ */
  private readonly followerIds = new Set<string>();
  /** フォローを返さなかった人。同期のたびに同じログを出さないため */
  private readonly declinedLogged = new Set<string>();

  constructor(private readonly deps: FollowerManagerDeps) {}

  isFollower(misskeyUserId: string) {
    return this.followerIds.has(misskeyUserId);
  }

  get count() {
    return this.followerIds.size;
  }

  async load() {
    const prefix = `${this.deps.host}:`;
    for (const id of await this.deps.store.listIds()) {
      if (id.startsWith(prefix)) this.followerIds.add(id.slice(prefix.length));
    }
  }

  /** ストリーミングの `followed`。lite には description が無いので詳細を取り直す */
  async onFollowed(user: MisskeyUserLite) {
    if (user.id === this.deps.botUserId) return;
    const detailed = await this.deps.api.showUser(user.id);
    await this.accept(detailed);
  }

  private async accept(user: MisskeyUserDetailed) {
    const decision = decideFollowBack(user);
    const acct = acctOf(user);
    if (!decision.followBack) {
      if (!this.declinedLogged.has(user.id)) {
        this.declinedLogged.add(user.id);
        console.log(`[INFO][FEDI][FOLLOW] not following back ${acct}: ${decision.reason}`);
      }
      if (this.followerIds.has(user.id)) await this.release(user.id, acct);
      return;
    }
    this.declinedLogged.delete(user.id);
    if (this.followerIds.has(user.id)) return;
    this.followerIds.add(user.id);
    await this.deps.store.upsert(fediUserId(this.deps.host, user.id), acct);
    this.deps.queue.enqueue({
      label: `follow ${acct}`,
      droppable: false,
      run: () => this.deps.api.follow(user.id),
    });
    console.log(`[INFO][FEDI][FOLLOW] following back ${acct}`);
  }

  private async release(misskeyUserId: string, label: string) {
    this.followerIds.delete(misskeyUserId);
    await this.deps.store.delete(fediUserId(this.deps.host, misskeyUserId));
    this.deps.queue.enqueue({
      label: `unfollow ${label}`,
      droppable: false,
      run: () => this.deps.api.unfollow(misskeyUserId),
    });
    console.log(`[INFO][FEDI][FOLLOW] released ${label}`);
  }

  /** 実際のフォロワー一覧と突き合わせ、取りこぼした増減を直す */
  async sync() {
    const followings = await this.deps.api.listAllFollowers(this.deps.botUserId);
    const current = new Map<string, MisskeyFollowing>();
    for (const following of followings) current.set(following.followerId, following);

    // API の不調で空が返ったとき、全員のフォローを外さない
    if (current.size === 0 && this.followerIds.size > 5) {
      console.warn("[WARN][FEDI][FOLLOW] follower list came back empty; skipping removals");
      return;
    }

    for (const [userId, following] of current) {
      const user =
        following.follower && following.follower.description !== undefined
          ? following.follower
          : await this.deps.api.showUser(userId);
      // 登録済みでも #nobot を後から書いた人は外す（accept が判定する）
      await this.accept(user);
    }
    for (const userId of [...this.followerIds]) {
      if (!current.has(userId)) await this.release(userId, userId);
    }
  }
}

type MisskeyFollowing = Awaited<ReturnType<MisskeyApi["listAllFollowers"]>>[number];
