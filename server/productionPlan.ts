// Read-only. Each order runs through the same exact scaler as a single batch.
import { canonicalUnit } from "@shared/units";
import { batchCard, drinkMix, exact, isGarnish, scaledLabel, show } from "./batchCard";
import {
  divide,
  inUnit,
  multiply,
  parseRational,
  scaleFormula,
  subtract,
  sum,
  toDecimal,
  type NormalizedFormula,
  type Rational,
  type ScaleRequest,
  type ScaleResult,
} from "./beverageScaling";
import { recipeKey, splitLayer } from "./recipeNames";

const zero = { n: 0n, d: 1n };
const hundred = { n: 100n, d: 1n };
const ceil = (x: Rational) => String((x.n + x.d - 1n) / x.d);
const clean = (s: unknown): s is string =>
  typeof s === "string" && !!s.trim() && s.length <= 150 && !/[\r\n]/.test(s);

export function replaceLine(input: NormalizedFormula, replace: unknown) {
  if (replace == null) return;
  if (!Array.isArray(replace) || replace.length !== 2 || !replace.every(clean)) {
    throw new Error("Give one original ingredient and its replacement.");
  }
  const matches = input.components.filter(c => recipeKey(c.ingredientName) === recipeKey(replace[0]));
  if (matches.length !== 1) throw new Error("Choose one exact ingredient line for the swap.");
  matches[0].ingredientName = replace[1].trim();
}

type Analysis = { dilution?: string; abv?: string[][]; sugar?: string[][]; acid?: string[][] };

// Dilution is water added as a percentage of the undiluted volume.
// Other inputs are label percentages by volume or grams per 100 ml.
export function balance(result: ScaleResult, bar: boolean, options: Analysis): string[] {
  const fields = ["abv", "sugar", "acid"] as const;
  if (result.shortfall || (options.dilution == null && !fields.some(k => options[k]))) return [];
  if (!bar) throw new Error("Use bar measures for dilution and drink concentrations.");
  const info = drinkMix(result, true);
  if (!info) return ["Measure each liquid by volume for dilution and strength."];
  const { mix, total, count, unit } = info;
  const dilution = parseRational(options.dilution ?? 0, "Added water %");
  if (dilution.n < 0n) throw new Error("Added water must be nonnegative.");
  const water = multiply(total, divide(dilution, hundred));
  const final = sum([total, water]);
  const lines = [];
  if (water.n) {
    lines.push(
      "Add " +
        show(water, unit) +
        " water · " +
        show(final, unit) +
        " final · " +
        show(divide(final, count), unit) +
        " per drink"
    );
  }
  for (const field of fields) {
    const entries = options[field];
    if (!entries) continue;
    const values = new Map<string, Rational>();
    if (!Array.isArray(entries)) throw new Error("Use ingredient and strength pairs.");
    for (const pair of entries) {
      if (!Array.isArray(pair) || pair.length !== 2 || !clean(pair[0]))
        throw new Error("Check concentration inputs.");
      const key = recipeKey(pair[0]);
      const v = parseRational(pair[1], field);
      if (
        values.has(key) ||
        !mix.some(c => recipeKey(c.ingredientName) === key) ||
        v.n < 0n ||
        (field === "abv" && v.n > 100n * v.d)
      )
        throw new Error("Check " + field + " for " + pair[0]);
      values.set(key, v);
    }
    const missing = mix.filter(c => !values.has(recipeKey(c.ingredientName)));
    if (missing.length) {
      lines.push(
        "Missing " +
          (field === "abv" ? "ABV" : field) +
          " for " +
          missing.map(c => c.ingredientName).join(", ")
      );
      continue;
    }
    const weighted = sum(
      mix.map(c => multiply(inUnit(exact(c), c.unit, unit, true), values.get(recipeKey(c.ingredientName))!))
    );
    const amount = divide(weighted, final);
    const concentration = field === "abv" ? amount : multiply(amount, { n: 10n, d: 1n });
    const rounded = (200n * concentration.n + concentration.d) / (2n * concentration.d);
    lines.push(
      "Estimated " + toDecimal({ n: rounded, d: 100n }).text + (field === "abv" ? "% ABV" : " g/L " + field)
    );
  }
  return lines;
}

