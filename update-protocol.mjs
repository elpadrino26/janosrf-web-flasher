const encoder = new TextEncoder();

export const profiles = Object.freeze({
  "janos-classic-c5": { chip: "esp32c5", imageChip: 23, layout: "ota" },
  "janos-xiao-c5": { chip: "esp32c5", imageChip: 23, layout: "ota" },
  "mugger-minikit-c5": { chip: "esp32c5", imageChip: 23, layout: "factory" },
  "mugger-xiao-c5": { chip: "esp32c5", imageChip: 23, layout: "factory" },
  "mugger-xiao-c6": { chip: "esp32c6", imageChip: 13, layout: "factory" },
});

export const layouts = {
  ota: { flashSize: "8MB", secrets: 0x1a000, apps: [0x20000, 0x410000], appSize: 0x3f0000 },
  factory: { flashSize: "4MB", secrets: 0x18000, apps: [0x20000], appSize: 0x200000 },
};

export const macPattern = /^[0-9A-F]{12}$/;
export const hashPattern = /^[0-9a-f]{64}$/;
export const challengePattern = /^\d{10}\.[0-9a-f]{48}\.[0-9a-f]{64}$/;
export const versionPattern = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$/;
export const bytes = (value) => Uint8Array.from(value.match(/../g), (pair) => Number.parseInt(pair, 16));
export const hex = (value) => Array.from(new Uint8Array(value), (n) => n.toString(16).padStart(2, "0")).join("");
const md5Pattern = /^[0-9a-f]{32}$/;
export const sha256 = async (value) => hex(await crypto.subtle.digest("SHA-256", value));

export function hmacKey(value) {
  return crypto.subtle.importKey("raw", value, { name: "HMAC", hash: "SHA-256" },
    false, ["sign", "verify"]);
}

export const proofMessage = (mac, challenge) => encoder.encode(`janos-web-update-v1|${mac}|${challenge}`);

export async function deriveProofKey(signature, mac) {
  const material = await crypto.subtle.importKey("raw", signature, "HKDF", false, ["deriveKey"]);
  return crypto.subtle.deriveKey({
    name: "HKDF", hash: "SHA-256", salt: bytes(mac), info: encoder.encode("janos-web-update-auth-v1"),
  }, material, { name: "HMAC", hash: "SHA-256", length: 256 }, false, ["sign"]);
}

export function validRelease(release) {
  return release && Object.hasOwn(profiles, release.profile) &&
    typeof release.version === "string" && versionPattern.test(release.version) &&
    typeof release.imageHash === "string" && hashPattern.test(release.imageHash) &&
    typeof release.tableHash === "string" && hashPattern.test(release.tableHash) &&
    typeof release.blobHash === "string" && hashPattern.test(release.blobHash) &&
    typeof release.imageMd5 === "string" && md5Pattern.test(release.imageMd5) &&
    typeof release.blobMd5 === "string" && md5Pattern.test(release.blobMd5);
}
