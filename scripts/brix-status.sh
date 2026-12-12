#!/usr/bin/env bash
#
# Is Brix actually up, and is it running the code we think it is?
#
# One script rather than several, because the five things below only mean
# something together. A green gateway in front of a dead API answers nothing; a
# live API running last week's bundle answers wrongly; and a committed mirror
# that has drifted from the live profile means the repo is not a record of what
# Brix is.
#
#   1. gateway   the supervised Hermes process for the `beverage` profile
#   2. api       the beverage API's own declared health
#   3. revision  the exact revision that API process has loaded
#   4. mirror    agent/beverage/ vs the live ~/.hermes/profiles/beverage/
#   5. corpus    what the governed corpus holds right now
#
# Exits non-zero if any check fails, so it can gate a release.
#
# Usage:
#   scripts/brix-status.sh
#   scripts/brix-status.sh --expect-revision <40-char-sha>
#
# `--expect-revision` is the one that turns "deployed" into evidence: it fails
# unless the running process reports that exact SHA *from a build stamp*. A
# revision the process could only guess is refused, because a guess is not proof
# that the loaded bundle came from that commit.

set -uo pipefail

REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
PROFILE="${HERMES_BEVERAGE_PROFILE:-$HOME/.hermes/profiles/beverage}"
GATEWAY_LABEL="ai.hermes.gateway-beverage"
MULTIPLEX_LABEL="ai.hermes.gateway"
API_LABEL="ai.mtlcraft.beverage-api"
API_BASE="${BEVERAGE_API_URL:-http://127.0.0.1:3000}"

EXPECT_REVISION=""
while [ $# -gt 0 ]; do
  case "$1" in
    --expect-revision)
      EXPECT_REVISION="${2:-}"
      shift 2
      ;;
    *)
      echo "unknown argument: $1" >&2
      exit 2
      ;;
  esac
done

FAILURES=0
pass() { printf '  \033[32mPASS\033[0m  %-22s %s\n' "$1" "${2:-}"; }
fail() {
  printf '  \033[31mFAIL\033[0m  %-22s %s\n' "$1" "${2:-}"
  FAILURES=$((FAILURES + 1))
}
info() { printf '        %-22s %s\n' "$1" "${2:-}"; }

# The token is read from the gitignored .env and never printed. Every
# authenticated probe below uses it via a variable, so it cannot reach the
# terminal, a log, or this script's output.
env_value() {
  [ -f "$REPO_ROOT/.env" ] || return 1
  sed -n "s/^$1=//p" "$REPO_ROOT/.env" | head -1
}

echo "Brix status — $(date '+%Y-%m-%d %H:%M:%S %Z')"
echo

# ── 1. gateway ───────────────────────────────────────────────────────────────
echo "gateway"
gateway_state="$(launchctl print "gui/$(id -u)/$GATEWAY_LABEL" 2>/dev/null)"
gateway_pid="$(printf '%s' "$gateway_state" | sed -n 's/^[[:space:]]*pid = \([0-9]*\).*/\1/p' | head -1)"
gateway_state_file="$PROFILE/gateway_state.json"
telegram_key="telegram"
if [ -z "$gateway_pid" ]; then
  gateway_state="$(launchctl print "gui/$(id -u)/$MULTIPLEX_LABEL" 2>/dev/null)"
  gateway_pid="$(printf '%s' "$gateway_state" | sed -n 's/^[[:space:]]*pid = \([0-9]*\).*/\1/p' | head -1)"
  gateway_state_file="$HOME/.hermes/gateway_state.json"
  telegram_key="beverage:telegram"
  if [ -n "$gateway_pid" ] && [ -f "$gateway_state_file" ] && python3 - "$gateway_state_file" <<'PY' >/dev/null 2>&1
import json, os, sys, time
with open(sys.argv[1], encoding="utf-8") as handle:
    state = json.load(handle)
assert time.time() - os.stat(sys.argv[1]).st_mtime < 120
assert state.get("gateway_state") == "running"
assert "beverage" in state.get("served_profiles", [])
pid = state.get("pid")
assert isinstance(pid, int) and pid > 0
os.kill(pid, 0)
PY
  then
    GATEWAY_LABEL="$MULTIPLEX_LABEL (serving beverage)"
  else
    gateway_state=""
    gateway_pid=""
  fi