type Order = {
  event?: string;
  formula: string;
  quantity: string;
  unit: string;
  replace?: string[];
  clientProvided?: string[];
};
type Stock = {
  item_name?: string;
  category?: string;
  size?: string;
  unit?: string;
  quantity_status?: string;
  quantity?: number;
};
type Plan = { orders: Order[]; stock?: Stock[]; onHand?: string[][]; containerMl?: string };
type Need = { name: string; unit: string; amount: Rational; garnish: boolean; bar: boolean };

const isVolume = (u: string) => ["oz", "fl oz", "ml", "cl", "dl", "l"].includes(u);
const isMass = (u: string) => ["gr", "kg", "mg"].includes(u);
const stockKey = (s: string) => recipeKey(s).replace(/\s+/g, "");

function addRequirement(needs: Map<string, Need>, result: ScaleResult, bar: boolean) {
  for (const c of result.components) {
    const name = splitLayer(c.ingredientName).name.replace(/\s*\(\d+(?:\.\d+)? sheets?\)/i, "");
    const garnish = isGarnish(c);
    const unit = c.unit === "garnish" ? "unit" : canonicalUnit(c.unit);
    const dimension = isMass(unit)
      ? "mass"
      : isVolume(unit) && (bar || !unit.includes("oz"))
        ? "volume"
        : unit;
    const key = JSON.stringify([stockKey(name), dimension, garnish]);
    const row = needs.get(key) ?? { name, unit, amount: zero, garnish, bar };
    row.bar ||= bar;
    row.amount = sum([row.amount, inUnit(exact(c), unit, row.unit, row.bar)]);
    needs.set(key, row);
  }
}

// A unit count of spirits is not a volume. Only named packs of known size
// or a supplied total for this plan can cover a volume requirement.
function measuredStock(row: Stock, need: Need) {
  if (row.quantity_status !== "verified" || !Number.isSafeInteger(row.quantity) || row.quantity! < 0)
    return null;
  if (row.quantity === 0) return zero;
  const pack = (row.size || row.unit || "").trim().match(/^(\d+(?:\.\d+)?)\s*(oz|ml|l|g|gr|kg)$/i);
  const qty = parseRational(row.quantity, "Count");
  try {
    if (pack) return inUnit(multiply(qty, parseRational(pack[1], "Size")), pack[2], need.unit, need.bar);
    if (row.size || !row.unit) return null;
    return inUnit(qty, row.unit, need.unit, need.bar);
  } catch {
    return null;
  }
}

