/**
 * Ashley sends Brix a recipe (typed, dictated or a photo) and it is saved and
 * approved in one call.
 *
 * HISTORY
 *
 * Built 2026-09-14 as preview -> "confirm <token>" -> approve, with the token a
 * hash of the spec she was read. On 2026-10-20 she retired that step: "I don't
 * want to have to approve". The preview and confirm routes are gone; `save`
 * is the only path, and Brix shows her the saved lines afterwards so a misread
 * line is visible at once.
 *
 * WHAT IT STILL REFUSES
 *
 * A line with no number or with an unsupported unit. A formula key
 * that is already approved: migration 127 makes approval supersede every other
 * approved version under the same key, so saving one from chat would silently
 * retire the recipe the bar is using. A cocktail the CRM already owns.
 */
import type { Express, Request, Response } from "express";
import { createHash } from "node:crypto";
import * as beverage from "./beverageClient";
import { hermesIdentityFromRequest } from "./_core/hermesService";
import { resolveDraftIngredients } from "../shared/ingredients";
import { ownerForDecision } from "./ownerDecisions";

import { parseMethodDraft } from "../shared/method";
import { displayMeasure, parseSpec, storedQuantity, type RecipeSpec } from "./recipeInput";
export { parseSpec, type SpecItem, type RecipeSpec, type ParsedSpec } from "./recipeInput";

/** `Saline Solution` -> `saline-solution`, the shape every other formula key uses. */
export function formulaKey(name: string): string {
  const key = name.trim().toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "");
  return key || "recipe-" + createHash("sha256").update(name.trim().normalize()).digest("hex").slice(0, 20);
}

/**
 * The content hash stored on the draft, used to find the exact draft just
 * written when reading it back.
 *
 * Canonical on purpose: the item order is preserved because line order is part
 * of a recipe, but every field is normalised so that whitespace or casing drift
 * does not read as a different recipe.
 */
export function specFingerprint(spec: RecipeSpec): string {
  const canonical = {
    name: spec.name.trim().toLowerCase(),
    category: spec.product_category,
    items: spec.items.map(i => [
      i.ingredient_name.trim().toLowerCase(), i.quantity.trim(), i.unit, i.role,
    ]),
    method: (spec.method ?? "").trim(),
    yieldValue: spec.yieldValue, yieldUnit: spec.yieldUnit,
  };
  return createHash("sha256").update(JSON.stringify(canonical)).digest("hex").slice(0, 12);
}

/** Every saved line, in words, so she sees exactly what went in. */
export function renderSaved(spec: RecipeSpec): string {
  const lines = [spec.yieldValue && spec.yieldUnit
    ? `${spec.name} · ${displayMeasure(spec.yieldValue, spec.yieldUnit)}` : spec.name];
  for (const i of spec.items) {
    lines.push(`  ${i.ingredient_name} — ${i.quantity} ${i.unit}${i.role === "garnish" ? " (garnish)" : ""}`);
  }
  if (spec.method) lines.push(spec.method);
  return lines.join("\n");
}

/** The draft shape the ingest RPC and `resolveDraftIngredients` both expect.
 *  The key names here are the ones the READER uses; writing {name, quantity,
 *  unit} instead is what once left 56 syrups stored and unreadable. */
export function draftFor(spec: RecipeSpec, fingerprint: string) {
  const recipe = {
    source: "brix_dictated",
    notion_url: null,
    dictated_fingerprint: fingerprint,
    ingredients: spec.items.map(i => ({
      ingredient_name: i.ingredient_name,
      quantity_raw: i.quantity,
      quantity_normalized: i.quantity,
      unit_name: i.unit,
      component_role: i.role,
    })),
    method_source_text: spec.method,
    method_source_text_hi: null,
  };
  const sourceIdentity = `brix-dictated:${formulaKey(spec.name)}`;
  return {
    original_source_hash: createHash("sha256").update(sourceIdentity).digest("hex"),
    external_recipe_id: sourceIdentity,
    name: spec.name,
    product_category: spec.product_category,
    original_recipe_json: {
      ...recipe,
      content_sha256: createHash("sha256").update(JSON.stringify(recipe)).digest("hex"),
    },
    intended_yield_value: spec.yieldValue ?? null,
    intended_yield_unit: spec.yieldUnit ?? null,
    warnings: [],
  };
}

type Reply = { status: number; body: Record<string, unknown> };
const reply = (status: number, body: Record<string, unknown>): Reply => ({ status, body });

/**
 * Save a recipe and approve it, as one step. Shared by `save` and by confirming a
 * recipe test.
 *
 * `replace: false` (save) refuses a key that is already approved. `replace: true`
 * is only for confirming a test: she said "this is the confirmed recipe", so the
 * new version is approved under the family key on purpose and migration 127
 * supersedes the previous one. The CRM cocktail refusal applies either way.
 */
