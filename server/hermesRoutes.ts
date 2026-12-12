/**
 * Plain REST surface for the Hermes agent.
 *
 * tRPC's batching and superjson encoding are awkward to call from a skill
 * script, so the agent gets a small, explicit JSON API instead.
 *
 * Most of it is read-and-calculate. The writes it does allow are narrow and
 * each carries its own gate: queued research candidates (nothing citable until
 * approved), a recipe Ashley sends (saved and approved in one step, her rule 2026-10-20), and batch capture —
 * where the measured yield is read back before it is stored. Approving a
 * formula version is NOT among them; that lives behind `humanProcedure` in the
 * tRPC router.
 */
import type { Express, Request, Response } from "express";
import { hermesIdentityFromRequest } from "./_core/hermesService";
import * as beverage from "./beverageClient";
import { productionPlan, balance, replaceLine } from "./productionPlan";
import { originalYield, parseSpec } from "./recipeInput";
import { measurable, scaleFormula, type NormalizedFormula, type ScaleRequest, type ScaleResult } from "./beverageScaling";
import { recipeKey, splitLayer } from "./recipeNames";
import { batchCard, ingredientLines, scaledLabel } from "./batchCard";
import { swapSugar } from "./sugarSwap";
import { embedToLiteral } from "./knowledgeEmbedding";
import { isLocalTranscript } from "./knowledgeCorpus";
import { loadedRevision } from "./buildRevision";
import { parseResearchCandidates } from "./researchCandidates";
import { crmRecipeToIngredients, normaliseRecipeName } from "@shared/ingredients";
import { methodForAgent, type StoredMethod } from "@shared/method";
import { NUMERIC_PATTERN, parseYieldClaim, yieldToken } from "./batchYield";

type ApprovedFormula = {
  id: string;
  formula_key: string;
  version_number: number | null;
  source?: "crm";
  name: string;
  product_category: string | null;
  intended_yield_value: string | null;
  intended_yield_unit: string | null;
  process_json: StoredMethod;
  components: Array<{
    line_number: number;
    ingredient_name: string;
    component_role?: string;
    quantity: string;
    unit: string;
  }>;
};

// A CRM recipe already describes one drink. Do not create a formula version
// just to answer a question, or pass a CRM id to the production batch writer.
async function recipeCatalogue(identity: Parameters<typeof beverage.listApprovedFormulas>[0]) {
  const [saved, crm] = await Promise.all([
    beverage.listApprovedFormulas(identity) as Promise<ApprovedFormula[]>,
    beverage.listCrmRecipes().catch(() => null),
  ]);
  const formulas = [...saved];
  const names = new Set(saved.filter(f => f.product_category === "cocktail")
    .map(f => normaliseRecipeName(f.name)));
  const incomplete: string[] = [];
  for (const drink of crm ?? []) {
    if (!drink.name.trim()) continue;
    if (drink.ingredients.some(i => !i || typeof i.name !== "string" || !i.name.trim()
        || (i.type != null && typeof i.type !== "string")
        || (i.unit != null && typeof i.unit !== "string")
        || (i.quantityPerDrink != null && !["number", "string"].includes(typeof i.quantityPerDrink)))) {
      incomplete.push(drink.name);
      continue;
    }
    const lines = crmRecipeToIngredients(drink);
    if (!lines.some(i => i.role === "ingredient") ||
        lines.some(i => !i.quantity || i.quantity === "0" || !i.unit)) {
      incomplete.push(drink.name);
      continue;
    }
    const key = normaliseRecipeName(drink.name);
    if (names.has(key)) {
      // Older imports omitted the one-drink yield. Only borrow it from a
      // unique per-drink counterpart with the same measurements and garnish.
      const index = formulas.findIndex(f => f.product_category === "cocktail" && normaliseRecipeName(f.name) === key);
      const original = formulas[index];
      if (original.intended_yield_value == null &&
          crm?.filter(r => normaliseRecipeName(r.name) === key).length === 1 &&
          original.components.length === lines.length && lines.every((line, i) => {
            const c = original.components[i];
            return recipeKey(c.ingredient_name) === recipeKey(line.name) &&
              String(c.quantity) === String(line.quantity) && c.unit === line.unit && c.component_role === line.role;
          })) {
        formulas[index] = { ...original, intended_yield_value: "1", intended_yield_unit: "drink" };
      }
      continue;
    }
    const id = "crm:" + drink.id;
    formulas.push({
      id, formula_key: id, version_number: null, source: "crm",
      name: drink.name.trim(), product_category: "cocktail",
      intended_yield_value: "1", intended_yield_unit: "drink",
      process_json: { source: "crm", raw: typeof drink.method === "string" ? drink.method : null },
      components: lines.map((i, index) => ({
        line_number: index + 1, ingredient_name: i.name, quantity: i.quantity!,
        unit: i.unit!, component_role: i.role,
      })),
    });
  }
  return { formulas, incomplete, warning: crm ? undefined : "Cocktail catalogue unavailable. Showing saved recipes only." };
}

