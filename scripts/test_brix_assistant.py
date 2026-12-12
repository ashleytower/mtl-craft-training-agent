import sys
import unittest
from pathlib import Path
from unittest.mock import patch

BASE = Path(__file__).resolve().parents[1] / "agent/beverage"
sys.path[:0] = [str(BASE), str(BASE / "skills/business-help/scripts"), str(Path(__file__).parent)]
import speech
import business
import brix_trace


class TestVoice(unittest.TestCase):
    def test_speak_measures_and_strip_links(self):
        self.assertEqual(speech.spoken("Milk 1/3 cup, sugar 150 g, juice 30 ml. [Guide](https://example.org/r)", "en"),
                         "Milk 1 third cup, sugar 150 grams, juice 30 millilitres. Guide")
        self.assertEqual(speech.spoken("Eau 2 L, sucre 100 g", "fr"), "Eau 2 litres, sucre 100 grammes")
        self.assertIn("1 and 2 thirds", speech.spoken("1 2/3 cups", "en"))
        self.assertIn("75 ounces", speech.spoken("75 oz", "en"))
        self.assertNotIn("https", speech.spoken("CRA https://www.canada.ca/rates", "en"))
        self.assertNotIn("[[", speech.spoken("hello [[rate 800]] world", "en"))

    def test_dates_stay_dates(self):
        self.assertEqual(speech.spoken("Due 12/31 or 2026/12.", "en"), "Due 12/31 or 2026/12.")

    def test_empty_voice_is_not_a_request(self):
        with self.assertRaises(ValueError):
            speech.spoken("https://example.org", "en")


class TestBusiness(unittest.TestCase):
    def test_current_table_only(self):
        row = "<tr><td>Quebec</td><td>5%</td><td>9.975%</td></tr>"
        table = '<div id="rates"><table><tr><th>Province</th><th>GST and HST</th><th>PST</th></tr>' + row + "</table></div>"
        with patch.object(business, "fetch", return_value=table):
            answer = business.qc_sale("100.00")
            self.assertEqual(answer["total"], "114.98")
            self.assertEqual(answer["GST"], "5.00")
            self.assertEqual(answer["QST"], "9.98")
            self.assertIn("canada.ca/",answer["source"])
        for bad in [row, table.replace("GST and HST", "PST"), table.replace("9.975%", "unknown"), table.replace(row, row+row)]:
            with patch.object(business, "fetch", return_value=bad), self.assertRaises(ValueError):
                business.qc_sale("100.00")

    def test_margin_is_not_markup(self):
        self.assertEqual(business.price("60", "40"), "100.00")
        self.assertEqual(business.price("10", "30"), "14.29")
        for target in ["100", "101", "-10", "NaN"]:
            with self.assertRaises(ValueError):
                business.price("60",target)

    def test_explicit_business_source(self):
        with patch.object(business, "fetch", return_value="<main><p>Use invoices for expense claims.</p><p>Other</p></main>") as call:
            answer = business.guide("expenses","invoices")
            self.assertIn("invoices",str(answer))
            self.assertNotIn("Other",str(answer))
            self.assertNotIn("invoices",call.call_args.args[0])


class TestTrace(unittest.TestCase):
    def test_flags_gaps_without_returning_content(self):
        rows = [("x",1,100,"user","Secret question",None), ("x",2,101,"tool","private details","terminal"),
                ("x",3,105,"assistant","I don’t know what that is.",None), ("x",4,112,"user","Secret",None)]
        events = brix_trace.outcomes(rows,now=500)
        self.assertEqual([e["status"] for e in events],["dead_end","missing"])
        self.assertNotIn("Secret",str(events))
        self.assertNotIn("private",str(events))
        self.assertEqual(events[0]["tools"], ["terminal"])
        self.assertEqual(events[0]["seconds"], 5)

    def test_questions_and_evidence(self):
        rows=[("x",1,100,"user","What is the QST?",None),("x",2,110,"assistant","9.975%",None),
              ("x",3,115,"user","What is the GST?",None),("x",4,132,"assistant","See https://www.canada.ca/en/revenue-agency/",None),
              ("x",5,140,"user","hi",None)]
        self.assertEqual([x["status"] for x in brix_trace.outcomes(rows,now=151)],["check_source","answered","pending"])

    def test_no_approval_refusal(self):
        rows=[("x",1,100,"user","Please batch",None),("x",2,110,"assistant","This is not an approved recipe.",None)]
        self.assertEqual(brix_trace.outcomes(rows,now=120)[0]["status"], "dead_end")

    def test_a_later_reply_does_not_hide_a_skipped_turn(self):
        rows=[("x",1,100,"user","What is this?",None),("x",2,110,"user","Batch that",None),
              ("x",3,120,"assistant","Here's the batch",None)]
        self.assertEqual([e["status"] for e in brix_trace.outcomes(rows,now=500)],["check_overlap","answered"])

    def test_internal_release_label_does_not_count_as_a_good_reply(self):
        for reply in ("Batch status: **not released**.", "NOT_RELEASED", "Batch not-released"):
            rows=[("x",1,100,"user","Batch 50",None),("x",2,110,"assistant",reply,None)]
            self.assertEqual(brix_trace.outcomes(rows,now=120)[0]["status"],"internal_status")
