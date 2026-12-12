import importlib.util
import io
import json
from pathlib import Path
import unittest
from unittest.mock import patch

spec = importlib.util.spec_from_file_location("beverage", Path(__file__).with_name("beverage.py"))
b = importlib.util.module_from_spec(spec)
spec.loader.exec_module(b)


class TestSearch(unittest.TestCase):
    rows = [
        {"name": "Espresso Martini Jell-O", "product_category": "jelly"},
        {"name": "Espresso Martini", "product_category": "cocktail"},
        {"name": "Daiquiri", "product_category": "cocktail"},
    ]

    def command(self, *args, hint=None):
        with patch.object(b, "_config", return_value=("base", "token")), \
             patch.object(b, "_call", return_value={"formulas": self.rows}) as api, \
             patch.object(b, "_recipe_kind", return_value=hint) as jev, \
             patch("sys.argv", ["beverage.py", *args]), patch("sys.stdout", new_callable=io.StringIO) as out:
            b.main()
            return json.loads(out.getvalue()), api, jev

    def test_advisory_only(self):
        data, api, jev = self.command("list", "--search", "espresso martini drink", hint="cocktail")
        self.assertEqual(data["formulas"], [self.rows[1], self.rows[0]])
        jev.assert_called_once_with("espresso martini drink")
        api.assert_called_once_with("base/api/hermes/formulas", "token")

    def test_exact_name_wins_even_with_wrong_hint(self):
        data, _, _ = self.command("list", "--search", "espresso martini", hint="jelly")
        self.assertEqual(data["formulas"][0], self.rows[1])

    def test_without_jev(self):
        data, _, _ = self.command("list", "--search", "espresso")
        self.assertEqual(data["count"], 2)
        data, _, jev = self.command("list")
        jev.assert_not_called()
        self.assertEqual(data["formulas"], self.rows)

    def test_no_private_text_or_uncertain_routing(self):
        for text in ["Test 12345", "hello@example.com", "a" * 100, "a\nb"]:
            self.assertIsNone(b._recipe_kind(text))

    def test_search_strips_unrelated_words_before_jev(self):
        _, _, jev = self.command("list", "--search", "for Yolanda espresso martini")
        jev.assert_called_once_with("espresso martini")

    def test_input_weight(self):
        _, api, _ = self.command("scale", "--formula", "Test", "--mode", "input-grams", "--value", "100")
        self.assertEqual(api.call_args.args[-1]["request"], {"mode": "inputGrams", "grams": "100"})
