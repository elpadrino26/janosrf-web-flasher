const encoder = new TextEncoder();

export const janosPubKey = "b33672afaccc5de66d1ebd8420dc12d62781af7db72e7e5df69c4e82d59169346a56e1f06b990001a2d340758688398d39c5b75e5f1c6b08888cb47f4bbfe37d";

export const profiles = Object.freeze({
  "monster-c5": {
    chip: "esp32c5", imageChip: 23, firmware: "monster", layout: "monster",
    flashSizes: [0x800000, 0x1000000], bootOffset: 0x2000, secrets: 0x1a000,
    apps: [0x20000, 0x410000], otadata: 0x17000, flashSizeArg: "8MB",
  },
  "mugger-waveshare-c5": {
    chip: "esp32c5", imageChip: 23, firmware: "mugger", layout: "mugger",
    flashSizes: [0x400000], bootOffset: 0x2000, secrets: 0x18000,
    apps: [0x20000], flashSizeArg: "4MB",
  },
  "mugger-xiao-c5": {
    chip: "esp32c5", imageChip: 23, firmware: "mugger", layout: "mugger",
    flashSizes: [0x800000], bootOffset: 0x2000, secrets: 0x18000,
    apps: [0x20000], flashSizeArg: "4MB",
  },
  "mugger-xiao-c6": {
    chip: "esp32c6", imageChip: 13, firmware: "mugger", layout: "mugger",
    flashSizes: [0x400000], bootOffset: 0, secrets: 0x18000,
    apps: [0x20000], flashSizeArg: "4MB",
  },
});

export const FLASH_SIZE = { "4MB": 0x400000, "8MB": 0x800000, "16MB": 0x1000000 };
export const TABLE_OFFSET = 0x10000;
export const TABLE_LENGTH = 0xc00;
export const NVS_OFFSET = 0x11000;
export const NVS_LENGTH = 0x6000;
export const SECRETS_LENGTH = 0x4000;
export const OTADATA_LENGTH = 0x2000;

export const macPattern = /^[0-9A-F]{12}$/;
export const hashPattern = /^[0-9a-f]{64}$/;
export const md5Pattern = /^[0-9a-f]{32}$/;
export const signatureIdPattern = /^[0-9a-f]{16}$/;
export const challengePattern = /^\d{10}\.[0-9a-f]{48}\.[0-9a-f]{64}$/;
export const versionPattern = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$/;
export const bytes = (value) => Uint8Array.from(value.match(/../g), (pair) => Number.parseInt(pair, 16));
export const hex = (value) => Array.from(new Uint8Array(value), (n) => n.toString(16).padStart(2, "0")).join("");
export const sha256 = async (value) => hex(await crypto.subtle.digest("SHA-256", value));

export function hmacKey(value) {
  return crypto.subtle.importKey("raw", value, { name: "HMAC", hash: "SHA-256" },
    false, ["sign", "verify"]);
}

export const proofMessage = (mac, signatureId, challenge) =>
  encoder.encode(`janos-web-update-v1|${mac}|${signatureId}|${challenge}`);

export const challengeMessage = (mac, signatureId, unsigned) =>
  encoder.encode(`janos-challenge-v1|${mac}|${signatureId}|${unsigned}`);

export async function signatureId(signature) {
  return (await sha256(signature)).slice(0, 16);
}

export async function deriveProofKey(signature, mac) {
  const material = await crypto.subtle.importKey("raw", signature, "HKDF", false, ["deriveKey"]);
  return crypto.subtle.deriveKey({
    name: "HKDF", hash: "SHA-256", salt: bytes(mac), info: encoder.encode("janos-web-update-auth-v1"),
  }, material, { name: "HMAC", hash: "SHA-256", length: 256 }, false, ["sign"]);
}

