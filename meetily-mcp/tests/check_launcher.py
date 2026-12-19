"""Permission-free stdio smoke check for a built Meetily desktop executable.

Use only on a candidate build in an isolated test profile. An older build
without MCP dispatch could enter the desktop startup path. No SDK required.
"""

import json
import os
from pathlib import Path
import subprocess
import sys


def check_launcher(executable):
    binary = Path(executable)
    if not binary.is_absolute() or not binary.is_file():
        raise ValueError("Expected an absolute path to a built desktop executable")
    env = os.environ.copy()
    env.pop("MEETILY_MCP_TOKEN", None)
    messages = [
        {"id": 1, "method": "initialize", "params": {
            "protocolVersion": "2025-11-25", "capabilities": {},
            "clientInfo": {"name": "launcher-check", "version": "1"},
        }},
        {"method": "notifications/initialized"},
        {"id": 2, "method": "tools/list"},
        {"id": 3, "method": "tools/call", "params": {"name": "list_meetings"}},
        {"id": 4, "method": "ping"},
    ]
    payload = b"".join(
        json.dumps({"jsonrpc": "2.0", **message}).encode() + b"\n" for message in messages
    )
    # Do not echo diagnostic output, even on a broken build.
    result = subprocess.run([binary, "--mcp-stdio"], env=env, input=payload,
                            capture_output=True, timeout=10)
    assert result.returncode == 0 and result.stderr == b""
    replies = [json.loads(line) for line in result.stdout.splitlines()]
    assert [reply["id"] for reply in replies] == [1, 2, 3, 4]
    assert all(reply["jsonrpc"] == "2.0" for reply in replies)
    assert replies[0]["result"]["protocolVersion"] == "2025-11-25"
    assert len(replies[1]["result"]["tools"]) == 4
    denied = replies[2]["result"]
    assert denied["isError"] and "structuredContent" not in denied
    assert len(denied["content"]) == 1 and denied["content"][0]["text"].startswith("Access unavailable.")
    assert replies[3]["result"] == {}
    invalid = subprocess.run([binary, "--mcp-stdio=invalid"], env=env, input=b"",
                             capture_output=True, timeout=10)
    assert invalid.returncode == 2 and invalid.stdout == invalid.stderr == b""


if __name__ == "__main__":
    if len(sys.argv) != 2 or not __debug__:
        raise SystemExit("Usage: python -B check_launcher.py <absolute-path-to-built-executable>")
    check_launcher(sys.argv[1])
    print("MCP launcher passed: stdio, denied without token, EOF and invalid arguments")
