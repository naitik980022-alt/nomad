#!/usr/bin/env python3
"""Nomad from Python — two ways, zero pip installs.

1. CLI mode (default): shells out to `nomad fetch`. Works anywhere the
   `nomad` binary is on PATH (npm i -g nomad-browser, or node bin/nomad.js).
2. HTTP mode: talk to a running `nomad serve` over /api/*. Set NOMAD_HTTP=1.

Run:  python3 examples/python.py [url]
"""

import json
import os
import subprocess
import sys
import urllib.request

URL = sys.argv[1] if len(sys.argv) > 1 else "https://example.com"


def via_cli(url: str, fmt: str = "markdown") -> str:
    proc = subprocess.run(
        ["nomad", "fetch", url, "--dump", fmt, "-q"],
        capture_output=True, text=True, check=True,
    )
    return proc.stdout


def via_http(url: str, fmt: str = "markdown") -> dict:
    req = urllib.request.Request(
        "http://127.0.0.1:9222/api/fetch",
        data=json.dumps({"url": url, "format": fmt}).encode(),
        headers={"content-type": "application/json"},
        method="POST",
    )
    with urllib.request.urlopen(req, timeout=30) as resp:
        return json.load(resp)


if __name__ == "__main__":
    if os.environ.get("NOMAD_HTTP"):
        result = via_http(URL)
        print(f"{result['url']} — \"{result['title']}\" ({result['status']})")
        print(result["content"])
    else:
        print(via_cli(URL))