export async function unwrapBlob(blob, mac, signature) {
  if (blob.length <= 40 || new TextDecoder().decode(blob.subarray(0, 4)) !== "JNS1") {
    throw new Error("The secrets package is invalid.");
  }
  const header = new DataView(blob.buffer, blob.byteOffset, blob.byteLength);
  const length = header.getUint32(8, true);
  if (header.getUint32(4, true) !== 1 || length + 40 !== blob.length) {
    throw new Error("The secrets package is invalid.");
  }
  const macBytes = bytes(mac);
  const material = await crypto.subtle.importKey("raw", signature, "HKDF", false, ["deriveKey"]);
  const key = await crypto.subtle.deriveKey({
    name: "HKDF", hash: "SHA-256", salt: macBytes, info: encoder.encode("janos-secrets-v1"),
  }, material, { name: "AES-GCM", length: 256 }, false, ["decrypt"]);
  const plain = new Uint8Array(await crypto.subtle.decrypt({
    name: "AES-GCM", iv: blob.subarray(12, 24), additionalData: macBytes, tagLength: 128,
  }, key, blob.subarray(24)));
  if (new TextDecoder().decode(plain.subarray(0, 4)) !== "KATK" || plain.length < 6) {
    throw new Error("The secrets package does not match this device.");
  }
  return plain;
}

export async function verifyLicense(mac, blk1, signature) {
  const macBytes = bytes(mac);
  if (macBytes.length !== 6 || blk1.length !== 24 || signature.length !== 64) return false;
  if (!signature.subarray(0, 32).some(Boolean) || !signature.subarray(32).some(Boolean)) return false;
  const message = new Uint8Array(30);
  message.set(macBytes, 0);
  message.set(blk1, 6);
  const pub = new Uint8Array(65);
  pub[0] = 0x04;
  pub.set(bytes(janosPubKey), 1);
  const key = await crypto.subtle.importKey("raw", pub, { name: "ECDSA", namedCurve: "P-256" }, false, ["verify"]);
  return crypto.subtle.verify({ name: "ECDSA", hash: "SHA-256" }, key, signature, message);
}

export function decodeBoardName(raw) {
  if (!raw.some(Boolean)) return "";
  let end = raw.indexOf(0);
  if (end < 0) end = raw.length;
  const slice = raw.subarray(0, end);
  if (slice.some((value) => value < 0x20 || value > 0x7e)) return "";
  const text = String.fromCharCode(...slice);
  if (!/^[A-Z0-9_-]{1,32}$/.test(text)) return "";
  if (raw.subarray(end).some(Boolean)) return "";
  return text;
}

export function selectBoard({ chip, flashSize, boardName = "", installedLayout = "" }) {
  let board;
  const label = boardName.toUpperCase();
  if (chip === "esp32c6" && flashSize === 0x400000) board = "xiao-c6";
  else if (chip === "esp32c5" && flashSize === 0x400000) board = "waveshare-c5";
  else if (chip === "esp32c5" && flashSize === 0x800000) {
    if (label.startsWith("XIAO-C5")) board = "xiao-c5";
    else if (label.startsWith("MONSTER-C5")) board = "monster-c5";
    else throw new Error("ambiguous-c5-8mb");
  } else if (chip === "esp32c5" && flashSize === 0x1000000 && installedLayout === "monster") {
    board = "monster-c5";
  } else {
    throw new Error(`unsupported chip/physical flash: ${chip}/${flashSize.toString(16)}`);
  }
  const expected = {
    "monster-c5": ["esp32c5", [0x800000, 0x1000000]],
    "waveshare-c5": ["esp32c5", [0x400000]],
    "xiao-c5": ["esp32c5", [0x800000]],
    "xiao-c6": ["esp32c6", [0x400000]],
  }[board];
  if (chip !== expected[0] || !expected[1].includes(flashSize)) {
    throw new Error("detected board does not match this chip");
  }
  return { "monster-c5": "monster-c5", "waveshare-c5": "mugger-waveshare-c5",
    "xiao-c5": "mugger-xiao-c5", "xiao-c6": "mugger-xiao-c6" }[board];
}

