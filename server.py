#!/usr/bin/env python3
"""
TypeSite — Minimalist Monkeytype-style 50-word competitive typing arena.
Zero external dependencies (Python 3 standard library + SQLite).

Usage:
    python3 server.py [--host 0.0.0.0] [--port 8000]
"""

from __future__ import annotations

import argparse
import hashlib
import hmac
import json
import mimetypes
import os
import re
import secrets
import signal
import socket
import sqlite3
import threading
import time
from datetime import datetime, timedelta, timezone
from http import cookies
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from urllib.parse import parse_qs, urlparse

from words import generate_words

BASE_DIR = Path(__file__).resolve().parent
PUBLIC_DIR = BASE_DIR / "public"
DATA_DIR = BASE_DIR / "data"
DB_PATH = Path(os.environ.get("TYPESITE_DB_PATH", str(DATA_DIR / "typesite.db"))).expanduser().resolve()
BACKUP_RETENTION_DAYS = 14

SESSION_COOKIE = "typesite_session"
SESSION_TTL_DAYS = 30
WORD_COUNT = 50
MIN_ACCURACY_FOR_LEADERBOARD = 75.0
MAX_PLAUSIBLE_WPM = 260.0
MIN_PLAUSIBLE_SECONDS = 4.0

USERNAME_RE = re.compile(r"^[a-zA-Z0-9_.-]{2,24}$")


def utc_now_iso() -> str:
    return datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")


def get_db() -> sqlite3.Connection:
    DB_PATH.parent.mkdir(parents=True, exist_ok=True)
    conn = sqlite3.connect(DB_PATH, timeout=10.0)
    conn.row_factory = sqlite3.Row
    conn.execute("PRAGMA journal_mode=WAL;")
    conn.execute("PRAGMA synchronous=FULL;")
    conn.execute("PRAGMA busy_timeout=10000;")
    conn.execute("PRAGMA foreign_keys=ON;")
    return conn


def checkpoint_db() -> None:
    """Flush WAL frames into the main SQLite file for a clean shutdown."""
    if not DB_PATH.exists():
        return
    try:
        with get_db() as conn:
            conn.execute("PRAGMA wal_checkpoint(TRUNCATE);")
    except sqlite3.Error as exc:
        print(f"Warning: WAL checkpoint skipped: {exc}")


def backup_db() -> Path | None:
    """Create a consistent hot backup using SQLite's online backup API (once per day)."""
    if not DB_PATH.exists():
        return None
    backup_dir = DB_PATH.parent / "backups"
    backup_dir.mkdir(parents=True, exist_ok=True)
    today = datetime.now(timezone.utc).strftime("%Y-%m-%d")
    dest = backup_dir / f"typesite-{today}.db"
    tmp = backup_dir / f".typesite-{today}.db.tmp"
    try:
        with get_db() as src, sqlite3.connect(tmp) as dst:
            src.backup(dst)
        tmp.replace(dest)
        backups = sorted(backup_dir.glob("typesite-*.db"), reverse=True)
        for old in backups[BACKUP_RETENTION_DAYS:]:
            old.unlink(missing_ok=True)
        return dest
    except sqlite3.Error as exc:
        tmp.unlink(missing_ok=True)
        print(f"Warning: DB backup failed: {exc}")
        return None


def start_daily_backup_thread(stop_event: threading.Event) -> threading.Thread:
    def _loop() -> None:
        while not stop_event.wait(6 * 3600):
            backup_db()

    t = threading.Thread(target=_loop, daemon=True, name="db-backup")
    t.start()
    return t


