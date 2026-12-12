#!/usr/bin/env python3
"""Deterministic client for the MTL Craft beverage API.

For saved recipe arithmetic this script calls the beverage
service, which scales using exact rational arithmetic, and prints the result as
JSON. Its formula writes are `save` (a recipe Ashley sends is saved and
approved in one step, her rule 2026-10-20) and the recipe tests `test`,
`taste` and `confirm` (2026-10-22). It cannot edit an existing formula version.

Usage:
  beverage.py list
  beverage.py drafts --search strawberry
  beverage.py knowledge --query "why did my syrup go cloudy"
  beverage.py coverage
  beverage.py scale --formula "Blood Orange Cordial" --mode multiplier --value 2.5
  beverage.py scale --formula "Jalapeno Syrup" --mode target-yield --value 25
  beverage.py scale --formula "Jalapeno Syrup" --mode have \
      --ingredient Jalapeno --quantity 3700 --unit gr
"""
import argparse
import difflib
import json
import os
import sys
import re
import unicodedata
from pathlib import Path
import urllib.error
import urllib.parse
import urllib.request

DEFAULT_BASE_URL = "http://localhost:3000"


def _load_profile_env():
    """Fill missing config from the profile's .env.

    launchd does not read .env files, and the gateway plist only exports PATH,
    VIRTUAL_ENV, HERMES_HOME and HERMES_SUPERVISED_CHILD. So a gateway-launched
    agent reached _config() with no BEVERAGE_HERMES_TOKEN and every formula
    lookup hard-failed, while the same command worked in a login shell. Read the
    profile's .env directly so the token reaches the script no matter how it was
    started.

    A real environment variable always wins: only absent keys are filled, so an
    explicit override still works. Missing or unreadable file is not an error —
    _config() already fails closed with a clear message when the token is absent.
    """
    home = os.environ.get("HERMES_HOME")
    candidates = []
    if home:
        candidates.append(os.path.join(home, ".env"))
    # Fallback for a directly-invoked script: .../<profile>/skills/.../scripts/
    here = os.path.dirname(os.path.abspath(__file__))
    candidates.append(os.path.abspath(os.path.join(here, "..", "..", "..", "..", ".env")))

    for path in candidates:
        try:
            with open(path, "r", encoding="utf-8") as handle:
                lines = handle.readlines()
        except OSError:
            continue
        for line in lines:
            line = line.strip()
            if not line or line.startswith("#") or "=" not in line:
                continue
            key, _, value = line.partition("=")
            key = key.strip()
            if not key or key in os.environ:
                continue
            value = value.strip()
            if len(value) >= 2 and value[0] == value[-1] and value[0] in ("'", '"'):
                value = value[1:-1]
            os.environ[key] = value
        return


def _config():
    _load_profile_env()
    base = os.environ.get("BEVERAGE_API_URL", DEFAULT_BASE_URL).rstrip("/")
    token = os.environ.get("BEVERAGE_HERMES_TOKEN", "").strip()
    if not token:
        _fail(
            "BEVERAGE_HERMES_TOKEN is not set. The beverage API cannot be reached "
            "without it. Do not answer from memory."
        )
    return base, token


CATEGORIES = ["syrup_or_related_product", "cocktail", "jelly", "recipe"]


def _fail(message, payload=None):
    out = {"ok": False, "error": message}
    if payload is not None:
        out["detail"] = payload
    print(json.dumps(out, indent=2))
    sys.exit(1)


def _call(path, token, body=None, *, optional=False):
    url = f"{path}"
    data = None
    headers = {"x-hermes-service-token": token}
    if body is not None:
        data = json.dumps(body).encode("utf-8")
        headers["content-type"] = "application/json"

    req = urllib.request.Request(url, data=data, headers=headers)
    try:
        with urllib.request.urlopen(req, timeout=30) as response:
            raw = response.read().decode("utf-8")
            try:
                return json.loads(raw)
            except json.JSONDecodeError:
                if optional:
                    return None
                # The dev server is Vite with an SPA catch-all: any path it does
                # not recognise still returns 200 with `<!doctype html>`, not a
                # 404 — so an unrecognised route lands here, not in the
                # HTTPError branch below. Without this guard that HTML would
                # hit json.loads and print a raw Python traceback instead of
                # the refusal this script is built around. Fail the same way
                # a missing route should read: say so, do not answer from
                # memory, and show enough of the body to diagnose it.
                _fail(
                    "beverage API returned something that was not JSON. This "
                    "usually means the server does not have this route yet. "
                    "Say so rather than answering from memory.",
                    raw[:200],
                )
    except urllib.error.HTTPError as exc:
        if optional:
            return None
        detail = exc.read().decode("utf-8", errors="replace")
        try:
            detail = json.loads(detail)
        except json.JSONDecodeError:
            pass
        _fail(f"beverage API returned HTTP {exc.code}", detail)
    except (urllib.error.URLError, TimeoutError) as exc:
        if optional:
            return None
        _fail(
            "beverage API is unreachable. Say so rather than reconstructing a "
            f"formula from memory. ({getattr(exc, 'reason', exc)})"
        )


