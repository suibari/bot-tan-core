/** 引いた直後に解説の生成を頼む。通知を失っても DB のキューをワーカーが回収する。 */
export async function startOmikujiComment(did: string, year: number): Promise<void> {
  try {
    const base = process.env.NAGI_BOT_SERVER_URL || "http://127.0.0.1:3003";
    const response = await fetch(`${base}/omikuji/run`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ did, year }),
      signal: AbortSignal.timeout(2_000),
    });
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
  } catch (error) {
    console.warn("[WARN][OMIKUJI] Immediate generation unavailable; worker will retry:", error);
  }
}