def init_db() -> None:
    with get_db() as conn:
        conn.executescript(
            """
            CREATE TABLE IF NOT EXISTS users (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                username TEXT NOT NULL UNIQUE COLLATE NOCASE,
                display_name TEXT NOT NULL,
                password_hash TEXT NOT NULL,
                password_salt TEXT NOT NULL,
                created_at TEXT NOT NULL
            );

            CREATE TABLE IF NOT EXISTS sessions (
                token TEXT PRIMARY KEY,
                user_id INTEGER NOT NULL,
                created_at TEXT NOT NULL,
                expires_at TEXT NOT NULL,
                FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
            );

            CREATE TABLE IF NOT EXISTS issued_tests (
                token TEXT PRIMARY KEY,
                words_json TEXT NOT NULL,
                issued_at REAL NOT NULL,
                used INTEGER NOT NULL DEFAULT 0
            );

            CREATE TABLE IF NOT EXISTS attempts (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                user_id INTEGER NOT NULL,
                wpm REAL NOT NULL,
                raw_wpm REAL NOT NULL,
                accuracy REAL NOT NULL,
                elapsed_sec REAL NOT NULL,
                correct_chars INTEGER NOT NULL,
                incorrect_chars INTEGER NOT NULL,
                extra_chars INTEGER NOT NULL,
                missed_chars INTEGER NOT NULL,
                qualified INTEGER NOT NULL DEFAULT 1,
                created_at TEXT NOT NULL,
                FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
            );

            CREATE INDEX IF NOT EXISTS idx_attempts_user_wpm
                ON attempts(user_id, qualified, wpm DESC);
            CREATE INDEX IF NOT EXISTS idx_attempts_created
                ON attempts(created_at DESC);
            CREATE INDEX IF NOT EXISTS idx_sessions_user
                ON sessions(user_id);
            """
        )


def hash_password(password: str, salt_hex: str | None = None) -> tuple[str, str]:
    if salt_hex is None:
        salt_hex = secrets.token_hex(16)
    dk = hashlib.pbkdf2_hmac(
        "sha256",
        password.encode("utf-8"),
        bytes.fromhex(salt_hex),
        200_000,
    )
    return dk.hex(), salt_hex


def verify_password(password: str, expected_hash: str, salt_hex: str) -> bool:
    actual_hash, _ = hash_password(password, salt_hex)
    return hmac.compare_digest(actual_hash, expected_hash)


def score_typed_words(target_words: list[str], typed_words: list[str], elapsed_sec: float) -> dict:
    """Authoritative server-side scoring of a 50-word test."""
    correct_chars = 0
    incorrect_chars = 0
    extra_chars = 0
    missed_chars = 0
    total_typed_chars = 0

    for idx, target in enumerate(target_words):
        typed = typed_words[idx] if idx < len(typed_words) else ""
        total_typed_chars += len(typed)
        word_perfect = typed == target

        min_len = min(len(target), len(typed))
        for i in range(min_len):
            if typed[i] == target[i]:
                correct_chars += 1
            else:
                incorrect_chars += 1

        if len(typed) > len(target):
            extra_chars += len(typed) - len(target)
        elif len(typed) < len(target):
            missed_chars += len(target) - len(typed)

        # Space between words counts toward correct chars when word is correct (standard Monkeytype rule)
        if idx < len(target_words) - 1:
            if idx < len(typed_words) - 1 or (idx == len(typed_words) - 1 and len(typed) > 0):
                total_typed_chars += 1
                if word_perfect:
                    correct_chars += 1

    minutes = elapsed_sec / 60.0
    wpm = round((correct_chars / 5.0) / minutes, 1) if minutes > 0 else 0.0
    raw_wpm = round((total_typed_chars / 5.0) / minutes, 1) if minutes > 0 else 0.0

    denom = correct_chars + incorrect_chars + extra_chars + missed_chars
    accuracy = round((correct_chars / denom) * 100.0, 1) if denom > 0 else 0.0
    qualified = 1 if accuracy >= MIN_ACCURACY_FOR_LEADERBOARD and wpm <= MAX_PLAUSIBLE_WPM else 0

    return {
        "wpm": wpm,
        "raw_wpm": raw_wpm,
        "accuracy": accuracy,
        "elapsed_sec": round(elapsed_sec, 2),
        "correct_chars": correct_chars,
        "incorrect_chars": incorrect_chars,
        "extra_chars": extra_chars,
        "missed_chars": missed_chars,
        "qualified": qualified,
    }


