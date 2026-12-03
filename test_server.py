#!/usr/bin/env python3
"""Automated API, privacy, and static serving tests for Star Bottle."""

import io
import json
import tempfile
import unittest
from pathlib import Path

import server


class _InMemorySocket:
    """Minimal socket adapter for testing BaseHTTPRequestHandler without TCP."""

    def __init__(self, raw_request: bytes) -> None:
        self._rfile = io.BytesIO(raw_request)
        self._wfile = io.BytesIO()

    def makefile(self, mode: str, *args, **kwargs):
        if "r" in mode:
            return self._rfile
        return self._wfile

    def sendall(self, data: bytes) -> None:
        self._wfile.write(data)

    def close(self) -> None:
        pass


class StarBottleServerTest(unittest.TestCase):
    @classmethod
    def setUpClass(cls) -> None:
        cls._tmp = tempfile.TemporaryDirectory()
        server.DB_PATH = Path(cls._tmp.name) / "test_bottles.db"
        server.init_db()

    @classmethod
    def tearDownClass(cls) -> None:
        cls._tmp.cleanup()

    def invoke(self, method: str, path: str, body=None):
        payload = json.dumps(body).encode("utf-8") if body is not None else b""
        headers = [f"{method} {path} HTTP/1.1", "Host: localhost"]
        if body is not None:
            headers.append("Content-Type: application/json")
            headers.append(f"Content-Length: {len(payload)}")
        raw_req = ("\r\n".join(headers) + "\r\n\r\n").encode("utf-8") + payload
        sock = _InMemorySocket(raw_req)
        server.BottleHandler(sock, ("127.0.0.1", 0), None)
        raw_resp = sock._wfile.getvalue()
        head, _, resp_body = raw_resp.partition(b"\r\n\r\n")
        head_lines = head.decode("utf-8").split("\r\n")
        status = int(head_lines[0].split(" ", 2)[1])
        resp_headers = {}
        for line in head_lines[1:]:
            if ":" in line:
                k, v = line.split(":", 1)
                resp_headers[k.strip().lower()] = v.strip()
        return status, resp_headers, resp_body

    def request_json(self, method: str, path: str, body=None):
        status, _, resp_body = self.invoke(method, path, body)
        return status, json.loads(resp_body.decode("utf-8"))

    def test_static_assets_served(self) -> None:
        for path, ctype in [
            ("/", "text/html"),
            ("/styles.css", "text/css"),
            ("/app.js", "javascript"),
        ]:
            status, headers, body = self.invoke("GET", path)
            self.assertEqual(status, 200)
            self.assertIn(ctype, headers.get("content-type", ""))
            self.assertGreater(len(body), 100)

        # Ensure server source is never served as static asset
        status, headers, body = self.invoke("GET", "/server.py")
        self.assertEqual(status, 200)
        self.assertIn("text/html", headers.get("content-type", ""))
        self.assertNotIn(b"BottleHandler", body)

    def test_seeded_drift_and_home_bottles(self) -> None:
        status, drift = self.request_json("GET", "/api/bottles/drift?user_id=mira")
        self.assertEqual(status, 200)
        titles = [b["title"] for b in drift["bottles"]]
        self.assertIn("For the days in between.", titles)
        for b in drift["bottles"]:
            self.assertEqual(b["visibility"], "ocean")
            self.assertNotEqual(b["author_id"], "mira")

        status, mine = self.request_json("GET", "/api/bottles/mine?user_id=mira&month=2026-11")
        self.assertEqual(status, 200)
        nov_titles = [b["title"] for b in mine["bottles"]]
        self.assertIn("Sunday Afternoon", nov_titles)
        sunday = next(b for b in mine["bottles"] if b["title"] == "Sunday Afternoon")
        self.assertEqual(sunday["reply_count"], 2)

    def test_private_vs_ocean_and_reply_privacy(self) -> None:
        status, priv = self.request_json(
            "POST",
            "/api/bottles",
            {
                "user_id": "mira",
                "title": "Secret Thought",
                "message": "Only for my own eyes.",
                "visibility": "private",
                "feeling": "Reflective",
                "entry_date": "2026-12-02",
            },
        )
        self.assertEqual(status, 201)
        priv_id = priv["bottle"]["id"]

        status, pub = self.request_json(
            "POST",
            "/api/bottles",
            {
                "user_id": "mira",
                "title": "Harbor Lights",
                "message": "Hope whoever finds this feels less alone tonight.",
                "visibility": "ocean",
                "feeling": "Hopeful",
                "entry_date": "2026-12-02",
            },
        )
        self.assertEqual(status, 201)
        pub_id = pub["bottle"]["id"]

        # Fern drifts: sees Harbor Lights, NEVER sees Secret Thought
        status, fern_drift = self.request_json("GET", "/api/bottles/drift?user_id=fern")
        self.assertEqual(status, 200)
        fern_ids = {b["id"] for b in fern_drift["bottles"]}
        self.assertIn(pub_id, fern_ids)
        self.assertNotIn(priv_id, fern_ids)

        # Fern cannot read Mira's private bottle directly
        status, _ = self.request_json("GET", f"/api/bottles/{priv_id}?user_id=fern")
        self.assertEqual(status, 403)

        # If Fern tosses Harbor Lights back without replying, Sora still sees it
        status, _ = self.request_json("POST", f"/api/bottles/{pub_id}/toss", {"user_id": "fern"})
        self.assertEqual(status, 200)
        status, sora_drift_before = self.request_json("GET", "/api/bottles/drift?user_id=sora")
        self.assertEqual(status, 200)
        self.assertIn(pub_id, {b["id"] for b in sora_drift_before["bottles"]})

        # Once Fern replies to Harbor Lights, it becomes 1-on-1: Sora no longer receives it
        status, _ = self.request_json(
            "POST",
            f"/api/bottles/{pub_id}/reply",
            {"user_id": "fern", "message": "Found this in Porto!"},
        )
        self.assertEqual(status, 201)

        status, sora_drift_after = self.request_json("GET", "/api/bottles/drift?user_id=sora")
        self.assertEqual(status, 200)
        self.assertNotIn(pub_id, {b["id"] for b in sora_drift_after["bottles"]})

        # Sora cannot reply to a bottle already answered by Fern
        status, _ = self.request_json(
            "POST",
            f"/api/bottles/{pub_id}/reply",
            {"user_id": "sora", "message": "Warm wishes from Kyoto."},
        )
        self.assertEqual(status, 409)

        # Only Mira (sender) sees Fern's reply; Sora sees 0 replies
        status, mira_view = self.request_json("GET", f"/api/bottles/{pub_id}?user_id=mira")
        self.assertEqual(status, 200)
        self.assertEqual(len(mira_view["bottle"]["replies"]), 1)
        self.assertEqual(mira_view["bottle"]["replies"][0]["sender_id"], "fern")

        status, sora_view = self.request_json("GET", f"/api/bottles/{pub_id}?user_id=sora")
        self.assertEqual(status, 200)
        self.assertEqual(len(sora_view["bottle"]["replies"]), 0)

        # Bookmark & delete
        status, bm = self.request_json(
            "POST", f"/api/bottles/{pub_id}/bookmark", {"user_id": "fern"}
        )
        self.assertEqual(status, 200)
        self.assertTrue(bm["bookmarked"])

        status, _ = self.request_json("DELETE", f"/api/bottles/{priv_id}?user_id=mira")
        self.assertEqual(status, 200)


if __name__ == "__main__":
    unittest.main()