// One resolution order for catalogue search, preparation and calculation.
// Only a whole cocktail name can take a drink suffix or a regular plural.
// Never auto-select a partial, misspelling, flavoured variant or jelly.
function recipeMatches(rows: ApprovedFormula[], wanted: string) {
  const key = recipeKey;
  const name = key(wanted);
  const exact = rows.filter(f => f.id === wanted.trim() || key(f.name) === name);
  if (exact.length) return exact;
  const drink = name.replace(/ (?:cocktail|drink)s?$/, "");
  return rows.filter(f => {
    if (f.product_category === "syrup_or_related_product" && name.endsWith(" syrup")) {
      return key(f.name).replace(/ /g, "") === name.slice(0, -6).replace(/ /g, "");
    }
    if (f.product_category !== "cocktail") return false;
    const base = key(f.name);
    const plural = /[^aeiou]y$/.test(base) ? base.slice(0, -1) + "ies"
      : base + (/(?:s|x|z|ch|sh)$/.test(base) ? "es" : "s");
    return drink === base || drink === plural;
  });
}

function findApproved(
  approved: ApprovedFormula[],
  wanted: string
): { formula: ApprovedFormula } | { status: number; body: Record<string, unknown> } {
  const matches = recipeMatches(approved, wanted);
  if (matches.length === 0) {
    return {
      status: 404,
      body: {
        error: `No saved recipe matches "${wanted}".`,
        approved_names: approved.map(f => f.name),
      },
    };
  }
  if (matches.length > 1) {
    return {
      status: 409,
      body: {
        error: `"${wanted}" matches ${matches.length} recipes. Use the id.`,
        candidates: matches.map(f => ({ id: f.id, name: f.name, version: f.version_number })),
      },
    };
  }
  return { formula: matches[0] };
}

function toNormalized(formula: ApprovedFormula): NormalizedFormula {
  return {
    formulaVersionId: formula.id,
    name: formula.name,
    intendedYieldValue: formula.intended_yield_value,
    intendedYieldUnit: formula.intended_yield_unit,
    components: (formula.components ?? []).map(c => ({
      lineNumber: c.line_number,
      ingredientName: c.ingredient_name,
      role: c.component_role,
      quantity: c.quantity,
      unit: c.unit,
    })),
  };
}

// Missing finished yields are common. Offer a reproducible ratio without
// treating raw weight, added water or strained syrup as interchangeable.
function syrupPrep(library: ApprovedFormula[], result: ScaleResult) {
  const syrups = library.filter(f => f.product_category === "syrup_or_related_product");
  const notes: string[] = [];
  const seen = new Set<string>();
  for (const c of result.components) {
    const { name } = splitLayer(c.ingredientName);
    if (!/\bsyrup\b/i.test(name) || c.role === "garnish") continue;
    const matches = recipeMatches(syrups, name);
    if (matches.length !== 1) {
      notes.push(name + (matches.length ? " · multiple house recipes" : " · no exact house match"));
      continue;
    }
    const syrup = toNormalized(matches[0]);
    if (seen.has(syrup.formulaVersionId)) continue;
    seen.add(syrup.formulaVersionId);
    const sugar = syrup.components.find(i => recipeKey(i.ingredientName) === "sugar");
    const request: ScaleRequest = sugar && /^(g|gr|kg|mg)$/i.test(sugar.unit)
      ? { mode: "limitingIngredient", ingredientName: "Sugar", availableQuantity: 100, unit: "gr" }
      : { mode: "multiplier", multiplier: 1 };
    try {
      const ratio = scaleFormula(syrup, request);
      notes.push(syrup.name + " · input ratio · " + ingredientLines(ratio).join(", "));
    } catch {
      notes.push(syrup.name + " · check the saved ingredient measures");
    }
  }
  return notes;
}

