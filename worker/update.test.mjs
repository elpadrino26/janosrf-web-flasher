import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { deriveProofKey, hex, proofMessage } from "../update-protocol.mjs";
import worker from "./index.mjs";

const mac = "AABBCCDDEEFF";
const signature = new Uint8Array(64).map((_, i) => i + 1);
// Generated using the Python owner's HKDF, with only synthetic inputs.
const proofKey = "f4f34c3f48cd19aec380a215c8c3673dcd2e70a4b2420a5a4124a56a8c56d3e2";
const origin = "https://example.github.io";

function fixture() {
  const db = new DatabaseSync(":memory:");
  db.exec(readFileSync(new URL("schema.sql", import.meta.url), "utf8"));
  const release = {
    profile: "janos-classic-c5", version: "1.7.7",
    imageHash: "0".repeat(64), tableHash: "1".repeat(64), blobHash: "2".repeat(64),
    imageMd5: "3".repeat(32), blobMd5: "4".repeat(32),
  };
  const env = {
    SITE_ORIGIN: origin,
    CHALLENGE_KEY: "c".repeat(64),
    UPDATES: {
      async get(path) {
        if (path === `devices/${mac}.json`) {
          return { json: async () => ({ mac, release, proofKey, blob: "YmxvYg==" }) };
        }
        return null;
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

async function getProof(challenge, identity = mac) {
  const key = await deriveProofKey(signature, identity);
  return hex(await crypto.subtle.sign("HMAC", key, proofMessage(identity, challenge)));
}

test("enrollment from the owner matches browser proof, with one winner on replay", async () => {
  const post = fixture();
  const { challenge } = await (await post("/challenge", { mac })).json();
  const proof = await getProof(challenge);
  const body = { mac, challenge, proof };
  const both = await Promise.all([post("/update", body), post("/update", body)]);
  assert.deepEqual(both.map((response) => response.status).sort(), [200, 403]);
  const response = both.find(({ ok }) => ok);
  assert.equal(response.headers.get("Cache-Control"), "no-store");
  const update = await response.json();
  assert.equal(update.mac, mac);
  assert.equal(update.release.profile, "janos-classic-c5");
  assert.equal(update.blob, "YmxvYg==");
  assert.equal(Object.hasOwn(update, "proofKey"), false);
});

test("MAC, invalid proof, tampering, wrong origin and unknown enrollment fail", async () => {
  const post = fixture();
  const { challenge } = await (await post("/challenge", { mac })).json();
  assert.equal((await post("/update", { mac, challenge })).status, 403);
  assert.equal((await post("/update", { mac, challenge, proof: "a".repeat(64) })).status, 403);
  const proof = await getProof(challenge);
  assert.equal((await post("/update", { mac, challenge, proof }, "https://other.test")).status, 403);
  const badChallenge = challenge.slice(0, -1) + (challenge.endsWith("f") ? "0" : "f");
  assert.equal((await post("/update", { mac, challenge: badChallenge, proof })).status, 403);
  const unknown = "ABCDEFABCDEF";
  assert.equal((await post("/update", { mac: unknown, challenge, proof })).status, 403);
  const unknownChallenge = (await (await post("/challenge", { mac: unknown })).json()).challenge;
  assert.equal((await post("/update", {
    mac: unknown, challenge: unknownChallenge, proof: await getProof(unknownChallenge, unknown),
  })).status, 403);
});

test("expired challenge is denied before releasing a package", async (context) => {
  const post = fixture();
  const { challenge } = await (await post("/challenge", { mac })).json();
  const proof = await getProof(challenge);
  context.mock.method(Date, "now", () => (Number(challenge.split(".")[0]) + 1) * 1000);
  assert.equal((await post("/update", { mac, challenge, proof })).status, 403);
});
