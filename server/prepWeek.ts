import { findCrmRecipe, type CrmRecipe } from "@shared/ingredients";
type Booking = {
  eventId: string;
  eventDate: string;
  serviceKind: string;
  isTest?: boolean;
  projectionDigest: string;
};
type Packing = {
  recipes?: CrmRecipe[];
  mocktail?: boolean;
  event: {
    clientSuppliesAlcohol?: boolean;
    cocktailSelections?: string[];
    cocktailCustomIngredients?: Record<string, string>;
    cocktailCustomIngredientsFr?: Record<string, string>;
  };
  projection: () => {
    projectionDigest: string;
    list: { summary: { drinksPerCocktail: number; totalDrinks?: number } };
  };
};

// Only date and sequence reach the agent. Never copy client records into the kitchen.
export async function weekOrders(
  events: Booking[],
  start: string,
  end: string,
  load: (id: string) => Promise<Packing>
) {
  const orders = [],
    checks = [];
  let sequence = 0;
  for (const booking of events) {
    if (booking.isTest || booking.eventDate < start || booking.eventDate > end) continue;
    const event = booking.eventDate + " #" + ++sequence + " " + booking.serviceKind;
    try {
      const data = await load(booking.eventId);
      if (data.mocktail) {
        checks.push(event + " · mocktail service, use alcohol-free specifications");
        continue;
      }
      const p = data.projection();
      const { drinksPerCocktail: quantity, totalDrinks } = p.list.summary;
      const names = data.event.cocktailSelections;
      if (
        !quantity ||
        quantity < 0 ||
        !Number.isFinite(quantity) ||
        !names?.length ||
        p.projectionDigest !== booking.projectionDigest
      ) {
        checks.push(event + " · check current menu and quantities");
        continue;
      }
      let extra = 0;
      if (!Number.isInteger(quantity)) {
        if (!Number.isSafeInteger(totalDrinks) || Math.abs(quantity * names.length - totalDrinks!) > 0.0001) {
          checks.push(event + " · check serving split");
          continue;
        }
        extra = totalDrinks! % names.length;
        checks.push(event + " · suggested whole-drink split, remainder in menu order");
      }
      for (const [index, formula] of names.entries()) {
        const count = Math.floor(quantity) + Number(index < extra);
        if (!count) continue;
        if (
          data.event.cocktailCustomIngredients?.[formula] ||
          data.event.cocktailCustomIngredientsFr?.[formula]
        ) {
          checks.push(event + " · check custom ingredients for " + formula);
          continue;
        }
        let clientProvided;
        if (data.event.clientSuppliesAlcohol) {
          const recipe = findCrmRecipe(formula, data.recipes ?? []);
          if (!recipe || recipe.ingredients.some(i => !i.type)) {
            checks.push(event + " · verify client spirits for " + formula);
            continue;
          }
          clientProvided = recipe.ingredients
            .filter(i => i.type?.toLowerCase() === "alcohol")
            .map(i => i.name);
        }
        orders.push({ event, formula, quantity: count, unit: "drinks", clientProvided });
      }
    } catch {
      checks.push(event + " · packing details unavailable");
    }
  }
  return { orders, checks };
}