fi
if [ -z "$gateway_pid" ]; then
  fail "launchd service" "neither Brix gateway nor default multiplexer serving beverage is running"
else
  pass "launchd service" "$GATEWAY_LABEL running, pid $gateway_pid"
fi

# The gateway's own view of Telegram. This is the difference between "the
# process is alive" and "Brix can be reached in Telegram", which is the thing
# actually being asked for.
if [ -f "$gateway_state_file" ]; then
  tg="$(python3 - "$gateway_state_file" "$telegram_key" <<'PY' 2>/dev/null
import json, sys
try:
    d = json.load(open(sys.argv[1]))
except Exception:
    print("unreadable|")
    sys.exit()
tg = (d.get("platforms") or {}).get(sys.argv[2]) or {}
print(f"{tg.get('state', 'absent')}|{tg.get('error_message') or ''}")
PY
)"
  tg_state="${tg%%|*}"
  tg_error="${tg#*|}"
  if [ "$tg_state" = "connected" ]; then
    pass "telegram" "connected"
  else
    fail "telegram" "state=$tg_state ${tg_error:+(${tg_error})}"
  fi
else
  fail "telegram" "no gateway_state.json at $gateway_state_file"
fi

# ── 2 & 3. api and loaded revision ───────────────────────────────────────────
echo
echo "api"
if ! launchctl print "gui/$(id -u)/$API_LABEL" >/dev/null 2>&1; then
  info "launchd service" "$API_LABEL not loaded (API may be running unsupervised)"
fi

health="$(curl -fsS --max-time 10 "$API_BASE/api/hermes/health" 2>/dev/null)"
if [ -z "$health" ]; then
  fail "health" "no response from $API_BASE/api/hermes/health"
  revision=""
  revision_source=""
else
  read -r h_status h_service revision revision_source <<EOF
