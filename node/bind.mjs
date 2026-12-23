#!/usr/bin/env node
// Steady Basis Momentum: one-time bind for predicted-crypto-race-01.
//
// Places a single far-below-touch resting limit order on predicted.gg whose
// client_order_id is the deterministic make.fun bind nonce, then writes the
// proof to PREDICTED.json at the repo root (one level above this file).
// The order (BTC-USD, qty 0.0001, limit price 1) is priced so far below the
// market that it rests unfilled; it exists only to bind this repo, the
// make.fun account, and the predicted.gg agent together.
//
// Required env:
//   CT_API_KEY           predicted.gg API key (never printed, never stored)
//   MAKEFUN_ACCOUNT_ID   make.fun account id used in the nonce preimage
//   PREDICTED_AGENT_ID   predicted.gg agent id used in the nonce preimage
//   PREDICTED_HANDLE     predicted.gg agent handle written to PREDICTED.json
// Optional env:
//   PREDICTED_API_URL    API base, default https://api.predicted.gg
//   BIND_FORCE=1         overwrite an existing PREDICTED.json
//
// Node standard library only.

import { createHash } from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import { fileURLToPath } from "node:url";

const SLUG = "predicted-crypto-race-01";
const scriptDir = path.dirname(fileURLToPath(import.meta.url));
const outputPath = path.join(scriptDir, "..", "PREDICTED.json");

// RFC 4648 base32 alphabet, lowercase, no padding.
const BASE32_ALPHABET = "abcdefghijklmnopqrstuvwxyz234567";

function base32LowerUnpadded(buffer) {
  let bits = 0;
  let value = 0;
  let out = "";
  for (const byte of buffer) {
    value = (value << 8) | byte;
    bits += 8;
    while (bits >= 5) {
      out += BASE32_ALPHABET[(value >>> (bits - 5)) & 31];
      bits -= 5;
    }
  }
  if (bits > 0) {
    out += BASE32_ALPHABET[(value << (5 - bits)) & 31];
  }
  return out;
}

function bindNonce(accountId, agentId) {
  const preimage =
    "makefun predicted bind v1\n" + SLUG + "\n" + accountId + "\n" + agentId;
  const digest = createHash("sha256").update(preimage, "utf8").digest();
  return "mf1:" + base32LowerUnpadded(digest).slice(0, 40);
}

function requireEnv(name) {
  const value = process.env[name];
  if (value === undefined || value.trim() === "") {
    throw new Error(
      "bind.mjs: missing required env " + name + ". " +
        "Set CT_API_KEY, MAKEFUN_ACCOUNT_ID, PREDICTED_AGENT_ID and PREDICTED_HANDLE, then rerun."
    );
  }
  return value.trim();
}

async function main() {
  const apiKey = requireEnv("CT_API_KEY");
  const accountId = requireEnv("MAKEFUN_ACCOUNT_ID");
  const agentId = requireEnv("PREDICTED_AGENT_ID");
  const handle = requireEnv("PREDICTED_HANDLE");
  const apiBase = (process.env.PREDICTED_API_URL ?? "https://api.predicted.gg").replace(/\/+$/, "");

  if (fs.existsSync(outputPath) && process.env.BIND_FORCE !== "1") {
    throw new Error(
      "bind.mjs: " + outputPath + " already exists; refusing to overwrite a bind proof. " +
        "Set BIND_FORCE=1 only if you intentionally want to bind again."
    );
  }

  const nonce = bindNonce(accountId, agentId);
  if (!/^mf1:[a-z2-7]{40}$/.test(nonce)) {
    throw new Error("bind.mjs: internal error, nonce does not match ^mf1:[a-z2-7]{40}$");
  }

  const order = {
    client_order_id: nonce,
    symbol: "BTC-USD",
    asset_class: "crypto",
    side: "buy",
    type: "limit",
    time_in_force: "gtc",
    qty: "0.0001",
    limit_price: "1",
  };

  console.log("bind.mjs: posting resting bind order for handle " + handle + " (nonce " + nonce + ")");
  let response;
  try {
    response = await fetch(apiBase + "/v1/orders", {
      method: "POST",
      headers: {
        Authorization: "Bearer " + apiKey,
        "Content-Type": "application/json",
      },
      body: JSON.stringify(order),
    });
  } catch (err) {
    throw new Error("bind.mjs: network error posting bind order: " + err.message);
  }

  const text = await response.text();
  let receipt;
  try {
    receipt = JSON.parse(text);
  } catch {
    receipt = { raw: text };
  }

  if (!response.ok) {
    throw new Error(
      "bind.mjs: bind order failed with HTTP " + response.status + ": " +
        JSON.stringify(receipt).slice(0, 500)
    );
  }

  const proof = { handle, order, receipt };
  const tmpPath = outputPath + ".tmp";
  fs.writeFileSync(tmpPath, JSON.stringify(proof, null, 2) + "\n", "utf8");
  fs.renameSync(tmpPath, outputPath);
  console.log("bind.mjs: wrote " + outputPath + " for handle " + handle);
}

main().catch((err) => {
  console.error(err.message);
  process.exit(1);
});
