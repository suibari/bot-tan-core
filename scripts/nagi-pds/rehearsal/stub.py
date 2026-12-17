"""更新試験用の偽の PLC（2582）と、受け取るだけの SMTP（2525）。外へは何も送らない。

/seed/<did>.json（plc.directory の /log/audit の写し）を初期値にし、POST された操作は
/out/plc-ops.jsonl に、届いたメールは /out/mail.jsonl に書く。
"""

from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import json
from pathlib import Path
import socketserver
import threading
from urllib.parse import unquote

OPS = {p.stem: [e["operation"] for e in json.loads(p.read_text())] for p in Path("/seed").glob("*.json")}
LOCK = threading.Lock()


def record(name, value):
    with LOCK, open(f"/out/{name}", "a") as file:
        file.write(json.dumps(value) + "\n")


def data(did, op):
    return {"did": did, **{k: op[k] for k in ("verificationMethods", "rotationKeys", "alsoKnownAs", "services")}}


def document(did, op):
    return {
        "@context": ["https://www.w3.org/ns/did/v1", "https://w3id.org/security/multikey/v1"],
        "id": did,
        "alsoKnownAs": op["alsoKnownAs"],
        "verificationMethod": [
            {"id": f"{did}#{name}", "type": "Multikey", "controller": did,
             "publicKeyMultibase": key.removeprefix("did:key:")}
            for name, key in op["verificationMethods"].items()
        ],
        "service": [
            {"id": f"#{name}", "type": s["type"], "serviceEndpoint": s["endpoint"]}
            for name, s in op["services"].items()
        ],
    }


class Plc(BaseHTTPRequestHandler):
    def reply(self, status, body):
        payload = json.dumps(body).encode()
        self.send_response(status)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(payload)))
        self.end_headers()
        self.wfile.write(payload)

    def do_GET(self):
        did, _, rest = unquote(self.path).strip("/").partition("/")
        if did not in OPS:
            return self.reply(404, {"message": "not registered"})
        op = OPS[did][-1]
        body = {"": lambda: document(did, op), "data": lambda: data(did, op), "log/last": lambda: op,
                "log": lambda: OPS[did],
                "log/audit": lambda: [{"did": did, "operation": o} for o in OPS[did]]}.get(rest)
        return self.reply(200, body()) if body else self.reply(404, {"message": "unknown"})

    def do_POST(self):
        did = unquote(self.path).strip("/")
        op = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
        record("plc-ops.jsonl", {"did": did, "operation": op})
        OPS.setdefault(did, []).append(op)
        self.reply(200, {})

    def log_message(self, *_):
        pass


class Smtp(socketserver.StreamRequestHandler):
    def handle(self):
        say = lambda line: self.wfile.write(line.encode() + b"\r\n")
        say("220 stub")
        for raw in self.rfile:
            verb = raw.decode(errors="replace").strip().upper()
            if verb.startswith("EHLO"):
                say("250-stub"); say("250 8BITMIME")
            elif verb == "DATA":
                say("354 go")
                lines = []
                for line in self.rfile:
                    if line.strip() == b".":
                        break
                    lines.append(line.decode(errors="replace"))
                record("mail.jsonl", "".join(lines))
                say("250 ok")
            elif verb == "QUIT":
                say("221 bye")
                return
            else:
                say("250 ok")


socketserver.ThreadingTCPServer.allow_reuse_address = True
threading.Thread(target=socketserver.ThreadingTCPServer(("", 2525), Smtp).serve_forever, daemon=True).start()
ThreadingHTTPServer(("", 2582), Plc).serve_forever()