$(printf '%s' "$health" | python3 -c '
import json, sys
d = json.load(sys.stdin)
print(d.get("status", "?"), d.get("hermes_service", "?"),
      d.get("revision") or "-", d.get("revision_source", "?"))
' 2>/dev/null)
EOF
  if [ "$h_status" = "ok" ]; then
    pass "health" "status=ok"
  else
    fail "health" "status=${h_status:-unparseable}"
  fi
  if [ "$h_service" = "enabled" ]; then
    pass "hermes boundary" "enabled"
  else
    fail "hermes boundary" "hermes_service=$h_service — the agent surface is switched off"
  fi
  info "revision" "$revision (source: $revision_source)"
fi

if [ -n "$EXPECT_REVISION" ]; then
  if [ "$revision" = "$EXPECT_REVISION" ] && [ "$revision_source" = "build_stamp" ]; then
    pass "loaded revision" "matches $EXPECT_REVISION from a build stamp"
  elif [ "$revision" = "$EXPECT_REVISION" ]; then
    fail "loaded revision" "sha matches but source is '$revision_source', not 'build_stamp' — not proof"
  else
    fail "loaded revision" "expected $EXPECT_REVISION, running ${revision:-none}"
  fi
fi

# ── retrieval ────────────────────────────────────────────────────────────────
#
# Brix answers from the corpus by hybrid search: pgvector nearest-neighbour on an
# embedding, plus full text. When the local embedding service is unreachable the
# RPC quietly ranks on text alone and reports `search_mode: text_only`. That is
# an honest downgrade and it is NOT a visible failure — the route still answers
# 200 with plausible results.
#
# It cost most of a day. Every Kevin Kos search returned nothing, which read as
# "his material was never ingested" when in fact 13 governed summaries were sitting
# there: his name is in the citation, not the body, so only a vector can find him
# from "Kevin Kos super juice". The corpus was fine. The retrieval was halved.
#
# A search that answers with half its index and says so in a field nobody reads is
# exactly the check that cannot fail. So it is asserted here.
echo
echo "retrieval"
# Same gitignored .env the corpus check reads. Never printed.
probe_token="$(env_value HERMES_SERVICE_TOKEN)"
if [ -z "$probe_token" ]; then
  fail "hybrid search" "no HERMES_SERVICE_TOKEN in $REPO_ROOT/.env"
  probe=""
else
  probe="$(curl -fsS --max-time 25 -G "$API_BASE/api/hermes/knowledge" \
    --data-urlencode "q=Kevin Kos super juice" \
    -H "x-hermes-service-token: $probe_token" 2>/dev/null)"
fi
if [ -z "$probe" ]; then
  [ -n "$probe_token" ] && fail "hybrid search" "no response from $API_BASE/api/hermes/knowledge"
else
  read -r s_mode s_count s_haskk <<EOF
$(printf '%s' "$probe" | python3 -c '
import json, sys
d = json.load(sys.stdin)
rows = d.get("results", [])
kk = any(str(r.get("source_key", "")).startswith("PUB-KK-") for r in rows)
print(d.get("search_mode", "?"), d.get("count", 0), "yes" if kk else "no")
' 2>/dev/null)
EOF
  if [ "$s_mode" = "hybrid" ]; then
    pass "hybrid search" "embedding service reachable, $s_count results"
  else
    fail "hybrid search" \
      "search_mode=$s_mode — the embedding service is unreachable and Brix is answering on full text alone. Start Ollama (nomic-embed-text on 127.0.0.1:11434)."
  fi
  # Not a result COUNT. Vector search returns nearest neighbours for anything, so
  # a count is a check that cannot fail — a query of "zzzzz" came back with six
  # results and passed. What must hold is that the right SOURCE is reached: the
  # publisher's name lives in the citation, not the body, so a PUB-KK row coming
  # back for "Kevin Kos super juice" is precisely what text-only cannot do.
  if [ "$s_haskk" = "yes" ]; then
    pass "cited-only sources are reachable" "a PUB-KK source ranked for its publisher name"
  else
    fail "cited-only sources are reachable" \
      "no PUB-KK source in $s_count results — a source findable only by its citation is unreachable"
  fi
fi

# The solid-wiggles skill filters on the source-key prefix. Rename those sources
# and its script returns "empty" for every question, which the skill tells the
# agent to read as "the book does not cover that": a silent miss. So the prefix
# has to keep reaching a live source, by the book's name, at the service's full
# search width (the same 25 the script asks for).
if [ -n "$probe_token" ]; then
  book_probe="$(curl -fsS --max-time 25 -G "$API_BASE/api/hermes/knowledge" \
    --data-urlencode "q=Solid Wiggles cookbook jelly" --data-urlencode "limit=25" \
    -H "x-hermes-service-token: $probe_token" 2>/dev/null)"
  book_hit="$(printf '%s' "$book_probe" | python3 -c '
import json, sys
try:
    rows = json.load(sys.stdin).get("results", [])
except Exception:
    rows = []
print("yes" if any(str(r.get("source_key", "")).startswith("solid-wiggles") for r in rows) else "no")
' 2>/dev/null)"
  if [ "$book_hit" = "yes" ]; then
    pass "book sources are reachable" "a solid-wiggles source ranked for the book's name"
  else
    fail "book sources are reachable" \
      "no solid-wiggles source came back — the solid-wiggles skill filters on that prefix and would answer 'not held' to everything"
  fi
fi

# ── 4. mirror ────────────────────────────────────────────────────────────────
echo
echo "mirror"
mirror_ok=1
check_mirror() {
  local committed="$REPO_ROOT/agent/beverage/$1" live="$PROFILE/$2"
  if [ ! -f "$committed" ]; then
    fail "mirror" "missing committed file: agent/beverage/$1"
    mirror_ok=0
  elif [ ! -f "$live" ]; then
    fail "mirror" "missing live file: $live"
    mirror_ok=0
  elif ! diff -q "$committed" "$live" >/dev/null 2>&1; then
    fail "mirror" "drift: agent/beverage/$1 differs from the live profile"
    mirror_ok=0
  fi
}
check_mirror "SOUL.md" "SOUL.md"
check_mirror "speech.py" "speech.py"
check_mirror "skills/business-help/SKILL.md" "skills/beverage/business-help/SKILL.md"
check_mirror "skills/business-help/scripts/business.py" "skills/beverage/business-help/scripts/business.py"
if ! /opt/homebrew/bin/python3 - "$REPO_ROOT/agent/beverage/voice.yaml" "$PROFILE/config.yaml" <<'PYVOICE'
import sys, yaml
from pathlib import Path
desired, actual = (yaml.safe_load(Path(p).read_text()) for p in sys.argv[1:])
sys.exit(0 if all(actual.get(key) == value for key, value in desired.items()) else 1)
PYVOICE
then
  fail "mirror" "Brix speech settings differ from agent/beverage/voice.yaml"
  mirror_ok=0
fi
check_mirror "skills/formula-scaling/SKILL.md" "skills/beverage/formula-scaling/SKILL.md"
check_mirror "skills/formula-scaling/scripts/beverage.py" "skills/beverage/formula-scaling/scripts/beverage.py"
check_mirror "skills/solid-wiggles/SKILL.md" "skills/beverage/solid-wiggles/SKILL.md"
check_mirror "skills/solid-wiggles/scripts/book.py" "skills/beverage/solid-wiggles/scripts/book.py"
check_mirror "skills/inventory-read/SKILL.md" "skills/beverage/inventory-read/SKILL.md"
check_mirror "skills/inventory-read/scripts/inventory.py" "skills/beverage/inventory-read/scripts/inventory.py"
[ "$mirror_ok" = 1 ] && pass "mirror" "committed agent/beverage matches the live profile"

# ── 5. corpus ────────────────────────────────────────────────────────────────
echo
echo "corpus"
token="$(env_value HERMES_SERVICE_TOKEN)"
if [ -z "${token:-}" ]; then
  fail "corpus" "no HERMES_SERVICE_TOKEN in $REPO_ROOT/.env"
elif [ -z "$health" ]; then
  fail "corpus" "skipped — the API is not answering"
else
  coverage="$(curl -fsS --max-time 20 -H "x-hermes-service-token: $token" \
    "$API_BASE/api/hermes/knowledge/coverage" 2>/dev/null)"
  if [ -z "$coverage" ]; then
    fail "corpus" "coverage route returned nothing"
  else
    # The payload goes via a file, not a pipe. A quoted heredoc supplies the
    # program on stdin, so piping the JSON in as well would have Python parse
    # its own source — which is the bug this replaced, and it failed silently.
    # The heredoc form itself is kept because double quotes inside an f-string
    # cannot be escaped through a single-quoted `python3 -c` argument.
    cov_file="$(mktemp -t brix-coverage)"
    printf '%s' "$coverage" > "$cov_file"
    summary="$(python3 - "$cov_file" <<'PY' 2>/dev/null
import json, sys
d = json.load(open(sys.argv[1]))
c = d.get("course", {})
ch = d.get("chunks", {})
srcs = d.get("sources", [])
with_chunks = sum(1 for s in srcs if (s.get("chunks") or 0) > 0)
total = int(ch.get("total", 0))
embedded = int(ch.get("embedded", 0))
print(
    f'{len(srcs)} sources ({with_chunks} with passages, '
    f'{len(srcs) - with_chunks} citation-only), '
    f'{total} passages, {ch.get("local_transcript", "?")} local-transcript, '
    f'course content {c.get("items_with_content", "?")}/{c.get("items_total", "?")}, '
    f'unembedded {total - embedded}, not collected {c.get("items_not_collected", "?")}'
)
PY
)"
    # `summary` is only the human-readable line. The verdict comes from
    # `verdict` below, which asserts actual invariants — an earlier version of
    # this check passed whenever the JSON merely parsed, which is not a gate.
    verdict="$(python3 - "$cov_file" <<'PY' 2>/dev/null
import json, sys
d = json.load(open(sys.argv[1]))
c, ch, srcs = d.get("course", {}), d.get("chunks", {}), d.get("sources", [])
problems = []
total, embedded = int(ch.get("total", -1)), int(ch.get("embedded", -1))
if total <= 0:
    problems.append(f"corpus holds {total} passages")
if embedded != total:
    problems.append(f"{total - embedded} passages unembedded")
if int(ch.get("orphaned", -1)) != 0:
    problems.append(f"{ch.get('orphaned')} orphaned passages")
if int(c.get("items_not_collected", -1)) != 0:
    problems.append(f"{c.get('items_not_collected')} course items not collected")
summed = sum(int(s.get("chunks", 0)) for s in srcs)
if summed != total:
    problems.append(f"per-source sum {summed} != corpus total {total}")
citable = sum(int(s.get("citable", 0)) for s in srcs)
if citable != total:
    problems.append(f"{total - citable} passages cannot produce a citation")
approved = [s["source_key"] for s in srcs if s.get("operational_status") == "approved"]
if approved:
    problems.append(f"sources marked approved: {','.join(approved)}")
keys = [s.get("source_key") for s in srcs]
if len(set(keys)) != len(keys):
    problems.append("a source is reported twice")
print("; ".join(problems) if problems else "OK")
PY
)"
    rm -f "$cov_file"
    if [ -z "$summary" ] || [ -z "$verdict" ]; then
      fail "corpus" "coverage response could not be parsed"
    elif [ "$verdict" = "OK" ]; then
      pass "corpus" "$summary"
    else
      fail "corpus" "$verdict"
    fi
  fi

  formulas="$(curl -fsS --max-time 20 -H "x-hermes-service-token: $token" \
    "$API_BASE/api/hermes/formulas" 2>/dev/null)"
  if [ -z "$formulas" ]; then
    fail "approved formulas" "formulas route returned nothing"
  else
    # An earlier version printed PASS unconditionally, including when the count
    # came back as the literal "?" because parsing had failed. It reports the
    # number and requires it to BE a number; it deliberately does not treat
    # "only one approved" as a failure, because approving another is a human
    # decision and not this script's business.
    n="$(printf '%s' "$formulas" | python3 -c '
