import { readFileSync } from "node:fs";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { renderDescriptor } from "../scripts/generate-descriptor.mjs";
import { expectEqual } from "./expect.js";

test("the checked-in descriptor is exactly what the generator makes from proto/vox.proto", () => {
  const checkedIn = readFileSync(
    fileURLToPath(new URL("../src/generated/vox-descriptor.ts", import.meta.url)),
    "utf8",
  );
  expectEqual("descriptor drift", "proto/vox.proto", checkedIn === renderDescriptor(), true);
});
