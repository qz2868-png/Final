#!/usr/bin/env python3
"""Backend server and SQLite persistence for Star Bottle (Message in a Bottle)."""

from __future__ import annotations

import json
import mimetypes
import os
import sqlite3
import uuid
from datetime import datetime, timezone
from http import HTTPStatus
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from typing import Any
from urllib.parse import parse_qs, urlparse

BASE_DIR = Path(__file__).resolve().parent
STATIC_DIR = BASE_DIR
ALLOWED_STATIC_FILES = {"index.html", "styles.css", "app.js"}
DB_PATH = BASE_DIR / "bottles.db"
MAX_MESSAGE_LEN = 2000
MAX_TITLE_LEN = 120
MAX_PAYLOAD_BYTES = 4 * 1024 * 1024  # 4 MB for optional attached photos


def get_conn() -> sqlite3.Connection:
    conn = sqlite3.connect(DB_PATH)
    conn.row_factory = sqlite3.Row
    conn.execute("PRAGMA foreign_keys = ON")
    return conn


def init_db() -> None:
    """Create tables and seed initial travelers, bottles, and replies if empty."""
    with get_conn() as conn:
        conn.executescript(
            """
            CREATE TABLE IF NOT EXISTS users (
                id TEXT PRIMARY KEY,
                name TEXT NOT NULL,
                city TEXT NOT NULL,
                created_at TEXT NOT NULL
            );

            CREATE TABLE IF NOT EXISTS bottles (
                id TEXT PRIMARY KEY,
                author_id TEXT NOT NULL,
                author_name TEXT NOT NULL,
                origin_city TEXT NOT NULL,
                destination_city TEXT,
                title TEXT NOT NULL,
                message TEXT NOT NULL,
                feeling TEXT NOT NULL DEFAULT 'Calm',
                visibility TEXT NOT NULL CHECK (visibility IN ('private', 'ocean')),
                image_data TEXT,
                ink_style TEXT NOT NULL DEFAULT 'handwritten',
                entry_date TEXT NOT NULL,
                days_at_sea INTEGER NOT NULL DEFAULT 1,
                is_flagged INTEGER NOT NULL DEFAULT 0,
                claimed_by TEXT,
                created_at TEXT NOT NULL,
                FOREIGN KEY (author_id) REFERENCES users(id) ON DELETE CASCADE
            );

            CREATE TABLE IF NOT EXISTS replies (
                id TEXT PRIMARY KEY,
                bottle_id TEXT NOT NULL,
                sender_id TEXT NOT NULL,
                sender_name TEXT NOT NULL,
                sender_city TEXT NOT NULL,
                message TEXT NOT NULL,
                is_read INTEGER NOT NULL DEFAULT 0,
                created_at TEXT NOT NULL,
                FOREIGN KEY (bottle_id) REFERENCES bottles(id) ON DELETE CASCADE
            );

            CREATE TABLE IF NOT EXISTS bookmarks (
                user_id TEXT NOT NULL,
                bottle_id TEXT NOT NULL,
                created_at TEXT NOT NULL,
                PRIMARY KEY (user_id, bottle_id),
                FOREIGN KEY (bottle_id) REFERENCES bottles(id) ON DELETE CASCADE
            );

            CREATE TABLE IF NOT EXISTS tossed_back (
                user_id TEXT NOT NULL,
                bottle_id TEXT NOT NULL,
                created_at TEXT NOT NULL,
                PRIMARY KEY (user_id, bottle_id),
                FOREIGN KEY (bottle_id) REFERENCES bottles(id) ON DELETE CASCADE
            );
            """
        )

        # Ensure claimed_by column exists for older local DBs
        cols = {r[1] for r in conn.execute("PRAGMA table_info(bottles)").fetchall()}
        if "claimed_by" not in cols:
            conn.execute("ALTER TABLE bottles ADD COLUMN claimed_by TEXT")

        existing = conn.execute("SELECT COUNT(*) FROM users").fetchone()[0]
        if existing > 0:
            return

        now_iso = datetime.now(timezone.utc).isoformat()
        users = [
            ("mira", "Mira", "New York", now_iso),
            ("fern", "Fern", "Porto", now_iso),
            ("sora", "Sora", "Kyoto", now_iso),
            ("elias", "Elias", "Reykjavik", now_iso),
            ("clara", "Clara", "Toronto", now_iso),
        ]
        conn.executemany(
            "INSERT INTO users (id, name, city, created_at) VALUES (?, ?, ?, ?)",
            users,
        )

        seeded_bottles = [
            # Mira's November 2026 & December 2026 journal/ocean bottles (mirrors Screen 3)
            (
                "b-mira-nov24",
                "mira",
                "Mira",
                "New York",
                "Toronto",
                "Sunday Afternoon",
                "Sat by the window with warm tea while rain traced lines down the glass. For the first time in weeks, my shoulders dropped and the noise quieted down.",
                "Calm",
                "ocean",
                None,
                "handwritten",
                "2026-11-24",
                8,
                0,
                "2026-11-24T16:20:00Z",
            ),
            (
                "b-mira-nov19",
                "mira",
                "Mira",
                "New York",
                None,
                "Midnight Train",
                "Everyone on the carriage looked tired, yet someone gave up their seat with a gentle smile. Small kindnesses keep me anchored.",
                "Grateful",
                "private",
                None,
                "handwritten",
                "2026-11-19",
                0,
                0,
                "2026-11-19T23:10:00Z",
            ),
            (
                "b-mira-nov12",
                "mira",
                "Mira",
                "New York",
                "Lisbon",
                "Unfinished Letter",
                "I keep thinking about the version of me from five years ago—how scared she was, and how proud she would be to see us still trying.",
                "Nostalgic",
                "ocean",
                None,
                "handwritten",
                "2026-11-12",
                14,
                0,
                "2026-11-12T20:45:00Z",
            ),
            (
                "b-mira-nov06",
                "mira",
                "Mira",
                "New York",
                None,
                "First Frost",
                "The air smelled like cedar and cold stone this morning. Trying to let this season move slowly instead of rushing through it.",
                "Hopeful",
                "private",
                None,
                "handwritten",
                "2026-11-06",
                0,
                0,
                "2026-11-06T08:15:00Z",
            ),
            (
                "b-mira-nov05",
                "mira",
                "Mira",
                "New York",
                None,
                "Quiet Hours",
                "Turned off all notifications after dinner and read twenty pages by candlelight. Felt like reclaiming a piece of the sky.",
                "Calm",
                "private",
                None,
                "handwritten",
                "2026-11-05",
                0,
                0,
                "2026-11-05T21:30:00Z",
            ),
            (
                "b-mira-nov02",
                "mira",
                "Mira",
                "New York",
                None,
                "Paper Lanterns",
                "Wrote down three worries and folded them away. Not everything needs an immediate answer.",
                "Wonder",
                "private",
                None,
                "handwritten",
                "2026-11-02",
                0,
                0,
                "2026-11-02T19:00:00Z",
            ),
            (
                "b-mira-nov01",
                "mira",
                "Mira",
                "New York",
                None,
                "November Dawn",
                "A soft gold ribbon along the horizon. Hoping this month feels gentler than the last.",
                "Hopeful",
                "private",
                None,
                "handwritten",
                "2026-11-01",
                0,
                0,
                "2026-11-01T07:40:00Z",
            ),
            (
                "b-mira-dec01",
                "mira",
                "Mira",
                "New York",
                "Kyoto",
                "December Lantern",
                "First evening of December. Sending out a quiet wish that whoever finds this bottle finds a moment of peace tonight.",
                "Hopeful",
                "ocean",
                None,
                "handwritten",
                "2026-12-01",
                1,
                0,
                "2026-12-01T21:00:00Z",
            ),
            # Public Ocean bottles from other travelers (mirrors Screens 1, 4, 5)
            (
                "b-fern-porto",
                "fern",
                "Fern",
                "Porto",
                None,
                "For the days in between.",
                "Maybe a meaningful life doesn't have to be a loud one.\n\nLately, it's watering my plants, calling my sister, and noticing the sky on the way home.",
                "Calm",
                "ocean",
                None,
                "handwritten",
                "2026-11-20",
                12,
                0,
                "2026-11-20T18:30:00Z",
            ),
            (
                "b-sora-kyoto",
                "sora",
                "Sora",
                "Kyoto",
                None,
                "Rain on the cedar eaves",
                "Spent the afternoon listening to rain drum on wooden eaves. If you are carrying something heavy today, you are allowed to set it down for an hour and breathe.",
                "Grateful",
                "ocean",
                None,
                "handwritten",
                "2026-11-28",
                4,
                0,
                "2026-11-28T15:10:00Z",
            ),
            (
                "b-elias-reykjavik",
                "elias",
                "Elias",
                "Reykjavik",
                None,
                "Green ribbons overhead",
                "Stepped outside at midnight to check the harbour and caught faint northern lights flickering above the tide. Even in winter, the dark knows how to glow.",
                "Wonder",
                "ocean",
                None,
                "handwritten",
                "2026-11-23",
                9,
                0,
                "2026-11-23T23:50:00Z",
            ),
            (
                "b-clara-toronto",
                "clara",
                "Clara",
                "Toronto",
                None,
                "Halfway through the storm",
                "Moved to a new city alone this autumn. Tonight I cooked soup for one and played an old record—lonely, yes, but strangely brave too.",
                "Reflective",
                "ocean",
                None,
                "handwritten",
                "2026-11-29",
                3,
                0,
                "2026-11-29T20:05:00Z",
            ),
        ]

        conn.executemany(
            """
            INSERT INTO bottles (
                id, author_id, author_name, origin_city, destination_city,
                title, message, feeling, visibility, image_data, ink_style,
                entry_date, days_at_sea, is_flagged, created_at
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
            """,
            seeded_bottles,
        )

        # Two replies to Mira's Sunday Afternoon bottle (mirrors badge "2" in Screen 3)
        seeded_replies = [
            (
                "r-1",
                "b-mira-nov24",
                "clara",
                "Clara",
                "Toronto",
                "Your bottle washed ashore here right after a long shift. Reading about your rain-streaked window made me pause and make tea too. Thank you for the quiet reminder.",
                0,
                "2026-11-26T14:20:00Z",
            ),
            (
                "r-2",
                "b-mira-nov24",
                "fern",
                "Fern",
                "Porto",
                "Rainy Sundays have a magic of their own. Sending warmth across the Atlantic—may the coming week hold that same stillness for you.",
                0,
                "2026-11-28T19:45:00Z",
            ),
        ]
        conn.executemany(
            """
            INSERT INTO replies (
                id, bottle_id, sender_id, sender_name, sender_city, message, is_read, created_at
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
            """,
            seeded_replies,
        )


