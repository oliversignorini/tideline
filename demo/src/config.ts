// The demo's settings, from the page's query string, so one build points at any adapter.
// `?user=ann&scope=a` (the defaults) picks the reference server's demo user. `?device=<any>`
// gives a window its own local copy, so two windows of one browser profile sync through the
// server as two devices would, not as two tabs of one device. `?url=` is the adapter's base URL
// (default `/api`, the dev server's proxy to TIDELINE_URL; another origin must allow CORS),
// `?schema=` its schema hash (default `1`), and `?auth=` the authorization header (default
// `Bearer <user>`; empty sends none, for an adapter behind the proxy that reads a cookie).
// Dev only: `?auth=` puts a credential in the URL and sends it to whatever `?url=` names.
export function demoConfig(search: string) {
  const params = new URLSearchParams(search);
  const user = params.get("user") ?? "ann";
  const auth = params.get("auth") ?? `Bearer ${user}`;
  const headers: Record<string, string> = auth ? { authorization: auth } : {};
  return {
    user,
    scope: params.get("scope") ?? "a",
    device: params.get("device") ?? "",
    url: params.get("url") ?? "/api",
    schemaHash: params.get("schema") ?? "1",
    headers,
  };
}
