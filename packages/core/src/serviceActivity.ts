// A category describes the budget. The service comes from the descriptor,
// even when several services share a category and charge identical amounts.
import { merchantKey } from "./categorize/merchantKey.js";

const SERVICES: [RegExp, string, string][] = [
  [/\bnetflix\b/, "netflix", "Netflix"],
  [/\b(?:youtube|you tube|yt) *tv\b/, "youtube tv", "YouTube TV"],
  [/\b(?:youtube|you tube|yt *premium)(?:premium|prem)?\b/, "youtube", "YouTube"],
  [/\b(?:(?:amazon|amzn) *prime|prime video)\b/, "amazon prime", "Amazon Prime"],
  [/\bdisney(?: *plus\b| *streaming\b| *$)/, "disney", "Disney+"],
  [/\bapple *tv(?: *plus)?\b/, "apple tv", "Apple TV"],
  [/\bapple *music\b/, "apple music", "Apple Music"],
  [/\bspotify\b/, "spotify", "Spotify"],
  [/\bhulu\b/, "hulu", "Hulu"],
  [/\bhbo *(?:max)?\b/, "hbo", "HBO Max"],
  [/\bparamount *plus\b/, "paramount", "Paramount+"],
  [/\bpeacock(?:tv)?\b/, "peacock", "Peacock"],
];

export function namedService(description: string) {
  const text = description.toLowerCase().replace(/\+/g, " plus ").replace(/[^a-z0-9]+/g, " ");
  for (const [pattern, key, name] of SERVICES) {
    if (pattern.test(text)) return { key, name };
  }
  return null;
}

export interface ServiceCharge {
  id: number;
  date: string;
  amount_usd: number; // cents
  description: string;
  category_name: string | null;
  pending?: boolean;
}

// Actual posted charges are independent of cadence estimates. Don't count a
// single charge as a monthly commitment or infer Apple TV from APPLE.COM/BILL.
export function serviceActivity(rows: readonly ServiceCharge[], today: string) {
  const groups = new Map<string, { name: string; charges: ServiceCharge[] }>();
  const since = new Date(Date.parse(today) - 365 * 86400000).toISOString().slice(0, 10);
  for (const row of rows) {
    if (row.pending || row.date <= since || row.date > today || row.amount_usd <= 0) continue;
    const service = namedService(row.description);
    if (!service && !/\b(streaming|subscriptions?|memberships?)\b/i.test(row.category_name ?? "")) continue;
    const key = service?.key || merchantKey(row.description) || row.description.trim().toLowerCase();
    const group = groups.get(key) ?? { name: service?.name || row.description.trim() || "Unnamed service", charges: [] };
    group.charges.push({
      id: row.id, date: row.date, amount_usd: row.amount_usd,
      category_name: row.category_name, description: row.description,
    });
    groups.set(key, group);
  }
  return [...groups.entries()].map(([key, group]) => {
    const charges = group.charges.sort((a, b) => b.date.localeCompare(a.date) || b.id - a.id);
    return {
      key, name: namedService(charges[0].description)?.name || charges[0].description.trim() || group.name,
      total_cents: charges.reduce((sum, c) => sum + c.amount_usd, 0), charges,
    };
  }).sort((a, b) => b.total_cents - a.total_cents || a.key.localeCompare(b.key));
}
