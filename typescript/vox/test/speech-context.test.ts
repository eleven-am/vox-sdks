import { test } from "node:test";
import type { JsonObject } from "../src/json.js";
import { decodeSpeechContext, encodeSpeechContext } from "../src/speech-context.js";
import { expectEqual } from "./expect.js";

const span = { label: "calm", start_ms: 0, end_ms: 400 };
const sound = { label: "laugh", start_ms: 10, end_ms: 20, score: 0.5 };

const valid: [string, JsonObject][] = [
  [
    "complete",
    { schema_version: 2, status: "complete", emotions: [span], vocal: [span], sounds: [sound] },
  ],
  [
    "partial without speaker",
    { schema_version: 2, status: "partial", sounds: [sound], unavailable: ["speaker"] },
  ],
  [
    "partial without sounds",
    {
      schema_version: 2,
      status: "partial",
      emotions: [span],
      vocal: [span],
      unavailable: ["sounds"],
    },
  ],
  [
    "failed speaker first",
    { schema_version: 2, status: "failed", unavailable: ["speaker", "sounds"] },
  ],
  [
    "failed sounds first",
    { schema_version: 2, status: "failed", unavailable: ["sounds", "speaker"] },
  ],
];

const invalid: [string, JsonObject][] = [
  ["schema version 3", { schema_version: 3, status: "failed", unavailable: ["speaker", "sounds"] }],
  ["unknown status", { schema_version: 2, status: "mostly" }],
  ["complete missing sounds", { schema_version: 2, status: "complete", emotions: [], vocal: [] }],
  [
    "complete with unavailable",
    { schema_version: 2, status: "complete", emotions: [], vocal: [], sounds: [], unavailable: [] },
  ],
  [
    "span ends before it starts",
    {
      schema_version: 2,
      status: "complete",
      emotions: [{ label: "x", start_ms: 5, end_ms: 5 }],
      vocal: [],
      sounds: [],
    },
  ],
  [
    "score above one",
    {
      schema_version: 2,
      status: "complete",
      emotions: [],
      vocal: [],
      sounds: [{ ...sound, score: 1.5 }],
    },
  ],
  [
    "partial with both tracks",
    {
      schema_version: 2,
      status: "partial",
      emotions: [],
      vocal: [],
      sounds: [],
      unavailable: ["speaker", "sounds"],
    },
  ],
  [
    "partial speaker unavailable yet speaker data present",
    { schema_version: 2, status: "partial", sounds: [], emotions: [], unavailable: ["speaker"] },
  ],
  ["failed with one track", { schema_version: 2, status: "failed", unavailable: ["speaker"] }],
  [
    "duplicate unavailable track",
    { schema_version: 2, status: "failed", unavailable: ["speaker", "speaker"] },
  ],
  ["unknown track", { schema_version: 2, status: "failed", unavailable: ["speaker", "smell"] }],
];

test("valid schema-version-2 documents decode and re-encode to the same document", () => {
  for (const [label, document] of valid) {
    const decoded = decodeSpeechContext(document);
    expectEqual(`decoded ${label}`, document, decoded === undefined, false);
    if (decoded)
      expectEqual(`round trip ${label}`, document, encodeSpeechContext(decoded), document);
  }
});

test("invalid or unrecognised documents decode to undefined", () => {
  for (const [label, document] of invalid) {
    expectEqual(`decoded ${label}`, document, decodeSpeechContext(document), undefined);
  }
});
