#!/usr/bin/env python3
"""2つの `pg_dump --schema-only` を、見かけの差を除いて比べる（#348）。

本番へ適用済みマークを入れる直前に、本番のスキーマがベースラインと同じかを確かめるのに使う。
DBには接続しない。ダンプの取り方は docs/database-migrations.md を参照。

    python3 -I compareSchemaDumps.py <本番のダンプ> <ベースラインを適用した空DBのダンプ>

除く差: コメント、\\restrict 行、SET 文、空行、文の順序、pg_dump のバージョン、
CREATE TABLE 内の列・制約の並び（push は列を末尾へ足すため）。
残った差（テーブル・列・型・既定値・制約・インデックス・型・関数）を出し、差があれば終了コード1。
"""
import re
import sys


def statements(path):
    out, buf = [], []
    with open(path, encoding="utf-8") as f:
        for line in f:
            s = line.rstrip("\n")
            if not s.strip() or s.startswith("--") or s.startswith("\\restrict") or s.startswith("\\unrestrict"):
                continue
            buf.append(s.strip())
            if s.rstrip().endswith(";"):
                st = " ".join(buf)
                buf = []
                if re.match(r"^(SET |SELECT pg_catalog\.set_config)", st):
                    continue
                out.append(st)
    return out


def split_top_level(body):
    parts, depth, cur, quoted = [], 0, "", False
    for ch in body:
        if ch == "'":
            quoted = not quoted
        if not quoted:
            if ch == "(":
                depth += 1
            elif ch == ")":
                depth -= 1
            elif ch == "," and depth == 0:
                parts.append(cur.strip())
                cur = ""
                continue
        cur += ch
    if cur.strip():
        parts.append(cur.strip())
    return parts


def split_tables(stmts):
    tables, other = {}, []
    for st in stmts:
        m = re.match(r"^CREATE TABLE (\S+) \( (.*) \);$", st)
        if not m:
            other.append(st)
            continue
        items = {}
        for part in split_top_level(m.group(2)):
            key = " ".join(part.split(" ", 2)[:2]) if part.startswith("CONSTRAINT ") else part.split(" ", 1)[0]
            items[key] = part
        tables[m.group(1)] = items
    return tables, other


def main():
    if len(sys.argv) != 3:
        print(__doc__)
        return 2
    a_tables, a_other = split_tables(statements(sys.argv[1]))
    b_tables, b_other = split_tables(statements(sys.argv[2]))
    diffs = 0
    reordered = 0
    print(f"テーブル: {len(a_tables)} / {len(b_tables)}")
    for name in sorted(set(a_tables) | set(b_tables)):
        if name not in b_tables:
            print(f"テーブルが1つ目にだけある: {name}")
            diffs += 1
            continue
        if name not in a_tables:
            print(f"テーブルが2つ目にだけある: {name}")
            diffs += 1
            continue
        a, b = a_tables[name], b_tables[name]
        if list(a) != list(b) and set(a) == set(b):
            reordered += 1
        for key in sorted(set(a) | set(b)):
            if a.get(key) != b.get(key):
                diffs += 1
                print(f"列・制約が違う: {name} {key}\n  1つ目: {a.get(key)}\n  2つ目: {b.get(key)}")
    a_set, b_set = set(a_other), set(b_other)
    print(f"その他の文: {len(a_other)} / {len(b_other)}（共通 {len(a_set & b_set)}）")
    for st in sorted(a_set - b_set):
        diffs += 1
        print(f"1つ目にだけある: {st}")
    for st in sorted(b_set - a_set):
        diffs += 1
        print(f"2つ目にだけある: {st}")
    print(f"列の並びだけが違うテーブル（見かけの差）: {reordered}")
    print(f"実質の差: {diffs}")
    return 1 if diffs else 0


if __name__ == "__main__":
    sys.exit(main())