import json, sys
v = json.load(sys.stdin).get("count")
print(v if isinstance(v, int) else "")' 2>/dev/null)"
    if [ -n "$n" ]; then
      pass "approved formulas" "$n approved and scalable"
    else
      fail "approved formulas" "formulas route returned no usable count"
    fi
  fi

  # 6. the drafts Brix can actually read
  #
  # Two readable drafts meaning one recipe is not cosmetic untidiness. Both
  # cocktail drafts named "Spicy Margarita" slugified to a single formula key, so
  # approving the pair made the second silently supersede the first — and the run
  # still reported "approved 38 of 38", because it counted by NAME. A retired or
  # rejected draft still being served is the same defect one step earlier: a
  # status nothing filters on is not a decision.
  #
  # Both halves of this failed before migration 129. That is what makes it a gate
  # rather than a formality.
  drafts="$(curl -fsS --max-time 20 -H "x-hermes-service-token: $token" \
    "$API_BASE/api/hermes/drafts" 2>/dev/null)"
  if [ -z "$drafts" ]; then
    fail "drafts Brix reads" "drafts route returned nothing"
  else
    verdict="$(printf '%s' "$drafts" | python3 -c '
import json, sys
from collections import Counter

try:
    rows = json.load(sys.stdin).get("drafts")
