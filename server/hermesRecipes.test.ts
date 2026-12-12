import { beforeEach, expect, it, vi } from "vitest";
import { registerHermesRoutes } from "./hermesRoutes";
import { listCrmRecipes, listApprovedFormulas } from "./beverageClient";

vi.mock("./beverageClient", () => ({ listCrmRecipes: vi.fn(), listApprovedFormulas: vi.fn() }));
vi.mock("./_core/hermesService", () => ({ hermesIdentityFromRequest: () => ({ subject: "brix" }) }));

const martini = {
  id: "espresso-martini", name: "Espresso Martini", method: "Shake hard.",
  ingredients: [
    { name: "Vodka", unit: "oz", quantityPerDrink: 1.5, type: "alcohol" },
    { name: "Beans", unit: "garnish", quantityPerDrink: 3, type: "garnish" },
    { name: "Low Ball", unit: "glass", quantityPerDrink: 1, type: "glass" },
  ],
};
const saved = { id: "v1", name: "Espresso Martini Jell-O", product_category: "jelly",
  intended_yield_value: null, process_json: null,
  components: [{ ingredient_name: "Sugar", line_number: 1, quantity: "42", unit: "gr" }] };
const handlers = new Map<string, Function>();
const add = (path: string, handler: Function) => handlers.set(path, handler);
registerHermesRoutes({ get: add, post: add } as never);
async function read(formula?: string) {
  let status = 200;
  let body: any;
  await handlers.get("/api/hermes/" + (formula ? "scale" : "formulas"))!(
    { body: { formula, request: { mode: "multiplier", multiplier: "50" } } },
    { status(n: number) { status = n; return this; }, json(data: unknown) { body = data; } }
  );
  return { status, body };
}
beforeEach(() => {
  vi.mocked(listApprovedFormulas).mockResolvedValue([saved]);
  vi.mocked(listCrmRecipes).mockResolvedValue([martini]);
});
it("lists and scales CRM drinks by name and ID without substituting jelly or glassware", async () => {
  const { body } = await read();
  expect(body.count).toBe(2);
  expect(body.formulas[1]).toMatchObject({ source: "crm", yield: "1", method: { steps: ["1. Shake hard."] } });
  for (const name of ["espresso martini", body.formulas[1].id]) {
    const scaled = await read(name);
    expect(scaled.body.components.map((c: any) => c.scaledQuantity)).toEqual(["75", "150"]);
    expect(scaled.body.method).toEqual(body.formulas[1].method);
  }
});
it("keeps saved versions ahead of CRM copies", async () => {
  vi.mocked(listApprovedFormulas).mockResolvedValue([{ ...saved, name: martini.name, product_category: "cocktail" }]);
  expect((await read()).body.count).toBe(1);
  expect((await read(martini.name)).body.formulaVersionId).toBe("v1");
});
it("does not silently pick duplicate cocktails or scale incomplete ones", async () => {
  vi.mocked(listCrmRecipes).mockResolvedValue([martini, { ...martini, id: "two" }]);
  expect((await read(martini.name)).status).toBe(409);
  vi.mocked(listCrmRecipes).mockResolvedValue([{ ...martini, ingredients: [...martini.ingredients,
    { name: "Rum", quantityPerDrink: 0, unit: "oz", type: "alcohol" }] }]);
  expect((await read(martini.name)).status).toBe(422);
});
it("keeps saved recipes usable during CRM outages and reports partial results", async () => {
  vi.mocked(listCrmRecipes).mockRejectedValue(new Error("offline"));
  expect((await read()).body.warning).toMatch(/unavailable/i);
  expect((await read(saved.name)).status).toBe(200);
  expect((await read(martini.name)).status).toBe(503);
});
it("isolates malformed CRM records from other recipes", async () => {
  vi.mocked(listCrmRecipes).mockResolvedValue([martini, { ...martini, name: "Incomplete", ingredients: [null as never] }]);
  expect((await read()).body.incomplete).toEqual(["Incomplete"]);
  expect((await read(saved.name)).status).toBe(200);
});
