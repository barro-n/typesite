# TypeSite

Minimalist, Monkeytype-inspired 50-word competitive typing arena for coworkers, complete with server-side username/password authentication, SQLite persistence, and live leaderboards.

## Features
- **Single Fair Format:** 50 common English words, all lowercase, no punctuation, newly randomized on every test.
- **Monkeytype-Style Typing Experience:** Smooth gliding caret, 3-line scrolling viewport, real-time character highlighting, backspace into prior incorrect words, instant `Tab` restart, and a post-test WPM curve chart.
- **Server-Side Auth & Scoring:** PBKDF2-SHA256 salted password hashes, `HttpOnly` session cookies stored in SQLite, and server-issued test tokens with authoritative WPM/accuracy calculation (75% minimum accuracy to qualify for rankings).
- **Competitive Leaderboards:** All-Time Best, This Week, and Recent Runs feeds, Top-3 podium, personal best badges, rank deltas, gap to the next coworker ahead, and clickable player history profiles.
- **Zero External Dependencies:** Runs directly on Python 3 standard library + SQLite.

## Quick Start

```bash
cd ~/Desktop/typesite
python3 server.py
```

Then open:
- Local: `http://localhost:8000`
- Office LAN: `http://<your-lan-ip>:8000` (printed automatically on startup)

### Custom Host / Port / Database Path
```bash
python3 server.py --host 0.0.0.0 --port 8080 --db /var/lib/typesite/typesite.db
```

### Persistence & Backups
- All user accounts, active 30-day login sessions, and typing runs are written immediately to SQLite (`data/typesite.db` by default, or `TYPESITE_DB_PATH` / `--db`) using `WAL` + `synchronous=FULL` so restarts or power loss never wipe scores or log people out.
- On startup (and every 6 hours), the server automatically creates a consistent daily hot backup in `data/backups/typesite-YYYY-MM-DD.db` (keeping the last 14 days).
- Graceful `SIGINT` and `SIGTERM` shutdowns checkpoint the WAL cleanly into the main `.db` file (safe for `systemd` / Docker restarts).
