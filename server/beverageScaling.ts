/**
 * Deterministic formula scaling.
 *
 * Every quantity is carried as an exact rational (BigInt numerator over BigInt
 * denominator), never as a float. A factor like 3700/5250 reduces to 74/105,
 * whose decimal expansion never terminates — binary floating point cannot hold
 * it, and rounding it silently is how a batch sheet ends up wrong. So the exact
 * fraction is always the answer of record, and the decimal rendering is a
 * convenience that is explicitly flagged when it had to be truncated.
 *
 * This module does no I/O, substitutes no ingredients,
 * touches no stock, computes no cost, and never releases a batch.
 */

import { recipeKey, splitLayer } from "./recipeNames";
import { canonicalUnit } from "@shared/units";

/** Digits kept when a decimal expansion does not terminate. */
const DECIMAL_DIGITS = 28;

/**
 * A quantity as it reaches us. Postgres `numeric` inside jsonb_build_object
 * crosses the wire as a JSON number, so this is not always a string however
 * much we would prefer it were — see parseRational.
 */
export type Quantity = string | number;

export type FormulaComponent = {
  lineNumber: number;
  ingredientName: string;
  role?: string;
  /** Decimal as stored in beverage.formula_components.quantity (numeric). */
  quantity: Quantity;
  unit: string;
};

export type NormalizedFormula = {
  formulaVersionId: string;
  name: string;
  intendedYieldValue: Quantity | null;
  intendedYieldUnit: string | null;
  components: FormulaComponent[];
};

export type ScaleRequest =
  | { mode: "multiplier"; multiplier: Quantity }
  | { mode: "inputGrams"; grams: Quantity }
  | { mode: "targetYield"; targetYieldValue: Quantity; unit?: string }
  | {
      mode: "limitingIngredient";
      ingredientName: string;
      availableQuantity: Quantity;
      unit: string;
    };

export type ScaledComponent = {
  role?: string;
  lineNumber: number;
  ingredientName: string;
  unit: string;
  originalQuantity: Quantity;
  scaledQuantity: string;
  scaledQuantityIsExact: boolean;
  /** Only present when the decimal rendering had to be truncated. */
  scaledQuantityExact?: string;
};

type Shortfall = { ingredient: string; missing: string; unit: string };

export type ScaleResult = {
  shortfall?: Shortfall;
  formulaVersionId: string;
  name: string;
  status: "not_released";
  factor: { exact: string; decimal: string; decimalIsExact: boolean };
  scaledYield: { value: string; unit: string | null; isExact: boolean; exact?: string } | null;
  components: ScaledComponent[];
};

export type Rational = { n: bigint; d: bigint };

function gcd(a: bigint, b: bigint): bigint {
  let x = a < 0n ? -a : a;
  let y = b < 0n ? -b : b;
  while (y) {
    [x, y] = [y, x % y];
  }
  return x;
}

function reduce({ n, d }: Rational): Rational {
  if (d === 0n) {
    throw new Error("Cannot divide by zero");
  }
  const sign = d < 0n ? -1n : 1n;
  const divisor = gcd(n, d) || 1n;
  return { n: (n / divisor) * sign, d: (d / divisor) * sign };
}

/**
 * Parse a decimal into an exact rational. Accepts a number as well as a string
 * because Postgres numerics arrive as JSON numbers. A number is stringified
 * rather than used arithmetically, so the exact-rational path is identical
 * either way; precision already lost in JSON cannot be recovered here, which is
 * why the API casts numerics to text at the source.
 */
export function parseRational(raw: Quantity | null | undefined, label: string): Rational {
  if (typeof raw !== "number" && typeof raw !== "string") throw new Error(`${label} needs a quantity`);
  if (String(raw).length > 80) throw new Error(`${label} is too long`);
  // Keep the whole number separate before Unicode expands 1½ to 11⁄2.
  const text = String(raw).trim().replace(/(\d)([¼½¾⅐-⅞])/gu, "$1 $2")
    .normalize("NFKC").replace(/⁄/g, "/").replace(/^\./, "0.");
  const mixed = text.match(/^(?:(\d+)\s+)?(\d+)\s*\/\s*(\d+)$/);
  if (mixed) {
    const d = BigInt(mixed[3]);
    return reduce({ n: BigInt(mixed[1] ?? "0") * d + BigInt(mixed[2]), d });
  }
  if (typeof raw === "number" && Number.isFinite(raw) && text.includes("e")) {
    const [mantissa, exponent] = text.split("e");
    const scale = 10n ** BigInt(Math.abs(Number(exponent)));
    return multiply(parseRational(mantissa, label), Number(exponent) < 0 ? {n: 1n, d: scale} : {n: scale, d: 1n});
  }
  if (!/^-?\d+(\.\d+)?$/.test(text)) {
    throw new Error(`${label} must be a decimal number, received "${raw ?? ""}"`);
  }
  const [whole, fraction = ""] = text.replace("-", "").split(".");
  const sign = text.startsWith("-") ? -1n : 1n;
  const n = sign * BigInt(`${whole}${fraction}`);
  const d = 10n ** BigInt(fraction.length);
  return reduce({ n, d });
}

