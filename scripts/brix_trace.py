"""Read-only Brix turn diagnostics. Return timing and tool types, never bodies or identities."""
import argparse
import json
import re
import sqlite3
import time
from datetime import datetime, timezone
from pathlib import Path

STOP = re.compile(r"\b(?:not an approved recipe|not approved for scaling|needs? (?:to be )?approv(?:al|ed)|i don['’]t know what (?:that|this|it) is|je ne sais pas ce que c['’]est|recette non approuvée)\b", re.I)
INTERNAL_STATUS = re.compile(r"\b(?:not[ _-]+released|non libérée?)\b", re.I)
TAX = re.compile(r"\b(?:tax(?:es)?|gst|hst|qst|tps|tvq|cra|impôts?|déductions?)\b", re.I)
CITED = re.compile(r"https://(?:[\w-]+\.)*(?:canada\.ca|gc\.ca|revenuquebec\.ca|gouv\.qc\.ca|quebec\.ca|gov\.bc\.ca|ontario\.ca)/", re.I)


def outcomes(rows, now):
    pending = {}
    events = []
    for session, mid, ts, role, content, tool in rows:
        text = content or ""
        if role == "user":
            item = {"turn": mid, "time": datetime.fromtimestamp(ts, timezone.utc).isoformat(timespec="seconds"),
                    "tools": [], "status": "pending" if now - ts < 300 else "missing"}
            events.append(item)
            if session in pending:
                pending[session][1]["status"] = "check_overlap"
            pending[session] = ts, item, bool(TAX.search(text))
        elif role == "tool" and tool:
            if session in pending:
                item = pending[session][1]
                if tool not in item["tools"]:
                    item["tools"].append(tool)
        elif role == "assistant" and text.strip():
            if session in pending:
                started, item, tax = pending.pop(session)
                item["seconds"] = round(ts - started, 1)
                if STOP.search(text):
                    item["status"] = "dead_end"
                elif INTERNAL_STATUS.search(text):
                    item["status"] = "internal_status"
                elif tax and re.search(r"\d", text) and not CITED.search(text):
                    item["status"] = "check_source"
                elif ts - started > 90:
                    item["status"] = "slow"
                else:
                    item["status"] = "answered"
    return events


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--hours", type=int, default=1, choices=range(1, 169), metavar="1-168")
    parser.add_argument("--include-checks", action="store_true")
    args = parser.parse_args()
    db = Path.home() / ".hermes/profiles/beverage/state.db"
    now = time.time()
    with sqlite3.connect(db.as_uri() + "?mode=ro", uri=True) as connection:
        rows = connection.execute("""
          SELECT m.session_id,m.id,m.timestamp,m.role,
                 CASE WHEN m.role IN ('user','assistant') THEN m.content END,m.tool_name
          FROM messages m JOIN sessions s ON s.id=m.session_id
          WHERE m.active=1 AND m.compacted=0 AND (s.source='telegram' OR (? AND s.source='oneshot')) AND m.timestamp>=?
            AND (m.role!='assistant' OR m.tool_calls IS NULL OR m.tool_calls IN ('','[]','null'))
          ORDER BY m.timestamp,m.id
        """, (args.include_checks, now-3600*args.hours-300))
        results = outcomes(rows, now)
    print(json.dumps({"turns": len(results), "review": [x for x in results if x["status"] != "answered"],
                      "last": results[-1] if results else None}, indent=2))


if __name__ == "__main__":
    main()
