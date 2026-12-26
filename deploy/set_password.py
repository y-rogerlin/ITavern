#!/usr/bin/env python3
"""Create or replace auth.json for the protected preview server.

Usage:
    python3 set_password.py --username lin
    LIN_TAVERN_USER=lin LIN_TAVERN_PASSWORD='...' python3 set_password.py

Only a salted PBKDF2-SHA256 hash is written; the plaintext password is never stored.
"""
import argparse
import getpass
import hashlib
import json
import os
import secrets
import sys
import tempfile

BASE = os.path.dirname(os.path.abspath(__file__))
ITERATIONS = 210_000
MIN_PASSWORD_LENGTH = 10


def main():
    parser = argparse.ArgumentParser(description="Set the preview login account.")
    parser.add_argument("--username", default=os.environ.get("LIN_TAVERN_USER"))
    parser.add_argument("--file", default=os.path.join(BASE, "auth.json"))
    args = parser.parse_args()

    username = (args.username or input("Username: ")).strip()
    if not username or len(username) > 64 or any(c.isspace() for c in username):
        print("Username must be 1-64 characters without whitespace.", file=sys.stderr)
        return 2
    password = os.environ.get("LIN_TAVERN_PASSWORD")
    if not password:
        password = getpass.getpass("New password: ")
        if getpass.getpass("Repeat password: ") != password:
            print("Passwords do not match.", file=sys.stderr)
            return 2
    if len(password) < MIN_PASSWORD_LENGTH:
        print(f"Password must be at least {MIN_PASSWORD_LENGTH} characters.", file=sys.stderr)
        return 2

    salt = secrets.token_bytes(16)
    digest = hashlib.pbkdf2_hmac("sha256", password.encode("utf-8"), salt, ITERATIONS).hex()
    record = {
        "username": username,
        "salt": salt.hex(),
        "iterations": ITERATIONS,
        "password_hash": digest,
    }
    target = os.path.abspath(args.file)
    directory = os.path.dirname(target)
    os.makedirs(directory, exist_ok=True)
    fd, temp_path = tempfile.mkstemp(prefix=".auth-", suffix=".json", dir=directory)
    try:
        if hasattr(os, "fchmod"):
            os.fchmod(fd, 0o600)
        with os.fdopen(fd, "w", encoding="utf-8") as f:
            json.dump(record, f, ensure_ascii=False, indent=2)
            f.write("\n")
        os.replace(temp_path, target)
        try:
            os.chmod(target, 0o600)
        except OSError:
            pass
    finally:
        if os.path.exists(temp_path):
            try:
                os.unlink(temp_path)
            except OSError:
                pass
    print(f"Updated {target} for user {username!r}.")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