export function multiply(a: Rational, b: Rational): Rational {
  return reduce({ n: a.n * b.n, d: a.d * b.d });
}

export function subtract(a: Rational, b: Rational): Rational {
  return reduce({ n: a.n * b.d - b.n * a.d, d: a.d * b.d });
}

export function sum(values: Rational[]): Rational {
  return values.reduce(
    (total, v) => reduce({ n: total.n * v.d + v.n * total.d, d: total.d * v.d }),
    { n: 0n, d: 1n }
  );
}

export function divide(a: Rational, b: Rational): Rational {
  if (b.n === 0n) {
    throw new Error("Cannot divide by zero");
  }
  return reduce({ n: a.n * b.d, d: a.d * b.n });
}

function isPositive({ n, d }: Rational): boolean {
  return n > 0n && d > 0n;
}

export function formatExact({ n, d }: Rational): string {
  return d === 1n ? n.toString() : `${n.toString()}/${d.toString()}`;
}

/**
 * Render a rational as a decimal string by long division. Terminates early and
 * reports `isExact: true` when the remainder reaches zero; otherwise truncates
 * at DECIMAL_DIGITS and reports `isExact: false`. It never rounds — a truncated
 * value is always <= the true value, so a scaled batch is never overstated.
 */
export function toDecimal({ n, d }: Rational): { text: string; isExact: boolean } {
  const negative = n < 0n;
  let numerator = negative ? -n : n;
  const whole = numerator / d;
  let remainder = numerator % d;
  if (remainder === 0n) {
    return { text: `${negative ? "-" : ""}${whole.toString()}`, isExact: true };
  }

  let digits = "";
  for (let i = 0; i < DECIMAL_DIGITS && remainder !== 0n; i += 1) {
    remainder *= 10n;
    digits += (remainder / d).toString();
    remainder %= d;
  }
  return {
    text: `${negative ? "-" : ""}${whole.toString()}.${digits}`,
    isExact: remainder === 0n,
  };
}

/**
 * A number someone can actually measure. The exact value stays alongside it —
 * "185/9 gr" is correct but nobody weighs that, and an agent asked to choose
 * between the two will sometimes choose the useless one. So the API decides.
 * Cut to 2 places, retaining four significant digits below 1. Never round up. Shared by /scale and the sugar swap.
 */
export function measurable(value: string, isExact: boolean): string {
  const dot = value.indexOf(".");
  if (dot === -1) return value;
  // Never lose the entire amount of a small dose.
  if (/^-?0\./.test(value)) return value.replace(/(\.0*[1-9]\d{0,3}).*$/, "$1").replace(/\.?0+$/, "");
  const short = value.slice(0, dot + 3).replace(/\.?0+$/, "");
  return isExact && short === value ? value : `${short}`;
}

// Only defined metric ratios cross unit labels. No weight/volume inference.
const metric: Record<string, [string, bigint]> = {
  mg: ["mass", 1n], gr: ["mass", 1000n], kg: ["mass", 1000000n],
  ml: ["volume", 1n], cl: ["volume", 10n], dl: ["volume", 100n], l: ["volume", 1000n],
};

// Explicit bar mode only. One US gallon is 231 cubic inches, 128 fl oz.
const US_OZ_ML = { n: 295735295625n, d: 10000000000n };
export function inUnit(amount: Rational, from: string, to: string, bar = false): Rational {
  const a = canonicalUnit(from), b = canonicalUnit(to);
  if (a === b && a) return amount;
  if (bar && (a === "oz" || a === "fl oz")) return inUnit(multiply(amount, US_OZ_ML), "ml", b, true);
  if (bar && (b === "oz" || b === "fl oz")) return divide(inUnit(amount, a, "ml"), US_OZ_ML);
  if (!Object.hasOwn(metric, a) || !Object.hasOwn(metric, b) || metric[a][0] !== metric[b][0]) {
    throw new Error(`Cannot compare ${from} with ${to}. This scaler does not convert units across dimensions.`);
  }
  return multiply(amount, {n: metric[a][1], d: metric[b][1]});
}