def get_leaderboard_rows(conn: sqlite3.Connection, scope: str = "all") -> list[dict]:
    """Return ranked best-per-user leaderboard for 'all' or 'week'."""
    where_time = ""
    params: list = []
    if scope == "week":
        cutoff = (datetime.now(timezone.utc) - timedelta(days=7)).strftime("%Y-%m-%dT%H:%M:%SZ")
        where_time = "AND a.created_at >= ?"
        params.append(cutoff)

    # Best qualified attempt per user (ties broken by higher accuracy, then earlier timestamp)
    rows = conn.execute(
        f"""
        WITH ranked AS (
            SELECT
                a.id,
                a.user_id,
                a.wpm,
                a.raw_wpm,
                a.accuracy,
                a.elapsed_sec,
                a.created_at,
                ROW_NUMBER() OVER (
                    PARTITION BY a.user_id
                    ORDER BY a.wpm DESC, a.accuracy DESC, a.created_at ASC
                ) AS rn
            FROM attempts a
            WHERE a.qualified = 1 {where_time}
        ),
        stats AS (
            SELECT
                a.user_id,
                COUNT(*) AS attempts_count,
                ROUND(AVG(a.wpm), 1) AS avg_wpm,
                ROUND(AVG(a.accuracy), 1) AS avg_accuracy
            FROM attempts a
            WHERE a.qualified = 1 {where_time}
            GROUP BY a.user_id
        )
        SELECT
            u.id AS user_id,
            u.username,
            u.display_name,
            r.wpm AS best_wpm,
            r.raw_wpm,
            r.accuracy AS best_accuracy,
            r.elapsed_sec,
            r.created_at AS best_at,
            s.attempts_count,
            s.avg_wpm,
            s.avg_accuracy
        FROM ranked r
        JOIN users u ON u.id = r.user_id
        JOIN stats s ON s.user_id = r.user_id
        WHERE r.rn = 1
        ORDER BY r.wpm DESC, r.accuracy DESC, r.created_at ASC
        """,
        params + params,
    ).fetchall()

    board = []
    for i, row in enumerate(rows, start=1):
        d = dict(row)
        d["rank"] = i
        board.append(d)
    return board


def get_user_rank_info(conn: sqlite3.Connection, user_id: int) -> dict:
    board = get_leaderboard_rows(conn, "all")
    total = len(board)
    for idx, entry in enumerate(board):
        if entry["user_id"] == user_id:
            next_ahead = board[idx - 1] if idx > 0 else None
            return {
                "rank": entry["rank"],
                "total_ranked": total,
                "best_wpm": entry["best_wpm"],
                "next_ahead": (
                    {
                        "display_name": next_ahead["display_name"],
                        "username": next_ahead["username"],
                        "wpm": next_ahead["best_wpm"],
                        "gap": round(next_ahead["best_wpm"] - entry["best_wpm"], 1),
                    }
                    if next_ahead
                    else None
                ),
            }
    return {"rank": None, "total_ranked": total, "best_wpm": None, "next_ahead": None}


