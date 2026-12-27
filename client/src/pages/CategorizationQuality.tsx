import { useEffect, useState } from "react";
import { Link } from "react-router-dom";
import { ChevronLeft, RefreshCw } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Skeleton } from "@/components/ui/skeleton";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import PageContainer from "@/components/PageContainer";
import { getMe, type Me } from "@/lib/api";
import { fetchQuality, MODEL_MIN_ROWS, percent, retrain, RetrainThrottled, type Quality } from "@/lib/categorization";

const SOURCES = [
  { key: "rule", label: "Rules" },
  { key: "merchant", label: "Merchant history" },
  { key: "model", label: "Model" },
  { key: "combined", label: "Combined" },
] as const;

const STATUS: Record<Quality["status"], string> = {
  untrained: "Not trained yet",
  trained: "Trained",
  error: "Training failed",
};

function errorMessage(error: unknown, fallback: string): string {
  return error instanceof Error && error.message.trim() ? error.message : fallback;
}

function formatWhen(iso: string | null): string {
  if (!iso) return "Never";
  const d = new Date(iso);
  return Number.isNaN(d.getTime()) ? iso : d.toLocaleString(undefined, { dateStyle: "medium", timeStyle: "short" });
}

export function waitText(seconds: number): string {
  const minutes = Math.ceil(seconds / 60);
  return minutes <= 1 ? "about a minute" : `${minutes} minutes`;
}