function resolveFactor(formula: NormalizedFormula, request: ScaleRequest, bar: boolean): Rational | Shortfall {
  if (request.mode === "multiplier") {
    const factor = parseRational(request.multiplier, "Multiplier");
    if (!isPositive(factor)) {
      throw new Error("Multiplier must be positive");
    }
    return factor;
  }

  if (request.mode === "inputGrams") {
    const weights = formula.components.map(c => parseRational(c.quantity, c.ingredientName));
    if (!weights.every(isPositive)) throw new Error("Ingredient weights must be positive");
    return divide(parseRational(request.grams, "Input grams"), sum(weights));
  }

  if (request.mode === "targetYield") {
    if (formula.intendedYieldValue === null) {
      throw new Error(
        `${formula.name} has no planned yield, so it cannot be scaled to a target yield`
      );
    }
    const planned = parseRational(formula.intendedYieldValue, "Planned yield");
    const given = parseRational(request.targetYieldValue, "Target yield");
    const target = request.unit ? inUnit(given, request.unit, formula.intendedYieldUnit ?? "") : given;
    if (!isPositive(planned) || !isPositive(target)) {
      throw new Error("Planned yield and target yield must both be positive");
    }
    return divide(target, planned);
  }

  if (request.mode !== "limitingIngredient") throw new Error("Unknown scaling mode");
  const name = recipeKey(request.ingredientName);
  const matches = formula.components.filter(c => recipeKey(c.ingredientName) === name ||
    recipeKey(splitLayer(c.ingredientName).name) === name);
  if (!matches.length) throw new Error(`"${request.ingredientName}" is not a component of ${formula.name}`);
  const required = sum(matches.map(c =>
    inUnit(parseRational(c.quantity, c.ingredientName), c.unit, request.unit, bar)));
  const available = parseRational(request.availableQuantity, "Available quantity");
  if (!isPositive(required) || (!isPositive(available) && !(bar && available.n === 0n))) {
    throw new Error("Required and available quantities must both be positive");
  }
  const factor = divide(available, required);
  if (!bar) return factor;
  // Limit all lines, garnish included, to the number of complete drinks.
  const base = parseRational(formula.intendedYieldValue, "Drinks");
  const count = multiply(factor, base);
  if (count.n < count.d) {
    const missing = subtract(divide(required, base), available);
    return { ingredient: request.ingredientName, missing: formatExact(missing), unit: request.unit };
  }
  return divide({n: count.n / count.d, d: 1n}, base);
}

export function scaleFormula(
  formula: NormalizedFormula,
  request: ScaleRequest,
  bar = false,
): ScaleResult {
  if (bar && canonicalUnit(formula.intendedYieldUnit ?? "") !== "drink") {
    throw new Error("Bar measures need an original yield in drinks.");
  }
  if (formula.components.length === 0) {
    throw new Error(
      `${formula.name} has no normalized component rows, so there is nothing to scale`
    );
  }

  // Keep the display unit in grams too. Truncating a small portion in kg
  // to two decimals would discard up to ten grams per ingredient.
  if (request.mode === "inputGrams") {
    const components = formula.components.map(c => {
      const unit = canonicalUnit(c.unit);
      if (unit === "gr") return c;
      if (unit !== "kg" && unit !== "mg") {
        throw new Error(`Need the weight of ${c.ingredientName} in grams to calculate total input mass`);
      }
      const grams = inUnit(parseRational(c.quantity, c.ingredientName), c.unit, "gr");
      const decimal = toDecimal(grams);
      return { ...c, unit: "gr", quantity: decimal.isExact ? decimal.text : formatExact(grams) };
    });
    formula = { ...formula, components };
  }

  const factor = resolveFactor(formula, request, bar);
  if ("missing" in factor) {
    return {
      formulaVersionId: formula.formulaVersionId, name: formula.name, status: "not_released",
      factor: { exact: "0", decimal: "0", decimalIsExact: true },
      scaledYield: { value: "0", unit: "drink", isExact: true }, components: [], shortfall: factor,
    };
  }
  if (!isPositive(factor)) {
    throw new Error("Scaling factor must be positive");
  }
  const factorDecimal = toDecimal(factor);

  const components = formula.components.map(component => {
    const quantity = parseRational(
      component.quantity,
      `${component.ingredientName} quantity`
    );
    const scaled = multiply(quantity, factor);
    const decimal = toDecimal(scaled);
    const row: ScaledComponent = {
      lineNumber: component.lineNumber,
      role: component.role,
      ingredientName: component.ingredientName,
      unit: component.unit,
      originalQuantity: component.quantity,
      scaledQuantity: decimal.text,
      scaledQuantityIsExact: decimal.isExact,
    };
    if (!decimal.isExact) {
      row.scaledQuantityExact = formatExact(scaled);
    }
    return row;
  });

  let scaledYield: ScaleResult["scaledYield"] = null;
  if (formula.intendedYieldValue !== null) {
    const planned = parseRational(formula.intendedYieldValue, "Planned yield");
    const outputUnit = request.mode === "targetYield" && request.unit ? request.unit : formula.intendedYieldUnit;
    const yieldAmount = outputUnit && formula.intendedYieldUnit
      ? inUnit(multiply(planned, factor), formula.intendedYieldUnit, outputUnit)
      : multiply(planned, factor);
    const decimal = toDecimal(yieldAmount);
    scaledYield = {
      value: decimal.text,
      unit: outputUnit,
      ...(!decimal.isExact && { exact: formatExact(yieldAmount) }),
      isExact: decimal.isExact,
    };
  }

  return {
    formulaVersionId: formula.formulaVersionId,
    name: formula.name,
    // A scaled sheet is a calculation, never a release decision.
    status: "not_released",
    factor: {
      exact: formatExact(factor),
      decimal: factorDecimal.text,
      decimalIsExact: factorDecimal.isExact,
    },
    scaledYield,
    components,
  } as const;
}