/**
 * The citation, composed here rather than by the agent.
 *
 * A model asked to "cite the lesson and timestamp" will mostly do it and
 * occasionally invent a plausible one, and a fabricated timestamp on a real
 * lesson is worse than no citation at all — it looks checkable and isn't. So
 * the string is built from the stored locator and handed over finished.
 */
// KEEP IN SYNC: the locator fields this function requires to build a checkable
// reference are counted as `citable` by db/migrations/124_coverage_source_
// provenance.sql, which re-states the same rule in SQL. Change the rule here and
// that counter starts reporting on a rule this function no longer follows.
export function citationFor(result: beverage.KnowledgeResult): string {
  const locator = result.locator ?? {};
  const url = typeof locator.source_url === "string" ? locator.source_url : null;

  if (result.kind === "chunk") {
    // A pasted passage from a purchased book is cited as a book, by page. Its
    // locator says `page_text_only` so migration 124 counts it citable, but the
    // lesson wording below would attribute it to the course. See
    // server/knowledgeBookExcerpts.ts before changing either.
    if (locator.medium === "book_excerpt") {
      const author = typeof locator.creator === "string" ? `${locator.creator}, ` : "";
      const section = typeof locator.section === "string" ? `, "${locator.section}"` : "";
      const page = locator.page_reference ?? "page not recorded";
      return `${author}${result.source_title}, ${page}${section}${url ? ` — ${url}` : ""}`;
    }

    const lessonNumber = locator.lesson_number;
    const lessonTitle = locator.lesson_title;
    const course = locator.course_title ?? "Art of Drink course";
    const lesson =
      lessonNumber && lessonTitle
        ? `lesson ${lessonNumber} "${lessonTitle}"`
        : (lessonTitle ?? result.source_title);

    // A caption chunk has a clock; a page-text chunk does not and must never be
    // given one. Some lessons had no caption track, so their body is prose on a
    // page — cited by section and paragraph, which a reader can actually check.
    const where =
      locator.retrieval_type === "page_text_only"
        ? ` (lesson page, ${locator.page_reference ?? "no paragraph recorded"})`
        : locator.timestamp
          ? ` at ${locator.timestamp}`
          : "";

    // Not every clock comes from the publisher. Seven lessons' narration was
    // transcribed on this machine because their player exposes no caption
    // track, and a Whisper guess must not read as the publisher's own words.
    //
    // This has to happen HERE. The source row's governed summary carries the
    // same disclaimer, but that is written once per lesson at ingest time,
    // whereas this string is the one a reader sees against an actual quote —
    // and by this function's own reasoning, it is built rather than left to the
    // model to infer from a raw `caption_origin` field it may never read.
    const provenance = isLocalTranscript(locator.caption_origin)
      ? " (local transcript, unreviewed machine output)"
      : "";

    return `${course}, ${lesson}${where}${provenance}${url ? ` — ${url}` : ""}`;
  }

  const publisher = result.publisher ? `${result.publisher}, ` : "";
  return `${publisher}"${result.source_title}"${url ? ` — ${url}` : ""}`;
}