class TypeSiteHandler(BaseHTTPRequestHandler):
    server_version = "TypeSite/1.0"

    def log_message(self, format: str, *args) -> None:
        # Compact clean request logging
        timestamp = datetime.now().strftime("%H:%M:%S")
        print(f"[{timestamp}] {self.address_string()} - {format % args}")

    # --- Helpers ---
    def _send_json(self, status: int, payload: dict, extra_headers: list[tuple[str, str]] | None = None) -> None:
        body = json.dumps(payload).encode("utf-8")
        self.send_response(status)
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Content-Length", str(len(body)))
        self.send_header("Cache-Control", "no-store")
        if extra_headers:
            for k, v in extra_headers:
                self.send_header(k, v)
        self.end_headers()
        self.wfile.write(body)

    def _read_json(self) -> dict | None:
        try:
            length = int(self.headers.get("Content-Length", "0"))
        except ValueError:
            return None
        if length <= 0 or length > 256_000:
            return None
        raw = self.rfile.read(length)
        try:
            data = json.loads(raw.decode("utf-8"))
            return data if isinstance(data, dict) else None
        except (UnicodeDecodeError, json.JSONDecodeError):
            return None

    def _get_session_token(self) -> str | None:
        raw_cookie = self.headers.get("Cookie")
        if not raw_cookie:
            return None
        jar = cookies.SimpleCookie()
        try:
            jar.load(raw_cookie)
        except cookies.CookieError:
            return None
        morsel = jar.get(SESSION_COOKIE)
        return morsel.value if morsel else None

    def _get_current_user(self, conn: sqlite3.Connection) -> dict | None:
        token = self._get_session_token()
        if not token:
            return None
        row = conn.execute(
            """
            SELECT u.id, u.username, u.display_name, u.created_at, s.expires_at
            FROM sessions s
            JOIN users u ON u.id = s.user_id
            WHERE s.token = ?
            """,
            (token,),
        ).fetchone()
        if not row:
            return None
        if row["expires_at"] < utc_now_iso():
            conn.execute("DELETE FROM sessions WHERE token = ?", (token,))
            return None
        return {
            "id": row["id"],
            "username": row["username"],
            "display_name": row["display_name"],
            "created_at": row["created_at"],
        }

    def _create_session_cookie(self, conn: sqlite3.Connection, user_id: int) -> tuple[str, str]:
        token = secrets.token_urlsafe(32)
        now = utc_now_iso()
        expires = (datetime.now(timezone.utc) + timedelta(days=SESSION_TTL_DAYS)).strftime("%Y-%m-%dT%H:%M:%SZ")
        conn.execute(
            "INSERT INTO sessions (token, user_id, created_at, expires_at) VALUES (?, ?, ?, ?)",
            (token, user_id, now, expires),
        )
        max_age = SESSION_TTL_DAYS * 86400
        cookie_val = f"{SESSION_COOKIE}={token}; Path=/; HttpOnly; SameSite=Lax; Max-Age={max_age}"
        return ("Set-Cookie", cookie_val)

    def _clear_session_cookie(self) -> tuple[str, str]:
        return ("Set-Cookie", f"{SESSION_COOKIE}=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0")

    # --- Routing ---
    def do_GET(self) -> None:
        parsed = urlparse(self.path)
        path = parsed.path

        if path == "/api/auth/me":
            self._handle_me()
        elif path == "/api/leaderboard":
            qs = parse_qs(parsed.query)
            scope = qs.get("scope", ["all"])[0]
            self._handle_leaderboard(scope)
        elif path == "/api/recent":
            self._handle_recent()
        elif path.startswith("/api/users/"):
            username = path[len("/api/users/"):].strip("/")
            self._handle_user_profile(username)
        elif path == "/api/health":
            self._send_json(200, {"ok": True})
        else:
            self._serve_static(path)

    def do_POST(self) -> None:
        parsed = urlparse(self.path)
        path = parsed.path

        if path == "/api/auth/register":
            self._handle_register()
        elif path == "/api/auth/login":
            self._handle_login()
        elif path == "/api/auth/logout":
            self._handle_logout()
        elif path == "/api/tests/start":
            self._handle_start_test()
        elif path == "/api/tests/submit":
            self._handle_submit_test()
        else:
            self._send_json(404, {"error": "Not found"})

    # --- Static files ---
    def _serve_static(self, req_path: str) -> None:
        if req_path in ("/", ""):
            rel = "index.html"
        else:
            rel = req_path.lstrip("/")

        target = (PUBLIC_DIR / rel).resolve()
        try:
            target.relative_to(PUBLIC_DIR.resolve())
        except ValueError:
            self.send_error(403, "Forbidden")
            return

        if not target.is_file():
            # SPA fallback for unknown non-API paths
            target = PUBLIC_DIR / "index.html"
            if not target.is_file():
                self.send_error(404, "Not found")
                return

        mime, _ = mimetypes.guess_type(str(target))
        content_type = mime or "application/octet-stream"
        if content_type.startswith("text/") or content_type in ("application/javascript", "application/json"):
            content_type += "; charset=utf-8"

        data = target.read_bytes()
        self.send_response(200)
        self.send_header("Content-Type", content_type)
        self.send_header("Content-Length", str(len(data)))
        self.send_header("Cache-Control", "no-cache")
        self.end_headers()
        self.wfile.write(data)

    # --- Auth Endpoints ---
    def _handle_me(self) -> None:
        with get_db() as conn:
            user = self._get_current_user(conn)
            if not user:
                self._send_json(200, {"user": None})
                return
            rank_info = get_user_rank_info(conn, user["id"])
            stats_row = conn.execute(
                """
                SELECT
                    COUNT(*) AS total_attempts,
                    ROUND(MAX(CASE WHEN qualified = 1 THEN wpm END), 1) AS best_wpm,
                    ROUND(AVG(CASE WHEN qualified = 1 THEN wpm END), 1) AS avg_wpm,
                    ROUND(AVG(CASE WHEN qualified = 1 THEN accuracy END), 1) AS avg_accuracy
                FROM attempts
                WHERE user_id = ?
                """,
                (user["id"],),
            ).fetchone()
            self._send_json(
                200,
                {
                    "user": {
                        **user,
                        "rank": rank_info["rank"],
                        "total_ranked": rank_info["total_ranked"],
                        "next_ahead": rank_info["next_ahead"],
                        "total_attempts": stats_row["total_attempts"] or 0,
                        "best_wpm": stats_row["best_wpm"],
                        "avg_wpm": stats_row["avg_wpm"],
                        "avg_accuracy": stats_row["avg_accuracy"],
                    }
                },
            )

    def _handle_register(self) -> None:
        body = self._read_json()
        if not body:
            self._send_json(400, {"error": "Invalid JSON body."})
            return

        username = str(body.get("username", "")).strip()
        display_name = str(body.get("display_name", "")).strip() or username
        password = str(body.get("password", ""))

        if not USERNAME_RE.match(username):
            self._send_json(400, {"error": "Username must be 2–24 characters (letters, numbers, _, ., -)."})
            return
        if len(display_name) > 32:
            self._send_json(400, {"error": "Display name must be 32 characters or fewer."})
            return
        if len(password) < 4:
            self._send_json(400, {"error": "Password must be at least 4 characters."})
            return

        pw_hash, pw_salt = hash_password(password)
        now = utc_now_iso()

        with get_db() as conn:
            existing = conn.execute(
                "SELECT id FROM users WHERE username = ?", (username,)
            ).fetchone()
            if existing:
                self._send_json(409, {"error": "That username is already taken."})
                return

            cur = conn.execute(
                """
                INSERT INTO users (username, display_name, password_hash, password_salt, created_at)
                VALUES (?, ?, ?, ?, ?)
                """,
                (username, display_name, pw_hash, pw_salt, now),
            )
            user_id = cur.lastrowid
            cookie_hdr = self._create_session_cookie(conn, user_id)

        self._send_json(
            201,
            {
                "user": {
                    "id": user_id,
                    "username": username,
                    "display_name": display_name,
                    "created_at": now,
                    "rank": None,
                    "total_attempts": 0,
                    "best_wpm": None,
                    "avg_wpm": None,
                    "avg_accuracy": None,
                }
            },
            extra_headers=[cookie_hdr],
        )

    def _handle_login(self) -> None:
        body = self._read_json()
        if not body:
            self._send_json(400, {"error": "Invalid JSON body."})
            return

        username = str(body.get("username", "")).strip()
        password = str(body.get("password", ""))
        if not username or not password:
            self._send_json(400, {"error": "Username and password are required."})
            return

        with get_db() as conn:
            row = conn.execute(
                "SELECT id, username, display_name, password_hash, password_salt, created_at FROM users WHERE username = ?",
                (username,),
            ).fetchone()
            if not row or not verify_password(password, row["password_hash"], row["password_salt"]):
                self._send_json(401, {"error": "Invalid username or password."})
                return

            cookie_hdr = self._create_session_cookie(conn, row["id"])
            rank_info = get_user_rank_info(conn, row["id"])

        self._send_json(
            200,
            {
                "user": {
                    "id": row["id"],
                    "username": row["username"],
                    "display_name": row["display_name"],
                    "created_at": row["created_at"],
                    "rank": rank_info["rank"],
                    "best_wpm": rank_info["best_wpm"],
                }
            },
            extra_headers=[cookie_hdr],
        )

    def _handle_logout(self) -> None:
        token = self._get_session_token()
        if token:
            with get_db() as conn:
                conn.execute("DELETE FROM sessions WHERE token = ?", (token,))
        self._send_json(200, {"ok": True}, extra_headers=[self._clear_session_cookie()])

    # --- Test Endpoints ---
    def _handle_start_test(self) -> None:
        words = generate_words(WORD_COUNT)
        token = secrets.token_urlsafe(18)
        now = time.time()
        with get_db() as conn:
            # Prune expired unused tokens older than 2 hours
            conn.execute("DELETE FROM issued_tests WHERE issued_at < ?", (now - 7200,))
            conn.execute(
                "INSERT INTO issued_tests (token, words_json, issued_at, used) VALUES (?, ?, ?, 0)",
                (token, json.dumps(words), now),
            )
        self._send_json(
            200,
            {
                "test_token": token,
                "word_count": WORD_COUNT,
                "words": words,
            },
        )

    def _handle_submit_test(self) -> None:
        body = self._read_json()
        if not body:
            self._send_json(400, {"error": "Invalid JSON body."})
            return

        test_token = str(body.get("test_token", "")).strip()
        typed_words = body.get("typed_words")
        elapsed_sec = body.get("elapsed_sec")

        if not test_token or not isinstance(typed_words, list) or not isinstance(elapsed_sec, (int, float)):
            self._send_json(400, {"error": "Missing test_token, typed_words, or elapsed_sec."})
            return

        elapsed_sec = float(elapsed_sec)
        if elapsed_sec < MIN_PLAUSIBLE_SECONDS or elapsed_sec > 3600:
            self._send_json(400, {"error": "Test duration out of valid range."})
            return

        typed_words_clean = [str(w)[:64] for w in typed_words[:WORD_COUNT]]

        with get_db() as conn:
            user = self._get_current_user(conn)
            test_row = conn.execute(
                "SELECT token, words_json, issued_at, used FROM issued_tests WHERE token = ?",
                (test_token,),
            ).fetchone()
            if not test_row:
                self._send_json(404, {"error": "Test session expired or invalid. Start a fresh test."})
                return

            target_words = json.loads(test_row["words_json"])
            wall_elapsed = time.time() - float(test_row["issued_at"])
            # Allow slight timer drift, but block impossible time-travel claims
            if elapsed_sec > wall_elapsed + 5.0:
                elapsed_sec = max(MIN_PLAUSIBLE_SECONDS, wall_elapsed)

            result = score_typed_words(target_words, typed_words_clean, elapsed_sec)

            # Guest mode: return authoritative score without consuming token so they can log in & save it!
            if not user:
                self._send_json(
                    200,
                    {
                        "saved": False,
                        "result": result,
                        "message": "Sign in or create an account to save this score to the leaderboard.",
                    },
                )
                return

            if test_row["used"]:
                self._send_json(409, {"error": "This test attempt was already submitted."})
                return

            # Capture previous rank & PB before saving
            prev_rank_info = get_user_rank_info(conn, user["id"])
            prev_best = prev_rank_info["best_wpm"]
            prev_rank = prev_rank_info["rank"]

            conn.execute("UPDATE issued_tests SET used = 1 WHERE token = ?", (test_token,))
            now = utc_now_iso()
            cur = conn.execute(
                """
                INSERT INTO attempts (
                    user_id, wpm, raw_wpm, accuracy, elapsed_sec,
                    correct_chars, incorrect_chars, extra_chars, missed_chars,
                    qualified, created_at
                )
                VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                """,
                (
                    user["id"],
                    result["wpm"],
                    result["raw_wpm"],
                    result["accuracy"],
                    result["elapsed_sec"],
                    result["correct_chars"],
                    result["incorrect_chars"],
                    result["extra_chars"],
                    result["missed_chars"],
                    result["qualified"],
                    now,
                ),
            )
            attempt_id = cur.lastrowid

            new_rank_info = get_user_rank_info(conn, user["id"])
            is_pb = bool(
                result["qualified"]
                and (prev_best is None or result["wpm"] > prev_best)
            )
            rank_delta = (
                (prev_rank - new_rank_info["rank"])
                if (prev_rank is not None and new_rank_info["rank"] is not None)
                else None
            )

        self._send_json(
            201,
            {
                "saved": True,
                "attempt_id": attempt_id,
                "result": result,
                "is_pb": is_pb,
                "previous_best": prev_best,
                "rank": new_rank_info["rank"],
                "total_ranked": new_rank_info["total_ranked"],
                "rank_delta": rank_delta,
                "next_ahead": new_rank_info["next_ahead"],
            },
        )

    # --- Leaderboard & Profile Endpoints ---
    def _handle_leaderboard(self, scope: str) -> None:
        if scope not in ("all", "week"):
            scope = "all"
        with get_db() as conn:
            board = get_leaderboard_rows(conn, scope)
            totals = conn.execute(
                """
                SELECT
                    COUNT(DISTINCT user_id) AS players,
                    COUNT(*) AS total_runs,
                    ROUND(MAX(CASE WHEN qualified = 1 THEN wpm END), 1) AS top_wpm
                FROM attempts
                """
            ).fetchone()
        self._send_json(
            200,
            {
                "scope": scope,
                "min_accuracy": MIN_ACCURACY_FOR_LEADERBOARD,
                "summary": {
                    "players": totals["players"] or 0,
                    "total_runs": totals["total_runs"] or 0,
                    "top_wpm": totals["top_wpm"],
                },
                "entries": board,
            },
        )

    def _handle_recent(self) -> None:
        with get_db() as conn:
            rows = conn.execute(
                """
                SELECT
                    a.id,
                    u.username,
                    u.display_name,
                    a.wpm,
                    a.raw_wpm,
                    a.accuracy,
                    a.elapsed_sec,
                    a.qualified,
                    a.created_at
                FROM attempts a
                JOIN users u ON u.id = a.user_id
                ORDER BY a.created_at DESC, a.id DESC
                LIMIT 30
                """
            ).fetchall()
        self._send_json(200, {"runs": [dict(r) for r in rows]})

    def _handle_user_profile(self, username: str) -> None:
        if not username:
            self._send_json(400, {"error": "Username required."})
            return
        with get_db() as conn:
            user = conn.execute(
                "SELECT id, username, display_name, created_at FROM users WHERE username = ?",
                (username,),
            ).fetchone()
            if not user:
                self._send_json(404, {"error": "User not found."})
                return

            rank_info = get_user_rank_info(conn, user["id"])
            stats = conn.execute(
                """
                SELECT
                    COUNT(*) AS total_attempts,
                    SUM(qualified) AS qualified_attempts,
                    ROUND(MAX(CASE WHEN qualified = 1 THEN wpm END), 1) AS best_wpm,
                    ROUND(AVG(CASE WHEN qualified = 1 THEN wpm END), 1) AS avg_wpm,
                    ROUND(AVG(CASE WHEN qualified = 1 THEN accuracy END), 1) AS avg_accuracy
                FROM attempts
                WHERE user_id = ?
                """,
                (user["id"],),
            ).fetchone()

            history = conn.execute(
                """
                SELECT id, wpm, raw_wpm, accuracy, elapsed_sec, qualified, created_at
                FROM attempts
                WHERE user_id = ?
                ORDER BY created_at DESC, id DESC
                LIMIT 25
                """,
                (user["id"],),
            ).fetchall()

        self._send_json(
            200,
            {
                "profile": {
                    "username": user["username"],
                    "display_name": user["display_name"],
                    "created_at": user["created_at"],
                    "rank": rank_info["rank"],
                    "total_ranked": rank_info["total_ranked"],
                    "total_attempts": stats["total_attempts"] or 0,
                    "qualified_attempts": stats["qualified_attempts"] or 0,
                    "best_wpm": stats["best_wpm"],
                    "avg_wpm": stats["avg_wpm"],
                    "avg_accuracy": stats["avg_accuracy"],
                },
                "history": [dict(h) for h in history],
            },
        )


