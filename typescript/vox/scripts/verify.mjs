import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

const cacheDirectory = join("node_modules", ".cache");
mkdirSync(cacheDirectory, { recursive: true });
const buildDirectory = mkdtempSync(join(cacheDirectory, "vox-verify-"));
const compiledEntry = pathToFileURL(join(process.cwd(), buildDirectory, "index.js")).href;
const SMOKE_IMPORT = `
const { Client, VoxError } = await import(${JSON.stringify(compiledEntry)});
if (typeof Client !== "function" || typeof VoxError !== "function") {
  throw new Error("the compiled entry point does not export Client and VoxError");
}
new Client({ endpoint: "http://127.0.0.1:1" }).close();
`;

const STEPS = [
  ["typecheck", ["npm", "run", "typecheck"]],
  ["lint", ["npm", "run", "lint"]],
  ["format", ["npm", "run", "format:check"]],
  ["build", ["npx", "tsc", "-p", "tsconfig.build.json", "--outDir", buildDirectory]],
  ["compiled entry point", ["node", "--input-type=module", "-e", SMOKE_IMPORT]],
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