export function registerHermesRoutes(app: Express) {
  /**
   * Is this process up, and which revision is it running?
   *
   * Deliberately the only unauthenticated route, and deliberately the only one
   * that touches no database. Both choices are the point:
   *
   *   - Unauthenticated, because a probe that returns 401 cannot tell "the API
   *     is down" from "the Hermes boundary is switched off", and those need
   *     different fixes. `hermes_service` reports the second directly.
   *   - No database, because liveness must not depend on Supabase being
   *     reachable, and because an open route that queries on demand is a free
   *     way to make this process do work. Corpus truth already has a route
   *     (`/api/hermes/knowledge/coverage`) and it is token-gated; the release
   *     check calls both rather than duplicating counts here.
   *
   * It reports no secret: a git SHA of a private repo, a boolean, and a
   * version string. `revision_source` is what makes the SHA usable as
   * evidence — see `server/buildRevision.ts`.
   */
  app.get("/api/hermes/health", (_req: Request, res: Response) => {
    const { revision, source } = loadedRevision();
    res.json({
      status: "ok",
      service: "beverage-api",
      revision,
      revision_source: source,
      // Whether the agent boundary is configured at all. `enabled` here does
      // not claim the token is correct — only that the service is switched on
      // and has both a token and a subject to check against.
      hermes_service:
        process.env.HERMES_SERVICE_ENABLED === "true" &&
        (process.env.HERMES_SERVICE_TOKEN ?? "").trim() !== "" &&
        (process.env.HERMES_SERVICE_SUBJECT ?? "").trim() !== ""
          ? "enabled"
          : "disabled",
    });
  });

  /** Approved formulas the agent may talk about and scale. */
  app.get("/api/hermes/formulas", async (req: Request, res: Response) => {
    const identity = hermesIdentityFromRequest(req);
    if (!identity) {
      res.status(401).json({ error: "hermes service token required" });
      return;
    }

    try {
      const { formulas, incomplete, warning } = await recipeCatalogue(identity);
      const match = req.query?.match;
      res.json({
        ...(typeof match === "string" && { match_ids: recipeMatches(formulas, match).map(f => f.id) }),
        incomplete, warning,
        count: formulas.length,
        formulas: formulas.map(f => ({
          id: f.id,
          name: f.name,
          version: f.version_number,
          source: f.source ?? "beverage",
          // Carried so a syrup/cocktail question is answerable from this one
          // call, rather than by asking the operator to narrow it.
          product_category: f.product_category,
          yield: f.intended_yield_value,
          yield_unit: f.intended_yield_unit,
          // Always present, even when empty, so "how do I make it" is
          // answerable from the same call that answers "what is in it".
          method: methodForAgent(f.process_json),
          components: f.components,
        })),
      });
    } catch (error) {
      res.status(502).json({
        error: error instanceof Error ? error.message : "lookup failed",
      });
    }
  });

  /**
   * What EXISTS but is not yet approved. Names and categories only —
   * deliberately no quantities, because an unapproved draft must never be the
   * source of a number someone measures. This exists so the agent can say
   * "there is a draft awaiting approval" instead of "there isn't one", which
   * is misleading when the recipe plainly exists.
   */
  app.get("/api/hermes/drafts", async (req: Request, res: Response) => {
    const identity = hermesIdentityFromRequest(req);
    if (!identity) {
      res.status(401).json({ error: "hermes service token required" });
      return;
    }

    const search = typeof req.query.search === "string" ? req.query.search.trim().toLowerCase() : "";
    try {
      const drafts = (await beverage.listFormulaDrafts(identity)) as Array<{
        id: string;
        name: string;
        product_category: string;
        draft_status: string;
        original_recipe_json: { ingredients?: unknown[] } | null;
        method_source_text: string | null;
      }>;
      const rows = drafts
        .filter(d => !search || d.name.toLowerCase().includes(search))
        .map(d => ({
          name: d.name,
          product_category: d.product_category,
          draft_status: d.draft_status,
          has_ingredients: (d.original_recipe_json?.ingredients ?? []).length > 0,
          // Whether one exists, not what it says. An unapproved method is no
          // safer to follow than an unapproved quantity.
          has_method: Boolean(d.method_source_text),
          approved: false,
        }));
      res.json({ count: rows.length, search: search || null, drafts: rows });
    } catch (error) {
      res.status(502).json({
        error: error instanceof Error ? error.message : "lookup failed",
      });
    }
  });

  /**
   * Search the governed knowledge corpus.
   *
   * This is the only route that answers a technique question, and it answers it
   * with somebody else's words plus a citation — never with a formula. Two
   * result kinds come back and the difference matters:
   *
   *   quotable: true   course material we hold in full. `body` is the actual
   *                    transcript and may be read out, attributed.
   *   quotable: false  a public source we may only cite. `body` is a governed
   *                    summary someone already wrote; there is no fuller text
   *                    behind it to go and find.
   *
   * `search_mode` reports whether the embedding service was reachable. A
   * text-only answer is a real answer, just a narrower one, and saying so beats
   * a silent downgrade that reads as a thin corpus.
   */
  app.get("/api/hermes/knowledge", async (req: Request, res: Response) => {
    const identity = hermesIdentityFromRequest(req);
    if (!identity) {
      res.status(401).json({ error: "hermes service token required" });
      return;
    }

    const query = typeof req.query.q === "string" ? req.query.q.trim() : "";
    if (!query) {
      res.status(400).json({ error: "q is required" });
      return;
    }
    const parsedLimit = Number.parseInt(String(req.query.limit ?? "6"), 10);
    const limit = Number.isNaN(parsedLimit) ? 6 : parsedLimit;

    try {
      // Null when the local embedding service is down; the RPC then ranks by
      // full text alone and says so in `search_mode`.
      const embedding = await embedToLiteral(query);
      const found = await beverage.searchKnowledge(identity, {
        query,
        embedding,
        limit,
      });

      res.json({
        query: found.query,
        search_mode: found.search_mode,
        count: found.count,
        boundary: found.boundary,
        results: found.results.map(result => ({
          citation: citationFor(result),
          quotable: result.kind === "chunk",
          // Every result already carries a finished `citation`, so this is not
          // permission to omit one — it is the source's own declared rights
          // posture, and it was being computed, stored and returned by the RPC
          // only to be dropped here. Forwarded so the field means something.
          citation_required: result.citation_required,
          authority_tier: result.authority_tier,
          // Only a chunk has a review vocabulary (pending_review / reviewed /
          // rejected). For a source the RPC echoes operational_status into this
          // field, which reads as a review state and is not one — so it is not
          // forwarded. `operational_status` below carries the real answer.
          review_status: result.kind === "chunk" ? result.review_status : null,
          operational_status: result.operational_status,
          source_key: result.source_key,
          text: result.body,
          locator: result.locator,
        })),
      });
    } catch (error) {
      res.status(502).json({
        error: error instanceof Error ? error.message : "knowledge search failed",
      });
    }
  });

  /**
   * What the corpus holds, per source and per course lesson.
   *
   * Returns CONTENT coverage and MANIFEST coverage as separate numbers. All 39
   * manifest rows have always existed; what matters is how many carry material
   * Brix can answer from, and the two must never be conflated in a report.
   *
   * `content_kind` per item is one of `captions`, `page_text`, `register_only`
   * (a quiz — course metadata, not knowledge) or `none` (the real gap). Without
   * this route the agent would have to take a coverage claim on faith from a
   * prompt, and a prompt cannot know when someone collects another lesson.
   */
  app.get("/api/hermes/knowledge/coverage", async (req: Request, res: Response) => {
    const identity = hermesIdentityFromRequest(req);
    if (!identity) {
      res.status(401).json({ error: "hermes service token required" });
      return;
    }

    try {
      // Passed through as the database computes it. Content coverage and
      // manifest coverage are separate numbers on purpose: 39 manifest rows
      // have always existed, and the question that matters is how many carry
      // material Brix can actually answer from.
      const coverage = await beverage.knowledgeCoverage(identity);
      res.json(coverage);
    } catch (error) {
      res.status(502).json({
        error: error instanceof Error ? error.message : "coverage lookup failed",
      });
    }
  });

  /**
   * Scale an approved formula. Accepts the formula by id or by name so the
   * agent can act on what someone said out loud. Never releases a batch.
   */
  /**
   * Queue a citation Brix found, for Ashley to decide on.
   *
   * Brix does its own searching with its own tools; this route governs what
   * happens to what it finds. Every row lands `proposed` and
   * `public_summary_only`, holds a URL and at most a 1000-character summary, and
   * retains no source text. Nothing here is citable by the agent until Ashley
   * promotes it, and she is the only one who can: the decide RPC requires owner
   * or approver and the Hermes subject is an operator.
   *
   * This is the single write on the agent surface. See knowledgeBoundary.test.ts.
   */
  app.post("/api/hermes/research", async (req: Request, res: Response) => {
    const identity = hermesIdentityFromRequest(req);
    if (!identity) {
      res.status(401).json({ error: "hermes service token required" });
      return;
    }

    const question = typeof req.body?.question === "string" ? req.body.question.trim() : "";
    if (!question) {
      res.status(400).json({ error: "question is required" });
      return;
    }
    const transport = req.body?.transport ?? "manual";
    if (transport !== "manual" && transport !== "firecrawl" && transport !== "last30days") {
      res.status(400).json({ error: "transport must be manual, firecrawl or last30days" });
      return;
    }

    const parsed = parseResearchCandidates(req.body?.candidates);
    if (parsed.error) {
      res.status(400).json({ error: parsed.error });
      return;
    }

    try {
      const recorded = await beverage.recordResearchCandidates(identity, {
        question,
        transport,
        candidates: parsed.candidates,
      });
      res.json({
        ...recorded,
        queued: parsed.candidates.length,
        // Said back to the agent so it repeats the boundary rather than implying
        // the find is now usable.
        note:
          "Queued for review. Nothing is citable until it is approved, and " +
          "approval is the owner's, not the agent's.",
      });
    } catch (error) {
      res.status(502).json({
        error: error instanceof Error ? error.message : "could not record candidates",
      });
    }
  });

  /**
   * What is waiting on Ashley. Filtered to `proposed` on purpose: a list that
   * also returns discarded rows would have the agent offering her things she has
   * already said no to, which is the trap `beverage_list_formula_drafts` still
   * has open.
   */
  app.get("/api/hermes/research", async (req: Request, res: Response) => {
    const identity = hermesIdentityFromRequest(req);
    if (!identity) {
      res.status(401).json({ error: "hermes service token required" });
      return;
    }
    try {
      const rows = await beverage.listResearchCandidates(identity);
      const pending = rows.filter(row => row.candidate_status === "proposed");
      res.json({
        count: pending.length,
        candidates: pending.map(row => ({
          id: row.id,
          title: row.title,
          source_url: row.source_url,
          governed_summary: row.governed_summary,
          question: row.question,
          created_at: row.created_at,
        })),
      });
    } catch (error) {
      res.status(502).json({
        error: error instanceof Error ? error.message : "lookup failed",
      });
    }
  });

  // One catalogue snapshot for all events. Plans never open a batch or write inventory.
  app.post("/api/hermes/plan", async (req: Request, res: Response) => {
    const identity = hermesIdentityFromRequest(req);
    if (!identity) return res.status(401).json({ error: "hermes service token required" });
    try {
      const { formulas, warning } = await recipeCatalogue(identity);
      const plan = productionPlan(req.body, name => {
        const found = findApproved(formulas, name);
        if ("status" in found) throw new Error(String(found.body.error));
        return toNormalized(found.formula);
      });
      res.json({ ...plan, warning });
    } catch (error) {
      res.status(400).json({ error: error instanceof Error ? error.message : "Check the order." });
    }
  });

  app.post("/api/hermes/scale", async (req: Request, res: Response) => {
    const identity = hermesIdentityFromRequest(req);
    if (!identity) {
      res.status(401).json({ error: "hermes service token required" });
      return;
    }

    const { formula, recipe, request: scaleRequest } = req.body ?? {};
    if (!scaleRequest || typeof scaleRequest !== "object") {
      res.status(400).json({ error: "request is required" });
      return;
    }

    let input: NormalizedFormula;
    let library: ApprovedFormula[] = [];
    let source: string;
    let method: StoredMethod;
    if (recipe != null) {
      if (formula != null) {
        res.status(400).json({ error: "Supply either a saved formula or an inline recipe" });
        return;
      }
      const { spec, error } = parseSpec(recipe, true);
      if (!spec) {
        res.status(400).json({ error });
        return;
      }
      input = {
        formulaVersionId: "", name: spec.name,
        intendedYieldValue: spec.yieldValue ?? null, intendedYieldUnit: spec.yieldUnit ?? null,
        components: spec.items.map((i, index) => ({
          lineNumber: index + 1, ingredientName: i.ingredient_name,
          quantity: i.quantity, unit: i.unit, role: i.role,
        })),
      };
      source = "inline";
      method = null;
    } else {
      if (typeof formula !== "string" || !formula.trim()) {
        res.status(400).json({ error: "formula (id or name) is required" });
        return;
      }
      let catalogue;
      try {
        catalogue = await recipeCatalogue(identity);
      } catch (error) {
        res.status(502).json({
          error: error instanceof Error ? error.message : "lookup failed",
        });
        return;
      }

      const found = findApproved(catalogue.formulas, formula);
      if ("status" in found) {
        if (found.status === 404 && catalogue.warning) {
          res.status(503).json({ error: catalogue.warning });
        } else if (found.status === 404 && catalogue.incomplete.some(n => n.trim().toLowerCase() === formula.trim().toLowerCase())) {
          res.status(422).json({ error: "Cocktail found but its ingredient measurements are incomplete." });
        } else {
          res.status(found.status).json(found.body);
        }
        return;
      }
      library = catalogue.formulas;
      input = toNormalized(found.formula);
      source = found.formula.source ?? "beverage";
      method = found.formula.process_json;
    }

    try {
      const { bar = false, replace, prep } = req.body;
      if (typeof bar !== "boolean") throw new Error("bar must be boolean");
      if (recipe == null) {
        const base = originalYield(req.body);
        if (base) {
          if (input.intendedYieldValue != null) throw new Error("Use the recorded yield for this recipe.");
          input.intendedYieldValue = base.yieldValue;
          input.intendedYieldUnit = base.yieldUnit;
        }
      }
      replaceLine(input, replace);
      if (prep && recipe != null) library = await beverage.listApprovedFormulas(identity) as ApprovedFormula[];
      const result = scaleFormula(input, scaleRequest, bar);
      for (const c of result.components) c.ingredientName = scaledLabel(c.ingredientName, result.factor.exact);
      const card = batchCard(result, scaleRequest, bar);
      const notes = prep ? syrupPrep(library, result) : [];
      notes.push(...balance(result, bar, req.body));
      // A kitchen calculation has no production lifecycle. Keep the release
      // status on the internal plan, out of both text and voice answers.
      res.json({
        name: result.name,
        scaledYield: result.scaledYield,
        shortfall: result.shortfall,
        source, card: [card, ...notes].join("\n"),
        formulaVersionId: result.formulaVersionId || null,
        // Scaling is when someone is about to make the thing, so the method
        // belongs in this response rather than behind another call.
        method: replace ? null : methodForAgent(method),
        ...(replace && { replace, originalMethod: methodForAgent(method) }),
        factor: {
          ...result.factor,
          measurable: measurable(result.factor.decimal, result.factor.decimalIsExact),
        },
        components: result.components.map(c => ({
          ...c,
          // What to say out loud, alongside the exact value already present.
          measurable: measurable(c.scaledQuantity, c.scaledQuantityIsExact),
        })),
      });
    } catch (error) {
      res.status(400).json({
        error: error instanceof Error ? error.message : "scaling refused",
      });
    }
  });

  /**
   * How much of her syrup replaces the sugar in a jelly (Ashley 2026-10-22). Read-only:
   * resolves two approved recipes and calls swapSugar. Every ml counts as g, eggs 50 g
   * and nutmeg 10 g each (her rules 2026-10-23/24); any other unit is refused by name.
   * Writes nothing.
   */
  app.post("/api/hermes/recipe/swap-sugar", async (req: Request, res: Response) => {
    const identity = hermesIdentityFromRequest(req);
    if (!identity) {
      res.status(401).json({ error: "hermes service token required" });
      return;
    }
    const { jelly, syrup, sugar_line } = req.body ?? {};
    for (const [key, value] of [["jelly", jelly], ["syrup", syrup]] as const) {
      if (typeof value !== "string" || !value.trim()) {
        res.status(400).json({ error: `${key} (id or name) is required` });
        return;
      }
    }

    let approved: ApprovedFormula[];
    try {
      approved = (await beverage.listApprovedFormulas(identity)) as ApprovedFormula[];
    } catch (error) {
      res.status(502).json({ error: error instanceof Error ? error.message : "lookup failed" });
      return;
    }
    const j = findApproved(approved, jelly);
    if ("status" in j) {
      res.status(j.status).json(j.body);
      return;
    }
    const s = findApproved(approved, syrup);
    if ("status" in s) {
      res.status(s.status).json(s.body);
      return;
    }
    try {
      const line = typeof sugar_line === "string" && sugar_line.trim() ? sugar_line : undefined;
      res.json(swapSugar(toNormalized(j.formula), toNormalized(s.formula), line));
    } catch (error) {
      res.status(409).json({ error: error instanceof Error ? error.message : "swap refused" });
    }
  });

  app.post("/api/hermes/batch/open", async (req: Request, res: Response) => {
    const identity = hermesIdentityFromRequest(req);
    if (!identity) {
      res.status(401).json({ error: "hermes service token required" });
      return;
    }
    const formulaVersionId =
      typeof req.body?.formula_version_id === "string"
        ? req.body.formula_version_id.trim() : "";
    if (!formulaVersionId) {
      res.status(400).json({ error: "formula_version_id is required" });
      return;
    }
    const batchLabel =
      typeof req.body?.batch_label === "string" ? req.body.batch_label.trim() : "";
    if (!batchLabel) {
      res.status(400).json({ error: "batch_label is required" });
      return;
    }
    // Mandatory in the database (`beverage_open_production_batch` raises if
    // p_made_on is null); validated here too so a missing date is a 400 naming
    // the field, not a 502 carrying a raw Postgres exception. Never defaulted
    // to today — she may be logging a batch made days ago, and inventing a
    // date is exactly the guess these routes refuse to make.
    const madeOn =
      typeof req.body?.made_on === "string" ? req.body.made_on.trim() : "";
    if (!madeOn) {
      res.status(400).json({ error: "made_on is required" });
      return;
    }
    try {
      const opened = await beverage.openProductionBatch(identity, {
        formulaVersionId,
        batchLabel,
        madeOn,
        notes: typeof req.body?.notes === "string" ? req.body.notes : null,
      });
      res.json(opened);
    } catch (error) {
      res.status(502).json({
        error: error instanceof Error ? error.message : "could not open batch",
      });
    }
  });

  app.post("/api/hermes/batch/input", async (req: Request, res: Response) => {
    const identity = hermesIdentityFromRequest(req);
    if (!identity) {
      res.status(401).json({ error: "hermes service token required" });
      return;
    }
    const str = (k: string) =>
      typeof req.body?.[k] === "string" ? String(req.body[k]).trim() : "";
    // Money and quantity stay strings: `numeric` columns, and a float
    // round-trip would quietly change a price. A JSON number here is exactly
    // the thing that discipline exists to keep out, so it gets its own
    // message rather than being folded into "is required" — a caller sending
    // `amount_paid: 12.50` needs to be told the actual problem.
    for (const required of [
      "production_batch_id", "item_name", "quantity_purchased", "unit", "amount_paid",
    ]) {
      const raw = req.body?.[required];
      if (raw !== undefined && raw !== null && typeof raw !== "string") {
        res.status(400).json({ error: `${required} must be a string` });
        return;
      }
      if (!str(required)) {
        res.status(400).json({ error: `${required} is required` });
        return;
      }
    }
    // `numeric` columns accept 'NaN', 'Infinity' and scientific notation
    // without complaint, so the required-string check above lets all three
    // through. Same pattern the yield read-back uses to keep a misheard
    // number out of storage — see batchYield.ts.
    for (const numeric of ["quantity_purchased", "amount_paid"]) {
      if (!NUMERIC_PATTERN.test(str(numeric))) {
        res.status(400).json({
          error: `${numeric} must be a number, in digits, not "${str(numeric)}"`,
        });
        return;
      }
    }
    try {
      const recorded = await beverage.recordBatchInput(identity, {
        productionBatchId: str("production_batch_id"),
        itemName: str("item_name"),
        quantityPurchased: str("quantity_purchased"),
        unit: str("unit"),
        amountPaid: str("amount_paid"),
        currencyCode: str("currency_code") || "CAD",
        supplier: str("supplier") || null,
        invoiceReference: str("invoice_reference") || null,
        purchasedOn: str("purchased_on") || null,
        externalSource: str("external_source") || null,
        externalRecordKey: str("external_record_key") || null,
      });
      res.json(recorded);
    } catch (error) {
      res.status(502).json({
        error: error instanceof Error ? error.message : "could not record input",
      });
    }
  });

  /** Writes nothing. Returns the token she says back. */
  app.post("/api/hermes/batch/yield/preview", async (req: Request, res: Response) => {
    const identity = hermesIdentityFromRequest(req);
    if (!identity) {
      res.status(401).json({ error: "hermes service token required" });
      return;
    }
    const { claim, error } = parseYieldClaim(req.body);
    if (!claim) {
      res.status(400).json({ error });
      return;
    }
    res.json({
      claim: { ...claim },
      token: yieldToken(claim),
      note:
        `Read back: ${claim.value} ${claim.unit}. Nothing is stored until she ` +
        "says the token, then call /api/hermes/batch/yield/confirm with it.",
    });
  });

  app.post("/api/hermes/batch/yield/confirm", async (req: Request, res: Response) => {
    const identity = hermesIdentityFromRequest(req);
    if (!identity) {
      res.status(401).json({ error: "hermes service token required" });
      return;
    }
    const { claim, error } = parseYieldClaim(req.body);
    if (!claim) {
      res.status(400).json({ error });
      return;
    }
    const claimed =
      typeof req.body?.fingerprint === "string" ? req.body.fingerprint.trim() : "";
    if (!claimed) {
      res.status(400).json({ error: "fingerprint is required; preview it first" });
      return;
    }
    if (claimed !== yieldToken(claim)) {
      res.status(409).json({
        error:
          "the token did not match this yield — the number changed since the " +
          "preview. Re-run the preview and read it out again.",
      });
      return;
    }
    try {
      const recorded = await beverage.recordMeasuredYield(identity, {
        productionBatchId: claim.productionBatchId,
        measuredYieldValue: claim.value,
        measuredYieldUnit: claim.unit,
      });
      res.json({ ...recorded, recorded: `${claim.value} ${claim.unit}` });
    } catch (err) {
      res.status(502).json({
        error: err instanceof Error ? err.message : "could not record yield",
      });
    }
  });
}
