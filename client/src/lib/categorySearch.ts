// Category type-ahead ranking shared by every category picker. While the user
// types, a matching top-level category beats any sub-category ("food" →
// "Food" before "Baby › Baby food"); within each level a prefix match beats a
// substring match, and ties fall back to alphabetical order.

export interface SearchableCategory {
  id: number;
  name: string;
  parent_id: number | null;
}

export interface CategoryMatch<C extends SearchableCategory> {
  category: C;
  parent: C | null;
  // "Parent › Child" for a sub-category, the bare name for a top-level one.
  label: string;
}

// 0 = prefix, 1 = substring of the category's own name, 2 = only its parent's
// name matches (keeps "Transport" children reachable by typing "transport").
type MatchKind = 0 | 1 | 2;

function matchKind(name: string, query: string): 0 | 1 | null {
  const n = name.toLocaleLowerCase();
  if (n.startsWith(query)) return 0;
  return n.includes(query) ? 1 : null;
}

const byName = (a: string, b: string) => a.localeCompare(b, undefined, { sensitivity: "base" });

export function normalizeCategoryQuery(query: string): string {
  return query.trim().toLocaleLowerCase();
}

// Rank `categories` for `query`. `all` resolves parents that are not
// themselves offered (e.g. an income-only parent of an expense child).
export function rankCategoryMatches<C extends SearchableCategory>(
  categories: C[],
  query: string,
  all: C[] = categories,
): CategoryMatch<C>[] {
  const q = normalizeCategoryQuery(query);
  const byId = new Map(all.map((c) => [c.id, c]));
  for (const c of categories) byId.set(c.id, c);
  const ranked: { match: CategoryMatch<C>; sub: number; kind: MatchKind }[] = [];
  for (const category of categories) {
    const parent = category.parent_id === null ? null : byId.get(category.parent_id) ?? null;
    const label = parent ? `${parent.name} › ${category.name}` : category.name;
    let kind: MatchKind | null = q ? matchKind(category.name, q) : 0;
    if (kind === null && parent && matchKind(parent.name, q) !== null) kind = 2;
    if (kind === null) continue;
    ranked.push({ match: { category, parent, label }, sub: parent ? 1 : 0, kind });
  }
  ranked.sort((a, b) =>
    a.sub - b.sub
    || a.kind - b.kind
    || byName(a.match.category.name, b.match.category.name)
    || byName(a.match.label, b.match.label));
  return ranked.map((r) => r.match);
}

// Order parent → children groups for `query` (for pickers that must keep the
// tree, such as the filter checklists): groups whose parent matches come
// first, then groups that match only through a child; each by the same
// prefix-before-substring-then-alphabetical rule. Children inside a group are
// ordered the same way. Groups and children that don't match are dropped,
// except that a matching parent keeps all of its children.
export function rankCategoryGroups<C extends SearchableCategory>(
  groups: { parent: C; children: C[] }[],
  query: string,
): { parent: C; children: C[] }[] {
  const q = normalizeCategoryQuery(query);
  if (!q) return groups;
  const rankChildren = (children: C[]) => children
    .map((c) => ({ c, kind: matchKind(c.name, q) }))
    .filter((x): x is { c: C; kind: 0 | 1 } => x.kind !== null)
    .sort((a, b) => a.kind - b.kind || byName(a.c.name, b.c.name));
  const scored: { group: { parent: C; children: C[] }; tier: number }[] = [];
  for (const { parent, children } of groups) {
    const own = matchKind(parent.name, q);
    const kids = rankChildren(children);
    if (own !== null) {
      const matched = new Set(kids.map((k) => k.c.id));
      scored.push({
        group: { parent, children: [...kids.map((k) => k.c), ...children.filter((c) => !matched.has(c.id))] },
        tier: own,
      });
    } else if (kids.length) {
      scored.push({ group: { parent, children: kids.map((k) => k.c) }, tier: 2 + kids[0].kind });
    }
  }
  scored.sort((a, b) => a.tier - b.tier || byName(a.group.parent.name, b.group.parent.name));
  return scored.map((s) => s.group);
}
