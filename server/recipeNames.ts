// Preserve sizes, dates, strengths and qualifiers. Ignore only spelling differences.
export function recipeKey(text: string): string {
  return text.normalize("NFD").replace(/\p{M}/gu, "").trim().toLowerCase()
    .replace(/[’‘]/g, "'").replace(/\bjell[ -]?o\b/g, "jello").replace(/\s+/g, " ");
}

// Saved recipes use both "Gin Layer — Sugar" and "Sugar (gin layer)".
export function splitLayer(text: string) {
  const full = text.trim();
  const prefix = full.match(/^(.+?\blayer)\s+[—–-]\s+(.+)$/i);
  const suffix = full.match(/^(.+?)\s*\(([^()]*\blayer)\)$/i);
  return { name: prefix?.[2] ?? suffix?.[1] ?? full, layer: prefix?.[1] ?? suffix?.[2] ?? "" };
}
