// Steady Basis Momentum: sandbox entrypoint for predicted-crypto-race-01.
//
// The make.fun sandbox runs this file offline with no secrets. Its only job
// is to copy the committed PREDICTED.json (the bind proof produced by
// node/bind.mjs before submission) to /output/PREDICTED.json, byte for byte.
//
// Source lookup order:
//   1. /bot/PREDICTED.json          (where the sandbox mounts the repo)
//   2. PREDICTED.json next to this script
//   3. PREDICTED.json in the current working directory
//
// OUTPUT_DIR overrides the output directory (default /output) so the copy
// can be tested locally without touching the real sandbox path.

import * as fs from "node:fs";
import * as path from "node:path";
import { fileURLToPath } from "node:url";

const scriptDir: string = path.dirname(fileURLToPath(import.meta.url));
const outputDir: string = process.env.OUTPUT_DIR ?? "/output";
const outputPath: string = path.join(outputDir, "PREDICTED.json");

const candidates: string[] = [
  "/bot/PREDICTED.json",
  path.join(scriptDir, "PREDICTED.json"),
  path.join(process.cwd(), "PREDICTED.json"),
];

function findSource(): string | null {
  for (const candidate of candidates) {
    try {
      if (fs.statSync(candidate).isFile()) {
        return candidate;
      }
    } catch {
      // Not present or not readable: try the next candidate.
    }
  }
  return null;
}

function main(): void {
  const source: string | null = findSource();
  if (source === null) {
    console.error(
      "main.ts: PREDICTED.json not found. Looked in: " + candidates.join(", ") +
        ". Run node/bind.mjs first so the bind proof exists at the repo root."
    );
    process.exit(1);
  }

  // Read and write raw bytes so the copy is byte-identical and deterministic:
  // no JSON parsing, no reformatting, no newline changes.
  const bytes: Buffer = fs.readFileSync(source);
  if (bytes.length === 0) {
    console.error("main.ts: " + source + " is empty; refusing to copy an empty bind proof.");
    process.exit(1);
  }

  fs.mkdirSync(outputDir, { recursive: true });
  fs.writeFileSync(outputPath, bytes);
  console.log(
    "main.ts: copied " + source + " -> " + outputPath + " (" + bytes.length + " bytes)"
  );
}

main();