except Exception:
    print("drafts response could not be parsed")
    raise SystemExit

if not isinstance(rows, list) or not rows:
    print("drafts response carried no rows")
    raise SystemExit

RULED_OUT = {"retired", "rejected"}
served = [r for r in rows if str(r.get("draft_status", "")).lower() in RULED_OUT]
dupes = sorted(n for n, c in Counter(r.get("name") for r in rows).items() if c > 1)

problems = []
if served:
    named = sorted(str(r.get("name")) + " [" + str(r.get("draft_status")) + "]" for r in served)
    problems.append("ruled-out drafts served: " + ", ".join(named))
if dupes:
    problems.append("duplicate names: " + ", ".join(str(d) for d in dupes))

if problems:
    print("; ".join(problems))
else:
    print("OK " + str(len(rows)) + " drafts, no ruled-out status, no duplicate name")' 2>/dev/null)"
    case "$verdict" in
      OK*) pass "drafts Brix reads" "${verdict#OK }" ;;
      "")  fail "drafts Brix reads" "drafts response could not be parsed" ;;
      *)   fail "drafts Brix reads" "$verdict" ;;
    esac
  fi
fi

echo
if [ "$FAILURES" -eq 0 ]; then
  echo "All checks passed."
  exit 0
fi
echo "$FAILURES check(s) failed."
exit 1
