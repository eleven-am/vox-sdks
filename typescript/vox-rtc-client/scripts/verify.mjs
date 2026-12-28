import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const buildDirectory = mkdtempSync(join(tmpdir(), "vox-rtc-client-verify-"));

const STEPS = [
  ["build and typecheck", ["npx", "tsc", "-p", "tsconfig.json", "--outDir", buildDirectory]],
  ["tests", ["npm", "test"]],
];

const NOT_TESTED = [
  "lint: this package has no linter configured",
  "test type checking: tsc covers src only; the tests run through tsx",
  "real WebRTC media: the client is tested with mock peer connections only",
  "a live Vox server: no test connects to one",
];

let failed = false;
for (const [name, [command, ...args]] of STEPS) {
  console.log(`== ${name}`);
  const run = spawnSync(command, args, { stdio: "inherit" });
  if (run.status !== 0) {
    console.log(`FAIL ${name}`);
    failed = true;
    break;
  }
}
rmSync(buildDirectory, { recursive: true, force: true });

console.log("== not tested");
for (const line of NOT_TESTED) console.log(`- ${line}`);
process.exit(failed ? 1 : 0);