def serialize_bottle(row: sqlite3.Row, user_id: str, conn: sqlite3.Connection) -> dict[str, Any]:
    bottle_id = row["id"]
    is_author = row["author_id"] == user_id
    reply_count = conn.execute(
        "SELECT COUNT(*) FROM replies WHERE bottle_id = ?", (bottle_id,)
    ).fetchone()[0]
    unread_count = 0
    if is_author:
        unread_count = conn.execute(
            "SELECT COUNT(*) FROM replies WHERE bottle_id = ? AND is_read = 0", (bottle_id,)
        ).fetchone()[0]
    is_bookmarked = (
        conn.execute(
            "SELECT 1 FROM bookmarks WHERE user_id = ? AND bottle_id = ?", (user_id, bottle_id)
        ).fetchone()
        is not None
    )
    has_replied = (
        conn.execute(
            "SELECT 1 FROM replies WHERE bottle_id = ? AND sender_id = ?", (bottle_id, user_id)
        ).fetchone()
        is not None
    )
    return {
        "id": row["id"],
        "author_id": row["author_id"],
        "author_name": row["author_name"],
        "origin_city": row["origin_city"],
        "destination_city": row["destination_city"],
        "title": row["title"],
        "message": row["message"],
        "feeling": row["feeling"],
        "visibility": row["visibility"],
        "image_data": row["image_data"],
        "ink_style": row["ink_style"],
        "entry_date": row["entry_date"],
        "days_at_sea": row["days_at_sea"],
        "created_at": row["created_at"],
        "reply_count": reply_count,
        "unread_count": unread_count,
        "is_bookmarked": is_bookmarked,
        "has_replied": has_replied,
        "is_author": is_author,
    }