def get_lan_ip() -> str | None:
    try:
        s = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
        s.connect(("8.8.8.8", 80))
        ip = s.getsockname()[0]
        s.close()
        return ip
    except OSError:
        return None


def main() -> None:
    global DB_PATH
    parser = argparse.ArgumentParser(description="Run the TypeSite typing arena server.")
    parser.add_argument("--host", default=os.environ.get("HOST", "0.0.0.0"), help="Host to bind (default: 0.0.0.0)")
    parser.add_argument("--port", type=int, default=int(os.environ.get("PORT", "8000")), help="Port to bind (default: 8000)")
    parser.add_argument("--db", default=str(DB_PATH), help="Path to persistent SQLite database file")
    args = parser.parse_args()

    DB_PATH = Path(args.db).expanduser().resolve()
    init_db()
    backup_db()

    stop_event = threading.Event()
    start_daily_backup_thread(stop_event)

    httpd = ThreadingHTTPServer((args.host, args.port), TypeSiteHandler)
    lan_ip = get_lan_ip()

    def _handle_sigterm(signum, frame) -> None:
        threading.Thread(target=httpd.shutdown, daemon=True).start()

    signal.signal(signal.SIGTERM, _handle_sigterm)

    print("\n  TypeSite is running!")
    print(f"  Local:    http://localhost:{args.port}")
    if lan_ip:
        print(f"  Network:  http://{lan_ip}:{args.port}  (share with coworkers on your LAN)")
    print(f"  Database: {DB_PATH}")
    print("  Press Ctrl+C to stop.\n")

    try:
        httpd.serve_forever()
    except KeyboardInterrupt:
        pass
    finally:
        print("\nShutting down TypeSite and checkpointing database...")
        stop_event.set()
        httpd.server_close()
        checkpoint_db()


if __name__ == "__main__":
    main()
