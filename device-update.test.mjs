import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { test } from "node:test";
import vm from "node:vm";
import { bytes, hex, profiles } from "./update-protocol.mjs";

const mac = "AABBCCDDEEFF";
const signature = Uint8Array.from({ length: 64 }, (_, i) => i + 1);
const updateApi = "https://update.test/";
const sha = (value) => createHash("sha256").update(value).digest("hex");
const md5 = (value) => createHash("md5").update(value).digest("hex");
const encoder = new TextEncoder();
const decoder = new TextDecoder();

function partitionTable(layout) {
  const rows = layout === "monster"
    ? [["nvs", 1, 2, 0x11000, 0x6000], ["otadata", 1, 0, 0x17000, 0x2000],
      ["phy_init", 1, 1, 0x19000, 0x1000], ["secrets", 1, 0x40, 0x1a000, 0x4000],
      ["ota_0", 0, 0x10, 0x20000, 0x3f0000], ["ota_1", 0, 0x11, 0x410000, 0x3f0000]]
    : [["nvs", 1, 2, 0x11000, 0x6000], ["phy_init", 1, 1, 0x17000, 0x1000],
      ["secrets", 1, 0x40, 0x18000, 0x4000], ["factory", 0, 0, 0x20000, 0x200000],
      ["storage", 1, 0x81, 0x220000, 0x1e0000]];
  const parts = rows.map(([name, kind, subtype, offset, size]) => {
    const row = new Uint8Array(32);
    row[0] = 0xaa; row[1] = 0x50; row[2] = kind; row[3] = subtype;
    const view = new DataView(row.buffer);
    view.setUint32(4, offset, true);
    view.setUint32(8, size, true);
    encoder.encode(name).forEach((value, i) => { row[12 + i] = value; });
    return row;
  });
  const body = Buffer.concat(parts);
  const marker = Buffer.concat([Buffer.from([0xeb, 0xeb]), Buffer.alloc(14, 0xff),
    createHash("md5").update(body).digest()]);
  return Uint8Array.from(Buffer.concat([body, marker], 0xc00).fill(0xff, body.length + 32));
}

async function encryptBlob(plain, sig, identity) {
  const macBytes = bytes(identity);
  const material = await crypto.subtle.importKey("raw", sig, "HKDF", false, ["deriveKey"]);
  const key = await crypto.subtle.deriveKey({
    name: "HKDF", hash: "SHA-256", salt: macBytes, info: encoder.encode("janos-secrets-v1"),
  }, material, { name: "AES-GCM", length: 256 }, false, ["encrypt"]);
  const iv = new Uint8Array(12).fill(9);
  const ct = new Uint8Array(await crypto.subtle.encrypt(
    { name: "AES-GCM", iv, additionalData: macBytes }, key, plain));
  const blob = new Uint8Array(24 + ct.length);
  blob.set(encoder.encode("JNS1"));
  const view = new DataView(blob.buffer);
  view.setUint32(4, 1, true);
  view.setUint32(8, ct.length - 16, true);
  blob.set(iv, 12);
  blob.set(ct, 24);
  return blob;
}

function boardNameBytes(name) {
  const raw = new Uint8Array(32);
  encoder.encode(name).forEach((value, i) => { raw[i] = value; });
  return raw;
}

