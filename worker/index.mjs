import { bytes, challengePattern, hashPattern, hex, hmacKey, macPattern, proofMessage, validRelease } from "../update-protocol.mjs";

const encoder = new TextEncoder();
const lifetime = 120;

function headers(origin) {
  return {
    "Access-Control-Allow-Origin": origin,
    "Access-Control-Allow-Methods": "POST, OPTIONS",
    "Access-Control-Allow-Headers": "Content-Type",
    "Cache-Control": "no-store",
    "Vary": "Origin",
  };
}

function reply(origin, status, body) {
  return Response.json(body, { status, headers: headers(origin) });
}

async function readBody(request) {
  if (request.headers.get("Content-Type")?.split(";")[0] !== "application/json" || !request.body) return null;
  const reader = request.body.getReader();
  const data = new Uint8Array(512);
  let length = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (length + value.length > data.length) return null;
      data.set(value, length);
      length += value.length;
    }
    return JSON.parse(new TextDecoder().decode(data.subarray(0, length)));
  } catch {
    return null;
  } finally {
    await reader.cancel().catch(() => {});
  }
}

const challengeMessage = (mac, unsigned) => encoder.encode(`janos-challenge-v1|${mac}|${unsigned}`);

async function handle(request, env) {
  const origin = request.headers.get("Origin");
  if (origin !== env.SITE_ORIGIN) return new Response(null, { status: 403 });
  const path = new URL(request.url).pathname;
  if (!["/challenge", "/update"].includes(path)) return reply(origin, 404, { code: "not_found" });
  if (request.method === "OPTIONS") return new Response(null, { status: 204, headers: headers(origin) });
  if (request.method !== "POST") return reply(origin, 405, { code: "method" });

  const body = await readBody(request);
  if (typeof body?.mac !== "string" || !macPattern.test(body.mac)) {
    return reply(origin, 400, { code: "invalid_request" });
  }
  const { mac } = body;
  if (!hashPattern.test(env.CHALLENGE_KEY || "")) throw new Error("Invalid server configuration");
  const serverKey = await hmacKey(bytes(env.CHALLENGE_KEY));
  const now = Math.floor(Date.now() / 1000);

  if (path === "/challenge") {
    // All MACs receive the same response shape. Enrollment is checked after proof.
    const random = hex(crypto.getRandomValues(new Uint8Array(24)));
    const unsigned = `${now + lifetime}.${random}`;
    const tag = hex(await crypto.subtle.sign("HMAC", serverKey, challengeMessage(mac, unsigned)));
    return reply(origin, 200, { challenge: `${unsigned}.${tag}` });
  }

  const denied = () => reply(origin, 403, { code: "not_authorized" });
  const { challenge, proof } = body;
  if (typeof challenge !== "string" || !challengePattern.test(challenge) ||
      typeof proof !== "string" || !hashPattern.test(proof)) return denied();
  const [expires, random, tag] = challenge.split(".");
  if (Number(expires) <= now || Number(expires) > now + lifetime ||
      !await crypto.subtle.verify("HMAC", serverKey, bytes(tag), challengeMessage(mac, `${expires}.${random}`))) {
    return denied();
  }

  const stored = await env.UPDATES.get(`devices/${mac}.json`);
  if (!stored) return denied();
  const record = await stored.json();
  if (record.mac !== mac || !validRelease(record.release) ||
      typeof record.proofKey !== "string" || !hashPattern.test(record.proofKey) ||
      typeof record.blob !== "string" || !record.blob.length || record.blob.length > 21848) return denied();
  const key = await hmacKey(bytes(record.proofKey));
  if (!await crypto.subtle.verify("HMAC", key, bytes(proof), proofMessage(mac, challenge))) return denied();

  const used = await env.CHALLENGES.prepare(
    "INSERT OR IGNORE INTO spent_challenges (id, expires) VALUES (?, ?)",
  ).bind(random, Number(expires)).run();
  if (used.meta.changes !== 1) return denied();
  return reply(origin, 200, { mac, release: record.release, blob: record.blob });
}

export default {
  async fetch(request, env) {
    try {
      return await handle(request, env);
    } catch {
      return reply(env.SITE_ORIGIN, 503, { code: "unavailable" });
    }
  },

  async scheduled(_event, env) {
    await env.CHALLENGES.prepare("DELETE FROM spent_challenges WHERE expires <= ?")
      .bind(Math.floor(Date.now() / 1000)).run();
  },
};