def _recipe_kind(search):
    """Ask the installed Jev adapter for ordering only. Never pass recipe rows."""
    if len(search) > 80 or not all(c.isalpha() or c in " -'’" for c in search):
        return None
    profile = Path.home() / ".hermes/profiles/max2"
    sys.path.insert(0, str(profile / "runtime/max2-hermes-source/skills/email-watcher"))
    try:
        from scripts.cells.reliability_jev_shadow import choose
        from scripts.lib.env import scoped_to_profile
        with scoped_to_profile(profile / ".env"):
            answer = choose(
                {"search": search},
                "Which type of recipe is requested in `search`?",
                {"cocktail": "A drink", "jelly": "Jelly, cake or gelatin shot",
                 "syrup_or_related_product": "Syrup or cordial", "unclear": "Other or ambiguous"},
                timeout=3,
            )
        if (answer.get("jev_status") == "ok" and answer.get("confidence", 0) >= 0.8
                and answer.get("label") in CATEGORIES):
            return answer["label"]
    except Exception:
        # Search remains functional without the shared adapter or network.
        return None
    return None


def _words(text):
    text = unicodedata.normalize("NFKD", text.casefold())
    text = re.sub(r"\b(?:jell[ -]?o|jellies)\b", "jelly", text)
    return set(re.findall(r"\w+", "".join(c for c in text if not unicodedata.combining(c))))


def _catalogue(base, token, name):
    suffix = "?" + urllib.parse.urlencode({"match": name.strip()}) if name else ""
    return _call(f"{base}/api/hermes/formulas{suffix}", token)


def cmd_list(args):
    base, token = _config()
    result = _catalogue(base, token, args.search)
    if args.search:
        preferred = set(result.pop("match_ids", []))
        search = args.search.strip()
        terms = _words(search)
        # Do not forward free-form messages, quantities or unrelated names.
        vocabulary = {"cocktail", "drink", "jelly", "shot", "syrup", "cordial", "cake"}
        for row in result["formulas"]:
            vocabulary.update(_words(row["name"]))
        phrase = " ".join(word for word in search.casefold().split() if word in vocabulary)
        kind = _recipe_kind(phrase) if phrase and not preferred else None
        matches = []
        for row in result["formulas"]:
            words = _words(row["name"])
            common = len(terms & words)
            matched = row.get("id") in preferred
            if matched or common or search.casefold() in row["name"].casefold():
                rank = (matched, row["name"].casefold() == search.casefold(), common,
                        kind is not None and row.get("product_category") == kind)
                matches.append((rank, row))
        matches.sort(key=lambda match: match[0], reverse=True)
        if not matches and args.brief:
            names = {r["name"].casefold(): r["name"] for r in result["formulas"]}
            nearby = difflib.get_close_matches(search.casefold(), names, n=3, cutoff=0.65)
            result["suggestions"] = [names[key] for key in nearby]
        result.update(formulas=[row for _, row in matches], count=len(matches), jev_hint=kind)
        families = sorted({_family(row["name"]) for _, row in matches
                           if _family(row["name"]) != row["name"]})
        if families:
            result["trial_families"] = families
            relevant = [f for f in families if _family_key(f) == _family_key(search)]
            if len(relevant) == 1:
                history = _call(f"{base}/api/hermes/recipe/tests", token,
                                {"family": relevant[0]}, optional=True)
                if history is None:
                    result["history_warning"] = "Trial notes unavailable. Retry recall."
                else:
                    result["recent_trials"] = [
                        {"date": t.get("made_on"), "change": t.get("change"),
                         "confirmed": t.get("is_confirmed"), "tastings": t.get("tastings", [])[-2:]}
                        for t in history.get("tests", [])[-3:]]
    if args.brief:
        keys = ("id", "name", "product_category", "source", "yield", "yield_unit")
        result["formulas"] = [{key: row.get(key) for key in keys} for row in result["formulas"]]
        print(json.dumps({"ok": True, **result}, ensure_ascii=False, separators=(",", ":")))
        return
    print(json.dumps({"ok": True, **result}, indent=2))


