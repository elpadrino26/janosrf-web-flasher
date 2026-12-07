import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { test } from "node:test";
import vm from "node:vm";

const mac = "AABBCCDDEEFF";
const signature = Uint8Array.from({ length: 64 }, (_, i) => i + 1);
const updateApi = "https://update.test/";
const sha = (value) => createHash("sha256").update(value).digest("hex");
const md5 = (value) => createHash("md5").update(value).digest("hex");

async function fixture({ profileName, chip, wrongTable = false, wrongImage = false, interrupted = false }) {
  const table = new Uint8Array(0xc00).fill(17);
  const blob = new Uint8Array(44);
  blob.set(new TextEncoder().encode("JNS1"));
  blob[4] = 1;
  blob[8] = 4;
  const app = new Uint8Array(128);
  app[0] = 0xe9;
  app[12] = chip === "ESP32-C5" ? 23 : 13;
  app.set(new TextEncoder().encode("1.7.7"), 48);
  const release = {
    profile: profileName, version: "test-1",
    imageHash: wrongImage ? "0".repeat(64) : sha(app), imageMd5: md5(app),
    blobHash: sha(blob), blobMd5: md5(blob),
    tableHash: wrongTable ? "0".repeat(64) : sha(table),
  };
  let writes = [];
  const base = chip === "ESP32-C5" ? 0x600b4800 : 0x600b0800;
  const challenge = "9999999999." + "0".repeat(48) + "." + "0".repeat(64);
  const context = vm.createContext({
    URL, Uint8Array, DataView, TextEncoder, TextDecoder, Response, atob, crypto,
    setTimeout: (fn, delay) => setTimeout(fn, delay === 700 ? 0 : delay), clearTimeout,
    fetch: async (url, options) => {
      if (url.pathname === "/challenge") {
        assert.deepEqual(JSON.parse(options.body), { mac });
        return Response.json({ challenge });
      }
      if (url.pathname === "/update") {
        const body = JSON.parse(options.body);
        assert.equal(body.mac, mac);
        assert.equal(body.challenge, challenge);
        assert.match(body.proof, /^[a-f0-9]{64}$/);
        assert.deepEqual(Object.keys(body).sort(), ["challenge", "mac", "proof"]);
        return Response.json({ release, mac, blob: Buffer.from(blob).toString("base64") });
      }
      assert.equal(url.href, `https://flasher.test/releases/${profileName}/test-1/app.bin`);
      return new Response(app);
    },
  });
  class Transport {
    async read() { return new Uint8Array(16); }
    async disconnect() {}
  }
  class ESPLoader {
    constructor() {
      this.IS_STUB = true;
      this.chip = { CHIP_NAME: chip, readMac: async () => "aa:bb:cc:dd:ee:ff" };
    }
    async main() {}
    async readReg(address) {
      assert.ok(address >= base + 0x7c && address < base + 0xbc);
      return new DataView(signature.buffer).getUint32(address - base - 0x7c, true);
    }
    async readFlash(address, size) {
      assert.equal(address, 0x10000);
      assert.equal(size, 0xc00);
      return table;
    }
    async writeFlash({ fileArray, eraseAll }) {
      assert.equal(eraseAll, false);
      writes = Array.from(fileArray);
      if (interrupted) throw new Error("Device disconnected");
    }
    async flashMd5sum(address) { return md5(writes.find((file) => file.address === address).data); }
    async after() {}
  }
  const esptool = new vm.SyntheticModule(["ESPLoader", "Transport"], function init() {
    this.setExport("ESPLoader", ESPLoader);
    this.setExport("Transport", Transport);
  }, { context });
  const source = (file) => new vm.SourceTextModule(
    readFileSync(new URL(file, import.meta.url), "utf8"), { context },
  );
  const mod = source("device-update.mjs");
  await mod.link((file) => file === "./esptool.bundle.mjs" ? esptool : source(file));
  await mod.evaluate();
  context.document = { baseURI: "https://flasher.test/" };

  const log = new TextEncoder().encode("Manufacturer keystore unwrapped\nJanOS version: 1.7.7\nBOARD READY\nMugger ready\n");
  const port = {
    async open() {}, async close() {},
    writable: { getWriter: () => ({ write: async () => {}, releaseLock() {} }) },
    readable: { getReader: () => ({
      read: async () => ({ value: log }), cancel: async () => {}, releaseLock() {},
    }) },
  };
  return { run: () => mod.namespace.runUpdate(port, updateApi, () => {}),
    addresses: () => writes.map(({ address }) => address) };
}

test("JanOS verifies app and secrets across the OTA layout", async () => {
  const f = await fixture({ profileName: "janos-classic-c5", chip: "ESP32-C5" });
  assert.equal((await f.run()).bootConfirmed, true);
  assert.deepEqual(f.addresses(), [0x20000, 0x410000, 0x1a000]);
});

test("Mugger C6 only updates the factory slot and its own secrets address", async () => {
  const f = await fixture({ profileName: "mugger-xiao-c6", chip: "ESP32-C6" });
  assert.equal((await f.run()).keystoreConfirmed, true);
  assert.deepEqual(f.addresses(), [0x20000, 0x18000]);
});

test("wrong flash table, firmware hash, or chip aborts without writing", async () => {
  for (const input of [
    { profileName: "janos-classic-c5", wrongTable: true, expected: /different flash layout/ },
    { profileName: "janos-classic-c5", wrongImage: true, expected: /integrity check/ },
    { profileName: "mugger-xiao-c6", expected: /different board/ },
  ]) {
    const f = await fixture({ ...input, chip: "ESP32-C5" });
    await assert.rejects(f.run(), input.expected);
    assert.deepEqual(f.addresses(), []);
  }
});

test("a failed write leads to retry instructions", async () => {
  const f = await fixture({ profileName: "mugger-xiao-c5", chip: "ESP32-C5", interrupted: true });
  await assert.rejects(f.run(), /Reconnect in BOOT mode and retry/);
});
