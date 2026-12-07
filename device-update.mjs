import { ESPLoader, Transport } from "./esptool.bundle.mjs";
import { updateApi } from "./update-config.mjs";
import { challengePattern, deriveProofKey, hex, layouts, macPattern, profiles, proofMessage, sha256, validRelease } from "./update-protocol.mjs";

const signatureBase = { esp32c5: 0x600b4800, esp32c6: 0x600b0800 };
const encoder = new TextEncoder();
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const silicon = (loader) => loader.chip.CHIP_NAME.toLowerCase().replaceAll("-", "");

async function readProofKey(loader, chip, mac) {
  const signature = new Uint8Array(64);
  try {
    const view = new DataView(signature.buffer);
    for (const [block, offset] of [[0, 0x7c], [32, 0x9c]]) {
      for (let i = 0; i < 32; i += 4) {
        view.setUint32(block + i, await loader.readReg(signatureBase[chip] + offset + i), true);
      }
      if (!signature.subarray(block, block + 32).some(Boolean)) {
        throw new Error("This device does not have a readable update license. Contact support.");
      }
    }
    return await deriveProofKey(signature, mac);
  } finally {
    signature.fill(0);
  }
}

async function request(api, path, body) {
  const response = await fetch(new URL(path, api), {
    method: "POST", headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body), cache: "no-store", credentials: "omit",
  });
  if (response.status === 403) throw new Error("No matching update license for this device. Contact support.");
  if (!response.ok) throw new Error("The update server is temporarily unavailable. Try again.");
  return response.json();
}

async function bootToDownload(port) {
  await port.open({ baudRate: 115200 });
  try {
    const writer = port.writable.getWriter();
    try {
      await writer.write(encoder.encode("download\n"));
    } finally {
      writer.releaseLock();
    }
    await sleep(700);
  } finally {
    await port.close();
  }
}

function checkImages(app, blob, profile, layout) {
  if (app.length < 112 || app.length > layout.appSize || app.length % 4 ||
      app[0] !== 0xe9 || new DataView(app.buffer).getUint16(12, true) !== profile.imageChip) {
    throw new Error("The firmware does not match this device.");
  }
  if (blob.length <= 40 || blob.length > 0x4000 ||
      new TextDecoder().decode(blob.subarray(0, 4)) !== "JNS1") {
    throw new Error("The update package is invalid.");
  }
  const header = new DataView(blob.buffer);
  if (header.getUint32(4, true) !== 1 || header.getUint32(8, true) + 40 !== blob.length) {
    throw new Error("The update package is invalid.");
  }
}

async function confirmBoot(port, profile, version) {
  await port.open({ baudRate: 115200 });
  const reader = port.readable.getReader();
  const timer = setTimeout(() => { void reader.cancel().catch(() => {}); }, 12000);
  const decoder = new TextDecoder();
  let log = "";
  let keystore = false;
  let started = false;
  try {
    while (!keystore || !started) {
      const { value, done } = await reader.read();
      if (done) break;
      log = (log + decoder.decode(value, { stream: true })).slice(-8192);
      keystore ||= log.includes("Manufacturer keystore unwrapped");
      started ||= profile.layout === "ota"
        ? log.includes(`JanOS version: ${version}`) && log.includes("BOARD READY")
        : log.includes("Mugger ready");
    }
    return { bootConfirmed: started, keystoreConfirmed: keystore };
  } finally {
    clearTimeout(timer);
    await reader.cancel().catch(() => {});
    reader.releaseLock();
    await port.close().catch(() => {});
  }
}

