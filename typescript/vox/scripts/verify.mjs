import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const buildDirectory = mkdtempSync(join(tmpdir(), "vox-verify-"));

const STEPS = [
  ["build", ["npx", "tsc", "-p", "tsconfig.build.json", "--outDir", buildDirectory]],
  ["tests", ["npm", "test"]],
  ["fake-server example", ["npx", "tsx", "examples/fake-check.ts"]],
];

const NOT_TESTED = [
  "live Vox: examples/live-check.ts needs ISIS credentials and is never run here",
  "real WebRTC media: the relay is tested with mock peer connections only",
  "TLS: https endpoints are not exercised against a certificate",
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
