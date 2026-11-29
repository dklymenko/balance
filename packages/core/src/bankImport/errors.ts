// Typed errors for the SimpleFIN client and normalizer.
//
// SECURITY: a SimpleFIN access URL embeds Basic-auth credentials and a claim
// URL is a one-time secret. Neither may ever reach an error message, an error
// property, or a stack trace. Messages here are fixed strings; never attach a
// `cause`, a URL, a response body, or the message of an underlying error.

export type SimpleFinErrorKind =
  | "invalid_token"
  | "token_already_claimed"
  | "access_denied"
  | "not_found"
  | "rate_limited"
  | "server"
  | "timeout"
  | "network"
  | "bad_response"
  | "private_address";

const DEFAULT_MESSAGES: Record<SimpleFinErrorKind, string> = {
  invalid_token: "SimpleFIN rejected the credentials. Reconnect this bank connection.",
  token_already_claimed: "This setup token was already used or is invalid. Create a new one at SimpleFIN.",
  access_denied: "SimpleFIN denied access. Reconnect this bank connection or check your SimpleFIN subscription.",
  not_found: "SimpleFIN could not find this connection. Reconnect it.",
  rate_limited: "SimpleFIN is limiting requests. Try again later.",
  server: "SimpleFIN is having trouble right now. Try again later.",
  timeout: "SimpleFIN took too long to respond.",
  network: "Could not reach SimpleFIN.",
  bad_response: "SimpleFIN sent a response Balance could not read.",
  private_address: "The SimpleFIN server address is not allowed.",
};

export class SimpleFinError extends Error {
  readonly kind: SimpleFinErrorKind;
  // HTTP status when the error came from a response.
  readonly status: number | null;
  // Server-requested wait (Retry-After), in milliseconds, when one was sent.
  readonly retryAfterMs: number | null;

  constructor(
    kind: SimpleFinErrorKind,
    message?: string,
    opts: { status?: number | null; retryAfterMs?: number | null } = {},
  ) {
    super(message ?? DEFAULT_MESSAGES[kind]);
    this.name = "SimpleFinError";
    this.kind = kind;
    this.status = opts.status ?? null;
    this.retryAfterMs = opts.retryAfterMs ?? null;
  }

  get retryable(): boolean {
    return this.kind === "server" || this.kind === "timeout" || this.kind === "network";
  }

  toJSON(): { name: string; kind: SimpleFinErrorKind; message: string; status: number | null } {
    return { name: this.name, kind: this.kind, message: this.message, status: this.status };
  }
}
