import { protocolError } from "./errors.js";

/** A Vox endpoint resolved to a gRPC target and its transport security. */
export interface ParsedEndpoint {
  /** The `host:port` gRPC target. */
  readonly target: string;
  /** True for `https`, which uses TLS with the system roots; false for plaintext `http`. */
  readonly secure: boolean;
  /** True when the host is a loopback address. */
  readonly loopback: boolean;
}

const DEFAULT_PORTS: Readonly<Record<string, string>> = { "https:": "443", "http:": "80" };

function isLoopbackHost(hostname: string): boolean {
  return hostname === "localhost" || hostname === "[::1]" || /^127(\.\d{1,3}){3}$/.test(hostname);
}

/**
 * Parses a Vox endpoint URL.
 *
 * @param endpoint - An `https://host[:port]` or `http://host[:port]` URL with no path.
 * @returns The gRPC target, security and loopback flag.
 * @throws {VoxError} `protocol` when the URL is malformed, uses another scheme or carries a path, query or credentials.
 */
export function parseEndpoint(endpoint: string): ParsedEndpoint {
  let url: URL;
  try {
    url = new URL(endpoint);
  } catch {
    throw protocolError("the endpoint is not a valid URL");
  }
  const defaultPort = DEFAULT_PORTS[url.protocol];
  if (defaultPort === undefined) {
    throw protocolError("the endpoint must start with https:// or http://");
  }
  if (url.pathname !== "/" || url.search !== "" || url.username !== "" || url.password !== "") {
    throw protocolError("the endpoint must be a bare scheme, host and optional port");
  }
  const port = url.port === "" ? defaultPort : url.port;
  return {
    target: `${url.hostname}:${port}`,
    secure: url.protocol === "https:",
    loopback: isLoopbackHost(url.hostname),
  };
}