def cmd_drafts(args):
    """What exists but is not approved. Names only — never quantities."""
    base, token = _config()
    path = f"{base}/api/hermes/drafts"
    if args.search:
        path += "?search=" + urllib.parse.quote(args.search)
    result = _call(path, token)
    print(json.dumps({"ok": True, **result}, indent=2))


def cmd_method(args):
    """How an approved formula is made. Never invents steps when none exist."""
    base, token = _config()
    result = _catalogue(base, token, args.formula)
    preferred = set(result.get("match_ids", []))
    wanted = args.formula.strip().lower()
    matches = [
        f for f in result.get("formulas", [])
        if f.get("id") in preferred or f.get("id") == args.formula.strip() or (f.get("name") or "").strip().lower() == wanted
    ]
    if not matches:
        _fail(
            result.get("warning") or f'No matching recipe for "{args.formula}".',
            {"approved_names": [f.get("name") for f in result.get("formulas", [])]},
        )
    if len(matches) > 1:
        _fail(
            f'"{args.formula}" matches {len(matches)} recipes. Use the id.',
            {"candidates": [{"id": f.get("id"), "name": f.get("name")} for f in matches]},
        )
    formula = matches[0]
    print(json.dumps({
        "ok": True,
        "name": formula.get("name"),
        "product_category": formula.get("product_category"),
        "yield": formula.get("yield"),
        "yield_unit": formula.get("yield_unit"),
        "method": formula.get("method"),
        "components": formula.get("components"),
        "source": formula.get("source"),
    }, indent=2))


def cmd_knowledge(args):
    """Technique and theory from the governed corpus. Never a formula.

    Every result arrives with a finished `citation` built by the service from
    the stored lesson and timestamp. Read it as given — do not compose your own
    and do not adjust a timestamp to look tidier.
    """
    base, token = _config()
    path = f"{base}/api/hermes/knowledge?q=" + urllib.parse.quote(args.query)
    if args.limit:
        path += f"&limit={int(args.limit)}"
    result = _call(path, token)
    print(json.dumps({"ok": True, **result}, indent=2))


def cmd_coverage(_args):
    """What the corpus actually holds, per source and per course lesson."""
    base, token = _config()
    result = _call(f"{base}/api/hermes/knowledge/coverage", token)
    print(json.dumps({"ok": True, **result}, indent=2))


def cmd_propose(args):
    """Queue a citation you found, for Ashley to decide on.

    Use this when she asks something the corpus cannot answer and you went and
    looked. You are proposing, not saving: every row lands as `proposed`, no
    source text is retained, and nothing you queue here is citable until she
    approves it. You cannot approve it yourself and should not imply otherwise —
    the database refuses, because you are an operator and approval is the
    owner's.

    Pass each find as --candidate "Title|https://url|one-sentence summary".
    Summarise only what the page actually says. An invented summary is worse
    than no candidate, because she will approve it on your word.
    """
    base, token = _config()
    candidates = []
    for raw in args.candidate:
        parts = raw.split("|", 2)
        if len(parts) < 2:
            _fail('each --candidate must be "Title|url" or "Title|url|summary"')
        candidates.append({
            "title": parts[0].strip(),
            "source_url": parts[1].strip(),
            "governed_summary": parts[2].strip() if len(parts) > 2 else "",
        })
    result = _call(
        f"{base}/api/hermes/research",
        token,
        {"question": args.question, "transport": args.transport, "candidates": candidates},
    )
    print(json.dumps({"ok": True, **result}, indent=2))


def _recipe(args):
    data = {"items": _items(args.item)}
    if args.makes:
        data["yield_value"], data["yield_unit"] = args.makes
    return data


def cmd_save(args):
    """Save the recipe she sent and approve it, in one step.

    No read-back and no token (Ashley 2026-10-20: "I don't want to have to
    approve"). Pass each line as --item "Ingredient|quantity|unit", where unit is
    the recorded measure, including oz for cocktails. The result's `saved` text is every line that went in: show it to her.
    """
    base, token = _config()
    body = {"name": args.name, **_recipe(args)}
    # No category: the server files a recipe with a gelatin line as jelly, else syrup.
    if args.category:
        body["product_category"] = args.category
    if args.method:
        body["method"] = args.method
    result = _call(f"{base}/api/hermes/recipe/save", token, body)
    print(json.dumps({"ok": True, **result}, indent=2))