export async function saveApproved(
  owner: NonNullable<ReturnType<typeof ownerForDecision>>,
  spec: RecipeSpec,
  opts: { replace: boolean; rationale?: string }
): Promise<Reply> {
  const actual = specFingerprint(spec);
  const key = formulaKey(spec.name);
  try {
    const approved = (await beverage.listApprovedFormulas(owner)) as Array<{
      formula_key: string; name: string;
    }>;
    if (!opts.replace && approved.some(a => a.formula_key === key)) {
      return reply(409, {
        error:
          `"${spec.name}" already has an approved formula. Approving another under ` +
          `the same key would supersede the one the bar is using, so this refuses. ` +
          `Rename it, or retire the existing version on purpose first.`,
      });
    }

    // A cocktail's quantities live in the CRM and the CRM is authoritative.
    // Dictating one that already exists there would create a second answer.
    if (spec.product_category === "cocktail") {
      const crm = (await beverage.listCrmRecipes()) as Array<{ name: string }>;
      if (crm.some(r => r.name.trim().toLowerCase() === spec.name.trim().toLowerCase())) {
        return reply(409, {
          error:
            `"${spec.name}" is a CRM recipe, and the CRM is authoritative for house ` +
            `cocktail quantities. Change it there, not here.`,
        });
      }
    }

    await beverage.ingestFormulaDrafts(owner, {
      run: {
        intake_kind: "other",
        source_label: "Brix, dictated by the owner",
        original_reference: `brix-dictated:${key}`,
        parser_version: "brix-dictated/1.0.0",
        warnings: [],
      },
      drafts: [draftFor(spec, actual)],
    });

    // Find the draft we just wrote, through the same list Brix reads.
    const drafts = (await beverage.listFormulaDrafts(owner)) as Array<{
      id: string; name: string; original_recipe_json: { dictated_fingerprint?: string } | null;
    }>;
    const draft = drafts.find(
      d => d.original_recipe_json?.dictated_fingerprint === actual && d.name === spec.name
    );
    if (!draft) {
      return reply(502, { error: "the draft was written but could not be read back" });
    }

    // The reader's verdict, not the writer's. A stored recipe nothing can open
    // is the failure this corpus has already had once.
    const resolved = resolveDraftIngredients(draft as never, []);
    if (resolved.blocked || resolved.items.length === 0) {
      return reply(502, {
        error: `the draft was written but does not resolve: ${resolved.blockedReason ?? "no items"}`,
      });
    }

    const version = await beverage.createFormulaVersion(owner, {
      formulaDraftId: draft.id,
      yieldValue: spec.yieldValue, yieldUnit: spec.yieldUnit,
      processSteps: parseMethodDraft(spec.method),
      formulaKey: key,
      name: spec.name,
      components: spec.items.map((i, index) => ({
        line_number: index + 1,
        ingredient_name: i.ingredient_name,
        quantity: i.quantity,
        unit: i.unit,
        component_role: i.role,
      })),
    });
    await beverage.approveFormulaVersion(owner, {
      formulaVersionId: version.id,
      rationale: opts.rationale ??
          "Ashley sent this to Brix. Saved and approved at once (her rule 2026-10-20: no confirm step).",
    });

    const live = (await beverage.listApprovedFormulas(owner)) as Array<{
      id: string; formula_key: string; intended_yield_value?: string | number | null;
      intended_yield_unit?: string | null;
      components: Array<{ingredient_name: string; quantity: string | number; unit: string; component_role: string}>;
    }>;
    const row = live.find(f => f.id === version.id && f.formula_key === key);
    if (!row || (row.intended_yield_value == null ? undefined : storedQuantity(row.intended_yield_value)) !== spec.yieldValue ||
        (row.intended_yield_unit ?? "") !== (spec.yieldUnit ?? "") ||
        row.components.length !== spec.items.length || !row.components.every((c, i) => {
          const item = spec.items[i];
          return c.ingredient_name === item.ingredient_name && storedQuantity(c.quantity) === item.quantity &&
            c.unit === item.unit && c.component_role === item.role;
        })) {
      return reply(502, { error: "Saved but could not read back the same ingredients and yield. Check the saved version before retrying.",
        version_id: version.id });
    }

    return reply(200, {
      approved: true,
      formula_key: key,
      name: spec.name,
      version_id: version.id,
      version_number: version.version_number,
      scalable: true,
      saved: renderSaved(spec),
    });
  } catch (err) {
    return reply(502, { error: err instanceof Error ? err.message : "could not record the recipe" });
  }
}

export function registerRecipeProposalRoutes(app: Express): void {
  app.post("/api/hermes/recipe/save", async (req: Request, res: Response) => {
    if (!hermesIdentityFromRequest(req)) {
      res.status(401).json({ error: "hermes service token required" });
      return;
    }
    // Read from the server's env, never from the request. A body-supplied
    // subject would let anything reaching this route name itself owner.
    const owner = ownerForDecision();
    if (!owner) {
      res.status(503).json({ error: "no owner configured; nothing can be saved" });
      return;
    }

    const { spec, error } = parseSpec(req.body);
    if (error || !spec) {
      res.status(400).json({ error });
      return;
    }
    const out = await saveApproved(owner, spec, { replace: false });
    res.status(out.status).json(out.body);
  });
}