export function parseTable(data, flashSize) {
  if (data.length !== TABLE_LENGTH && data.length !== 0x1000) throw new Error("invalid partition table");
  const view = new DataView(data.buffer, data.byteOffset, data.byteLength);
  const entries = {};
  let pos = 0;
  for (; pos < data.length; pos += 32) {
    if (data[pos] === 0xeb && data[pos + 1] === 0xeb) break;
    if (data[pos] !== 0xaa || data[pos + 1] !== 0x50) throw new Error("invalid partition table");
    const name = new TextDecoder().decode(data.subarray(pos + 12, pos + 28)).replace(/\0+$/, "");
    const flags = view.getUint32(pos + 28, true);
    if (!name || Object.hasOwn(entries, name) || flags) throw new Error("invalid partition table");
    entries[name] = {
      name, kind: data[pos + 2], subtype: data[pos + 3],
      offset: view.getUint32(pos + 4, true), size: view.getUint32(pos + 8, true), flags,
    };
  }
  if (pos >= data.length) throw new Error("invalid partition table");
  let end = TABLE_OFFSET + 0x1000;
  for (const item of Object.values(entries).sort((a, b) => a.offset - b.offset)) {
    if (item.offset < end || item.size <= 0 || (flashSize && item.offset + item.size > flashSize)) {
      throw new Error("invalid partition table");
    }
    end = item.offset + item.size;
  }
  return entries;
}

export function classifyLayout(entries) {
  const secret = entries.secrets;
  const nvs = entries.nvs;
  if (!nvs || nvs.kind !== 1 || nvs.subtype !== 2 || nvs.offset !== 0x11000 || nvs.size !== 0x6000) {
    throw new Error("unsupported NVS geometry");
  }
  if (secret && secret.offset === 0x1a000 && secret.size === SECRETS_LENGTH &&
      entries.ota_0?.offset === 0x20000 && entries.ota_1?.offset === 0x410000 && !entries.factory) {
    return "monster";
  }
  if (secret && secret.offset === 0x18000 && secret.size === SECRETS_LENGTH &&
      entries.factory?.offset === 0x20000 && entries.storage &&
      !Object.keys(entries).some((name) => name.startsWith("ota_"))) {
    return "mugger";
  }
  throw new Error("unsupported JanOS partition layout");
}

export function profileFits(profile, { chip, flashSize }) {
  return profile.chip === chip && profile.flashSizes.includes(flashSize);
}

export function chooseProfile(kind, { chip, flashSize }) {
  if (kind === "monster") {
    if (chip === "esp32c5" && (flashSize === 0x800000 || flashSize === 0x1000000)) return "monster-c5";
    throw new Error("This hardware is not a MonsterRF board.");
  }
  if (kind === "mugger") {
    if (chip === "esp32c6" && flashSize === 0x400000) return "mugger-xiao-c6";
    if (chip === "esp32c5" && flashSize === 0x400000) return "mugger-waveshare-c5";
    if (chip === "esp32c5" && flashSize === 0x800000) return "mugger-xiao-c5";
    throw new Error("This hardware is not a Mugger board.");
  }
  throw new Error("Select MonsterRF or Mugger before flashing.");
}

function validImageHashes(value) {
  return value &&
    typeof value.bootloaderHash === "string" && hashPattern.test(value.bootloaderHash) &&
    typeof value.tableHash === "string" && hashPattern.test(value.tableHash) &&
    typeof value.imageHash === "string" && hashPattern.test(value.imageHash) &&
    typeof value.bootloaderMd5 === "string" && md5Pattern.test(value.bootloaderMd5) &&
    typeof value.tableMd5 === "string" && md5Pattern.test(value.tableMd5) &&
    typeof value.imageMd5 === "string" && md5Pattern.test(value.imageMd5);
}

export function validRelease(release) {
  if (!release || typeof release.version !== "string" || !versionPattern.test(release.version) ||
      typeof release.blobHash !== "string" || !hashPattern.test(release.blobHash) ||
      typeof release.blobMd5 !== "string" || !md5Pattern.test(release.blobMd5) ||
      !Number.isInteger(release.keystoreEntries) || release.keystoreEntries <= 0 ||
      typeof release.keystoreSha256 !== "string" || !hashPattern.test(release.keystoreSha256) ||
      !release.images || typeof release.images !== "object") {
    return false;
  }
  return Object.keys(profiles).every((name) => validImageHashes(release.images[name]));
}