class BottleHandler(BaseHTTPRequestHandler):
    server_version = "StarBottle/1.0"

    def log_message(self, format: str, *args: Any) -> None:
        # Clean concise logging
        print(f"[{self.address_string()}] {format % args}")

    def _send_json(self, status: int, payload: Any) -> None:
        body = json.dumps(payload).encode("utf-8")
        self.send_response(status)
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Content-Length", str(len(body)))
        self.send_header("Cache-Control", "no-store")
        self.end_headers()
        self.wfile.write(body)

    def _read_json(self) -> dict[str, Any]:
        length = int(self.headers.get("Content-Length", "0"))
        if length <= 0 or length > MAX_PAYLOAD_BYTES:
            raise ValueError("Invalid or oversized request body")
        raw = self.rfile.read(length)
        data = json.loads(raw.decode("utf-8"))
        if not isinstance(data, dict):
            raise ValueError("Expected JSON object")
        return data

    def do_GET(self) -> None:
        parsed = urlparse(self.path)
        path = parsed.path
        query = parse_qs(parsed.query)

        if path.startswith("/api/"):
            self._handle_api_get(path, query)
            return

        self._serve_static(path)

    def do_POST(self) -> None:
        parsed = urlparse(self.path)
        path = parsed.path
        if not path.startswith("/api/"):
            self._send_json(HTTPStatus.NOT_FOUND, {"error": "Not found"})
            return
        self._handle_api_post(path)

    def do_DELETE(self) -> None:
        parsed = urlparse(self.path)
        path = parsed.path
        query = parse_qs(parsed.query)
        if path.startswith("/api/bottles/"):
            bottle_id = path.removeprefix("/api/bottles/").strip("/")
            user_id = (query.get("user_id") or ["mira"])[0]
            with get_conn() as conn:
                row = conn.execute(
                    "SELECT author_id FROM bottles WHERE id = ?", (bottle_id,)
                ).fetchone()
                if not row:
                    self._send_json(HTTPStatus.NOT_FOUND, {"error": "Bottle not found"})
                    return
                if row["author_id"] != user_id:
                    self._send_json(HTTPStatus.FORBIDDEN, {"error": "Only author can delete"})
                    return
                conn.execute("DELETE FROM bottles WHERE id = ?", (bottle_id,))
            self._send_json(HTTPStatus.OK, {"deleted": True})
            return
        self._send_json(HTTPStatus.NOT_FOUND, {"error": "Not found"})

    def _handle_api_get(self, path: str, query: dict[str, list[str]]) -> None:
        user_id = (query.get("user_id") or ["mira"])[0]

        if path == "/api/health":
            self._send_json(HTTPStatus.OK, {"ok": True})
            return

        if path == "/api/users":
            with get_conn() as conn:
                rows = conn.execute(
                    "SELECT id, name, city, created_at FROM users ORDER BY created_at ASC"
                ).fetchall()
                return self._send_json(
                    HTTPStatus.OK,
                    {"users": [dict(r) for r in rows]},
                )

        if path == "/api/bottles/mine":
            month = (query.get("month") or [""])[0].strip()  # YYYY-MM optional
            with get_conn() as conn:
                if month:
                    own_rows = conn.execute(
                        """
                        SELECT * FROM bottles
                        WHERE author_id = ? AND entry_date LIKE ?
                        ORDER BY entry_date DESC, created_at DESC
                        """,
                        (user_id, f"{month}%"),
                    ).fetchall()
                else:
                    own_rows = conn.execute(
                        """
                        SELECT * FROM bottles
                        WHERE author_id = ?
                        ORDER BY entry_date DESC, created_at DESC
                        """,
                        (user_id,),
                    ).fetchall()

                saved_rows = conn.execute(
                    """
                    SELECT b.* FROM bottles b
                    INNER JOIN bookmarks bm ON bm.bottle_id = b.id
                    WHERE bm.user_id = ? AND b.author_id != ? AND b.is_flagged = 0
                    ORDER BY bm.created_at DESC
                    """,
                    (user_id, user_id),
                ).fetchall()

                all_own_dates = conn.execute(
                    "SELECT entry_date FROM bottles WHERE author_id = ?",
                    (user_id,),
                ).fetchall()

                return self._send_json(
                    HTTPStatus.OK,
                    {
                        "bottles": [serialize_bottle(r, user_id, conn) for r in own_rows],
                        "saved": [serialize_bottle(r, user_id, conn) for r in saved_rows],
                        "all_dates": sorted({r["entry_date"] for r in all_own_dates}),
                    },
                )

        if path == "/api/bottles/drift":
            exclude_id = (query.get("exclude_id") or [""])[0]
            with get_conn() as conn:
                rows = conn.execute(
                    """
                    SELECT b.* FROM bottles b
                    WHERE b.visibility = 'ocean'
                      AND b.author_id != ?
                      AND b.is_flagged = 0
                      AND b.claimed_by IS NULL
                      AND b.id != ?
                      AND b.id NOT IN (
                          SELECT bottle_id FROM tossed_back WHERE user_id = ?
                      )
                    ORDER BY
                      CASE WHEN b.id = 'b-fern-porto' THEN 0 ELSE 1 END,
                      b.created_at DESC
                    """,
                    (user_id, exclude_id, user_id),
                ).fetchall()

                if not rows:
                    # Reset tossed_back cycle if user explored all bottles
                    conn.execute("DELETE FROM tossed_back WHERE user_id = ?", (user_id,))
                    rows = conn.execute(
                        """
                        SELECT b.* FROM bottles b
                        WHERE b.visibility = 'ocean'
                          AND b.author_id != ?
                          AND b.is_flagged = 0
                          AND b.claimed_by IS NULL
                          AND b.id != ?
                        ORDER BY b.created_at DESC
                        """,
                        (user_id, exclude_id),
                    ).fetchall()

                bottles = [serialize_bottle(r, user_id, conn) for r in rows]
                return self._send_json(HTTPStatus.OK, {"bottles": bottles})

        if path.startswith("/api/bottles/"):
            bottle_id = path.removeprefix("/api/bottles/").strip("/")
            with get_conn() as conn:
                row = conn.execute(
                    "SELECT * FROM bottles WHERE id = ?", (bottle_id,)
                ).fetchone()
                if not row:
                    self._send_json(HTTPStatus.NOT_FOUND, {"error": "Bottle not found"})
                    return
                if row["visibility"] == "private" and row["author_id"] != user_id:
                    self._send_json(HTTPStatus.FORBIDDEN, {"error": "This bottle is private"})
                    return

                bottle_data = serialize_bottle(row, user_id, conn)
                # Privacy rule: "Only sender can read this"
                # Original bottle author sees all replies; a responder only sees their own sent reply.
                if row["author_id"] == user_id:
                    reply_rows = conn.execute(
                        """
                        SELECT id, sender_id, sender_name, sender_city, message, is_read, created_at
                        FROM replies WHERE bottle_id = ?
                        ORDER BY created_at DESC
                        """,
                        (bottle_id,),
                    ).fetchall()
                else:
                    reply_rows = conn.execute(
                        """
                        SELECT id, sender_id, sender_name, sender_city, message, is_read, created_at
                        FROM replies WHERE bottle_id = ? AND sender_id = ?
                        ORDER BY created_at DESC
                        """,
                        (bottle_id, user_id),
                    ).fetchall()

                bottle_data["replies"] = [dict(r) for r in reply_rows]
                return self._send_json(HTTPStatus.OK, {"bottle": bottle_data})

        self._send_json(HTTPStatus.NOT_FOUND, {"error": "Unknown endpoint"})

    def _handle_api_post(self, path: str) -> None:
        try:
            body = self._read_json()
        except Exception as exc:
            self._send_json(HTTPStatus.BAD_REQUEST, {"error": str(exc)})
            return

        if path == "/api/users":
            name = str(body.get("name", "")).strip()[:40]
            city = str(body.get("city", "By the sea")).strip()[:40] or "By the sea"
            if not name:
                self._send_json(HTTPStatus.BAD_REQUEST, {"error": "Name is required"})
                return
            user_id = f"u-{uuid.uuid4().hex[:8]}"
            now_iso = datetime.now(timezone.utc).isoformat()
            with get_conn() as conn:
                conn.execute(
                    "INSERT INTO users (id, name, city, created_at) VALUES (?, ?, ?, ?)",
                    (user_id, name, city, now_iso),
                )
            self._send_json(
                HTTPStatus.CREATED,
                {"user": {"id": user_id, "name": name, "city": city, "created_at": now_iso}},
            )
            return

        if path == "/api/bottles":
            user_id = str(body.get("user_id", "mira")).strip()
            title = str(body.get("title", "")).strip()[:MAX_TITLE_LEN]
            message = str(body.get("message", "")).strip()
            visibility = str(body.get("visibility", "ocean")).strip().lower()
            feeling = str(body.get("feeling", "Calm")).strip()[:30] or "Calm"
            origin_city = str(body.get("origin_city", "")).strip()[:40]
            ink_style = str(body.get("ink_style", "handwritten")).strip()[:20] or "handwritten"
            image_data = body.get("image_data")
            entry_date = str(body.get("entry_date", "")).strip()

            if visibility not in ("private", "ocean"):
                self._send_json(HTTPStatus.BAD_REQUEST, {"error": "Invalid visibility"})
                return
            if not message:
                self._send_json(HTTPStatus.BAD_REQUEST, {"error": "Message cannot be empty"})
                return
            if len(message) > MAX_MESSAGE_LEN:
                self._send_json(
                    HTTPStatus.BAD_REQUEST,
                    {"error": f"Message exceeds {MAX_MESSAGE_LEN} characters"},
                )
                return
            if not title:
                title = "Untitled Star"
            if not entry_date:
                entry_date = datetime.now().strftime("%Y-%m-%d")
            if image_data is not None and (
                not isinstance(image_data, str) or not image_data.startswith("data:image/")
            ):
                image_data = None

            with get_conn() as conn:
                user_row = conn.execute(
                    "SELECT id, name, city FROM users WHERE id = ?", (user_id,)
                ).fetchone()
                if not user_row:
                    self._send_json(HTTPStatus.NOT_FOUND, {"error": "User not found"})
                    return

                bottle_id = f"b-{uuid.uuid4().hex[:10]}"
                now_iso = datetime.now(timezone.utc).isoformat()
                city = origin_city or user_row["city"]
                conn.execute(
                    """
                    INSERT INTO bottles (
                        id, author_id, author_name, origin_city, destination_city,
                        title, message, feeling, visibility, image_data, ink_style,
                        entry_date, days_at_sea, is_flagged, created_at
                    ) VALUES (?, ?, ?, ?, NULL, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?)
                    """,
                    (
                        bottle_id,
                        user_row["id"],
                        user_row["name"],
                        city,
                        title,
                        message,
                        feeling,
                        visibility,
                        image_data,
                        ink_style,
                        entry_date,
                        1 if visibility == "ocean" else 0,
                        now_iso,
                    ),
                )
                row = conn.execute(
                    "SELECT * FROM bottles WHERE id = ?", (bottle_id,)
                ).fetchone()
                return self._send_json(
                    HTTPStatus.CREATED,
                    {"bottle": serialize_bottle(row, user_id, conn)},
                )

        parts = [p for p in path.split("/") if p]
        # /api/bottles/<id>/<action>
        if len(parts) == 4 and parts[0] == "api" and parts[1] == "bottles":
            bottle_id, action = parts[2], parts[3]
            user_id = str(body.get("user_id", "mira")).strip()

            with get_conn() as conn:
                bottle = conn.execute(
                    "SELECT * FROM bottles WHERE id = ?", (bottle_id,)
                ).fetchone()
                if not bottle:
                    self._send_json(HTTPStatus.NOT_FOUND, {"error": "Bottle not found"})
                    return

                if action == "reply":
                    if bottle["visibility"] != "ocean":
                        self._send_json(
                            HTTPStatus.FORBIDDEN, {"error": "Cannot reply to a private bottle"}
                        )
                        return
                    reply_msg = str(body.get("message", "")).strip()
                    if not reply_msg or len(reply_msg) > MAX_MESSAGE_LEN:
                        self._send_json(
                            HTTPStatus.BAD_REQUEST,
                            {"error": f"Reply must be 1–{MAX_MESSAGE_LEN} characters"},
                        )
                        return
                    sender = conn.execute(
                        "SELECT id, name, city FROM users WHERE id = ?", (user_id,)
                    ).fetchone()
                    if not sender:
                        self._send_json(HTTPStatus.NOT_FOUND, {"error": "Sender not found"})
                        return
                    if bottle["claimed_by"] and bottle["claimed_by"] != sender["id"]:
                        self._send_json(
                            HTTPStatus.CONFLICT,
                            {"error": "This bottle has already been answered by another traveler"},
                        )
                        return
                    reply_id = f"r-{uuid.uuid4().hex[:10]}"
                    now_iso = datetime.now(timezone.utc).isoformat()
                    conn.execute(
                        """
                        INSERT INTO replies (
                            id, bottle_id, sender_id, sender_name, sender_city, message, is_read, created_at
                        ) VALUES (?, ?, ?, ?, ?, ?, 0, ?)
                        """,
                        (
                            reply_id,
                            bottle_id,
                            sender["id"],
                            sender["name"],
                            sender["city"],
                            reply_msg,
                            now_iso,
                        ),
                    )
                    # Mark bottle as claimed 1-on-1 and record destination city
                    dest = bottle["destination_city"] or sender["city"]
                    conn.execute(
                        "UPDATE bottles SET claimed_by = ?, destination_city = ? WHERE id = ?",
                        (sender["id"], dest, bottle_id),
                    )
                    return self._send_json(
                        HTTPStatus.CREATED,
                        {
                            "reply": {
                                "id": reply_id,
                                "bottle_id": bottle_id,
                                "sender_id": sender["id"],
                                "sender_name": sender["name"],
                                "sender_city": sender["city"],
                                "message": reply_msg,
                                "created_at": now_iso,
                            }
                        },
                    )

                if action == "bookmark":
                    existing = conn.execute(
                        "SELECT 1 FROM bookmarks WHERE user_id = ? AND bottle_id = ?",
                        (user_id, bottle_id),
                    ).fetchone()
                    if existing:
                        conn.execute(
                            "DELETE FROM bookmarks WHERE user_id = ? AND bottle_id = ?",
                            (user_id, bottle_id),
                        )
                        bookmarked = False
                    else:
                        conn.execute(
                            "INSERT INTO bookmarks (user_id, bottle_id, created_at) VALUES (?, ?, ?)",
                            (user_id, bottle_id, datetime.now(timezone.utc).isoformat()),
                        )
                        bookmarked = True
                    return self._send_json(HTTPStatus.OK, {"bookmarked": bookmarked})

                if action == "toss":
                    conn.execute(
                        "INSERT OR IGNORE INTO tossed_back (user_id, bottle_id, created_at) VALUES (?, ?, ?)",
                        (user_id, bottle_id, datetime.now(timezone.utc).isoformat()),
                    )
                    return self._send_json(HTTPStatus.OK, {"tossed": True})

                if action == "flag":
                    conn.execute("UPDATE bottles SET is_flagged = 1 WHERE id = ?", (bottle_id,))
                    return self._send_json(HTTPStatus.OK, {"flagged": True})

                if action == "read":
                    if bottle["author_id"] == user_id:
                        conn.execute(
                            "UPDATE replies SET is_read = 1 WHERE bottle_id = ?", (bottle_id,)
                        )
                    return self._send_json(HTTPStatus.OK, {"read": True})

        self._send_json(HTTPStatus.NOT_FOUND, {"error": "Unknown endpoint"})

    def _serve_static(self, path: str) -> None:
        rel = "index.html" if path in ("", "/") else path.lstrip("/")
        if rel not in ALLOWED_STATIC_FILES:
            rel = "index.html"
        target = (STATIC_DIR / rel).resolve()
        if not str(target).startswith(str(STATIC_DIR.resolve())) or not target.is_file():
            self.send_error(HTTPStatus.NOT_FOUND, "Static file not found")
            return
        ctype, _ = mimetypes.guess_type(str(target))
        data = target.read_bytes()
        self.send_response(HTTPStatus.OK)
        self.send_header("Content-Type", ctype or "application/octet-stream")
        self.send_header("Content-Length", str(len(data)))
        self.end_headers()
        self.wfile.write(data)


def main() -> None:
    init_db()
    port = int(os.environ.get("PORT", "8765"))
    server = ThreadingHTTPServer(("127.0.0.1", port), BottleHandler)
    print(f"Star Bottle server running at http://127.0.0.1:{port}")
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        print("\nShutting down Star Bottle server...")
        server.server_close()


if __name__ == "__main__":
    main()