function compare(needs: Need[], { stock, onHand = [] }: Plan, stockChecks: string[]) {
  const supplied = new Map<Need, Rational>();
  for (const entry of onHand) {
    if (!Array.isArray(entry) || entry.length !== 3 || !clean(entry[0]) || !clean(entry[2]))
      throw new Error("Give item, total and unit.");
    const [name, qty, unit] = entry;
    const same = needs.filter(n => stockKey(n.name) === stockKey(name));
    const matches = same.flatMap(n => {
      try {
        return [{ n, amount: inUnit(parseRational(qty, name), unit, n.unit, n.bar) }];
      } catch {
        return [];
      }
    });
    if (matches.length !== 1) {
      stockChecks.push("Check name and unit for " + name + ". Supplied count unused.");
      continue;
    }
    if (supplied.has(matches[0].n) || matches[0].amount.n < 0n) {
      throw new Error("Give one matching on-hand total for " + name);
    }
    supplied.set(matches[0].n, matches[0].amount);
  }
  const rows = new Map<Need, Stock[]>();
  const ambiguous = new Set<Need>();
  for (const row of stock ?? []) {
    if (!clean(row?.item_name)) continue;
    const key = stockKey(row.item_name);
    const matches = needs.filter(n =>
      row.category === "syrups"
        ? stockKey(n.name) === (key.endsWith("syrup") ? key : key + "syrup")
        : stockKey(n.name) === key
    );
    if (matches.length !== 1) {
      matches.forEach(n => ambiguous.add(n));
      continue;
    }
    const need = matches[0];
    rows.set(need, [...(rows.get(need) ?? []), row]);
  }
  return needs.map(n => {
    const items = rows.get(n) ?? [];
    const manual = supplied.get(n);
    const amounts = manual ? [manual] : items.map(row => measuredStock(row, n));
    const known = sum(amounts.filter((a): a is Rational => a !== null));
    const remaining = subtract(n.amount, known);
    const incomplete = !manual && (!items.length || ambiguous.has(n) || amounts.includes(null));
    const status = remaining.n <= 0n ? "covered" : incomplete ? "check" : "short";
    const missing =
      n.bar && isVolume(n.unit) && remaining.d !== 1n
        ? "≈" + ceil(inUnit(remaining, n.unit, "ml", true)) + " ml"
        : show(remaining, n.unit);
    return {
      name: n.name,
      required: show(n.amount, n.unit),
      garnish: n.garnish,
      status,
      source: manual ? "supplied" : items.length ? "inventory" : "unknown",
      ...(status === "short" && { short: missing }),
      ...(known.n || !incomplete ? { counted: show(known, n.unit) } : {}),
    };
  });
}

export function productionPlan(input: Plan, lookup: (name: string) => NormalizedFormula) {
  if (!Array.isArray(input?.orders) || !input.orders.length || input.orders.length > 100)
    throw new Error("Give 1 to 100 batches.");
  const capacity = input.containerMl == null ? undefined : parseRational(input.containerMl, "Container ml");
  if (capacity && capacity.n <= 0n) throw new Error("Give a positive container size.");
  const needs = new Map<string, Need>();
  const batches = [],
    unresolved = [];
  for (const order of input.orders) {
    try {
      if (!clean(order?.formula) || !clean(order.unit)) throw new Error("Give a recipe and a target.");
      const formula = lookup(order.formula);
      replaceLine(formula, order.replace);
      const bar = canonicalUnit(formula.intendedYieldUnit ?? "") === "drink";
      const unit = canonicalUnit(order.unit);
      const request: ScaleRequest =
        unit === "x"
          ? { mode: "multiplier", multiplier: order.quantity }
          : unit === "mix-g"
            ? { mode: "inputGrams", grams: order.quantity }
            : { mode: "targetYield", targetYieldValue: order.quantity, unit };
      const result = scaleFormula(formula, request, bar);
      const card = batchCard(
        {
          ...result,
          components: result.components.map(c => ({
            ...c,
            ingredientName: scaledLabel(c.ingredientName, result.factor.exact),
          })),
        },
        request,
        bar
      );
      const clientProvided = order.clientProvided;
      if (
        clientProvided &&
        (!Array.isArray(clientProvided) ||
          clientProvided.some(
            name =>
              !clean(name) || !result.components.some(c => recipeKey(c.ingredientName) === recipeKey(name))
          ))
      ) {
        throw new Error("Check client-provided ingredients against the recipe.");
      }
      const components = result.components.filter(
        c => !clientProvided?.some(n => recipeKey(n) === recipeKey(c.ingredientName))
      );
      const prep = { ...result, components };
      const mix = bar && drinkMix(prep, true);
      const containers =
        capacity && mix ? ceil(divide(inUnit(mix.total, mix.unit, "ml", true), capacity)) : undefined;
      addRequirement(needs, prep, bar);
      batches.push({ event: order.event, formula: formula.name, card, containers, clientProvided });
    } catch (error) {
      unresolved.push({
        event: order?.event,
        formula: order?.formula,
        error: error instanceof Error ? error.message : "Check recipe.",
      });
    }
  }
  const stockChecks: string[] = [];
  return {
    batches,
    unresolved,
    needs: compare([...needs.values()], input, stockChecks),
    stockChecks,
    inventoryRead: Array.isArray(input.stock),
  };
}