async function fixture({
  profileName, chip, flashSize = "8MB", layout = "monster", board = "MONSTER-C5-1",
  wrongImage = false, interrupted = false, layoutMismatch = false, skipConsole = false,
  unauthorized = false, hangRead = false, radio = "capa", splitStatus = false,
  bootProbes = 0, reconnectFailures = 0, radioFailure = false,
  resetDisconnect = false, watchdogFailAt = null, watchdogDisconnect = false,
  watchdogDisconnectAtTrigger = false,
  rtsBoots = false, statusModes = ["Idle"], consoleTimeout = null,
  sdReply = "SD_OK", splitSd = false,
}) {
  const table = partitionTable(layoutMismatch ? "mugger" : layout);
  const releaseTable = partitionTable(layout);
  const plain = new Uint8Array(8);
  plain.set(encoder.encode("KATK"));
  new DataView(plain.buffer).setUint16(4, 164, true);
  const blob = await encryptBlob(plain, signature, mac);
  const bootloader = new Uint8Array(256).fill(0xe9);
  bootloader[12] = chip === "ESP32-C5" ? 23 : 13;
  const app = new Uint8Array(128).fill(0);
  app[0] = 0xe9;
  app[12] = chip === "ESP32-C5" ? 23 : 13;
  app.set(encoder.encode(layout === "monster" ? "projectZero" : "mugger"), 80);
  const padded = new Uint8Array((blob.length + 3) & ~3).fill(0xff);
  padded.set(blob);
  const version = "keystore-164-20261201-r2";
  const firmwareKind = profileName.startsWith("mugger") ? "mugger" : "monster";
  const selected = {
    bootloaderHash: sha(bootloader), bootloaderMd5: md5(bootloader),
    tableHash: sha(releaseTable), tableMd5: md5(releaseTable),
    imageHash: wrongImage ? "0".repeat(64) : sha(app), imageMd5: md5(app),
  };
  const dummy = {
    bootloaderHash: "a".repeat(64), bootloaderMd5: "b".repeat(32),
    tableHash: "c".repeat(64), tableMd5: "d".repeat(32),
    imageHash: "e".repeat(64), imageMd5: "f".repeat(32),
  };
  const release = {
    version,
    blobHash: sha(blob), blobMd5: md5(padded),
    keystoreEntries: 164, keystoreSha256: sha(plain),
    images: Object.fromEntries(Object.keys(profiles).map((name) => [
      name, name === profileName ? selected : dummy,
    ])),
  };
  const nvs = new Uint8Array(0x6000).fill(3);
  const oldSecrets = new Uint8Array(0x4000).fill(4);
  let writes = [];
  let flashReads = [];
  let resets = [];
  let watchdogWrites = [];
  let transportSignals = [];
  let consoleSignals = [];
  let logLines = [];
  let running = true;
  let consoleOpens = 0;
  let statusQueries = 0;
  const base = chip === "ESP32-C5" ? 0x600b4800 : 0x600b0800;
  const sigId = (await crypto.subtle.digest("SHA-256", signature));
  const signatureId = hex(sigId).slice(0, 16);
  const challenge = "9999999999." + "0".repeat(48) + "." + "0".repeat(64);
  const nameBytes = boardNameBytes(board);
  const verify = crypto.subtle.verify.bind(crypto.subtle);
  const subtle = new Proxy(crypto.subtle, {
    get(target, prop) {
      if (prop === "verify") {
        return async (alg, key, sig, data) => {
          if (alg && alg.name === "ECDSA") return true;
          return verify(alg, key, sig, data);
        };
      }
      const value = target[prop];
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
  const context = vm.createContext({
    URL, Uint8Array, DataView, TextEncoder, TextDecoder, Response, AbortSignal, atob, indexedDB: undefined,
    crypto: { ...crypto, subtle, getRandomValues: crypto.getRandomValues.bind(crypto) },
    setTimeout: (fn, delay) => setTimeout(fn, delay > 50 ? 0 : delay), clearTimeout,
    document: { baseURI: "https://flasher.test/" },
    fetch: async (url, options) => {
      if (url.pathname === "/challenge") {
        assert.deepEqual(JSON.parse(options.body), { mac, signatureId });
        return Response.json({ challenge });
      }
      if (url.pathname === "/update") {
        const body = JSON.parse(options.body);
        assert.equal(body.mac, mac);
        assert.equal(body.signatureId, signatureId);
        assert.match(body.proof, /^[a-f0-9]{64}$/);
        if (unauthorized) return new Response(null, { status: 403 });
        return Response.json({ release, mac, signatureId, blob: Buffer.from(blob).toString("base64") });
      }
      const prefix = `https://flasher.test/releases/${version}/${profileName}/`;
      const files = {
        [`${prefix}bootloader.bin`]: bootloader,
        [`${prefix}partition-table.bin`]: releaseTable,
        [`${prefix}app.bin`]: app,
      };
      assert.ok(files[url.href], url.href);
      return new Response(files[url.href]);
    },
  });
  class Transport {
    async read() { return new Uint8Array(16); }
    async setRTS(value) {
      transportSignals.push(["RTS", value]);
      if (!value && rtsBoots && writes.length) running = true;
    }
    async setDTR(value) { transportSignals.push(["DTR", value]); }
    async disconnect() {}
  }
  class UsbJtagSerialReset {
    constructor(transport) { this.transport = transport; }
    async reset() {
      resets.push("usb_jtag");
      running = true;
      if (resetDisconnect) throw new Error("USB disconnected during reset");
    }
  }
  const usbJtag = (chip === "ESP32-C5" || chip === "ESP32-C6") && firmwareKind === "mugger";
  class ESPLoader {
    constructor({ baudrate }) {
      assert.equal(baudrate, 460800);
      this.IS_STUB = true;
      this.chip = {
        CHIP_NAME: chip,
        readMac: async () => "aa:bb:cc:dd:ee:ff",
        usesUsbJtagSerial: async () => usbJtag,
      };
    }
    async main() {}
    async detectFlashSize() { return flashSize; }
    async readReg(address) {
      const blk1 = 0x44, r = 0x7c, s = 0x9c, key1 = 0xbc;
      const rel = address - base;
      const pick = (start, data) => new DataView(data.buffer, data.byteOffset, data.byteLength)
        .getUint32(rel - start, true);
      if (rel >= blk1 && rel < blk1 + 24) return pick(blk1, new Uint8Array(24).fill(7));
      if (rel >= r && rel < r + 32) return pick(r, signature.subarray(0, 32));
      if (rel >= s && rel < s + 32) return pick(s - 32, signature);
      if (rel >= key1 && rel < key1 + 32) return pick(key1, nameBytes);
      throw new Error(`unexpected readReg ${rel.toString(16)}`);
    }
    async readFlash(address, size) {
      flashReads.push(address);
      if (hangRead) return new Promise(() => {});
      if (address === 0x10000) return table;
      if (address === 0x11000) return nvs;
      if (address === 0x1a000 || address === 0x18000) return oldSecrets;
      throw new Error(`unexpected readFlash ${address.toString(16)}`);
    }
    async writeFlash({ fileArray, eraseAll, compress }) {
      assert.equal(eraseAll, false);
      writes.push({ compress, addresses: fileArray.map((file) => file.address) });
      running = false;
      if (interrupted) throw new Error("Device disconnected");
    }
    async writeReg(address, value) {
      watchdogWrites.push([address, value]);
      if (address === watchdogFailAt) throw new Error("WDT register write failed");
      if (address === 0x600b1c00 && value === 0xd0000102) {
        resets.push("watchdog");
        running = true;
        if (watchdogDisconnectAtTrigger) {
          throw new Error("USB disconnected on watchdog trigger");
        }
      }
      if (watchdogDisconnect && address === 0x600b1c18 && value === 0 && writes.length) {
        throw new Error("USB disconnected during watchdog reset");
      }
    }
    async flashMd5sum(address, length) {
      const image = address === 0x1a000 || address === 0x18000 ? padded
        : address === 0x10000 ? releaseTable
        : address === 0x2000 || address === 0 ? bootloader
        : app;
      assert.equal(length, image.length);
      return md5(image);
    }
    async after(mode) { resets.push(mode); }
  }
  const esptool = new vm.SyntheticModule(
    ["ESPLoader", "Transport", "UsbJtagSerialReset"], function init() {
      this.setExport("ESPLoader", ESPLoader);
      this.setExport("Transport", Transport);
      this.setExport("UsbJtagSerialReset", UsbJtagSerialReset);
    }, { context });
  const source = (file) => new vm.SourceTextModule(
    readFileSync(new URL(file, import.meta.url), "utf8"), { context },
  );
  const mod = source("device-update.mjs");
  await mod.link((file) => file === "./esptool.bundle.mjs" ? esptool : source(file));
  await mod.evaluate();

  // Command-driven console: each written command queues the matching reply,
  // mirroring a streaming serial port (the firmware answers on demand).
  const consoleWrites = [];
  let queue = [];
  let waiters = [];
  const emit = (text) => {
    const bytes = encoder.encode(text);
    if (waiters.length) waiters.shift()({ value: bytes, done: false });
    else queue.push(bytes);
  };
  const respond = (cmd) => {
    // Flashing leaves the mock in the ROM/stub until a reset actually runs.
    if (writes.length && !running) return;
    if (writes.length && bootProbes > 0) { bootProbes--; return; }
    if (cmd === "get_radio") emit(`[RADIO] module=${radio} cs=1\n[RADIO] END\n`);
    else if (cmd === "download") emit("Rebooting into download mode\n");
    else if (cmd === "") emit(firmwareKind === "mugger" ? "mugger>" : "> ");
    else if (cmd.startsWith("set_radio")) {
      emit(radioFailure ? "[RADIO] failed (ESP_FAIL)\n[RADIO] END\n"
        : `[RADIO] module=${radio} cs=1\n[RADIO] END\n`);
    } else if (cmd === "subghz_status" && !skipConsole) {
      const mode = statusModes[Math.min(statusQueries++, statusModes.length - 1)];
      const reply = `[SUBGHZ_STATUS] mode=${mode} freq=433.92 keys=0 rssi=-128\n`;
      if (splitStatus) {
        emit("[SUBGHZ_STATUS]");
        setTimeout(() => emit(reply.slice("[SUBGHZ_STATUS]".length)), 80);
      } else emit(reply);
    } else if (cmd === "sd_status" && sdReply) {
      const reply = `I (123) SD: ${sdReply}\n`;
      if (splitSd) {
        emit("I (123) SD: SD_");
        setTimeout(() => emit(reply.slice("I (123) SD: SD_".length)), 80);
      } else emit(reply);
    }
  };
  const port = {
    async open() {
      if (writes.length) consoleOpens++;
      if (writes.length && reconnectFailures > 0) {
        reconnectFailures--;
        throw new Error("USB device not enumerated yet");
      }
    },
    async close() {},
    async setSignals(signals) { consoleSignals.push(signals); },
    writable: { getWriter: () => ({
      write: async (data) => {
        consoleWrites.push(decoder.decode(data));
        respond(decoder.decode(data).trim());
      },
      releaseLock() {},
    }) },
    readable: { getReader: () => ({
      read: () => new Promise((resolve) => {
        if (queue.length) resolve({ value: queue.shift(), done: false });
        else waiters.push(resolve);
      }),
      cancel: async () => { waiters.forEach((w) => w({ done: true })); waiters = []; },
      releaseLock() {},
    }) },
  };
  return {
    firmwareKind,
    run: () => mod.namespace.runUpdate(port, updateApi, () => {}, {
      firmwareKind, consoleTimeout: consoleTimeout ?? (skipConsole ? 20 : radioFailure ? 250 : 4000),
      radio: firmwareKind === "monster" ? radio : undefined,
      log: (line) => logLines.push(line),
    }),
    writes: () => writes,
    flashReads: () => flashReads,
    resets: () => resets,
    watchdogWrites: () => watchdogWrites,
    consoleWrites: () => consoleWrites,
    consoleOpens: () => consoleOpens,
    statusQueries: () => statusQueries,
    transportSignals: () => transportSignals,
    consoleSignals: () => consoleSignals,
    logs: () => logLines,
  };
}

test("Monster watchdog boots firmware even when RTS has no effect", async () => {
  const f = await fixture({ profileName: "monster-c5", chip: "ESP32-C5" });
  const result = await f.run();
  assert.equal(result.verified, true);
  assert.equal(result.consoleConfirmed, true);
  assert.equal(JSON.stringify(f.writes()[0].addresses), JSON.stringify([0x2000, 0x10000, 0x17000, 0x20000, 0x410000]));
  assert.equal(f.writes()[0].compress, true);
  assert.equal(JSON.stringify(f.writes()[1].addresses), JSON.stringify([0x1a000]));
  assert.equal(f.writes()[1].compress, false);
  assert.deepEqual(f.flashReads(), [0x10000]);
  assert.deepEqual(f.resets(), ["watchdog"]);
  assert.deepEqual(f.watchdogWrites(), [
    [0x600b1c18, 0x50d83aa1], [0x600b1c04, 2000],
    [0x600b1c00, 0xd0000102], [0x600b1c18, 0],
  ]);
  assert.deepEqual(f.transportSignals(), [["DTR", false]]);
  assert.ok(f.consoleSignals().every((signals) =>
    signals.dataTerminalReady === false && signals.requestToSend === false));
  const commands = f.consoleWrites().map((line) => line.trim());
  assert.equal(commands.includes("reboot"), false);
  assert.ok(commands.indexOf("get_radio") < commands.indexOf("set_radio capa"));
  assert.ok(commands.indexOf("set_radio capa") < commands.indexOf("subghz_status"));
  assert.ok(commands.indexOf("subghz_status") < commands.indexOf("sd_status"));
});

test("Monster accepts SD_OK split across serial reads", async () => {
  const f = await fixture({ profileName: "monster-c5", chip: "ESP32-C5", splitSd: true });
  const result = await f.run();
  assert.equal(result.consoleConfirmed, true);
  assert.ok(f.logs().some((line) => line.includes("SD_OK")));
});

test("Monster reports SD_NONE without declaring the running check successful", async () => {
  const f = await fixture({ profileName: "monster-c5", chip: "ESP32-C5", sdReply: "SD_NONE" });
  const result = await f.run();
  assert.equal(result.verified, true);
  assert.equal(result.consoleConfirmed, false);
  assert.ok(f.logs().some((line) => line.includes("SD card reported SD_NONE")));
});

test("Monster rejects a missing SD reply", async () => {
  const f = await fixture({
    profileName: "monster-c5", chip: "ESP32-C5", sdReply: null, consoleTimeout: 250,
  });
  const result = await f.run();
  assert.equal(result.verified, true);
  assert.equal(result.consoleConfirmed, false);
  assert.ok(f.logs().some((line) => line.includes('No "SD_" reply')));
});

test("Monster falls back to EN if watchdog setup fails before arming", async () => {
  const f = await fixture({
    profileName: "monster-c5", chip: "ESP32-C5", watchdogFailAt: 0x600b1c04,
    rtsBoots: true,
  });
  const result = await f.run();
  assert.equal(result.consoleConfirmed, true);
  assert.deepEqual(f.resets(), []);
  assert.deepEqual(f.transportSignals(),
    [["DTR", false], ["DTR", false], ["RTS", true], ["RTS", false]]);
  assert.ok(f.logs().some((line) => line.includes("Watchdog setup failed")));
});

test("Monster checks console when USB disconnects after watchdog is armed", async () => {
  const f = await fixture({
    profileName: "monster-c5", chip: "ESP32-C5", watchdogDisconnect: true,
    reconnectFailures: 1,
  });
  const result = await f.run();
  assert.equal(result.consoleConfirmed, true);
  assert.deepEqual(f.resets(), ["watchdog"]);
  assert.deepEqual(f.transportSignals(), [["DTR", false]]);
  assert.ok(f.logs().some((line) => line.includes("Watchdog armed; waiting for the console")));
});

test("Monster does not pulse EN if the watchdog trigger disconnects USB", async () => {
  const f = await fixture({
    profileName: "monster-c5", chip: "ESP32-C5", watchdogDisconnectAtTrigger: true,
  });
  const result = await f.run();
  assert.equal(result.consoleConfirmed, true);
  assert.deepEqual(f.resets(), ["watchdog"]);
  assert.deepEqual(f.transportSignals(), [["DTR", false]]);
  assert.ok(f.logs().some((line) => line.includes("Watchdog trigger attempted")));
});

test("Monster with the Classical CC1101 option sends set_radio discrete", async () => {
  const f = await fixture({ profileName: "monster-c5", chip: "ESP32-C5", radio: "discrete" });
  const result = await f.run();
  assert.equal(result.verified, true);
  assert.equal(result.consoleConfirmed, true);
  assert.equal(f.consoleWrites().some((line) => line.includes("set_radio discrete")), true);
  assert.equal(f.consoleWrites().some((line) => line.includes("subghz_status")), true);
});

test("Monster waits through a lost boot probe and a USB reconnect", async () => {
  const f = await fixture({
    profileName: "monster-c5", chip: "ESP32-C5", bootProbes: 1,
    reconnectFailures: 1,
  });
  const result = await f.run();
  assert.equal(result.consoleConfirmed, true);
  assert.ok(f.consoleWrites().filter((line) => line.trim() === "get_radio").length >= 3);
  assert.ok(f.logs().some((line) => line.includes("USB device not enumerated yet")));
});

test("Monster rejects set_radio failure even if firmware prints RADIO END", async () => {
  const f = await fixture({ profileName: "monster-c5", chip: "ESP32-C5", radioFailure: true });
  const result = await f.run();
  assert.equal(result.verified, true);
  assert.equal(result.consoleConfirmed, false);
  assert.ok(f.logs().some((line) => line.includes("set_radio failed")));
});

test("Mugger C6 writes C6 bootloader, factory app and secrets at 0x18000", async () => {
  const f = await fixture({
    profileName: "mugger-xiao-c6", chip: "ESP32-C6", flashSize: "4MB",
    layout: "mugger", board: "",
  });
  const result = await f.run();
  assert.equal(result.verified, true);
  assert.equal(result.consoleConfirmed, true);
  assert.equal(JSON.stringify(f.writes()[0].addresses), JSON.stringify([0, 0x10000, 0x20000]));
  assert.equal(JSON.stringify(f.writes()[1].addresses), JSON.stringify([0x18000]));
  const commands = f.consoleWrites().map((line) => line.trim());
  assert.equal(commands.includes("get_radio"), false);
  assert.equal(commands.includes("set_radio"), false);
  assert.equal(commands.includes("download"), false);
  assert.equal(commands.includes("reboot"), false);
  assert.ok(commands.includes("subghz_status"));
  assert.equal(commands.includes("sd_status"), false);
});

test("Mugger waits for a delayed prompt and a split status line", async () => {
  const f = await fixture({
    profileName: "mugger-xiao-c5", chip: "ESP32-C5", flashSize: "8MB",
    layout: "mugger", bootProbes: 1, splitStatus: true,
  });
  const result = await f.run();
  assert.equal(result.consoleConfirmed, true);
  assert.ok(f.consoleWrites().filter((line) => line.trim() === "").length >= 2);
  assert.ok(f.logs().some((line) => line.includes("[SUBGHZ_STATUS] mode=Idle")));
});

test("Mugger waits for startup transmit to finish without reopening USB", async () => {
  const f = await fixture({
    profileName: "mugger-waveshare-c5", chip: "ESP32-C5", flashSize: "4MB",
    layout: "mugger", statusModes: ["Transmit", "Transmit", "Idle"],
  });
  const result = await f.run();
  assert.equal(result.consoleConfirmed, true);
  assert.equal(f.consoleOpens(), 1);
  assert.equal(f.statusQueries(), 3);
  assert.ok(f.logs().some((line) => line.includes("mode=Transmit")));
});

test("Mugger with persistent transmit stops checking without reopening USB", async () => {
  const f = await fixture({
    profileName: "mugger-waveshare-c5", chip: "ESP32-C5", flashSize: "4MB",
    layout: "mugger", statusModes: ["Transmit"], consoleTimeout: 150,
  });
  const result = await f.run();
  assert.equal(result.verified, true);
  assert.equal(result.consoleConfirmed, false);
  assert.equal(f.consoleOpens(), 1);
  assert.ok(f.statusQueries() > 1);
  assert.ok(f.logs().some((line) => line.includes("remained Transmit")));
});

test("Mugger checks firmware after USB disconnects during reset", async () => {
  const f = await fixture({
    profileName: "mugger-waveshare-c5", chip: "ESP32-C5", flashSize: "4MB",
    layout: "mugger", resetDisconnect: true, reconnectFailures: 1,
  });
  const result = await f.run();
  assert.equal(result.consoleConfirmed, true);
  assert.deepEqual(f.resets(), ["usb_jtag"]);
  assert.ok(f.logs().some((line) => line.includes("USB disconnected during reset")));
});

test("unauthorized update is reported as a board check, not a license denial", async () => {
  const f = await fixture({ profileName: "monster-c5", chip: "ESP32-C5", unauthorized: true });
  await assert.rejects(f.run(), /Not a Lab5 board\?/);
  assert.deepEqual(f.writes(), []);
});

test("wrong firmware hash or mismatched partition layout aborts without writing", async () => {
  const hash = await fixture({ profileName: "monster-c5", chip: "ESP32-C5", wrongImage: true });
  await assert.rejects(hash.run(), /SHA-256/);
  assert.deepEqual(hash.writes(), []);
  const layout = await fixture({
    profileName: "monster-c5", chip: "ESP32-C5", layoutMismatch: true,
  });
  await assert.rejects(layout.run(), /service operation/);
  assert.deepEqual(layout.writes(), []);
});

test("verified write without console leaves the running check unconfirmed", async () => {
  const f = await fixture({
    profileName: "mugger-xiao-c5", chip: "ESP32-C5", flashSize: "8MB",
    layout: "mugger", board: "XIAO-C5-1", skipConsole: true,
  });
  const result = await f.run();
  assert.equal(result.verified, true);
  assert.equal(result.consoleConfirmed, false);
});

test("a failed write leads to retry instructions", async () => {
  const f = await fixture({
    profileName: "mugger-waveshare-c5", chip: "ESP32-C5", flashSize: "4MB",
    layout: "mugger", board: "", interrupted: true,
  });
  await assert.rejects(f.run(), /BOOT/);
});

test("Mugger on 8 MB C5 uses the Xiao map even without a board name", async () => {
  const f = await fixture({
    profileName: "mugger-xiao-c5", chip: "ESP32-C5", flashSize: "8MB",
    layout: "mugger", board: "NARGOTHROND",
  });
  const result = await f.run();
  assert.equal(result.verified, true);
  assert.equal(result.mugger, true);
  assert.equal(JSON.stringify(f.writes()[0].addresses), JSON.stringify([0x2000, 0x10000, 0x20000]));
  assert.equal(JSON.stringify(f.writes()[1].addresses), JSON.stringify([0x18000]));
});

test("Monster still probes the console before ROM", async () => {
  const f = await fixture({ profileName: "monster-c5", chip: "ESP32-C5" });
  await f.run();
  assert.equal(f.consoleWrites().some((line) => line.includes("get_radio")), true);
  assert.equal(f.consoleWrites().some((line) => line.includes("download")), true);
});

test("Mugger never issues FLASH_READ, so a hanging table read cannot poison the write", async () => {
  const f = await fixture({ profileName: "mugger-waveshare-c5", chip: "ESP32-C5", flashSize: "4MB",
    layout: "mugger", hangRead: true });
  const result = await f.run();
  assert.equal(result.verified, true);
  assert.deepEqual(f.flashReads(), []);
  assert.deepEqual(f.resets(), ["usb_jtag"]);
  assert.equal(JSON.stringify(f.writes()[0].addresses), JSON.stringify([0x2000, 0x10000, 0x20000]));
  assert.equal(JSON.stringify(f.writes()[1].addresses), JSON.stringify([0x18000]));
});

test("MonsterRF on 4 MB hardware is rejected", async () => {
  const f = await fixture({
    profileName: "monster-c5", chip: "ESP32-C5", flashSize: "4MB", layout: "mugger",
  });
  await assert.rejects(f.run(), /not a MonsterRF board/);
  assert.deepEqual(f.writes(), []);
});
