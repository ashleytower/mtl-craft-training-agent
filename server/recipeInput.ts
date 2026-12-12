import { canonicalUnit, isMeasureWord } from "../shared/units";
import { parseRational, toDecimal, formatExact } from "./beverageScaling";

// Preserve the given dimension. Never convert ounces into a weight or volume.
const countUnits = new Set(["garnish", "leaf", "leaves", "sheet", "sheets", "sprig", "sprigs",
  "bottle", "bottles", "can", "cans", "slice", "slices", "clove", "cloves", "stick", "sticks",
  "pint", "pints", "quart", "quarts", "gallon", "gallons", "bunch", "bunches"]);
const CATEGORIES = ["syrup_or_related_product", "cocktail", "jelly", "recipe"] as const;
const MAX_ITEMS = 40;

export type SpecItem = {
  ingredient_name: string;
  quantity: string;
  unit: string;
  role: "ingredient" | "garnish";
};

export type RecipeSpec = {
  name: string;
  product_category: (typeof CATEGORIES)[number];
  items: SpecItem[];
  method: string | null;
  yieldValue?: string;
  yieldUnit?: string;
};

export type ParsedSpec = { spec: RecipeSpec | null; error: string | null };

const bad = (error: string): ParsedSpec => ({ spec: null, error });

// An unsaved calculation may contain thirds. Postgres numeric only accepts decimals.
function measure(value: unknown, label: string, inline: boolean): string {
  if (typeof value !== "number" && typeof value !== "string") throw new Error(`${label} needs a number`);
  const amount = parseRational(value, label);
  if (amount.n <= 0n) throw new Error(`${label} has a quantity of ${value}`);
  const decimal = toDecimal(amount);
  if (decimal.isExact) return decimal.text;
  if (inline) return formatExact(amount);
  throw new Error(`${label} needs an exact decimal to save. Scale the whole recipe to clear the fraction first.`);
}

// JSON numbers from the database can use scientific notation. Reuse the
// same decimal representation when verifying and promoting a version.
export function storedQuantity(value: number | string): string {
  return measure(value, "Stored quantity", false);
}

export function parseSpec(input: unknown, inline = false): ParsedSpec {
  try {
    return readSpec(input, inline);
  } catch (err) {
    return bad(err instanceof Error ? err.message : "Invalid measurement");
  }
}

function readSpec(input: unknown, inline: boolean): ParsedSpec {
  const raw = (input ?? {}) as Record<string, unknown>;

  const name = typeof raw.name === "string" ? raw.name.trim() : "";
  if (!name) return bad("the recipe needs a name");
  if (name.length > 120) return bad("that name is too long to be a recipe name");

  // No category given: a gelatin line makes it a jelly, anything else a syrup
  // (the old default, which is how four jelly shots ended up filed as syrups).
  const given = typeof raw.product_category === "string" ? raw.product_category.trim() : "";
  const hasGelatin = Array.isArray(raw.items) && raw.items.some(
    i => /g[eé]latin/i.test(String((i as Record<string, unknown> | null)?.ingredient_name ?? ""))
  );
  const category = given || (hasGelatin ? "jelly" : "syrup_or_related_product");
  if (!CATEGORIES.includes(category as never)) {
    return bad(`product_category must be one of ${CATEGORIES.join(", ")}`);
  }

  const rawItems = Array.isArray(raw.items) ? raw.items : null;
  if (!rawItems || rawItems.length === 0) return bad("the recipe needs at least one ingredient");
  if (rawItems.length > MAX_ITEMS) return bad(`at most ${MAX_ITEMS} ingredients per recipe`);

  const items: SpecItem[] = [];
  for (const entry of rawItems) {
    const it = (entry ?? {}) as Record<string, unknown>;
    const iname = typeof it.ingredient_name === "string" ? it.ingredient_name.trim() : "";
    if (!iname) return bad("every ingredient needs a name");

    // A quantity is what somebody measures. It is required, it must be a number,
    // and it must be positive — a zero line is the shape that made a Notion row
    // unversionable rather than a real ingredient.
    const qtyRaw = it.quantity;
    const qty = typeof qtyRaw === "number" ? String(qtyRaw) : String(qtyRaw ?? "").trim();
    if (!qty) return bad(`"${iname}" has no quantity`);
    const quantity = measure(it.quantity, iname, inline);
    const unit = typeof it.unit === "string" ? canonicalUnit(it.unit) : "";
    if (!isMeasureWord(unit) && !countUnits.has(unit)) {
      return bad(`"${iname}" needs a recognized unit. For counted items use unit and name the item.`);
    }

    const role = it.role === "garnish" ? "garnish" : "ingredient";
    items.push({ ingredient_name: iname, quantity, unit, role });
  }

  const method = typeof raw.method === "string" && raw.method.trim() ? raw.method.trim() : null;
  const spec: RecipeSpec = { name, product_category: category as RecipeSpec["product_category"], items, method };
  Object.assign(spec, originalYield(raw, inline));
  return { spec, error: null };
}

export function originalYield(raw: Record<string, unknown>, inline = true) {
  if (raw.yield_value == null && raw.yield_unit == null) return undefined;
  if (raw.yield_value == null || typeof raw.yield_unit !== "string" || !raw.yield_unit.trim()) {
    throw new Error("Give the original yield and its unit together");
  }
  const yieldValue = measure(raw.yield_value, "Original yield", inline);
  const yieldUnit = canonicalUnit(raw.yield_unit);
  if (!/^[\p{L}][\p{L} -]{0,39}$/u.test(yieldUnit)) throw new Error("Invalid yield unit");
  return { yieldValue, yieldUnit };
}

export function displayMeasure(value: string, unit: string): string {
  const label = canonicalUnit(unit);
  if (label === "unit" || label === "garnish") return value;
  const plural = value !== "1" && !/^\d+\/\d+$/.test(value) && ["serving", "drink", "shot", "cup", "batch", "dash", "drop", "splash"].includes(label);
  const suffix = plural ? (["batch", "dash", "splash"].includes(label) ? "es" : "s") : "";
  return `${value} ${label === "gr" ? "g" : label === "l" ? "L" : label}${suffix}`;
}