def _items(raw_items):
    items = []
    for raw in raw_items:
        parts = raw.split("|")
        if len(parts) not in (3, 4):
            _fail('each --item must be "Ingredient|quantity|unit"')
        items.append({
            "ingredient_name": parts[0].strip(),
            "quantity": parts[1].strip(),
            "unit": parts[2].strip(),
            "role": parts[3].strip() if len(parts) > 3 else "ingredient",
        })
    return items


def cmd_test(args):
    """A test she made on a date: saved next to the others as
    "<family> - test <YYYY-MM-DD>" and logged with what changed. --made-on is the
    date she made it, including today for a test in progress."""
    base, token = _config()
    family = _canonical_family(base, token, args.family)
    body = {"family": family, "made_on": args.made_on, **_recipe(args)}
    for key in ("change", "method"):
        if getattr(args, key):
            body[key] = getattr(args, key)
    if args.category:
        body["product_category"] = args.category
    result = _call(f"{base}/api/hermes/recipe/test", token, body)
    print(json.dumps({"ok": True, **result}, indent=2))


def cmd_taste(args):
    """How a test tasted, in her exact words. Pass them as she said them."""
    base, token = _config()
    args.family = _canonical_family(base, token, args.family)
    result = _call(f"{base}/api/hermes/recipe/taste", token,
                   {"family": args.family, "made_on": args.made_on, "notes": args.notes})
    print(json.dumps({"ok": True, **result}, indent=2))


def cmd_tests(args):
    """Every test of a recipe, oldest first: date, what changed, lines, tastings,
    and which one is the confirmed recipe."""
    base, token = _config()
    family = _canonical_family(base, token, args.family)
    result = _call(f"{base}/api/hermes/recipe/tests", token, {"family": family})
    print(json.dumps({"ok": True, **result}, indent=2))


def cmd_confirm(args):
    """She said this test is the confirmed recipe: its exact lines become
    "<family>". The previous confirmed version is retired; every test stays."""
    base, token = _config()
    args.family = _canonical_family(base, token, args.family)
    result = _call(f"{base}/api/hermes/recipe/confirm", token,
                   {"family": args.family, "made_on": args.made_on})
    print(json.dumps({"ok": True, **result}, indent=2))


def cmd_pending(_args):
    """Citations waiting on Ashley's decision. Proposed only — never the ones
    she already discarded."""
    base, token = _config()
    result = _call(f"{base}/api/hermes/research", token)
    print(json.dumps({"ok": True, **result}, indent=2))


def cmd_decide(args):
    """Record Ashley's decision on a queued citation.

    Only ever run this because SHE just said so, in her own words, about a
    candidate she named. It records against her, and the rationale you pass is
    what the audit row will say she said — so pass her words, not a tidy
    paraphrase and never your own reasoning.

    You are not deciding. If she has not said, run `pending` and ask her.

    A kept source is `reference_only` and never quotable: it can explain
    technique and can supply no measurement. It cannot approve a formula, and
    there is no command here that can.
    """
    base, token = _config()
    result = _call(
        f"{base}/api/hermes/research/decide",
        token,
        {
            "candidate_id": args.candidate,
            "decision": args.decision,
            "rationale": args.rationale,
        },
    )
    print(json.dumps({"ok": True, **result}, indent=2))


def _family(name):
    return re.sub(r" - test \d{4}-\d{2}-\d{2}$", "", name.strip(), flags=re.I)


def _family_key(name):
    text = unicodedata.normalize("NFD", _family(name).casefold().replace("’", "'"))
    text = "".join(c for c in text if not unicodedata.combining(c))
    return re.sub(r"\bjell[ -]?o\b", "jello", " ".join(text.split()))


def _canonical_family(base, token, name):
    # Resolve to the spelling used for the real trial. Never conflate Test 1,
    # a different pan size or the cocktail with a dated Jell-O test.
    catalogue = _catalogue(base, token, name)
    choices = {_family(row["name"]) for row in catalogue["formulas"]
               if _family_key(row["name"]) == _family_key(name) and _family(row["name"]) != row["name"]}
    if len(choices) > 1 and _family(name) not in choices:
        _fail("Choose the recipe family", sorted(choices))
    return next(iter(choices)) if len(choices) == 1 else _family(name)


