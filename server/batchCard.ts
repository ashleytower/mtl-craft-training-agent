import { canonicalUnit } from "@shared/units";
import { displayMeasure } from "./recipeInput";
import { splitLayer } from "./recipeNames";
import {
  divide, formatExact, inUnit, measurable, multiply, parseRational, sum, toDecimal,
  type ScaleRequest, type ScaleResult, type Rational, type ScaledComponent,
} from "./beverageScaling";

// Keep common kitchen fractions exact. Use a marked approximation for
// recurring weights and volumes, with the exact value in the full response.
function batchAmount(value: string, fraction?: string, unit?: string): string {
  if (!fraction) return value;
  const [n, d] = fraction.split("/").map(BigInt);
  if (d <= 12n && !/^(mg|g|gr|kg|ml|cl|dl|l|oz|fl oz|lb)$/i.test(unit ?? "")) {
    return n < d ? fraction : `${n / d} ${n % d}/${d}`;
  }
  const short = measurable(value, false);
  return /^0(?:\.0+)?$/.test(short) ? fraction : "≈" + short;
}

export const isGarnish = (c: ScaleResult["components"][number]) =>
  c.role === "garnish" || c.unit === "garnish";

export function show(amount: Rational, unit: string) {
  const d = toDecimal(amount);
  return displayMeasure(batchAmount(d.text, d.isExact ? undefined : formatExact(amount), unit), unit);
}

export const exact = (c: ScaledComponent) => parseRational(c.scaledQuantityExact ?? c.scaledQuantity, "Measure");
const ounce = (unit: string) => ["oz","fl oz"].includes(canonicalUnit(unit));

function metricNote(amount: Rational, unit: string, bar: boolean) {
  if (!bar || !ounce(unit)) return "";
  const ml = inUnit(amount, unit, "ml", true);
  const rounded = (ml.n * 2n + ml.d) / (2n * ml.d);
  return " (≈" + (rounded || measurable(toDecimal(ml).text, false)) + " ml)";
}

export function drinkMix(result: ScaleResult, bar: boolean) {
  const output = result.scaledYield;
  if (!output?.unit || canonicalUnit(output.unit) !== "drink") return null;
  const mix = result.components.filter(c => !isGarnish(c));
  if (!mix.length) return null;
  const unit = canonicalUnit(mix[0].unit);
  const volumes = ["oz", "fl oz", "ml", "cl", "dl", "l"];
  if (!volumes.includes(unit) || mix.some(c => bar ? !volumes.includes(canonicalUnit(c.unit))
    : canonicalUnit(c.unit) !== unit)) return null;
  const servings = output.exact ?? output.value;
  if (servings.length > 80 || mix.some(c => (c.scaledQuantityExact ?? c.scaledQuantity).length > 80)) return null;
  const count = parseRational(servings, "Drinks");
  if (count.n <= 0n) return null;
  const total = sum(mix.map(c => inUnit(exact(c), c.unit, unit, bar)));
  return { mix, count, unit, total };
}

function drinkSummary(result: ScaleResult, bar: boolean): string | null {
  const info = drinkMix(result, bar);
  if (!info || info.mix.length < 2 || info.count.n <= info.count.d) return null;
  const { total, unit, count } = info;
  const label = bar ? " before dilution" : " total";
  const pour = divide(total, count);
  return show(total, unit) + metricNote(total, unit, bar) + label + " · " +
    show(pour, unit) + " per drink" + metricNote(pour, unit, bar);
}

export function scaledLabel(name: string, factor: string) {
  return name.replace(/\((\d+(?:\.\d+)?) sheets?\)/i, (_, n) => {
    const count = multiply(parseRational(n, "Sheets"), parseRational(factor, "Factor"));
    return "(" + show(count, "unit") + (count.n === count.d ? " sheet)" : " sheets)");
  });
}

export function ingredientLines(result: ScaleResult, bar = false) {
  const lines: string[] = [];
  const garnish: string[] = [];
  const groups = new Map<string, ScaledComponent[]>();
  for (const c of result.components) {
    const { name, layer } = splitLayer(c.ingredientName);
    if (!groups.has(layer)) groups.set(layer, []);
    groups.get(layer)!.push({ ...c, ingredientName: name });
  }
  for (const [layer, rows] of groups) {
    const mix = rows.filter(c => !isGarnish(c));
    if (layer || groups.size > 1) {
      const subtotal = mix.length && mix.every(c => canonicalUnit(c.unit) === "gr")
        ? " · " + show(sum(mix.map(exact)), "gr") : "";
      lines.push((layer || "Base") + subtotal);
    }
    for (const c of rows) {
      const value = batchAmount(c.scaledQuantity, c.scaledQuantityExact, c.unit);
      const line = c.ingredientName + " " + displayMeasure(value, c.unit);
      if (isGarnish(c)) garnish.push(layer ? layer + " — " + line : line);
      else lines.push(line + (bar && ounce(c.unit) ? metricNote(exact(c), c.unit, true) : ""));
    }
  }
  const summary = drinkSummary(result, bar);
  if (summary) lines.push(summary);
  if (garnish.length) lines.push("Garnish · " + garnish.join(", "));
  return lines;
}

export function batchCard(result: ScaleResult, request: ScaleRequest, bar: boolean): string {
  const output = result.scaledYield;
  const target = request.mode === "inputGrams" ? `${request.grams} g mix`
    : output && output.unit ? displayMeasure(batchAmount(output.value, output.exact, output.unit), output.unit)
    : `${result.factor.decimalIsExact ? result.factor.decimal : result.factor.exact}×`;
  if (result.shortfall) {
    const { missing, unit, ingredient } = result.shortfall;
    return result.name + " · 0 drinks\nAdd " + show(parseRational(missing, "Shortfall"), unit) + " " + ingredient + " for one drink";
  }
  const header = result.name + " · " + target + (bar && result.components.some(c => ounce(c.unit)) ? " · US fl oz" : "");
  return [header, ...ingredientLines(result, bar)].join("\n");
}
