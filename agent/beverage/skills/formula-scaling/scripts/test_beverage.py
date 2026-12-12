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
        api.assert_called_once_with("base/api/hermes/formulas?match=espresso+martini+drink", "token")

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

    def test_pasted_recipe_goes_only_to_calculator(self):
        _, api, jev = self.command("scale", "--name", "Muffins", "--makes", "8", "servings",
            "--item", "Flour|1½|cups", "--item", "Sugar|1/3|cup", "--mode", "target-yield",
            "--value", "24", "--unit", "servings")
        api.assert_called_once()
        path, _, body = api.call_args.args
        self.assertEqual(path, "base/api/hermes/scale")
        self.assertNotIn("formula", body)
        self.assertEqual(body["recipe"]["items"][1]["quantity"], "1/3")
        self.assertEqual(body["recipe"]["yield_value"], "8")
        self.assertEqual(body["request"]["unit"], "servings")
        jev.assert_not_called()

    def test_save_and_test_preserve_yield(self):
        for args in [("save", "--name", "Cake"), ("test", "--family", "Cake", "--made-on", "2026-12-12")]:
            _, api, _ = self.command(*args, "--item", "Flour|1½|cups", "--makes", "8", "slices", "--category", "recipe")
            body = api.call_args.args[-1]
            self.assertEqual((body["yield_value"], body["yield_unit"]), ("8", "slices"))
            self.assertEqual(body["product_category"], "recipe")

    def test_brief_prints_only_batch(self):
        with patch.object(b, "_config", return_value=("base", "token")), \
             patch.object(b, "_call", return_value={"card": "Cake · 3×\nFlour 450 g"}), \
             patch("sys.argv", ["beverage.py", "scale", "--formula", "Cake", "--mode", "multiplier", "--value", "3", "--brief"]), \
             patch("sys.stdout", new_callable=io.StringIO) as out:
            b.main()
            self.assertEqual(out.getvalue(), "Cake · 3×\nFlour 450 g\n")

    def test_speech_miss_returns_suggestions_not_an_automatic_choice(self):
        data, api, _ = self.command("list", "--search", "expresso martiny", "--brief")
        self.assertEqual(data["formulas"], [])
        self.assertIn("Espresso Martini", data["suggestions"])
        api.assert_called_once()

    def test_brief_search_has_id_and_yield_but_no_full_recipe(self):
        with patch.object(self,"rows",[dict(self.rows[1],id="v1",yield_unit="drink",components=[1],method="Shake")]):
            data, _, _ = self.command("list", "--search", "espresso", "--brief")
            self.assertEqual(data["formulas"][0]["id"], "v1")
            self.assertEqual(data["formulas"][0]["yield_unit"], "drink")
            self.assertNotIn("components", data["formulas"][0])
            self.assertNotIn("method", data["formulas"][0])

    def test_nonbrief_keeps_exact_detail_without_production_flags(self):
        with patch.object(b, "_config", return_value=("base", "token")), \
             patch.object(b, "_call", return_value={"status": "not_released", "factor": {"exact":"50"}, "card":"Drink · 50 drinks"}), \
             patch("sys.argv", ["beverage.py", "scale", "--formula", "Drink", "--mode", "multiplier", "--value", "50"]), \
             patch("sys.stdout", new_callable=io.StringIO) as out:
            b.main()
            result = json.loads(out.getvalue())
            self.assertNotIn("status", result)
            self.assertEqual(result["factor"]["exact"], "50")

    def test_catalogue_match_wins_even_without_jev(self):
        rows = [dict(row, id=str(i)) for i,row in enumerate(self.rows)]
        with patch.object(b, "_call", return_value={"formulas":rows,"match_ids":["1"]}), \
             patch.object(b, "_config", return_value=("base", "token")), \
             patch.object(b, "_recipe_kind", return_value=None), \
             patch("sys.argv", ["beverage.py","list","--brief","--search","Espresso Martinis"]), \
             patch("sys.stdout", new_callable=io.StringIO) as out:
            b.main()
            self.assertEqual(json.loads(out.getvalue())["formulas"][0]["id"],"1")

    def test_method_uses_same_plural_lookup_as_scale(self):
        rows = [dict(row, id=str(i)) for i,row in enumerate(self.rows)]
        with patch.object(b, "_call", return_value={"formulas":rows,"match_ids":["1"]}) as api, \
             patch.object(b, "_config", return_value=("base", "token")), \
             patch("sys.argv", ["beverage.py","method","--formula","Espresso Martinis"]), \
             patch("sys.stdout", new_callable=io.StringIO) as out:
            b.main()
            self.assertEqual(json.loads(out.getvalue())["name"],"Espresso Martini")
            api.assert_called_once_with("base/api/hermes/formulas?match=Espresso+Martinis", "token")

    def test_saved_recipe_calculation_options(self):
        _, api, _ = self.command("scale","--formula","Test","--makes","1","drink","--bar","--prep",
            "--replace","Vodka","Tequila","--mode","target-yield","--value","25","--unit","drinks")
        body = api.call_args.args[-1]
        self.assertEqual(body["replace"],["Vodka","Tequila"])
        self.assertEqual(body["yield_value"],"1")
        self.assertTrue(body["prep"] and body["bar"])

    def test_history_uses_real_family_and_links_the_dated_trial(self):
        rows = [{"id":"v2","name":"Terry's Espresso Martini Jell-O - test 2026-11-04","product_category":"jelly"}]
        history = {"family":"Terry's Espresso Martini Jell-O","tests":[
            {"made_on":"2026-11-04","change":"less sugar","tastings":[{"notes":"still too sweet"}]}]}
        with patch.object(b, "_config", return_value=("base","token")), \
             patch.object(b, "_call", side_effect=[{"formulas":rows},history]) as api, \
             patch("sys.argv",["beverage.py","recall","--family","Terry’s Espresso Martini Jello"]), \
             patch("sys.stdout",new_callable=io.StringIO) as out:
            b.main()
            self.assertEqual(api.call_args.args[-1],{"family":history["family"]})
            self.assertIn("still too sweet",out.getvalue())

    def test_plan_is_read_only_and_survives_inventory_outage(self):
        with patch.object(b,"_stock",side_effect=ValueError("offline")):
            _,api,_ = self.command("plan","--batch","Friday|Drink|5|drinks","--on-hand","Gin","1","L")
            path,_,body=api.call_args.args
            self.assertTrue(path.endswith("/plan"))
            self.assertEqual(body["orders"][0]["event"],"Friday")
            self.assertEqual(body["onHand"],[["Gin","1","L"]])
            self.assertIsNone(body["stock"])

    def test_trial_discovery_retrieves_tastings_only_for_relevant_recipe(self):
        rows = [{"id":"v2","name":"Berry - test 2026-11-04","product_category":"jelly"},
                {"id":"v3","name":"Berry Syrup - test 2026-12-01","product_category":"syrup_or_related_product"}]
        history = {"family":"Berry","tests":[{"made_on":"2026-11-04","tastings":[{"notes":"too sweet"}]}]}
        with patch.object(b,"_config",return_value=("base","token")), \
             patch.object(b,"_call",side_effect=[{"formulas":rows},history]) as api, \
             patch.object(b,"_recipe_kind",return_value=None), \
             patch("sys.argv",["beverage.py","list","--brief","--search","Berry"]), \
             patch("sys.stdout",new_callable=io.StringIO) as out:
            b.main()
            self.assertEqual(api.call_count,2)
            self.assertIn("too sweet",out.getvalue())
            self.assertNotIn("too sour",out.getvalue())

    def test_api_timeout_returns_a_clear_error(self):
        with patch.object(b.urllib.request, "urlopen", side_effect=TimeoutError("timed out")), \
             patch("sys.stdout",new_callable=io.StringIO) as out:
            with self.assertRaises(SystemExit):
                b._call("http://localhost/api/hermes/plan","token",{})
            self.assertIn("timed out",json.loads(out.getvalue())["error"])
