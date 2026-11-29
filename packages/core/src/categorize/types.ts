// Shared shapes for the categorization engine. Plain data only: everything
// here round-trips through JSON so editions can cache it however they like.

// One ledger row as the engine sees it. `amountCents` is signed: negative is
// money out, positive is money in.
export interface CatTx {
  date: string; // YYYY-MM-DD
  description: string;
  amountCents: number;
  accountId: number | string;
  categoryId?: number | null;
  // Sample weight, default 1. Rows a human reviewed (e.g. a checked import)
  // can count for more than rows nobody looked at.
  weight?: number;
  // A Split Transaction's parts (categoryId null when it is unset). A split
  // row has no categoryId of its own: merchant memory learns from its parts
  // and the classifier never trains on it.
  splits?: readonly { categoryId: number | null; amountCents: number }[];
}

export type PredictionSource = "rule" | "merchant" | "model";

export interface Alternative {
  categoryId: number;
  p: number;
}

// The engine's answer for one row. `categoryId` is null when no source was
// confident; `confidence` is then the best score seen and `alternatives` the
// top candidates for a review UI to suggest.
export interface Prediction {
  categoryId: number | null;
  source: PredictionSource | null;
  confidence: number;
  ruleId?: string | number;
  alternatives?: Alternative[];
  // Set when the merchant is usually split: categoryId is then null and
  // these are the merchant's split categories, most frequent first. A
  // suggestion only; nothing is ever split automatically.
  suggestSplit?: { categories: number[] };
}