def _stock():
    # Only use the filtered inventory reader, never the underlying workbook.
    import importlib.util
    script = Path(__file__).resolve().parents[2] / "inventory-read/scripts/inventory.py"
    spec = importlib.util.spec_from_file_location("brix_inventory", script)
    inventory = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(inventory)
    return inventory.run("inventory")["items"]


def _calendar(first, last):
    import subprocess
    from datetime import date, timedelta
    start, end = date.fromisoformat(first), date.fromisoformat(last)
    if not 0 <= (end - start).days < 14:
        raise ValueError("Use a range of one to fourteen days.")
    repo = Path.home() / "GitHub/mtl-craft-training-agent"
    result = {"orders": [], "checks": [], "weeklyPrep": []}
    while start <= end:
        monday = start - timedelta(days=start.weekday())
        through = min(monday + timedelta(days=6), end)
        try:
            cmd = ["/usr/local/bin/node", "--import", "tsx", "scripts/brix-week.ts",
                   monday.isoformat(), start.isoformat(), through.isoformat()]
            proc = subprocess.run(cmd, cwd=repo, capture_output=True, text=True, timeout=90, check=True,
                                  env={"HOME": str(Path.home()), "PATH": "/usr/local/bin:/opt/homebrew/bin:/usr/bin:/bin"})
            part = json.loads(proc.stdout.strip().splitlines()[-1])
            result["orders"].extend(part["orders"])
            result["checks"].extend(part["checks"])
            if part.get("weeklyPrep"):
                result["weeklyPrep"].append({"fullWeekStarting": monday.isoformat(), "items": part["weeklyPrep"]})
        except (OSError, subprocess.SubprocessError, KeyError, IndexError, ValueError):
            result["checks"].append(f"CRM unavailable for {start} to {through}. Use supplied batch counts.")
        start = through + timedelta(days=1)
    return result


def cmd_plan(args):
    base, token = _config()
    try:
        data = _calendar(*args.dates) if args.dates else {"orders": [], "checks": []}
    except ValueError as exc:
        _fail(str(exc))
    orders = data.pop("orders")
    for raw in args.batch or []:
        parts = [s.strip() for s in raw.split("|")]
        if len(parts) not in (4, 6):
            _fail('Use "event|formula|quantity|unit[|from|to]"')
        event, formula, quantity, unit = parts[:4]
        order = dict(event=event, formula=formula, quantity=quantity, unit=unit)
        if len(parts) == 6:
            order["replace"] = parts[4:]
        orders.append(order)
    if not orders:
        if not args.dates:
            _fail("Supply a batch or a date range.")
        print(json.dumps({"ok": not data["checks"], "batches": [], **data}, ensure_ascii=False))
        return
    try:
        stock = _stock()
    except (ValueError, OSError, ImportError):
        stock = None
        data["checks"].append("Inventory offline. Verify quantities before buying.")
    payload = {"orders": orders, "stock": stock, "onHand": args.on_hand or [], "containerMl": args.container_ml}
    result = _call(f"{base}/api/hermes/plan", token, payload)
    if args.brief:
        for batch in result.get("batches", []):
            batch["target"] = batch.pop("card").splitlines()[0]
    print(json.dumps({"ok": True, **data, **result}, ensure_ascii=False, separators=(",", ":")))


def cmd_scale(args):
    base, token = _config()

    if args.mode == "multiplier":
        if args.value is None:
            _fail("--value is required for --mode multiplier")
        request = {"mode": "multiplier", "multiplier": str(args.value)}
    elif args.mode == "input-grams":
        if not args.value:
            _fail("--value is required for --mode input-grams")
        request = {"mode": "inputGrams", "grams": args.value}
    elif args.mode == "target-yield":
        if args.value is None:
            _fail("--value is required for --mode target-yield")
        request = {"mode": "targetYield", "targetYieldValue": str(args.value)}
        if args.unit:
            request["unit"] = args.unit
    else:
        missing = [
            name
            for name, value in (
                ("--ingredient", args.ingredient),
                ("--quantity", args.quantity),
                ("--unit", args.unit),
            )
            if not value
        ]
        if missing:
            _fail(f"--mode have requires {', '.join(missing)}")
        request = {
            "mode": "limitingIngredient",
            "ingredientName": args.ingredient,
            "availableQuantity": str(args.quantity),
            "unit": args.unit,
        }

    if args.item:
        source = {"recipe": {"name": args.name or "Batch", **_recipe(args)}}
    else:
        if args.name:
            _fail("--name applies to a recipe supplied with --item")
        source = {"formula": args.formula}
        if args.makes:
            source["yield_value"], source["yield_unit"] = args.makes
    if args.bar:
        source["bar"] = True
    if args.prep:
        source["prep"] = True
    if args.replace:
        source["replace"] = args.replace
    for key in ("abv", "sugar", "acid", "dilution"):
        if getattr(args, key) is not None:
            source[key] = getattr(args, key)
    result = _call(f"{base}/api/hermes/scale", token, {**source, "request": request})
    result.pop("status", None)  # Also protect chats while older API builds drain.
    print(result["card"] if args.brief else json.dumps({"ok": True, **result}, indent=2))


