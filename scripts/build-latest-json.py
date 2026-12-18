#!/usr/bin/env python3
"""Generate Tauri v2 updater latest.json for WeChatRelay (aligned with wuming-redaction).

Usage:
  python3 scripts/build-latest-json.py \
    --version 0.2.1 \
    --notes "WeChatRelay v0.2.1: ..." \
    --out website/latest.json \
    --platform darwin-aarch64=<oss_url>=<sig_file> \
    --platform darwin-x86_64=<oss_url>=<sig_file> \
    --platform windows-x86_64=<oss_url>=<sig_file> \
    --platform windows-aarch64=<oss_url>=<sig_file>
"""
import argparse
import datetime
import json
import pathlib


def main() -> None:
    parser = argparse.ArgumentParser()
    parser.add_argument("--version", required=True)
    parser.add_argument("--notes", required=True)
    parser.add_argument("--out", required=True)
    parser.add_argument("--platform", action="append", required=True)
    args = parser.parse_args()

    platforms = {}
    for spec in args.platform:
        parts = spec.split("=", 2)
        if len(parts) != 3:
            raise SystemExit(f"Invalid --platform spec (expected key=url=sig_path): {spec}")
        key, url, sig_path = parts
        sig = pathlib.Path(sig_path).read_text(encoding="utf-8").strip()
        if not sig:
            raise SystemExit(f"Empty signature file: {sig_path}")
        platforms[key] = {
            "signature": sig,
            "url": url,
        }

    payload = {
        "version": args.version,
        "notes": args.notes,
        "pub_date": datetime.datetime.now(datetime.timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ"),
        "platforms": platforms,
    }

    out_path = pathlib.Path(args.out)
    out_path.write_text(json.dumps(payload, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
    print(f"Wrote {out_path} ({len(platforms)} platforms, v{args.version})")


if __name__ == "__main__":
    main()
