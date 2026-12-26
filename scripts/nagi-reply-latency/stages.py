"""nagi-bot の journal から、トップレベル返信1件ごとの段階別の時間を出す。

    journalctl -u nagi-bot -o short-unix ... | python3 stages.py

ワーカーは1件ずつ直列に処理するので、`nagi_reply_posted` の直前に並ぶログを
その返信のものとして扱う。AI で1回目に返せた肯定リプライ（トップレベル）だけを数える。

段階:
  react       自動リアクション（nagi-auto-reaction の finished elapsedMs）
  worker      リアクションの開始 → 返信の投稿。変更の前後で同じ物差しにするため、
              reactionWaitMs の無い旧ログは「リアクション + elapsedMs」で数える
              （旧 elapsedMs はリアクションの後から数えていた）
  react_wait  準備が終わってからリアクションを待った時間（新ログのみ）
  ctx         ワーカーの開始 → "Gemini reply context"（旧ログはリアクションの後から）
  link_sum    リンク本文を読んだ後の要約1回（"link bodies" → 次の OLLAMA_BUDGET）
  gen         本生成（usage の ms）
"""

import json
import re
import statistics
import sys

LINE = re.compile(r"^(\d+\.\d+) \S+ \S+: (.*)$")
USAGE = re.compile(r"\] affirmative usage: .* in=(\d+)/.* ms=(\d+)")


def pct(values, p):
    values = sorted(values)
    if not values:
        return None
    return values[min(len(values) - 1, int(p * len(values)))]


def main():
    events = []
    for raw in sys.stdin:
        m = LINE.match(raw.rstrip("\n"))
        if m:
            events.append((float(m.group(1)), m.group(2)))

    rows = []
    cur = {}
    in_reaction = False
    for i, (t, msg) in enumerate(events):
        if msg.startswith("[nagi-auto-reaction]"):
            in_reaction = True
        elif in_reaction and "elapsedMs:" in msg:
            block = " ".join(e[1] for e in events[max(0, i - 6): i + 1])
            if "finished" in block:
                cur["react"] = (t, int(re.search(r"elapsedMs: (\d+)", msg).group(1)) / 1000)
            in_reaction = False
        elif msg.startswith("}"):
            in_reaction = False

        if msg.startswith("[INFO][NAGI] Gemini reply context"):
            cur["ctx_at"] = t
        if "[INFO][AI_GROUNDING] link bodies:" in msg:
            cur["link_at"] = t
        if "OLLAMA_BUDGET]" in msg and "link_at" in cur and "link_sum" not in cur:
            cur["link_sum"] = t - cur["link_at"]
        m = USAGE.search(msg)
        if m:
            cur["gen"] = int(m.group(2)) / 1000
            cur["in_tokens"] = int(m.group(1))
        if msg.startswith('{"event":"nagi_reply_posted"'):
            d = json.loads(msg)
            row = None
            if d.get("generationMode") == "ai" and d.get("attempt") == 1 and "gen" in cur:
                elapsed = d["elapsedMs"] / 1000
                started = t - elapsed
                react = cur.get("react")
                new_format = "reactionWaitMs" in d
                if new_format:
                    react_s = react[1] if react and react[0] >= started - 1 else 0.0
                    worker = elapsed
                else:
                    # 旧ログ: リアクションはワーカーの開始（elapsed の起点）の直前に終わっている。
                    react_s = react[1] if react and started - react[0] < 2 else 0.0
                    worker = elapsed + react_s
                ctx_at = cur.get("ctx_at")
                if ctx_at is not None and ctx_at >= started - 1:
                    row = {
                        "react": react_s,
                        "worker": worker,
                        "react_wait": d["reactionWaitMs"] / 1000 if new_format else None,
                        "ctx": ctx_at - started,
                        "link_sum": cur.get("link_sum"),
                        "gen": cur["gen"],
                        "in_tokens": cur["in_tokens"],
                    }
            if row:
                rows.append(row)
            cur = {}

    print(f"replies={len(rows)}  (new-format={sum(r['react_wait'] is not None for r in rows)})")
    for key in ["react", "worker", "react_wait", "ctx", "link_sum", "gen", "in_tokens"]:
        values = [r[key] for r in rows if r[key] is not None]
        if not values:
            print(f"{key:10} -")
            continue
        fmt = "{:7.0f}" if key == "in_tokens" else "{:6.1f}"
        print(
            f"{key:10} n={len(values):4}"
            + " p50=" + fmt.format(pct(values, 0.5))
            + " p75=" + fmt.format(pct(values, 0.75))
            + " p90=" + fmt.format(pct(values, 0.9))
            + " mean=" + fmt.format(statistics.mean(values))
        )


if __name__ == "__main__":
    main()