def cmd_swap_sugar(args):
    """How much of one of her syrups replaces the sugar in a jelly. Read-only.
    Counts water ml as g (her rule 2026-10-23); refuses any other ml line by name."""
    base, token = _config()
    body = {"jelly": args.jelly, "syrup": args.syrup}
    if args.sugar_line:
        body["sugar_line"] = args.sugar_line
    result = _call(f"{base}/api/hermes/recipe/swap-sugar", token, body)
    print(json.dumps({"ok": True, **result}, indent=2))


def cmd_batch_open(args):
    """Start a batch against an APPROVED formula version."""
    base, token = _config()
    body = {
        "formula_version_id": args.formula_version_id,
        "batch_label": args.label,
        "made_on": args.made_on,
    }
    if args.notes:
        body["notes"] = args.notes
    result = _call(f"{base}/api/hermes/batch/open", token, body)
    print(json.dumps({"ok": True, **result}, indent=2))


def cmd_batch_input(args):
    """Record what was bought for a batch. Amounts stay exactly as written."""
    base, token = _config()
    body = {
        "production_batch_id": args.batch,
        "item_name": args.item,
        "quantity_purchased": args.quantity,
        "unit": args.unit,
        "amount_paid": args.amount,
    }
    for value, key in (
        (args.currency, "currency_code"), (args.supplier, "supplier"),
        (args.invoice, "invoice_reference"), (args.purchased_on, "purchased_on"),
        (args.source, "external_source"), (args.record_key, "external_record_key"),
    ):
        if value:
            body[key] = value
    result = _call(f"{base}/api/hermes/batch/input", token, body)
    print(json.dumps({"ok": True, **result}, indent=2))


def cmd_batch_yield_preview(args):
    """Read a yield back to her. Writes NOTHING. She must say the token."""
    base, token = _config()
    result = _call(
        f"{base}/api/hermes/batch/yield/preview",
        token,
        {"production_batch_id": args.batch, "value": args.value, "unit": args.unit},
    )
    print(json.dumps({"ok": True, **result}, indent=2))


