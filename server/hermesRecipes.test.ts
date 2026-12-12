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
async function read(formula?: string, payload?: unknown, match?: string) {
  let status = 200;
  let body: any;
  await handlers.get("/api/hermes/" + (formula || payload ? "scale" : "formulas"))!(
    { query: { match }, body: payload ?? { formula, request: { mode: "multiplier", multiplier: "50" } } },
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

it("batches a recipe directly without looking up or storing anything", async () => {
  vi.clearAllMocks();
  const recipe = { name: "Brunch", yield_value: 8, yield_unit: "servings", items: [
    { ingredient_name: "Oats", quantity: "1½", unit: "cups" },
    { ingredient_name: "Milk", quantity: "1/3", unit: "cup" },
    { ingredient_name: "Salt", quantity: "0.001", unit: "g" },
    { ingredient_name: "Berries", quantity: "8", unit: "unit", role: "garnish" },
  ] };
  const r = await read(undefined, {recipe, request: {mode: "targetYield", targetYieldValue: "24", unit: "serving"}});
  expect(r.status).toBe(200);
  expect(r.body.card).toBe("Brunch · 24 servings\nOats 4.5 cups\nMilk 1 cup\nSalt 0.003 g\nGarnish · Berries 24");
  expect(r.body.source).toBe("inline");
  expect(listApprovedFormulas).not.toHaveBeenCalled();
  expect(listCrmRecipes).not.toHaveBeenCalled();
  expect((await read(undefined, {recipe: {...recipe, items: []}, request: {mode:"multiplier", multiplier:2}})).status).toBe(400);
});

it("keeps garnish separate from the pour", async () => {
  expect((await read(martini.name)).body.card).toBe("Espresso Martini · 50 drinks\nVodka 75 oz\nGarnish · Beans 150");
});

it("uses kitchen fractions for thirds and a short yield on divided batches", async () => {
  const recipe = { name: "Oats", yield_value: 4, yield_unit: "servings", items: [
    { ingredient_name: "Milk", quantity: 1, unit: "cup" },
    { ingredient_name: "Oats", quantity: 100, unit: "g" },
  ] };
  const r = await read(undefined, {recipe, request: {mode: "multiplier", multiplier: "⅓"}});
  expect(r.body.card).toBe("Oats · 1 1/3 servings\nMilk 1/3 cup\nOats ≈33.33 g");
});

it("preserves small recurring quantities on a brief batch card", async () => {
  const recipe = { name: "Dough", items: [
    { ingredient_name: "Sugar", quantity: "0.05", unit: "kg" },
  ] };
  const r = await read(undefined, {recipe, request: {mode: "multiplier", multiplier: "⅓"}});
  expect(r.body.card).toContain("Sugar ≈0.01666 kg");
});

it("matches plural and typed drink requests across lookup and scaling, keeping the kitchen answer separate", async () => {
  vi.mocked(listCrmRecipes).mockResolvedValue([{...martini,ingredients: [
    ...martini.ingredients,
    { name: "Kahlua", unit: "oz", quantityPerDrink: 0.5, type: "alcohol" },
    { name: "Espresso", unit: "oz", quantityPerDrink: 1, type: "others" },
    { name: "Simple Syrup", unit: "oz", quantityPerDrink: 0.5, type: "syrup" },
  ]}]);
  for (const name of ["Espresso Martini", "Espresso Martinis", "espresso martini cocktail", "Espresso Martini drinks"]) {
    const r = await read(name);
    expect(r.status).toBe(200);
    expect(r.body).not.toHaveProperty("status");
    expect(r.body.card).toBe("Espresso Martini · 50 drinks\nVodka 75 oz\nKahlua 25 oz\nEspresso 50 oz\nSimple Syrup 25 oz\n175 oz total · 3.5 oz per drink\nGarnish · Beans 150");
    expect((await read(undefined, undefined, name)).body.match_ids).toEqual(["crm:espresso-martini"]);
  }
  expect((await read("Espresso Martini Jell-O")).body.formulaVersionId).toBe("v1");
  expect((await read("Espresso Martini jelly")).status).toBe(404);
  expect((await read("espresso")).status).toBe(404);
});

it("keeps exact names ahead of plural alternatives and declines ambiguous drink matches", async () => {
  vi.mocked(listCrmRecipes).mockResolvedValue([martini, {...martini, id:"v2"}]);
  expect((await read("Espresso Martinis")).status).toBe(409);
  vi.mocked(listApprovedFormulas).mockResolvedValue([{...saved, name: "Espresso Martinis"}]);
  expect((await read("Espresso Martinis")).body.formulaVersionId).toBe("v1");
});

it("sums only uniform drink measures and uses the actual serving yield", async () => {
  const items = [{ingredient_name:"Apple",quantity:150,unit:"ml"},{ingredient_name:"Tea",quantity:50,unit:"ml"}];
  const request = {mode:"targetYield",targetYieldValue:12,unit:"drinks"};
  const batch = (lines: typeof items) => read(undefined, {recipe:{name:"Tea punch",yield_value:4,yield_unit:"drinks",items:lines}, request});
  expect((await batch(items)).body.card).toContain("600 ml total · 50 ml per drink");
  expect((await batch([...items,{ingredient_name:"Ice",quantity:4,unit:"unit"}])).body.card).not.toContain("total");
  expect((await batch([items[0],{...items[1],unit:"oz"}])).body.card).not.toContain("total");
});

it("rebuilds a changed bar order from the original and keeps the archived method separate", async () => {
  const name = "Terry's Espresso Martini";
  vi.mocked(listCrmRecipes).mockResolvedValue([{...martini, name, method:"Shake vodka.", ingredients:[
    ...martini.ingredients,
    { name:"Cointreau",unit:"oz",quantityPerDrink:0.5,type:"alcohol" },
    { name:"Kahlua",unit:"oz",quantityPerDrink:0.5,type:"alcohol" },
    { name:"Espresso",unit:"oz",quantityPerDrink:1,type:"others" },
    { name:"Orange Peel",unit:"garnish",quantityPerDrink:1,type:"garnish" },
  ]}]);
  const order = {formula:"Terry’s Espresso Martinis",bar:true,replace:["Vodka","Tequila"],
    request:{mode:"targetYield",targetYieldValue:25,unit:"drinks"}};
  for (const n of [50,25]) {
    const {body} = await read(undefined,{...order,request:{...order.request,targetYieldValue:n}});
    expect(body.card).toContain("Tequila " + n*1.5 + " oz");
    if(n===25) {
      expect(body.card).toContain("≈2588 ml");
      expect(body.card).toContain("3.5 oz per drink (≈104 ml)");
      expect(body.card).toContain("Beans 75, Orange Peel 25");
      expect(body.card).not.toMatch(/Vodka|Syrup/);
      expect(body.method).toBeNull();
    }
  }
  expect((await read(name)).body.card).toContain("Vodka");
  expect((await read(undefined,{...order,replace:["Rum","Mezcal"]})).status).toBe(400);
  expect((await read(undefined,{...order,yield_value:2,yield_unit:"drinks"})).status).toBe(400);
});

it("links a cocktail to the right house syrup and distinguishes inputs from a measured yield", async () => {
  const syrup = {...saved,id:"s",name:"Jalapeno",product_category:"syrup_or_related_product",components:[
    {line_number:1,ingredient_name:"Sugar",quantity:"20000",unit:"gr"},
    {line_number:2,ingredient_name:"Water",quantity:"18000",unit:"ml"},
    {line_number:3,ingredient_name:"Peppers",quantity:"5400",unit:"gr"}]};
  const drink = {...saved,name:"Spicy",product_category:"cocktail",components:[
    {line_number:1,ingredient_name:"Jalapeño Syrup",quantity:"0.5",unit:"oz"},
    {line_number:2,ingredient_name:"Tequila",quantity:"1.5",unit:"oz"}]};
  vi.mocked(listApprovedFormulas).mockResolvedValue([syrup,drink]);
  const request = {mode:"limitingIngredient",ingredientName:"Jalapeno Syrup",availableQuantity:"370",unit:"ml"};
  const order = {formula:"Spicy",bar:true,prep:true,yield_value:"1",yield_unit:"drink",request};
  const {body} = await read(undefined, order);
  expect(body.card).toContain("25 drinks");
  expect(body.card).toContain("Sugar 100 g");
  expect(body.card).toContain("Water 90 ml");
  expect(body.card).toContain("Peppers 27 g");
  expect(body.card).toMatch(/ratio/i);
  expect((await read(undefined,{...order,bar:false})).status).toBe(400);
  const target = {formula:"Jalapeño Syrup",yield_value:30,yield_unit:"L",
    request:{mode:"targetYield",targetYieldValue:375,unit:"ml"}};
  expect((await read(undefined,target)).body.card).toContain("Sugar 250 g");
  expect((await read(undefined,{...target,bar:true})).status).toBe(400);
  expect((await read(undefined,{...target,yield_value:0})).status).toBe(400);
  expect((await read(undefined,{...target,yield_unit:null})).status).toBe(400);
});

it("recognizes Jello, groups both styles of layer and scales annotated sheet counts", async () => {
  vi.mocked(listApprovedFormulas).mockResolvedValue([{...saved,components:[
    {line_number:1,ingredient_name:"Lemon-Gin Layer — Sugar",quantity:"118",unit:"gr"},
    {line_number:2,ingredient_name:"Lemon-Gin Layer — Water",quantity:"80",unit:"gr"},
    {line_number:3,ingredient_name:"Silver gelatin (6 sheets) (ginger layer)",quantity:"14.1",unit:"gr"},
    {line_number:4,ingredient_name:"Water (ginger layer)",quantity:"22",unit:"gr"}]}]);
  const {body} = await read(undefined,{formula:"Espresso Martini Jello",request:{mode:"multiplier",multiplier:2}});
  expect(body.card).toContain("Lemon-Gin Layer · 396 g");
  expect(body.card).toContain("ginger layer · 72.2 g");
  expect(body.card).toContain("Silver gelatin (12 sheets) 28.2 g");
  expect(JSON.stringify(body)).not.toContain("6 sheets");
});

it("fills a missing drink yield only with a line-for-line per-drink match, preserving the saved version", async () => {
  const original = {...saved, name:martini.name, product_category:"cocktail", components:[
    {line_number:1,ingredient_name:"Vodka",quantity:"1.5",unit:"oz",component_role:"ingredient"},
    {line_number:2,ingredient_name:"Beans",quantity:"3",unit:"garnish",component_role:"garnish"}]};
  const order = {formula:"v1",bar:true,request:{mode:"targetYield",targetYieldValue:20,unit:"drinks"}};
  vi.mocked(listApprovedFormulas).mockResolvedValue([original]);
  expect((await read(undefined,order)).body.card).toContain("Vodka 30 oz");
  expect(original.intended_yield_value).toBeNull();
  vi.mocked(listApprovedFormulas).mockResolvedValue([{...original,components:original.components.map(c=>({...c,quantity:"30"}))}]);
  expect((await read(undefined,order)).status).toBe(400);
  vi.mocked(listApprovedFormulas).mockResolvedValue([original]);
  vi.mocked(listCrmRecipes).mockResolvedValue([martini,{...martini,id:"another"}]);
  expect((await read(undefined,order)).status).toBe(400);
});

it("keeps the measured oz and limits every component to complete drinks, even with a multi-drink base", async () => {
  const recipe = {name:"Tea",yield_value:4,yield_unit:"drinks",items:[
    {ingredient_name:"Tea",quantity:4,unit:"oz"},{ingredient_name:"Lemon",quantity:100,unit:"ml"},
    {ingredient_name:"Zest",quantity:4,unit:"unit",role:"garnish"}]};
  const request = { mode:"limitingIngredient", ingredientName:"Tea", availableQuantity:100, unit:"ml" };
  const {body} = await read(undefined,{recipe,bar:true,request});
  expect(body.card).toContain("3 drinks");
  expect(body.card).toContain("Tea 3 oz");
  expect(body.card).toContain("Lemon 75 ml");
  expect(body.card).toContain("Garnish · Zest 3");
  const under = await read(undefined,{recipe,bar:true,request:{...request,unit:"oz",availableQuantity:"0.75"}});
  expect(under.body.card).toContain("0 drinks");
  expect(under.body.card).toContain("Add 0.25 oz Tea for one drink");
  expect(under.body.components).toHaveLength(0);
  expect((await read(undefined,{recipe,bar:true,request:{...request,unit:"gr"}})).status).toBe(400);
});

async function plan(payload: unknown) {
  let status = 200, body: any;
  await handlers.get("/api/hermes/plan")!({body:payload,headers:{}},
    {status(n:number){status=n;return this;}, json(data:unknown){body=data;}});
  return { status, body };
}

it("pools the same ingredient across events once, including substitutions and verified packs", async () => {
  const drink = {...martini,id:"spicy",name:"Spicy",ingredients:[
    {name:"Tequila",quantityPerDrink:1.5,unit:"oz",type:"alcohol"},
    {name:"Jalapeño Syrup",quantityPerDrink:0.5,unit:"oz",type:"syrup"}]};
  vi.mocked(listCrmRecipes).mockResolvedValue([drink,martini]);
  const orders = [
    {event:"Friday", formula:"Espresso Martini",quantity:10,unit:"drinks",replace:["Vodka","Tequila"]},
    {event:"Saturday",formula:"Spicy",quantity:20,unit:"drinks"},
    {event:"Saturday",formula:saved.name,quantity:2,unit:"x"}];
  const stock = [
    {category:"syrups",item_name:"Jalapeno",size:"4oz",quantity_status:"verified",quantity:2},
    {category:"syrups",item_name:"Jalapeno",size:"8oz",quantity_status:"verified",quantity:0},
    {category:"ingredients",item_name:"Sugar",unit:"units",quantity_status:"unverified",quantity:999}];
  const payload = {orders,stock,onHand:[["Tequila","1","L"]],containerMl:500};
  const {status,body} = await plan(payload);
  expect(status).toBe(200);
  expect(body.batches.map((b:any)=>b.event)).toEqual(["Friday","Saturday","Saturday"]);
  expect(body.batches[1].containers).toBe("3");
  expect(body.needs).toEqual(expect.arrayContaining([
    expect.objectContaining({name:"Tequila",required:"45 oz",status:"short",short:"≈331 ml"}),
    expect.objectContaining({name:"Jalapeño Syrup",required:"10 oz",status:"short",short:"2 oz"}),
    expect.objectContaining({name:"Sugar",required:"84 g",status:"check"}),
    expect.objectContaining({name:"Beans",required:"30",garnish:true}),
  ]));
  expect(body.needs).toHaveLength(4);
  const mixed = await plan({...payload,stock:[...stock,{category:"syrups",item_name:"Jalapeno",size:"bag",quantity_status:"unverified"}]});
  expect(mixed.body.needs.find((n:any)=>n.name==="Jalapeño Syrup").status).toBe("check");
  const covered = await plan({...payload,onHand:[["Jalapeno Syrup","300","ml"]]});
  expect(covered.body.needs.find((n:any)=>n.name==="Jalapeño Syrup").status).toBe("covered");
  expect((await plan({...payload,onHand:[["Tequila","1","L"],["Tequila","1","oz"]]})).status).toBe(400);
});

it("does not invent yields or drop missing items from a partial plan", async () => {
  const {body} = await plan({orders:[{formula:"Espresso Martini",quantity:10,unit:"drink"},
    {formula:saved.name,quantity:50,unit:"shots"},{formula:"Unlisted",quantity:1,unit:"x"}]});
  expect(body.batches).toHaveLength(1);
  expect(body.unresolved).toHaveLength(2);
  expect(body.needs[0].status).toBe("check");
  expect((await plan({orders:[]})).status).toBe(400);
});

it("computes dilution and estimated strength from the final mix only, requiring every percentage",async()=>{
  const recipe = {name:"Sour",yield_value:1,yield_unit:"drink",items:[
    {ingredient_name:"Gin",quantity:60,unit:"ml"},{ingredient_name:"Mix",quantity:40,unit:"ml"},
    {ingredient_name:"Mint",quantity:1,unit:"unit",role:"garnish"}]};
  const p = {recipe,bar:true,request:{mode:"multiplier",multiplier:10},replace:["Gin","Rum"],
    dilution:25,abv:[["Rum",40],["Mix",0]],sugar:[["Rum",0],["Mix",15]],acid:[["Rum",0],["Mix",2]]};
  const {body}=await read(undefined,p);
  expect(body.card).toContain("Add 250 ml water");
  expect(body.card).toContain("1250 ml");
  expect(body.card).toContain("125 ml per drink");
  expect(body.card).toContain("19.2% ABV");
  expect(body.card).toContain("48 g/L sugar");
  expect(body.card).toContain("6.4 g/L acid");
  const missing=await read(undefined,{...p,abv:[["Rum",40]]});
  expect(missing.body.card).toContain("Missing ABV for Mix");
  expect(missing.body.card).not.toContain("19.2%");
  for(const overrides of [{abv:[["Rum",101]]},{abv:[["Gin",40]]},{dilution:-2},{bar:false}]){
    expect((await read(undefined,{...p,...overrides})).status).toBe(400);
  }
});

it("keeps client-supplied spirits out of the pooled stock check without losing the pour",async()=>{
  const order={event:"Saturday",formula:"Espresso Martini",quantity:10,unit:"drinks"};
  const {body}=await plan({orders:[{...order,clientProvided:["Vodka"]},order]});
  expect(body.batches[0].card).toContain("Vodka 15 oz");
  expect(body.needs.find((n:any)=>n.name==="Vodka").required).toBe("15 oz");
  expect(body.batches[0].clientProvided).toEqual(["Vodka"]);
});

it("counts only the liquid we supply for prep containers and never treats syrup as the raw fruit", async () => {
  vi.mocked(listCrmRecipes).mockResolvedValue([{...martini,ingredients:[...martini.ingredients,
    {name:"Cranberry",unit:"oz",quantityPerDrink:0.5,type:"juice"}]}]);
  const order={formula:"Espresso Martini",quantity:10,unit:"drinks",clientProvided:["Vodka"]};
  const stock=[{item_name:"Cranberry",category:"syrups",quantity_status:"verified",size:"8oz",quantity:4}];
  const {body}=await plan({orders:[order],stock,containerMl:300});
  expect(body.batches[0].containers).toBe("1");
  expect(body.needs.find((n:any)=>n.name==="Cranberry").status).toBe("check");
});

it("reports unlinked on-hand amounts without losing the other orders",async()=>{
  const {status,body}=await plan({orders:[{formula:"Unknown",quantity:15,unit:"drinks"},
    {formula:"Espresso Martini",quantity:5,unit:"drinks"}],onHand:[["Cherries",100,"g"]]});
  expect(status).toBe(200);
  expect(body.batches).toHaveLength(1);
  expect(body.unresolved).toHaveLength(1);
  expect(body.stockChecks.join(" ")).toContain("Cherries");
});