export async function runUpdate(port, api, report) {
  let transport;
  let verified = false;
  let startedWriting = false;
  try {
    report("Connecting to the device…", 3);
    let loader;
    try {
      await bootToDownload(port);
      transport = new Transport(port, false);
      loader = new ESPLoader({ transport, baudrate: 460800 });
      await loader.main("default_reset");
    } catch {
      throw new Error("Could not connect. Close the serial monitor, hold BOOT while tapping RESET, and try again.");
    }
    const chip = silicon(loader);
    if (!Object.hasOwn(signatureBase, chip) || !loader.IS_STUB) {
      throw new Error("This board or its download mode is not supported.");
    }

    const mac = (await loader.chip.readMac(loader)).replaceAll(":", "").toUpperCase();
    if (!macPattern.test(mac)) throw new Error("Could not read the board's MAC.");
    report("Checking your device and finding its update…", 12);
    const { challenge } = await request(api, "/challenge", { mac });
    if (typeof challenge !== "string" || !challengePattern.test(challenge)) throw new Error("Invalid server response.");
    const key = await readProofKey(loader, chip, mac);
    const proof = hex(await crypto.subtle.sign("HMAC", key, proofMessage(mac, challenge)));
    const { release, blob: encoded, mac: expectedMac } = await request(api, "/update", { mac, challenge, proof });
    if (expectedMac !== mac || !validRelease(release) || typeof encoded !== "string" || encoded.length > 21848) {
      throw new Error("The server returned an invalid update.");
    }
    const profile = profiles[release.profile];
    if (profile.chip !== chip) throw new Error("This update is for a different board.");
    const layout = layouts[profile.layout];

    // esptool-js 0.7.1 leaves the read operation's final 16-byte MD5 packet pending.
    // Consume it before issuing another serial command; authenticate the table with SHA-256.
    const table = await loader.readFlash(0x10000, 0xc00);
    const tableDigest = await transport.read(3000);
    if (table.length !== 0xc00 || tableDigest.length !== 16 || await sha256(table) !== release.tableHash) {
      throw new Error("This device has a different flash layout. Contact support.");
    }

    const response = await fetch(new URL(`releases/${release.profile}/${release.version}/app.bin`, document.baseURI),
      { redirect: "error" });
    if (!response.ok) throw new Error("The firmware is temporarily unavailable. Try again.");
    const app = new Uint8Array(await response.arrayBuffer());
    const blob = Uint8Array.from(atob(encoded), (char) => char.charCodeAt(0));
    checkImages(app, blob, profile, layout);
    if (await sha256(app) !== release.imageHash || await sha256(blob) !== release.blobHash) {
      throw new Error("An update file failed its integrity check.");
    }

    const padded = new Uint8Array((blob.length + 3) & ~3).fill(0xff);
    padded.set(blob);
    const fileArray = [...layout.apps.map((address) => ({ data: app, address })),
      { data: padded, address: layout.secrets }];
    const digests = [...layout.apps.map(() => release.imageMd5), release.blobMd5];
    startedWriting = true;
    report("Updating. Keep the USB cable connected.", 20);
    await loader.writeFlash({
      fileArray, flashSize: layout.flashSize, flashMode: "keep", flashFreq: "keep",
      eraseAll: false, compress: true,
      reportProgress(index, written, total) {
        report("Updating. Keep the USB cable connected.", 20 + 65 * (index + written / total) / fileArray.length);
      },
    });
    report("Verifying the update…", 87);
    for (const [index, file] of fileArray.entries()) {
      if ((await loader.flashMd5sum(file.address, file.data.length)).toLowerCase() !== digests[index]) {
        throw new Error("Flash verification failed.");
      }
    }
    verified = true;
    report("Restarting the device…", 95);
    const version = new TextDecoder().decode(app.subarray(48, 80)).split("\0")[0];
    await loader.after("hard_reset");
    await transport.disconnect();
    transport = null;
    return await confirmBoot(port, profile, version);
  } catch (error) {
    if (verified) return { bootConfirmed: false, keystoreConfirmed: false };
    const next = startedWriting ? " Reconnect in BOOT mode and retry from this page." : "";
    throw new Error(error.message + next);
  } finally {
    await transport?.disconnect().catch(() => {});
  }
}

if (typeof document !== "undefined") {
  const button = document.querySelector("#update");
  const status = document.querySelector("#status");
  const progress = document.querySelector("#progress");
  button.disabled = !updateApi || !navigator.serial;
  status.textContent = !navigator.serial ? "Open this page in desktop Chrome or Edge over HTTPS."
    : !updateApi ? "Online device updates are not available yet."
    : "Connect your board by USB, close any serial monitor, then click Connect and update.";
  button.addEventListener("click", async () => {
    button.disabled = true;
    try {
      const port = await navigator.serial.requestPort();
      progress.hidden = false;
      const result = await runUpdate(port, updateApi, (message, percent) => {
        status.textContent = message;
        progress.value = percent;
      });
      progress.value = 100;
      status.textContent = !result.bootConfirmed
        ? "Flash verified. Restart the device manually to confirm startup."
        : result.keystoreConfirmed ? "Update complete. The device has restarted."
        : "Update verified and the device restarted.";
    } catch (error) {
      progress.hidden = true;
      status.textContent = error.name === "NotFoundError" ? "No port selected. Click to try again." : error.message;
    } finally {
      button.disabled = false;
    }
  });
}
