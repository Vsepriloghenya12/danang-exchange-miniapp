type ClientIssue = "script_error" | "unhandled_rejection" | "referrals_load_failed" | "exchange_submit_failed";

const reported = new Set<string>();

export function reportClientIssue(kind: ClientIssue, error: unknown, source = "", line?: number) {
  const errorType = error instanceof Error ? error.name : "Error";
  const frame = source || (error instanceof Error ? error.stack?.match(/\/assets\/[A-Za-z0-9_-]+\.js:\d+/)?.[0] : "");
  const asset = frame?.match(/\/assets\/([A-Za-z0-9_-]+\.js)(?::(\d+))?/);
  const location = line || (asset?.[2] ? Number(asset[2]) : undefined);
  const key = [kind, errorType, asset?.[1], location].join(":");
  if (reported.has(key) || reported.size >= 12) return;
  reported.add(key);
  const body = JSON.stringify({ kind, errorType, asset: asset?.[1], line: location });
  void fetch("/api/client-diagnostics", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body,
    keepalive: true,
  }).catch(() => {});
}

export function startClientDiagnostics() {
  window.addEventListener("error", event => {
    if (event instanceof ErrorEvent) reportClientIssue("script_error", event.error, event.filename, event.lineno);
  });
  window.addEventListener("unhandledrejection", event => {
    reportClientIssue("unhandled_rejection", event.reason);
  });
}
