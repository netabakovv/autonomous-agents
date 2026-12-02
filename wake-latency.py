import argparse
import json
import sqlite3
from datetime import datetime
from pathlib import Path


def timestamp(value):
    parsed = datetime.fromisoformat(value.replace("Z", "+00:00"))
    if parsed.utcoffset() is None:
        raise ValueError("Include the UTC offset or Z")
    return parsed.timestamp()


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--signal", help="SWK-… from the main Dot reply")
    parser.add_argument("--slack-ts", type=float)
    parser.add_argument("--main-seen")
    parser.add_argument("--text-seen")
    args = parser.parse_args()
    root = Path.home() / ".local/state/paseo-slack-wake"
    probe = root / "first-probe.json"
    if not probe.exists():
        print("Waiting for a fresh server probe.")
        return
    case = json.loads(probe.read_text())
    with sqlite3.connect((root / "relay.db").as_uri() + "?mode=ro", uri=True) as db:
        db.row_factory = sqlite3.Row
        rows = db.execute("SELECT id,seq,source_at,seen_at,posted_at FROM outbox WHERE chat=?"
                          " AND seen_at>=? ORDER BY seq", (case["chat"], case["created"])).fetchall()
    print("Probe chat:", case["chat"], "generated:", case["created"])
    for row in rows:
        if args.signal and row["id"] != args.signal:
            continue
        print(dict(row))
        if row["posted_at"]:
            print("Paseo to Slack HTTP acknowledgment (s):",
                  round(timestamp(row["posted_at"]) - timestamp(row["source_at"]), 3))
        if args.signal and args.slack_ts is not None and args.main_seen and args.text_seen:
            start = timestamp(row["source_at"])
            main_seen, text_seen = timestamp(args.main_seen), timestamp(args.text_seen)
            print("Paseo → Slack / Slack → Dot / Paseo → Dot / Paseo → private text (s):",
                  *(round(delay, 3) for delay in (args.slack_ts-start, main_seen-args.slack_ts,
                                                   main_seen-start, text_seen-start)))
    if args.signal and not any(row["id"] == args.signal for row in rows):
        raise SystemExit("No matching signal for this probe")


if __name__ == "__main__":
    main()
