const TOKEN_ENDPOINT = "https://isis.maix.ovh/oauth2/token";
const VOX_RESOURCE = "https://vox.horus.maix.ovh";
const REFRESH_MARGIN_MS = 30_000;

interface CachedToken {
  readonly value: string;
  readonly expiresAt: number;
}

/**
 * Builds a token source that fetches `client_credentials` tokens from ISIS with
 * `client_secret_basic` and caches each until shortly before it expires.
 *
 * @param clientId - The ISIS client ID.
 * @param clientSecret - The ISIS client secret.
 * @returns A function suitable for `ClientOptions.tokenSource`.
 */
export function isisTokenSource(clientId: string, clientSecret: string): () => Promise<string> {
  const basic = Buffer.from(
    `${encodeURIComponent(clientId)}:${encodeURIComponent(clientSecret)}`,
  ).toString("base64");
  let cached: CachedToken | undefined;
  return async () => {
    if (cached && cached.expiresAt - REFRESH_MARGIN_MS > Date.now()) return cached.value;
    const response = await fetch(TOKEN_ENDPOINT, {
      method: "POST",
      headers: {
        authorization: `Basic ${basic}`,
        "content-type": "application/x-www-form-urlencoded",
      },
      body: new URLSearchParams({ grant_type: "client_credentials", resource: VOX_RESOURCE }),
    });
    if (!response.ok) throw new Error(`ISIS token endpoint answered HTTP ${response.status}`);
    const body = (await response.json()) as { access_token?: unknown; expires_in?: unknown };
    if (typeof body.access_token !== "string")
      throw new Error("ISIS token response has no access_token");
    const lifetimeSeconds = typeof body.expires_in === "number" ? body.expires_in : 60;
    cached = { value: body.access_token, expiresAt: Date.now() + lifetimeSeconds * 1000 };
    return cached.value;
  };
}
