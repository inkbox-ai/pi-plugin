import { execFileSync, spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const args = process.argv.slice(2);
if (args.length > 1 || (args.length && args[0] !== "--prod")) {
  throw new Error("Usage: ./publish.sh [--prod]");
}
const production = args.includes("--prod");
const manifest = JSON.parse(readFileSync("package.json", "utf8"));
const sdk = manifest.dependencies["@inkbox/sdk"];
if (!/^\d+\.\d+\.\d+$/.test(sdk))
  throw new Error("Pin an exact published SDK version.");
const registry = "https://registry.npmjs.org/";
// Before an SDK release, development builds against an unreleased SDK commit.
const prerelease = manifest.pnpm?.overrides?.["@inkbox/sdk"];
if (prerelease && production)
  throw new Error("Replace the SDK override with its published version before release.");
if (prerelease) console.log("Skipping SDK release checks: built against " + prerelease);
const locked = readFileSync("pnpm-lock.yaml", "utf8").match(
  /\n {6}'@inkbox\/sdk':\n {8}specifier: (\S+)\n {8}version: (\S+)\n/,
);
if (!prerelease && (locked?.[1] !== sdk || locked[2] !== sdk)) {
  throw new Error("Release manifest and lockfile versions do not agree.");
}
function npm(...args) {
  return JSON.parse(
    execFileSync("npm", [...args, "--json", "--registry", registry], {
      encoding: "utf8",
    }),
  );
}
if (!prerelease && npm("view", "@inkbox/sdk@" + sdk, "version") !== sdk) {
  throw new Error("Publish the matching Inkbox SDK before the Pi package.");
}
const folder = mkdtempSync(join(tmpdir(), "inkbox-pi-release-"));
try {
  const [pack] = npm("pack", "--ignore-scripts", "--pack-destination", folder);
  const files = new Set(pack.files.map((file) => file.path));
  for (const required of [
    ...manifest.pi.extensions,
    ...Object.values(manifest.bin),
    manifest.exports["./runtime"],
    "./gateway/index.d.ts",
  ]) {
    if (!files.has(required.replace(/^\.\//, "")))
      throw new Error("Missing package file: " + required);
  }
  if (![...files].some((path) => /^skills\/.+\/SKILL\.md$/.test(path)))
    throw new Error("No packaged skills");
  if (
    pack.name !== manifest.name ||
    pack.version !== manifest.version ||
    !pack.integrity
  ) {
    throw new Error("Unexpected npm artifact");
  }
  const target = manifest.name + "@" + manifest.version;
  const result = spawnSync(
    "npm",
    ["view", target, "dist.integrity", "--json", "--registry", registry],
    { encoding: "utf8" },
  );
  if (result.error) throw result.error;
  if (result.status === 0) {
    if (JSON.parse(result.stdout) === pack.integrity)
      console.log(target + " is already published with the same contents.");
    // Only a release has to differ from what is published; a check of work
    // in progress on a released version does not.
    else if (production)
      throw new Error(target + " already exists with different contents.");
    else
      console.log(
        target +
          " is published with different contents; a release needs a new version.",
      );
  } else {
    if (
      ![result.stdout, result.stderr].some((output) => {
        try {
          return JSON.parse(output).error?.code === "E404";
        } catch {
          return false;
        }
      })
    )
      throw new Error("Could not verify availability of " + target);
    execFileSync(
      "npm",
      [
        "publish",
        join(folder, pack.filename),
        "--registry",
        registry,
        "--access",
        "public",
        "--ignore-scripts",
        "--tag",
        "latest",
        ...(production ? [] : ["--dry-run"]),
      ],
      { stdio: "inherit" },
    );
  }
} finally {
  rmSync(folder, { recursive: true, force: true });
}
