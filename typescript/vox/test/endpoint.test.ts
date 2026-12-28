import { test } from "node:test";
import { parseEndpoint } from "../src/endpoint.js";
import { expectEqual } from "./expect.js";

test("endpoints resolve to a gRPC target, TLS flag and loopback flag", () => {
  const cases: [string, unknown][] = [
    [
      "https://vox.horus.maix.ovh",
      { target: "vox.horus.maix.ovh:443", secure: true, loopback: false },
    ],
    ["http://127.0.0.1:9090", { target: "127.0.0.1:9090", secure: false, loopback: true }],
    ["http://localhost", { target: "localhost:80", secure: false, loopback: true }],
    ["http://[::1]:9090", { target: "[::1]:9090", secure: false, loopback: true }],
    [
      "https://vox.example.test:8443/",
      { target: "vox.example.test:8443", secure: true, loopback: false },
    ],
  ];
  for (const [endpoint, want] of cases)
    expectEqual("parseEndpoint", endpoint, parseEndpoint(endpoint), want);
});

test("malformed endpoints are rejected with protocol errors", () => {
  for (const endpoint of [
    "vox.example.test",
    "ftp://vox.example.test",
    "https://vox.example.test/v1",
    "https://user:pw@vox.example.test",
    "https://vox.example.test?x=1",
    "",
  ]) {
    let kind = "no error";
    try {
      parseEndpoint(endpoint);
    } catch (failure) {
      kind = (failure as { kind?: string }).kind ?? String(failure);
    }
    expectEqual("parseEndpoint error", endpoint, kind, "protocol");
  }
});
