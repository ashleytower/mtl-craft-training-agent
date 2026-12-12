// Mac-side read bridge to the existing CRM checkout. The deployed API does
// not depend on that checkout. Only reads are permitted, even on CRM errors.
import "dotenv/config";
import { createClient } from "@supabase/supabase-js";
import { resolve } from "node:path";
import { weekOrders } from "../server/prepWeek";

async function main() {
  const crm = resolve(import.meta.dirname, "../../mtl-craft-cocktails-ai/services");
  const { resolveOperationalWeek, buildCurrentWeeklyPackingSheet } = await import(
    crm + "/weeklyPackingSheet.ts"
  );
  const { isMocktailEvent } = await import(crm + "/calculationUtils.ts");
  const { loadCanonicalStaffPackingProjection } = await import(crm + "/staffPackingOperationalHydration.ts");
  const { weeklyPrepTotals, weeklyPrepUncounted } = await import(crm + "/weeklyPrepList.ts");
  const week = resolveOperationalWeek(new Date(), process.argv[2]);
  if (!week.ok) throw Error("Use Monday.");
  const start = process.argv[3] || week.start,
    end = process.argv[4] || week.end;
  if (start < week.start || start > end || end > week.end) throw Error("Check dates.");
  const db = createClient(process.env.SUPABASE_URL!, process.env.SUPABASE_SERVICE_ROLE_KEY!, {
    auth: { persistSession: false, autoRefreshToken: false },
    global: {
      fetch: async (url, options) => {
        const method = options?.method ?? (url instanceof Request ? url.method : "GET");
        if (!["GET", "HEAD"].includes(method.toUpperCase())) throw Error("Read only");
        return fetch(url, options);
      },
    },
  });
  // CRM calculator has verbose diagnostic logs. Only emit the reduced result.
  const output = console.log;
  console.log = () => {};
  const sheet = await buildCurrentWeeklyPackingSheet(db, { week });
  const result = await weekOrders(sheet.events, start, end, async id => {
    const data = await loadCanonicalStaffPackingProjection(db, id);
    return { ...data, mocktail: isMocktailEvent(data.event) };
  });
  if (weeklyPrepUncounted(sheet))
    result.checks.push("Check the weekly sheet for missing events or overrides.");
  // Container overrides and carry-over belong to the full week only.
  const weeklyPrep =
    start === week.start && end === week.end
      ? weeklyPrepTotals(sheet).map(
          ({ name, amount, note }: { name: string; amount: string; note?: string }) => ({
            name,
            amount,
            note,
          })
        )
      : undefined;
  output(JSON.stringify({ ...result, weeklyPrep }));
}
main().catch(() => {
  console.log(JSON.stringify({ error: "Weekly packing unavailable. Use explicit batch counts." }));
  process.exitCode = 1;
});
