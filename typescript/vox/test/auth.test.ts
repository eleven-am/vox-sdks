import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { Client, isVoxError } from "../src/index.js";
import { expectEqual, expectVoxError } from "./expect.js";
import { FakeVox } from "./fake-vox.js";

let fake: FakeVox;

before(async () => {
  fake = await FakeVox.start();
  fake.unary("HealthService.Health", () => ({ status: "ok" }));
  fake.unary("ModelService.List", () => ({ models: [] }));
  fake.serverStream("SynthesisService.Synthesize", (_request, call) => {
    call.write({ audio: Buffer.from([1, 0]), sample_rate: 24000, is_final: true });
    call.end();
  });
});

after(async () => {
  await fake.stop();
});

test("every RPC and stream open sends a fresh bearer token", async () => {
  let issued = 0;
  const client = new Client({
    endpoint: fake.endpoint,
    tokenSource: () => Promise.resolve(`token-${++issued}`),
  });
  fake.calls.length = 0;
  await client.health();
  await client.listModels();
  await client.synthesizeAll("hello");
  client.close();
  expectEqual(
    "authorization per call",
    ["health", "listModels", "synthesizeAll"],
    fake.calls.map((call) => [call.method, call.authorization]),
    [
      ["HealthService.Health", "Bearer token-1"],
      ["ModelService.List", "Bearer token-2"],
      ["SynthesisService.Synthesize", "Bearer token-3"],
    ],
  );
});

test("a failing token source rejects with token_unavailable before any network call", async () => {
  const cause = new Error("vault offline");
  const client = new Client({ endpoint: fake.endpoint, tokenSource: () => Promise.reject(cause) });
  fake.calls.length = 0;
  let thrown: unknown;
  try {
    await client.health();
  } catch (failure) {
    thrown = failure;
  }
  assert.ok(
    isVoxError(thrown),
    `input: rejecting token source, got=${String(thrown)} want=VoxError`,
  );
  expectEqual("detail", "rejecting token source", thrown.detail, {
    kind: "token_unavailable",
    cause,
  });
  expectEqual("network calls", "rejecting token source", fake.calls.length, 0);
  client.close();
});

test("an invalid token is rejected before the network call", async () => {
  const invalid = ["", "has space", "line\nbreak", "café", "tab\there"];
  for (const token of invalid) {
    const client = new Client({
      endpoint: fake.endpoint,
      tokenSource: () => Promise.resolve(token),
    });
    fake.calls.length = 0;
    await expectVoxError("invalid token", token, () => client.health(), { kind: "invalid_token" });
    expectEqual("network calls", token, fake.calls.length, 0);
    client.close();
  }
});

test("an open loopback Vox sends no authorization and invents no token", async () => {
  const client = new Client({ endpoint: fake.endpoint });
  fake.calls.length = 0;
  await client.health();
  client.close();
  expectEqual(
    "authorization",
    "no token source",
    fake.calls.map((call) => call.authorization),
    [undefined],
  );
});

test("a non-loopback endpoint requires a token source", () => {
  assert.throws(
    () => new Client({ endpoint: "https://vox.example.test" }),
    (failure: unknown) => isVoxError(failure) && failure.kind === "protocol",
    "input: https://vox.example.test without token source, want protocol error",
  );
});

test("error messages never contain the token", async () => {
  const secret = "s3cr3t-token-value";
  const client = new Client({
    endpoint: "http://127.0.0.1:1",
    tokenSource: () => Promise.resolve(secret),
  });
  let message = "";
  try {
    await client.health();
  } catch (failure) {
    message = (failure as Error).message;
  }
  client.close();
  assert.ok(message.length > 0, "input: unreachable endpoint, got=no error want=rpc error");
  assert.ok(
    !message.includes(secret),
    `input: token ${secret}, got message=${message} want no token`,
  );
});
