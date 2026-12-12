import { expect, it } from "vitest";
import { weekOrders } from "./prepWeek";

it("limits prep to real booked events in range, keeps the packing count and flags changed menus", async () => {
  const event = { eventDate: "2026-12-12", projectionDigest: "v1", serviceKind: "bar_service" };
  const rows = [
    { ...event, eventId: "one" },
    { ...event, eventId: "two" },
    { ...event, eventId: "three", isTest: true },
    { ...event, eventId: "four", eventDate: "2026-12-11" },
    { ...event, eventId: "five", projectionDigest: "stale" },
  ];
  const data = await weekOrders(rows, "2026-12-12", "2026-12-13", async id => ({
    event: {
      cocktailSelections: ["Gin Fizz", "Paloma"],
      cocktailCustomIngredients: id === "two" ? { "Gin Fizz": "new recipe" } : {},
    },
    projection: () => ({ projectionDigest: "v1", list: { summary: { drinksPerCocktail: 15 } } }),
  }));
  expect(data.orders.map(o => o.formula)).toEqual(["Gin Fizz", "Paloma", "Paloma"]);
  expect(data.orders.every(o => o.quantity === 15)).toBe(true);
  expect(data.checks).toHaveLength(2);
  expect(data.orders[0].event).not.toEqual(data.orders[2].event);
});

it("balances fractional allocations to whole drinks and keeps alcohol out of mocktail orders", async () => {
  const base = { eventDate: "2026-12-13", projectionDigest: "v", serviceKind: "bar_service" };
  const result = await weekOrders(
    [
      { ...base, eventId: "1" },
      { ...base, eventId: "2" },
    ],
    "2026-12-13",
    "2026-12-13",
    async id => ({
      mocktail: id === "1",
      event: { cocktailSelections: ["A", "B", "C"] },
      projection: () => ({
        projectionDigest: "v",
        list: { summary: { drinksPerCocktail: 10 / 3, totalDrinks: 10 } },
      }),
    })
  );
  expect(result.orders.map(o => o.quantity)).toEqual([4, 3, 3]);
  expect(result.checks.join(" ")).toMatch(/mocktail/);
});
