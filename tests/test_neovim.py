#!/usr/bin/env python3
"""Drive the real Neovim plugin against a small loopback mock DSH bridge."""

import json
import os
import subprocess
import tempfile
import threading
import unittest
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path


ROOT = Path(__file__).resolve().parent.parent
TOKEN = "test-token-123"
FILE_LINES = ["one = 1", "two = 2", "three = 3", "four = 4", "five = 5"]


class BridgeHandler(BaseHTTPRequestHandler):
    requests = []
    lock = threading.Lock()
    origin = ""

    def log_message(self, *_args):
        pass

    def _send(self, status, value):
        body = json.dumps(value).encode()
        self.send_response(status)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def _authorized(self):
        if self.headers.get("Authorization") == f"Bearer {TOKEN}":
            return True
        self._send(401, {"ok": False, "error": {"code": "unauthorized", "message": "bad token"}})
        return False

    def do_GET(self):
        if not self._authorized():
            return
        if self.path != "/__ask-dsh/v1/status":
            self._send(404, {"ok": False, "error": {"code": "not-found", "message": "wrong path"}})
            return
        with self.lock:
            self.requests.append({"method": "GET", "path": self.path})
        self._send(200, {"ok": True, "version": 1, "pid": 43210})

    def do_POST(self):
        if not self._authorized():
            return
        length = int(self.headers.get("Content-Length", "0"))
        raw = self.rfile.read(length)
        try:
            payload = json.loads(raw)
        except json.JSONDecodeError:
            self._send(400, {"ok": False, "error": {"code": "invalid-json", "message": "bad json"}})
            return
        with self.lock:
            self.requests.append({"method": "POST", "path": self.path, "body": payload, "raw": raw})
        if "FAIL" in payload.get("text", ""):
            self._send(400, {"ok": False, "error": {"code": "invalid-field", "message": "boom from mock"}})
            return
        self._send(202, {"ok": True, "requestId": payload.get("requestId")})


class AskDshNeovimTest(unittest.TestCase):
    def test_commands_send_real_http_requests(self):
        server = ThreadingHTTPServer(("127.0.0.1", 0), BridgeHandler)
        origin = f"http://127.0.0.1:{server.server_address[1]}"
        BridgeHandler.origin = origin
        BridgeHandler.requests = []
        thread = threading.Thread(target=server.serve_forever, daemon=True)
        thread.start()
        self.addCleanup(server.server_close)
        self.addCleanup(server.shutdown)

        with tempfile.TemporaryDirectory(prefix="ask-dsh-nvim-e2e-") as tmp:
            tmp_path = Path(tmp)
            source = tmp_path / "sample.py"
            source.write_text("\n".join(FILE_LINES) + "\n", encoding="utf-8")
            bridge = tmp_path / "bridge.json"
            bridge.write_text(json.dumps({
                "version": 1,
                "url": origin + "/__ask-dsh/v1/prompt",
                "statusUrl": origin + "/__ask-dsh/v1/status",
                "token": TOKEN,
                "pid": 43210,
            }), encoding="utf-8")

            env = os.environ.copy()
            env.pop("DSH_SESSION_ID", None)
            env.pop("ASK_DSH_BRIDGE_FILE", None)
            # ask-dsh.nvim must not read this env var; the command is the API.
            env["ASK_DSH_SESSION"] = "session-from-ignored-env"
            env.update({
                "ASK_DSH_TEST_ROOT": str(ROOT),
                "ASK_DSH_TEST_BRIDGE": str(bridge),
                "ASK_DSH_TEST_FILE": str(source),
            })
            proc = subprocess.run(
                ["nvim", "--headless", "-u", "NONE", "-l", str(ROOT / "tests" / "nvim_e2e.lua")],
                env=env,
                text=True,
                capture_output=True,
                timeout=20,
            )
            self.assertEqual(proc.returncode, 0, f"stdout:\n{proc.stdout}\nstderr:\n{proc.stderr}")
            self.assertIn("NEOVIM E2E OK", proc.stdout)
            self.assertIn("CONNECT: ask-dsh: AskDSH will use session session-test", proc.stdout)
            self.assertIn("FIRST: ask-dsh: queued in DSH session session-test", proc.stdout)
            self.assertIn("FAILED: ask-dsh: send failed: boom from mock", proc.stdout)
            self.assertIn("NO_SESSION: ask-dsh: no session connected; run :ConnectDSH <SessionID>", proc.stdout)
            self.assertIn("STATUS: ask-dsh: bridge OK:", proc.stdout)

        posts = [r for r in BridgeHandler.requests if r["method"] == "POST"]
        self.assertEqual(len(posts), 3, posts)
        first_body = posts[0]["body"]
        second_body = posts[1]["body"]
        self.assertEqual(first_body["v"], 1)
        self.assertEqual(first_body["sessionId"], "session-test")
        self.assertNotEqual(first_body["requestId"], second_body["requestId"])
        self.assertEqual(first_body["text"], "\n".join([
            "Why does this loop allocate?",
            "",
            "File: " + str(source.resolve()),
            "Lines: 2-4",
        ]))
        self.assertEqual(second_body["text"], "\n".join([
            "And what about now?",
            "",
            "File: " + str(source.resolve()),
            "Lines: 2-4",
        ]))
        for body in (first_body, second_body):
            self.assertNotIn("two = 2", body["text"])
            self.assertNotIn("two_changed = 22", body["text"])
            self.assertNotIn("```", body["text"])
        self.assertIn("FAIL", posts[2]["body"]["text"])
        status_gets = [r for r in BridgeHandler.requests if r["method"] == "GET"]
        self.assertEqual(len(status_gets), 1)
        self.assertEqual(status_gets[0]["path"], "/__ask-dsh/v1/status")


if __name__ == "__main__":
    unittest.main(verbosity=2)
