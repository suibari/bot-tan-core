import type { Server } from "node:http";

/**
 * 待ち受けを閉じる。処理中のリクエストは `graceMs` まで待ち、それを過ぎたら接続ごと切る。
 *
 * `server.close()` は keep-alive の接続が残っている間 callback を呼ばない。cloudflared は
 * 接続を張りっぱなしにするので、放っておくと停止が systemd の TimeoutStopSec まで延びる。
 */
export function closeHttpServer(server: Server, graceMs: number): Promise<void> {
  return new Promise((resolve) => {
    if (!server.listening) {
      resolve();
      return;
    }
    const timer = setTimeout(() => server.closeAllConnections(), graceMs);
    timer.unref();
    server.close(() => {
      clearTimeout(timer);
      resolve();
    });
    server.closeIdleConnections();
  });
}
