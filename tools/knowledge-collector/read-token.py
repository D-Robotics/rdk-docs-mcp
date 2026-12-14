#!/usr/bin/env python3
"""Issue, list and revoke read tokens for the knowledge collector.

The token itself is printed once, at issue time, and never written to disk: the
store holds only its sha256 digest, which is what the service compares against.
Revoking takes effect immediately — the service re-reads the file per request.
"""
import argparse
import hashlib
import json
import os
import secrets
import sys
import tempfile
import time

DATA_DIR = os.environ.get("DDC_KNOWLEDGE_DIR", "/data/ddc-knowledge")
PATH = os.environ.get("DDC_KNOWLEDGE_READ_TOKENS", os.path.join(DATA_DIR, "read-tokens.json"))


def load() -> dict:
    try:
        with open(PATH, "r", encoding="utf-8") as handle:
            data = json.load(handle)
    except FileNotFoundError:
        return {"schema": 1, "tokens": {}}
    except ValueError:
        sys.exit(f"{PATH} is not valid JSON; fix or remove it before touching tokens.")
    if not isinstance(data, dict) or not isinstance(data.get("tokens"), dict):
        sys.exit(f"{PATH} does not look like a token store.")
    return data


def save(data: dict) -> None:
    directory = os.path.dirname(PATH) or "."
    fd, tmp = tempfile.mkstemp(dir=directory, prefix=".read-tokens.")
    try:
        with os.fdopen(fd, "w", encoding="utf-8") as handle:
            json.dump(data, handle, ensure_ascii=False, indent=2)
            handle.write("\n")
        os.chmod(tmp, 0o600)
        os.replace(tmp, PATH)
    except BaseException:
        try:
            os.unlink(tmp)
        except OSError:
            pass
        raise


def issue(label: str) -> None:
    data = load()
    tokens = data["tokens"]
    if any(meta.get("label") == label for meta in tokens.values()):
        sys.exit(f"label {label!r} already exists; revoke it first.")
    token = secrets.token_urlsafe(32)
    tokens[hashlib.sha256(token.encode("utf-8")).hexdigest()] = {
        "label": label,
        "created": time.strftime("%Y-%m-%dT%H:%M:%S%z"),
    }
    save(data)
    print(token)
    print(f"# label={label} — shown once, store it now", file=sys.stderr)


def listing() -> None:
    rows = sorted(load()["tokens"].values(), key=lambda meta: meta.get("created", ""))
    if not rows:
        print("no tokens")
    for meta in rows:
        print(f"{meta.get('label', '?'):24} {meta.get('created', '?')}")


def revoke(label: str) -> None:
    tokens = load()["tokens"]
    doomed = [key for key, meta in tokens.items() if meta.get("label") == label]
    if not doomed:
        sys.exit(f"no token labelled {label!r}")
    for key in doomed:
        del tokens[key]
    save({"schema": 1, "tokens": tokens})
    print(f"revoked {len(doomed)} token(s) labelled {label!r}")


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    sub = parser.add_subparsers(dest="command", required=True)
    issue_parser = sub.add_parser("issue", help="create a token and print it once")
    issue_parser.add_argument("label", help="who this token belongs to, e.g. macbook or alice")
    sub.add_parser("list", help="show the labels and creation times")
    revoke_parser = sub.add_parser("revoke", help="delete every token with this label")
    revoke_parser.add_argument("label")
    args = parser.parse_args()
    if args.command == "list":
        listing()
    elif args.command == "issue":
        issue(args.label)
    else:
        revoke(args.label)


if __name__ == "__main__":
    main()