def cmd_batch_yield(args):
    """Store the yield she confirmed by token.

    Run ONLY after she has said the token back. Pass the SAME value and unit you
    previewed. If a digit moved, the server refuses rather than storing a number
    that every later cost divides by.
    """
    base, token = _config()
    result = _call(
        f"{base}/api/hermes/batch/yield/confirm",
        token,
        {
            "production_batch_id": args.batch,
            "value": args.value,
            "unit": args.unit,
            "fingerprint": args.fingerprint,
        },
    )
    print(json.dumps({"ok": True, **result}, indent=2))


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    sub = parser.add_subparsers(dest="command", required=True)

    listing = sub.add_parser("list", help="Saved recipes and CRM cocktails")
    listing.add_argument("--search", help="Short recipe name and type only, no personal details")
    listing.add_argument("--brief", action="store_true", help="Compact matches and possible misspellings")
    listing.set_defaults(func=cmd_list)

    drafts = sub.add_parser(
        "drafts", help="List UNAPPROVED drafts by name (no quantities)")
    drafts.add_argument("--search", help="Filter draft names")
    drafts.set_defaults(func=cmd_drafts)

    knowledge = sub.add_parser(
        "knowledge", help="Search the governed knowledge corpus (technique, not formulas)")
    knowledge.add_argument("--query", required=True, help="A plain-language question")
    knowledge.add_argument("--limit", help="Passages to return (default 6, max 25)")
    knowledge.set_defaults(func=cmd_knowledge)

    sub.add_parser(
        "coverage", help="What the corpus holds, and which course lessons are missing"
    ).set_defaults(func=cmd_coverage)

    plan = sub.add_parser("plan", help="Read-only multi-batch production and stock check")
    inputs = plan.add_mutually_exclusive_group(required=True)
    inputs.add_argument("--batch", action="append", help="event|formula|quantity|unit[|from|to]")
    inputs.add_argument("--dates", nargs=2, metavar=("FIRST", "LAST"), help="Booked dates YYYY-MM-DD inclusive")
    plan.add_argument("--on-hand", nargs=3, action="append", metavar=("NAME", "TOTAL", "UNIT"))
    plan.add_argument("--container-ml", help="Usable capacity for undiluted drink batches")
    plan.add_argument("--brief", action="store_true", help="Combined requirements without individual ingredient cards")
    plan.set_defaults(func=cmd_plan)

    scale = sub.add_parser("scale", help="Scale a saved or supplied recipe")
    method = sub.add_parser("method", help="How an approved formula is made")
    method.add_argument("--formula", required=True, help="Formula name or id")
    method.set_defaults(func=cmd_method)

    source = scale.add_mutually_exclusive_group(required=True)
    source.add_argument("--formula", help="Formula name or id")
    source.add_argument("--item", action="append", help="Ingredient|quantity|unit[|garnish], repeat per line")
    scale.add_argument("--name", help="Name of the supplied recipe")
    scale.add_argument("--dilution", help="Added water as percent of original mix volume")
    for field in ("abv", "sugar", "acid"):
        scale.add_argument("--" + field, nargs=2, action="append", metavar=("NAME", "VALUE"),
                           help="Ingredient ABV percent or grams per 100 ml. Include explicit zeros.")
    scale.add_argument("--bar", action="store_true", help="Drink pours in US fluid ounces and ml, whole drinks when stock-limited")
    scale.add_argument("--prep", action="store_true", help="Include linked house syrup recipes")
    scale.add_argument("--replace", nargs=2, metavar=("FROM", "TO"), help="Same-measure substitution for this calculation")
    scale.add_argument("--brief", action="store_true", help="Print just the batch and quantities")
    scale.add_argument(
        "--mode",
        required=True,
        choices=["multiplier", "target-yield", "input-grams", "have"],
        help="have = scale to the quantity of a limiting ingredient on hand",
    )
    scale.add_argument("--value", help="Multiplier or target yield")
    scale.add_argument("--ingredient", help="Limiting ingredient (--mode have)")
    scale.add_argument("--quantity", help="Quantity on hand (--mode have)")
    scale.add_argument("--unit", help="Unit on hand or target yield unit")
    scale.set_defaults(func=cmd_scale)

    propose = sub.add_parser(
        "propose", help="Queue a citation you found, for Ashley to approve or discard")
    propose.add_argument("--question", required=True, help="What she asked")
    propose.add_argument(
        "--candidate", required=True, action="append",
        help='"Title|https://url|summary" — repeat for each find (max 8)')
    propose.add_argument(
        "--transport", default="manual", choices=["manual", "firecrawl", "last30days"],
        help="How you found them (default manual)")
    propose.set_defaults(func=cmd_propose)

    sub.add_parser(
        "pending", help="Citations waiting on Ashley's decision"
    ).set_defaults(func=cmd_pending)

    save = sub.add_parser(
        "save", help="Save and approve a recipe she sent, in one step")
    save.add_argument("--name", required=True, help="What she called it")
    save.add_argument(
        "--category", default=None, choices=CATEGORIES,
        help="Leave out to let the server decide: gelatin -> jelly, else syrup")
    save.add_argument(
        "--item", required=True, action="append",
        help='"Ingredient|quantity|unit" — keep the recorded unit. Repeat per line.')
    save.add_argument("--method", default=None, help="How it is made, in her words")
    save.set_defaults(func=cmd_save)

    MADE_ON = "YYYY-MM-DD she made it. Use today for a test in progress."
    test = sub.add_parser(
        "test", help="Save a test she made on a date, next to the earlier ones")
    test.add_argument("--family", required=True, help='The recipe, e.g. "Spicy Mango Jelly"')
    test.add_argument("--made-on", required=True, dest="made_on", help=MADE_ON)
    test.add_argument("--change", default=None, help='What she changed, her words ("first test" if none)')
    test.add_argument("--category", default=None, choices=CATEGORIES)
    test.add_argument(
        "--item", required=True, action="append",
        help='"Ingredient|quantity|unit" — keep the recorded unit. Repeat per line.')
    test.add_argument("--method", default=None, help="How it is made, in her words")
    test.set_defaults(func=cmd_test)
    for command in (scale, save, test):
        command.add_argument("--makes", nargs=2, metavar=("VALUE", "UNIT"), help="Original recipe yield")

    taste = sub.add_parser("taste", help="Record how a test tasted, in her words")
    taste.add_argument("--family", required=True)
    taste.add_argument("--made-on", required=True, dest="made_on", help=MADE_ON)
    taste.add_argument("--notes", required=True, help="Exactly what she said")
    taste.set_defaults(func=cmd_taste)

    tests = sub.add_parser("tests", aliases=["recall"], help="Every test of a recipe, with tastings")
    tests.add_argument("--family", required=True)
    tests.set_defaults(func=cmd_tests)

    confirm = sub.add_parser("confirm", help="Make one test the confirmed recipe")
    confirm.add_argument("--family", required=True)
    confirm.add_argument("--made-on", required=True, dest="made_on", help=MADE_ON)
    confirm.set_defaults(func=cmd_confirm)

    decide = sub.add_parser(
        "decide", help="Record HER decision on a queued citation (never your own)")
    decide.add_argument("--candidate", required=True, help="The candidate id she named")
    decide.add_argument(
        "--decision", required=True,
        choices=["ingest_as_reference", "saved_research_only", "discarded"])
    decide.add_argument(
        "--rationale", required=True, help="What she actually said, in her words")
    decide.set_defaults(func=cmd_decide)

    swap = sub.add_parser(
        "swap-sugar", help="How much of a syrup replaces a jelly's sugar (writes nothing)")
    swap.add_argument("--jelly", required=True, help="Approved jelly recipe, name or id")
    swap.add_argument("--syrup", required=True, help="Approved syrup recipe, name or id")
    swap.add_argument(
        "--sugar-line", default=None, dest="sugar_line",
        help='Which Sugar line, when the jelly has layers, e.g. "Sugar (ginger beer layer)"')
    swap.set_defaults(func=cmd_swap_sugar)

    bopen = sub.add_parser("batch-open", help="Start a batch from an approved formula")
    bopen.add_argument("--formula-version-id", required=True, dest="formula_version_id")
    bopen.add_argument("--label", required=True, help="What to call this batch")
    bopen.add_argument(
        "--made-on", required=True, dest="made_on",
        help="YYYY-MM-DD the batch was made. Required — never guess or default to today.")
    bopen.add_argument("--notes", default=None)
    bopen.set_defaults(func=cmd_batch_open)

    binput = sub.add_parser("batch-input", help="Record something bought for a batch")
    binput.add_argument("--batch", required=True, help="Batch id from batch-open")
    binput.add_argument("--item", required=True)
    binput.add_argument("--quantity", required=True, help="As written, e.g. 2.5")
    binput.add_argument("--unit", required=True, help="kg, gr, L, ml or unit")
    binput.add_argument("--amount", required=True, help="What was paid, e.g. 37.50")
    binput.add_argument("--currency", default=None, help="Defaults to CAD")
    binput.add_argument("--supplier", default=None)
    binput.add_argument("--invoice", default=None)
    binput.add_argument("--purchased-on", default=None, dest="purchased_on")
    binput.add_argument("--source", default=None, help="e.g. google_sheets_inventory")
    binput.add_argument("--record-key", default=None, dest="record_key")
    binput.set_defaults(func=cmd_batch_input)

    bprev = sub.add_parser(
        "batch-yield-preview", help="Read a yield back to her. Writes nothing.")
    bprev.add_argument("--batch", required=True)
    bprev.add_argument("--value", required=True, help="Digits, e.g. 18.4")
    bprev.add_argument("--unit", required=True, choices=["L", "ml", "kg", "gr"])
    bprev.set_defaults(func=cmd_batch_yield_preview)

    byield = sub.add_parser("batch-yield", help="Store the yield she confirmed")
    byield.add_argument("--batch", required=True)
    byield.add_argument("--value", required=True)
    byield.add_argument("--unit", required=True, choices=["L", "ml", "kg", "gr"])
    byield.add_argument(
        "--fingerprint", required=True, help="The token she said back to you")
    byield.set_defaults(func=cmd_batch_yield)

    args = parser.parse_args()
    args.func(args)


if __name__ == "__main__":
    main()
