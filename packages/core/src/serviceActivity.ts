// A category describes the budget. The service comes from the descriptor,
// even when several services share a category and charge identical amounts.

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
  [/\b(?:open *ai|chat *gpt)\b/, "openai", "OpenAI"],
  [/\b(?:anthropic|claude(?: ai)?)\b/, "anthropic", "Claude"],
  [/\b(?:google *)?gemini\b/, "gemini", "Google Gemini"],
  [/\bperplexity\b/, "perplexity", "Perplexity"],
  [/\bcursor(?: ai)?\b/, "cursor", "Cursor"],
  [/\bmidjourney\b/, "midjourney", "Midjourney"],
  [/\b(?:digital *ocean)\b/, "digitalocean", "DigitalOcean"],
  [/\b(?:amazon web services|aws)\b/, "aws", "AWS"],
  [/\bgoogle *cloud\b/, "google cloud", "Google Cloud"],
  [/\b(?:microsoft *)?azure\b/, "azure", "Azure"],
  [/\bcloudflare\b/, "cloudflare", "Cloudflare"],
  [/\b(?:vercel|zeit co)\b/, "vercel", "Vercel"],
  [/\bnetlify\b/, "netlify", "Netlify"],
  [/\bheroku\b/, "heroku", "Heroku"],
  [/\bhetzner\b/, "hetzner", "Hetzner"],
  [/\bhostinger\b/, "hostinger", "Hostinger"],
  [/\blinode\b/, "linode", "Linode"],
  [/\bgithub\b/, "github", "GitHub"],
  [/\bsupabase\b/, "supabase", "Supabase"],
  [/\bnamecheap\b/, "namecheap", "Namecheap"],
  [/\bgo *daddy\b/, "godaddy", "GoDaddy"],
];

export function isSubscriptionCategory(category: string | null) {
  return /\b(streaming|subscriptions?|memberships?|software|ai|artificial intelligence|hosting|cloud services)\b/i.test(category ?? "");
}

export function namedService(description: string) {
  const text = description.toLowerCase().replace(/\+/g, " plus ").replace(/[^a-z0-9]+/g, " ");
  for (const [pattern, key, name] of SERVICES) {
    if (pattern.test(text)) return { key, name };
  }
  return null;
}
