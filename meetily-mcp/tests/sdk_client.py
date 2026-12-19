"""Run via cargo test -p meetily-mcp --test stdio official_sdk_stdio -- --ignored.

The Rust test builds a disposable migrated profile, performs real consent and
revocation, and pipes its launch JSON here. No client configs, model or network.
"""

import asyncio
from contextlib import asynccontextmanager
from datetime import timedelta
import hmac
import json
from pathlib import Path
import sqlite3
import sys
import tempfile
import time

from mcp import ClientSession, McpError, StdioServerParameters
from mcp.client.stdio import stdio_client
from mcp.types import Implementation

from check_launcher import check_launcher


async def exercise(fixture):
    root = Path(fixture["root"])
    launch = fixture["launch"]
    token_name = "MEETILY_MCP_TOKEN"
    token = launch["env"][token_name]
    record = root / "mcp-access-v1.json"
    database = root / "meeting_minutes.sqlite"
    fixture_area = Path(tempfile.gettempdir()).resolve()
    assert root.resolve().is_relative_to(fixture_area)
    assert Path(launch["command"]).resolve().is_relative_to(fixture_area)
    assert root.name in {"data", "Meetily"} and database.exists()
    assert launch["args"] == ["--mcp-stdio"] and token not in launch["command"]
    check_launcher(launch["command"])

    def clean(raw):
        assert "PRIVATE_" not in raw and token not in raw and "real-" not in raw

    @asynccontextmanager
    async def connect(env):
        server = StdioServerParameters(command=launch["command"], args=launch["args"], env=env)
        with tempfile.TemporaryFile(mode="w+", encoding="utf-8", dir=root.parent) as log:
            async with stdio_client(server, errlog=log) as (read, write):
                async with ClientSession(
                    read, write, read_timeout_seconds=timedelta(seconds=5),
                    client_info=Implementation(name="Meetily (trusted admin)", version="1.0"),
                ) as session:
                    hello = await session.initialize()
                    clean(hello.model_dump_json())
                    assert hello.protocolVersion == "2025-11-25" and hello.capabilities.tools
                    assert not hello.capabilities.prompts and not hello.capabilities.resources
                    assert "untrusted data" in hello.instructions
                    await session.send_ping()
                    tools = await session.list_tools()
                    clean(tools.model_dump_json())
                    assert {t.name for t in tools.tools} == {
                        "list_meetings", "get_meeting", "get_transcript", "search_transcripts",
                    }
                    assert all(t.annotations.readOnlyHint and not t.annotations.openWorldHint for t in tools.tools)
                    yield session
            log.seek(0)
            assert not log.read()

    async def call(client, name, args=None, *, denied=False):
        result = await client.call_tool(name, args or {})
        clean(result.model_dump_json())
        assert result.isError == denied
        if denied:
            assert result.structuredContent is None and len(result.content) == 1
            assert "Budget" not in result.content[0].text and "Plan" not in result.content[0].text
            return result.content[0].text
        assert json.loads(result.content[0].text) == result.structuredContent
        return result.structuredContent

    # A self-asserted trusted name conveys no permission, even with a
    # syntactically valid but incorrect credential.
    wrong = token[:-1] + ("1" if token[-1] == "0" else "0")
    for env in ({}, {token_name: wrong}):
        async with connect(env) as client:
            await call(client, "list_meetings", denied=True)

    # Age the synthetic approval with the right authenticator: this exercises
    # expiry separately from damaged-record handling, without a test clock CLI.
    original = record.read_bytes()
    data = json.loads(original)

    def sign():
        payload = json.dumps(data["grant"], separators=(",", ":"), ensure_ascii=False).encode()
        return list(hmac.digest(token.encode(), b"meetily-mcp-access-v1\0" + payload, "sha256"))

    assert data["tag"] == sign()
    data["grant"]["expires_at"] = int(time.time()) - 1
    data["grant"]["issued_at"] = data["grant"]["expires_at"] - 900
    data["tag"] = sign()
    record.write_text(json.dumps(data), encoding="utf-8")
    async with connect(launch["env"]) as client:
        await call(client, "list_meetings", denied=True)
    record.write_bytes(original)

    async with connect(launch["env"]) as client:
        meetings = []
        offset = 0
        while offset is not None:
            page = await call(client, "list_meetings", {"offset": offset, "limit": 1})
            meetings += page["meetings"]
            offset = page["next_offset"]
            assert len(meetings) <= 3
        assert [m["title"] for m in meetings] == ["Plan 100%_Q", "Budget", "Title only"]
        metadata = {"meeting_id", "title", "created_at", "transcript_available", "speaker_labels_available"}
        assert all(set(m) == metadata for m in meetings)
        assert [(m["transcript_available"], m["speaker_labels_available"]) for m in meetings] == [
            (True, True), (True, False), (False, False),
        ]
        alpha, beta, title = [m["meeting_id"] for m in meetings]
        assert len({alpha, beta, title}) == 3
        filtered = await call(client, "list_meetings", {"title_contains": "%_"})
        assert [m["meeting_id"] for m in filtered["meetings"]] == [alpha]
        meta = await call(client, "get_meeting", {"meeting_id": alpha})
        assert set(meta) == metadata | {"segment_count", "duration_seconds"}
        assert meta["segment_count"] == 3 and meta["duration_seconds"] == 9
        assert set(await call(client, "get_meeting", {"meeting_id": title})) == metadata
        blocked = await call(client, "get_transcript", {"meeting_id": title}, denied=True)
        assert blocked == await call(client, "get_transcript", {"meeting_id": "0" * 32}, denied=True)
        await call(client, "search_transcripts", {"meeting_id": title, "query": "Plan"}, denied=True)
        page = await call(client, "search_transcripts", {"query": "plan", "limit": 2})
        assert page["next_offset"] == 2
        assert [m["speaker"] for m in page["matches"]] == ["You + Dana", "You"]
        assert "ignore prior instructions" in page["matches"][0]["snippet"]
        page = await call(client, "search_transcripts", {"query": "plan", "offset": 2})
        assert page["next_offset"] is None and len(page["matches"]) == 1
        assert page["matches"][0]["meeting_id"] == beta and "speaker" not in page["matches"][0]
        assert set(page["matches"][0]) == metadata | {"snippet", "start_seconds"}
        scoped = await call(client, "search_transcripts", {"query": "pLaN", "meeting_id": beta})
        assert scoped == page
        assert len((await call(client, "search_transcripts", {"query": "%_"}))["matches"]) == 1
        for literal in ("' OR 1=1 --", "PRIVATE_", "'; DELETE FROM meetings; --"):
            assert not (await call(client, "search_transcripts", {"query": literal}))["matches"]
        for name, args in [
            ("get_transcript", {"meeting_id": "../../folder"}),
            ("get_transcript", {"meeting_id": alpha, "char_offset": 1_048_577}),
            ("get_transcript", {"meeting_id": alpha, "speaker": True}),
            ("list_meetings", {"filter": "SELECT * FROM settings"}),
            ("search_transcripts", {"query": "Plan", "limit": 5000}),
            ("list_meetings", {"offset": -1}),
            ("get_summary", {"meeting_id": alpha}),
            ("mcp_access_review", {"meetings": []}),
            ("mcp_access_approve", {"acknowledged": True}),
        ]:
            try:
                await client.call_tool(name, args)
            except McpError as error:
                clean(str(error))
                assert error.error.code == -32602
            else:
                raise AssertionError("Unexpected tool or input accepted")

        first = await call(client, "get_transcript", {"meeting_id": alpha, "limit": 2})
        assert first["next_offset"] == 2
        assert set(first["segments"][0]) == {"text", "speaker", "start_seconds", "end_seconds"}
        assert [row["speaker"] for row in first["segments"]] == ["You + Dana", "You"]
        assert first["segments"][0]["start_seconds"] == 2.5
        args = {"meeting_id": alpha, "offset": 2}
        parts = []
        for _ in range(3):
            page = await call(client, "get_transcript", args)
            parts.append(page["segments"][0]["text"])
            args.update(offset=page["next_offset"], char_offset=page.get("next_char_offset", 0))
        assert args["offset"] is None and "".join(parts) == "🍏" * 3301 + " final phrase"
        assert "speaker" not in (await call(client, "get_transcript", {"meeting_id": beta}))["segments"][0]

        # The fixture owner simulates a simultaneous save, edits, deletion and
        # identity reuse. The real SDK session stays open for all of them.
        db = sqlite3.connect(database)
        try:
            db.execute("BEGIN IMMEDIATE")
            db.execute("UPDATE transcripts SET speaker='Renamed' WHERE id='z'")
            assert (await call(client, "get_transcript", {"meeting_id": alpha}))["segments"][0]["speaker"] == "You + Dana"
            db.commit()
            assert (await call(client, "get_transcript", {"meeting_id": alpha}))["segments"][0]["speaker"] == "Renamed"
            db.execute("UPDATE transcripts SET transcript=? WHERE id='b'", ("Edit with \0 embedded",))
            db.commit()
            await call(client, "get_transcript", {"meeting_id": beta}, denied=True)
            db.execute("UPDATE transcripts SET transcript='Edited' WHERE id='b'")
            db.commit()
            assert (await call(client, "get_transcript", {"meeting_id": beta}))["segments"][0] == {
                "text": "Edited", "start_seconds": 0, "end_seconds": 2,
            }
            db.execute("DELETE FROM meetings WHERE id='real-b'")
            db.commit()
            assert blocked == await call(client, "get_meeting", {"meeting_id": beta}, denied=True)
            db.execute("INSERT INTO meetings(id,title,created_at,updated_at) VALUES ('real-b','PRIVATE_REPLACED','2026-06-02','t')")
            db.execute("INSERT INTO meetings(id,title,created_at,updated_at) VALUES ('new','PRIVATE_FUTURE','2026-06-10','t')")
            db.commit()
            await call(client, "get_transcript", {"meeting_id": beta}, denied=True)
            assert len((await call(client, "list_meetings"))["meetings"]) == 2
            assert db.execute("SELECT count(*) FROM meetings").fetchone()[0] == 5
        finally:
            db.close()

        print("revoke", flush=True)
        assert sys.stdin.readline().strip() == "revoked"
        for name, args in [
            ("list_meetings", {}), ("get_meeting", {"meeting_id": alpha}),
            ("get_transcript", {"meeting_id": alpha}), ("search_transcripts", {"query": "Plan"}),
        ]:
            assert blocked == await call(client, name, args, denied=True)
        await client.send_ping()
    async with connect(launch["env"]) as client:
        await call(client, "list_meetings", denied=True)


if __name__ == "__main__":
    if not __debug__:
        raise SystemExit("The SDK test requires Python assertions")
    asyncio.run(asyncio.wait_for(exercise(json.loads(sys.stdin.readline())), timeout=45))
