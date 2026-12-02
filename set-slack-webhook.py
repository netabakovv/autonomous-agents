#!/usr/bin/env python3
import argparse
import getpass
import http.client
import json
import os
import re
import subprocess
import sys
import tempfile
from pathlib import Path


def validate_bot(value, team):
    if not re.fullmatch(r"xoxb-[A-Za-z0-9-]+", value):
        sys.exit("Expected a Slack bot token starting with xoxb-. Nothing saved.")
    client = http.client.HTTPSConnection("slack.com", timeout=12)
    try:
        client.request("POST", "/api/auth.test", body=b"", headers={"Authorization": "Bearer " + value})
        response = client.getresponse()
        data = json.loads(response.read(16384))
        scopes = {scope.strip() for scope in response.getheader("x-oauth-scopes", "").split(",") if scope.strip()}
        if response.status != 200 or not data.get("ok") or not data.get("bot_id") or data.get("team_id") != team:
            sys.exit("Bot authentication failed or wrong Slack workspace. Nothing saved.")
        if scopes and not (scopes & {"chat:write", "chat:write:bot"}):
            sys.exit("This bot lacks chat:write. Nothing saved.")
    except (OSError, http.client.HTTPException, ValueError):
        sys.exit("Unable to verify bot with Slack. Nothing saved.")
    finally:
        client.close()


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--bot", action="store_true", help="Use an existing Slack Bot User OAuth Token")
    parser.add_argument("--from-ssh-stdin", action="store_true",
                        help="Read a single URL from a private SSH pipe instead of a terminal")
    parser.add_argument("--team", required=True, help="Slack workspace ID (T...)")
    args = parser.parse_args()
    if not re.fullmatch(r"T[A-Z0-9]+", args.team):
        sys.exit("Invalid workspace ID")
    if args.from_ssh_stdin and not sys.stdin.isatty() and os.environ.get("SSH_CONNECTION"):
        url = sys.stdin.read(512).strip()
    elif not args.from_ssh_stdin and sys.stdin.isatty():
        prompt = "Slack Bot User OAuth Token (xoxb-)" if args.bot else "Slack Incoming Webhook for the selected channel"
        url = getpass.getpass(prompt + " (hidden): ").strip()
    else:
        sys.exit("Use a private interactive SSH terminal or --from-ssh-stdin in a private SSH pipe.")
    if args.bot:
        validate_bot(url, args.team)
    elif not re.fullmatch(rf"https://hooks\.slack\.com/services/{args.team}/[A-Za-z0-9]+/[A-Za-z0-9_-]+", url):
        sys.exit("Invalid webhook or wrong workspace. Nothing saved.")
    folder = Path.home() / ".secrets/paseo-slack-wake"
    folder.mkdir(mode=0o700, parents=True, exist_ok=True)
    target = folder / ("slack-bot-token" if args.bot else "slack-webhook")
    with tempfile.NamedTemporaryFile(mode="w", dir=folder, delete=False) as handle:
        os.fchmod(handle.fileno(), 0o600)
        handle.write(url + "\n")
    os.replace(handle.name, target)
    subprocess.run(["systemctl", "--user", "start", "--no-block", "paseo-slack-wake.service",
                    "paseo-slack-probe.service"], check=True)
    print("Saved. The sender and the one-time delivery check are enabled.")


if __name__ == "__main__":
    main()