export default function CategorizationQuality() {
  const [me, setMe] = useState<Me | null>(null);
  const [quality, setQuality] = useState<Quality | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const isAdmin = me?.user.role === "admin";
  // Manual retraining is a flagged feature; scheduled retraining runs for everyone.
  const canRetrain = true; // a Mac retrains its own model

  async function load() {
    try {
      const [m, q] = await Promise.all([getMe(), fetchQuality()]);
      setMe(m);
      setQuality(q);
      setError(null);
    } catch (cause) {
      setError(errorMessage(cause, "Couldn't load categorization quality."));
    }
  }
  useEffect(() => { load().finally(() => setLoading(false)); }, []);

  async function handleRetrain() {
    setBusy(true);
    setNotice(null);
    setError(null);
    try {
      setQuality(await retrain());
      setNotice("Retrained.");
    } catch (cause) {
      if (cause instanceof RetrainThrottled) setError(`Retrained recently. Try again in ${waitText(cause.retryAfterSeconds)}.`);
      else setError(errorMessage(cause, "Couldn't retrain."));
    } finally {
      setBusy(false);
    }
  }

  const q = quality;

  return (
    <PageContainer width="max-w-3xl" className="py-6 space-y-6">
      <div className="space-y-1">
        <Link to="/settings/household" className="inline-flex items-center gap-1 text-sm text-muted-foreground hover:text-foreground">
          <ChevronLeft className="h-4 w-4" /> Settings
        </Link>
        <div className="flex items-center justify-between gap-3">
          <h1 className="text-xl font-bold tracking-tight">Categorization quality</h1>
          {isAdmin && canRetrain && (
            <Button size="sm" variant="outline" className="shrink-0" disabled={busy || loading} onClick={handleRetrain}>
              <RefreshCw className={busy ? "h-4 w-4 animate-spin" : "h-4 w-4"} /> Retrain now
            </Button>
          )}
        </div>
        <p className="text-sm text-muted-foreground">
          These numbers come from replaying your own history in date order: each transaction is
          categorized using only what came before it, then checked against the category you gave it.
        </p>
      </div>

      {error && (
        <p role="alert" className="rounded-md border border-red-300 bg-red-50 px-3 py-2 text-sm text-red-700 dark:border-red-900 dark:bg-red-950/30 dark:text-red-300">
          {error}
        </p>
      )}
      {notice && (
        <p role="status" className="rounded-md border border-green-300 bg-green-50 px-3 py-2 text-sm text-green-700 dark:border-green-900 dark:bg-green-950/30 dark:text-green-300">
          {notice}
        </p>
      )}

      {loading ? (
        <div className="space-y-2">
          <Skeleton className="h-20 w-full" />
          <Skeleton className="h-40 w-full" />
        </div>
      ) : q && (
        <>
          <dl className="grid grid-cols-2 gap-x-6 gap-y-3 rounded-lg border p-4 text-sm sm:grid-cols-4">
            <div>
              <dt className="text-xs text-muted-foreground">Status</dt>
              <dd className="font-medium">{STATUS[q.status] ?? q.status}</dd>
            </div>
            <div>
              <dt className="text-xs text-muted-foreground">Last trained</dt>
              <dd className="font-medium">{formatWhen(q.trained_at)}</dd>
            </div>
            <div>
              <dt className="text-xs text-muted-foreground">Transactions used</dt>
              <dd className="font-medium tabular-nums">{q.rows_used.toLocaleString()}</dd>
            </div>
            <div>
              <dt className="text-xs text-muted-foreground">Target precision</dt>
              <dd className="font-medium tabular-nums">{percent(q.target_precision)}</dd>
            </div>
          </dl>

          <p className="text-sm">
            {q.model_active ? (
              <>The model is on. It fills in a category only when it is at least {percent(q.threshold)} sure.</>
            ) : q.status === "trained" && q.rows_used < MODEL_MIN_ROWS ? (
              <>The model is off: it needs at least {MODEL_MIN_ROWS} categorized transactions ({q.rows_used} so far). Rules and merchant history still work.</>
            ) : q.status === "trained" ? (
              <>The model is off: on your history it couldn't reach the target precision. Rules and merchant history still work.</>
            ) : (
              <>The model is off until it has been trained. Rules and merchant history still work.</>
            )}
          </p>
          {q.status === "error" && q.last_error && (
            <p className="text-sm text-destructive">Last error: {q.last_error}</p>
          )}

          <div className="min-w-0 rounded-lg border">
            <Table className="max-sm:[&_td]:px-2 max-sm:[&_th]:px-2 max-sm:[&_th]:text-xs">
              <TableHeader>
                <TableRow>
                  <TableHead className="px-1.5 py-2 sm:px-4">Source</TableHead>
                  <TableHead className="h-auto break-words px-1.5 py-2 text-right text-xs sm:px-4 sm:text-sm">Categorized automatically</TableHead>
                  <TableHead className="h-auto break-words px-1.5 py-2 text-right text-xs sm:px-4 sm:text-sm">Correct when applied</TableHead>
                  <TableHead className="h-auto break-words px-1.5 py-2 text-right text-xs sm:px-4 sm:text-sm">Found</TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {SOURCES.map(({ key, label }) => {
                  const s = q.sources?.[key];
                  // A source that applied nothing has no accuracy to report.
                  const applied = !!s && s.coverage > 0;
                  return (
                    <TableRow key={key} className={key === "combined" ? "font-medium" : undefined}>
                      <TableCell className="break-words px-1.5 text-xs sm:px-4 sm:text-sm">{label}</TableCell>
                      <TableCell className="px-1.5 text-right text-xs tabular-nums sm:px-4 sm:text-sm">{percent(s?.coverage)}</TableCell>
                      <TableCell className="px-1.5 text-right text-xs tabular-nums sm:px-4 sm:text-sm">{applied ? percent(s.precision) : "—"}</TableCell>
                      <TableCell className="px-1.5 text-right text-xs tabular-nums sm:px-4 sm:text-sm">{applied ? percent(s.recall) : "—"}</TableCell>
                    </TableRow>
                  );
                })}
              </TableBody>
            </Table>
          </div>
          <p className="text-xs text-muted-foreground">
            Categorized automatically: share of transactions given a category without you. Correct when applied:
            how often that category matched yours. Found: share of all transactions it got right.
          </p>
          {canRetrain && !isAdmin && <p className="text-xs text-muted-foreground">Only a household admin can retrain.</p>}
        </>
      )}
    </PageContainer>
  );
}
