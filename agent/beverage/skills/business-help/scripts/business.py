"""Read public CRA guidance and calculate with Decimal. Never sends a user's query or amounts."""
import argparse
from datetime import date
from decimal import Decimal, ROUND_HALF_UP, ROUND_CEILING
import json
import re
from urllib.request import urlopen

from bs4 import BeautifulSoup

CRA = "https://www.canada.ca/en/revenue-agency/services/"
TOPICS = CRA + "tax/businesses/topics/"
GST = TOPICS + "gst-hst-businesses/"
SOURCES = {
    "rates": GST + "charge-collect-which-rate/calculator.html",
    "registration": GST + "when-register-charge.html",
    "expenses": TOPICS + "sole-proprietorships-partnerships/business-expenses.html",
    "payroll": CRA + "forms-publications/publications/t4001/employers-guide-payroll-deductions-remittances.html",
    "business-income": CRA + "forms-publications/publications/t4002/t4002-3.html",
    "gst": CRA + "forms-publications/publications/rc4022/general-information-gst-hst-registrants.html",
}
CENT = Decimal("0.01")


def fetch(url):
    with urlopen(url, timeout=12) as response:
        if not response.geturl().startswith(CRA):
            raise ValueError("The CRA source has moved. Check the new page before quoting it.")
        return response.read(4_000_000)


def source(name):
    return {"source": SOURCES[name], "checked": date.today().isoformat()}


def guide(name, term):
    page = BeautifulSoup(fetch(SOURCES[name]), "html.parser")
    if not page.main or not term.strip():
        raise ValueError("No usable section. Check another official source.")
    lines = [" ".join(p.stripped_strings) for p in page.main.select("p, li, tr") if not p.find(["p", "li"])]
    hits = [line for line in lines if term.casefold() in line.casefold()]
    return {**source(name), "matches": [s[:750] for s in hits[:6]]}


def number(raw):
    if not re.fullmatch(r"[0-9]{1,12}(?:[.][0-9]{1,2})?", raw):
        raise ValueError("Use a nonnegative number with at most two decimal places.")
    return Decimal(raw)


def price(cost, margin):
    target = number(margin)
    if target >= 100:
        raise ValueError("Margin must be below 100 percent.")
    return str((number(cost) / (1 - target / 100)).quantize(CENT, rounding=ROUND_CEILING))


def qc_sale(raw):
    """Current standard taxable sale only. No historical or exemption inference."""
    amount = number(raw)
    page = BeautifulSoup(fetch(SOURCES["rates"]), "html.parser")
    rows = [[c.get_text(" ", strip=True) for c in row.select("th,td")]
            for row in page.select("#rates table tr")]
    qc = [r for r in rows if r and r[0] == "Quebec"]
    if (not rows or rows[0] != ["Province", "GST and HST", "PST"] or len(qc) != 1
            or len(qc[0]) != 3 or not all(re.fullmatch(r"\d{1,2}(?:\.\d{1,3})?%", x) for x in qc[0][1:])):
        raise ValueError("Could not verify current Quebec rates. Check CRA and Revenu Québec directly.")
    gst, qst = [(amount * Decimal(rate[:-1]) / 100).quantize(CENT, rounding=ROUND_HALF_UP)
                for rate in qc[0][1:]]
    return {**source("rates"), "basis": "Standard taxable Quebec sale before tax, CAD",
            "subtotal": str(amount), "GST_rate": qc[0][1], "GST": str(gst),
            "QST_rate": qc[0][2], "QST": str(qst), "total": str(amount + gst + qst)}


def main():
    parser = argparse.ArgumentParser()
    commands = parser.add_subparsers(dest="action", required=True)
    commands.add_parser("qc-sale").add_argument("subtotal")
    pricing = commands.add_parser("price")
    pricing.add_argument("cost")
    pricing.add_argument("margin")
    find = commands.add_parser("guide")
    find.add_argument("topic", choices=SOURCES)
    find.add_argument("term")
    args = parser.parse_args()
    try:
        if args.action == "qc-sale":
            result = qc_sale(args.subtotal)
        elif args.action == "price":
            result = {"minimum_price_before_tax": price(args.cost, args.margin)}
        else:
            result = guide(args.topic, args.term)
    except (ValueError, OSError) as error:
        parser.exit(1, str(error) + "\n")
    print(json.dumps(result, ensure_ascii=False))


if __name__ == "__main__":
    main()
