import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { deriveProofKey, hex, proofMessage } from "../update-protocol.mjs";
import worker from "./index.mjs";

const mac = "AABBCCDDEEFF";
const signatureId = "0123456789abcdef";
const otherId = "fedcba9876543210";
const signature = new Uint8Array(64).map((_, i) => i + 1);
const proofKey = "f4f34c3f48cd19aec380a215c8c3673dcd2e70a4b2420a5a4124a56a8c56d3e2";
const origin = "https://example.github.io";

function imageHashes() {
  return {
    bootloaderHash: "0".repeat(64), tableHash: "1".repeat(64), imageHash: "2".repeat(64),
    bootloaderMd5: "4".repeat(32), tableMd5: "5".repeat(32), imageMd5: "6".repeat(32),
  };
}

function release() {
  return {
    version: "keystore-164-20261201-r2",
    blobHash: "3".repeat(64), blobMd5: "7".repeat(32),
    keystoreEntries: 164, keystoreSha256: "8".repeat(64),
    images: {
      "monster-c5": imageHashes(),
      "mugger-waveshare-c5": imageHashes(),
      "mugger-xiao-c5": imageHashes(),
      "mugger-xiao-c6": imageHashes(),
    },
  };
}

function fixture(records = { [`${mac}-${signatureId}`]: { mac, signatureId, release: release(), proofKey, blob: "YmxvYg==" } }) {
  const db = new DatabaseSync(":memory:");
  db.exec(readFileSync(new URL("schema.sql", import.meta.url), "utf8"));
  const env = {
    SITE_ORIGIN: origin,
    CHALLENGE_KEY: "c".repeat(64),
    UPDATES: {
      async get(path) {
        const name = path.replace(/^devices\/|\.json$/g, "");
        const record = records[name];
        return record ? { json: async () => record } : null;
      },
    },
    CHALLENGES: {
      prepare(sql) {
        return { bind: (...values) => ({
          run: async () => ({ meta: db.prepare(sql).run(...values) }),
        }) };
      },
    },
  };
  return async (path, body, requestOrigin = origin) => worker.fetch(new Request(`https://worker.test${path}`, {
    method: "POST",
    headers: { Origin: requestOrigin, "Content-Type": "application/json" },
    body: JSON.stringify(body),
  }), env);
}

async function getProof(challenge, identity = mac, id = signatureId) {
  const key = await deriveProofKey(signature, identity);
  return hex(await crypto.subtle.sign("HMAC", key, proofMessage(identity, id, challenge)));
}

test("lookup is by MAC and signature_id, with one winner on replay", async () => {
  const post = fixture();
  const { challenge } = await (await post("/challenge", { mac, signatureId })).json();
  const proof = await getProof(challenge);
  const body = { mac, signatureId, challenge, proof };
  const both = await Promise.all([post("/update", body), post("/update", body)]);
  assert.deepEqual(both.map((response) => response.status).sort(), [200, 403]);
  const response = both.find(({ ok }) => ok);
  const update = await response.json();
  assert.equal(update.mac, mac);
  assert.equal(update.signatureId, signatureId);
  assert.ok(update.release.images["monster-c5"]);
  assert.ok(update.release.images["mugger-xiao-c5"]);
  assert.equal(update.blob, "YmxvYg==");
  assert.equal(Object.hasOwn(update, "proofKey"), false);
});

test("a second signature for the same MAC uses its own blob", async () => {
  const second = { mac, signatureId: otherId, release: release(),
    proofKey, blob: "Ym90aGVy" };
  const post = fixture({
    [`${mac}-${signatureId}`]: { mac, signatureId, release: release(), proofKey, blob: "YmxvYg==" },
    [`${mac}-${otherId}`]: second,
  });
  const { challenge } = await (await post("/challenge", { mac, signatureId: otherId })).json();
  const proof = await getProof(challenge, mac, otherId);
  const update = await (await post("/update", { mac, signatureId: otherId, challenge, proof })).json();
  assert.equal(update.blob, "Ym90aGVy");
  assert.ok(update.release.images["mugger-xiao-c5"]);
});

test("MAC, invalid proof, tampering, wrong origin and unknown enrollment fail", async () => {
  const post = fixture();
  const { challenge } = await (await post("/challenge", { mac, signatureId })).json();
  assert.equal((await post("/update", { mac, signatureId, challenge })).status, 403);
  assert.equal((await post("/update", { mac, signatureId, challenge, proof: "a".repeat(64) })).status, 403);
  const proof = await getProof(challenge);
  assert.equal((await post("/update", { mac, signatureId, challenge, proof }, "https://other.test")).status, 403);
  const unknown = "ABCDEFABCDEF";
  const unknownChallenge = (await (await post("/challenge", { mac: unknown, signatureId })).json()).challenge;
  assert.equal((await post("/update", {
    mac: unknown, signatureId, challenge: unknownChallenge,
    proof: await getProof(unknownChallenge, unknown),
  })).status, 403);
});

test("expired challenge is denied before releasing a package", async (context) => {
  const post = fixture();
  const { challenge } = await (await post("/challenge", { mac, signatureId })).json();
  const proof = await getProof(challenge);
  context.mock.method(Date, "now", () => (Number(challenge.split(".")[0]) + 1) * 1000);
  assert.equal((await post("/update", { mac, signatureId, challenge, proof })).status, 403);
});
