import { ESPLoader, Transport, UsbJtagSerialReset } from "./esptool.bundle.mjs";
import { updateApi } from "./update-config.mjs";
import {
  FLASH_SIZE, OTADATA_LENGTH, TABLE_LENGTH,
  TABLE_OFFSET, bytes, challengePattern, chooseProfile, classifyLayout, decodeBoardName,
  deriveProofKey, hex, macPattern, parseTable, profiles, proofMessage,
  sha256, signatureId, unwrapBlob, validRelease, verifyLicense,
} from "./update-protocol.mjs";

const signatureBase = { esp32c5: 0x600b4800, esp32c6: 0x600b0800 };
const encoder = new TextEncoder();
const decoder = new TextDecoder();
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const silicon = (loader) => loader.chip.CHIP_NAME.toLowerCase().replaceAll("-", "");

async function withTimeout(promise, ms, message) {
  let timer;
  try {
    return await Promise.race([
      promise,
      new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error(message)), ms);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

async function readWords(loader, base, offset, length) {
  const out = new Uint8Array(length);
  const view = new DataView(out.buffer);
  for (let i = 0; i < length; i += 4) {
    view.setUint32(i, await loader.readReg(base + offset + i), true);
  }
  return out;
}

async function readIdentity(loader, chip) {
  const base = signatureBase[chip];
  const blk1 = await readWords(loader, base, 0x44, 24);
  const signature = new Uint8Array(64);
  signature.set(await readWords(loader, base, 0x7c, 32), 0);
  signature.set(await readWords(loader, base, 0x9c, 32), 32);
  const board = decodeBoardName(await readWords(loader, base, 0xbc, 32));
  return { blk1, signature, boardName: board };
}

async function request(api, path, body) {
  let response;
  try {
    response = await fetch(new URL(path, api), {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body), cache: "no-store", credentials: "omit",
      signal: AbortSignal.timeout(15000),
    });
  } catch {
    throw new Error("The update server is temporarily unavailable. Try again.");
  }
  if (response.status === 403) throw new Error("Not a Lab5 board?");
  if (!response.ok) throw new Error("The update server is temporarily unavailable. Try again.");
  return response.json();
}

async function readRange(loader, offset, length) {
  try {
    const data = await withTimeout(loader.readFlash(offset, length), 3000, "table-timeout");
    if (data && data.length === length) return data;
  } catch {}
  return null;
}

async function fetchImage(profile, version, name) {
  const response = await fetch(new URL(`releases/${version}/${profile}/${name}`, document.baseURI),
    { redirect: "error" });
  if (!response.ok) throw new Error("The firmware is temporarily unavailable. Try again.");
  return new Uint8Array(await response.arrayBuffer());
}

function checkApp(app, profile) {
  const project = decoder.decode(app.subarray(80, 112)).split("\0")[0];
  const expected = profile.layout === "monster" ? "projectZero" : "mugger";
  if (app.length < 112 || app.length % 4 || app[0] !== 0xe9 ||
      new DataView(app.buffer).getUint16(12, true) !== profile.imageChip ||
      project !== expected) {
    throw new Error("The firmware does not match this device.");
  }
}

function parseRadio(log) {
  const match = log.match(/\[RADIO\] module=(discrete|capa)\b/);
  return match ? match[1] : null;
}

async function readChunk(reader, wait, pending) {
  if (!pending.current) pending.current = reader.read();
  const chunk = await Promise.race([
    pending.current.then((value) => ({ value: value.value, done: value.done, fromRead: true })),
    sleep(wait).then(() => ({ timeout: true })),
  ]);
  if (chunk.fromRead) pending.current = null;
  return chunk;
}

async function enterMonsterDownload(port) {
  await port.open({ baudRate: 115200 });
  const writer = port.writable.getWriter();
  const reader = port.readable.getReader();
  const pending = {};
  let log = "";
  let radio = null;
  try {
    const deadline = Date.now() + 30000;
    let nextProbe = 0;
    let ready = false;
    let boardReady = false;
    let sawBoot = false;
    while (Date.now() < deadline) {
      if (Date.now() >= nextProbe) {
        await writer.write(encoder.encode("get_radio\r\n"));
        nextProbe = Date.now() + 1500;
      }
      const wait = Math.min(400, deadline - Date.now());
      const chunk = await readChunk(reader, wait, pending);
      if (!chunk.timeout && chunk.value) {
        log = (log + decoder.decode(chunk.value, { stream: true })).slice(-8192);
        sawBoot ||= /APP_MAIN START|JanOS version|OTA: running state|SD:/.test(log);
        boardReady ||= log.includes("BOARD READY");
        if (log.includes("[RADIO] END") && (boardReady || !sawBoot)) {
          radio = parseRadio(log);
          ready = true;
          break;
        }
      }
    }
    if (!ready) return { entered: false, radio: null };
    await writer.write(encoder.encode("download\r\n"));
    const until = Date.now() + 8000;
    while (Date.now() < until) {
      const chunk = await readChunk(reader, 400, pending);
      if (!chunk.timeout && chunk.value) {
        log = (log + decoder.decode(chunk.value, { stream: true })).slice(-4096);
        if (log.includes("Rebooting into download mode")) break;
        if (log.includes("Download refused") || log.includes("Download mode forcing not supported")) {
          throw new Error(log.slice(-400));
        }
      }
    }
    return { entered: true, radio };
  } finally {
    await reader.cancel().catch(() => {});
    reader.releaseLock();
    writer.releaseLock();
    await port.close().catch(() => {});
    await sleep(500);
  }
}

async function verifyRunning(port, profile, expectedRadio, timeout = 60000, log = () => {}) {
  const deadline = Date.now() + timeout;
  const monster = profile.firmware === "monster";
  // Mugger's console has no `reboot` (it answers "Unrecognized command").
  // Monster does: `reboot`, wait until `BOARD READY`, then `set_radio`,
  // then `subghz_status`. One read loop stays open for the whole exchange
  // so the reply is not lost across a close/reopen.
  let announced = false;
  while (Date.now() < deadline) {
    let reader;
    let writer;
    let pump;
    try {
      await port.open({ baudRate: 115200 });
      if (port.setSignals) {
        await port.setSignals({ dataTerminalReady: true, requestToSend: false }).catch(() => {});
      }
    } catch (error) {
      log("Console not ready yet (" + (error.message || error) + "); waiting for the board to boot…");
      await port.close().catch(() => {});
      await sleep(1000);
      continue;
    }
    if (!announced) {
      log(monster
        ? "Console reopened; rebooting into the new firmware…"
        : "Console reopened; querying the running firmware…");
      announced = true;
    }
    try {
      // Reader first, so bytes that arrive as we write are not dropped.
      reader = port.readable.getReader();
      writer = port.writable.getWriter();
      const sessionDecoder = new TextDecoder();
      let buf = "";
      let cursor = 0;
      let readErr = null;
      const drain = () => {
        let nl;
        while ((nl = buf.indexOf("\n", cursor)) >= 0) {
          const line = buf.slice(cursor, nl).replace(/\r/g, "");
          cursor = nl + 1;
          if (line.trim()) log(line);
        }
      };
      pump = (async () => {
        try {
          for (;;) {
            const { value, done } = await reader.read();
            if (done) break;
            if (!value || !value.length) continue;
            buf += sessionDecoder.decode(new Uint8Array(value), { stream: true });
            if (buf.length > 65536) {
              const drop = buf.length - 32768;
              buf = buf.slice(drop);
              cursor = Math.max(0, cursor - drop);
            }
          }
        } catch (error) { readErr = error; }
      })();
      const waitFor = async (marker, ms) => {
        const until = Math.min(Date.now() + ms, deadline);
        while (Date.now() < until) {
          drain();
          if (buf.includes(marker)) return buf;
          if (readErr) throw readErr;
          await sleep(50);
        }
        drain();
        throw new Error(`No "${marker}" reply from the board.`);
      };
      const send = async (cmd) => {
        log("> " + cmd);
        await writer.write(encoder.encode(cmd + "\r\n"));
      };
      if (monster) {
        await send("reboot");
        log("Waiting for the board to boot…");
        await waitFor("BOARD READY", 25000);
        log("Board booted.");
        if (expectedRadio) {
          await send(`set_radio ${expectedRadio}`);
          // Sync on the command finishing. The module name is not checked.
          await waitFor("[RADIO] END", 8000);
          log("Radio module set to " + expectedRadio + ".");
        }
      } else {
        // The prompt is `mugger>` with no newline. A blank line reprints it
        // once the console is up, including after the reset above.
        log("Waiting for the console prompt…");
        await writer.write(encoder.encode("\r\n"));
        await waitFor("mugger>", 12000);
      }
      await send("subghz_status");
      const statusOut = await waitFor("[SUBGHZ_STATUS]", 8000);
      const statusLine = (statusOut.match(/\[SUBGHZ_STATUS\][^\r\n]*/) || [""])[0];
      const statusMatch = statusLine.match(/mode=(\w+)/);
      if (!statusMatch || statusMatch[1] !== "Idle") {
        throw new Error("SubGHz status did not report Idle after flash.");
      }
      return true;
    } catch (error) {
      log("Check failed: " + (error.message || error) + " — retrying…");
      await sleep(1000);
    } finally {
      try { await reader?.cancel(); } catch { /* ignore */ }
      try { reader?.releaseLock(); } catch { /* ignore */ }
      try { writer?.releaseLock(); } catch { /* ignore */ }
      await pump?.catch(() => {});
      await port.close().catch(() => {});
    }
  }
  return false;
}

async function readUntil(reader, marker, timeout, initial = "") {
  let log = initial;
  if (log.includes(marker)) return log;
  const deadline = Date.now() + timeout;
  const pending = {};
  while (Date.now() < deadline) {
    const chunk = await readChunk(reader, 300, pending);
    if (chunk.timeout) continue;
    if (chunk.done) break;
    if (chunk.value) {
      log = (log + decoder.decode(chunk.value, { stream: true })).slice(-16384);
      if (log.includes(marker)) return log;
    }
  }
  return log;
}

export async function runUpdate(port, api, report, options = {}) {
  const logLine = typeof options.log === "function" ? options.log : () => {};
  let transport;
  let verified = false;
  let startedWriting = false;
  let mugger = false;
  try {
    report("Connecting to the device…", 3);
    let usedDownload = false;
    mugger = options.firmwareKind === "mugger";
    if (!mugger && options.radio !== "discrete" && options.radio !== "capa") {
      throw new Error("Select a radio module.");
    }
    if (!mugger) {
      try {
        const consoleResult = await enterMonsterDownload(port);
        usedDownload = consoleResult.entered;
      } catch {
        usedDownload = false;
      }
    }

    let loader;
    try {
      transport = new Transport(port, false);
      // Mirror esptool-js progress into the on-page tech console.
      const terminal = {
        clean() {},
        writeLine(data) { logLine(String(data)); },
        write(data) { logLine(String(data)); },
      };
      // Flash at 460800 for both firmwares. main() syncs at 115200, runs the
      // stub, then raises the baud; esptool-js falls back to 115200 and
      // re-runs the stub if the board does not respond at the higher rate.
      loader = new ESPLoader({ transport, baudrate: 460800, terminal });
      await loader.main(usedDownload ? "no_reset" : "default_reset");
    } catch {
      throw new Error(usedDownload
        ? "Could not enter ROM download mode. Close the serial monitor and try again."
        : "Could not connect. For Mugger, enter BOOT mode: hold BOOT, tap RESET, release BOOT, then try again.");
    }
    if (!loader.IS_STUB) throw new Error("This board or its download mode is not supported.");
    const chip = silicon(loader);
    if (!Object.hasOwn(signatureBase, chip)) throw new Error("This board is not supported.");

    const mac = (await loader.chip.readMac(loader)).replaceAll(":", "").toUpperCase();
    if (!macPattern.test(mac)) throw new Error("Could not read the board's MAC.");
    const { blk1, signature } = await readIdentity(loader, chip);
    if (!await verifyLicense(mac, blk1, signature)) {
      throw new Error("Not a Lab5 board?");
    }
    const detectedSize = await loader.detectFlashSize();
    const flashSize = FLASH_SIZE[detectedSize];
    if (!flashSize) throw new Error("Could not read the flash size.");

    report("Checking the board and finding its update…", 10);
    const profileName = chooseProfile(options.firmwareKind, { chip, flashSize });
    const profile = profiles[profileName];
    mugger = profile.firmware === "mugger";
    let installedLayout = "";
    // Mugger on USB-JTAG: FLASH_READ hangs in esptool-js. Timing out still
    // leaves the stub streaming, so the later writeFlash sees serial noise.
    // The user already chose Mugger vs MonsterRF; 4 MB C5 cannot be Monster.
    if (!mugger) {
      const table = await readRange(loader, TABLE_OFFSET, TABLE_LENGTH);
      if (table) {
        try {
          installedLayout = classifyLayout(parseTable(table, flashSize));
        } catch {
          installedLayout = "";
        }
      }
    }
    if (installedLayout && installedLayout !== profile.layout) {
      throw new Error("The installed partition table does not match this release. Layout migration is a service operation.");
    }

    const id = await signatureId(signature);
    const { challenge } = await request(api, "/challenge", { mac, signatureId: id });
    if (typeof challenge !== "string" || !challengePattern.test(challenge)) {
      throw new Error("The update server returned an invalid response.");
    }
    const key = await deriveProofKey(signature, mac);
    const proof = hex(await crypto.subtle.sign("HMAC", key, proofMessage(mac, id, challenge)));
    const update = await request(api, "/update", { mac, signatureId: id, challenge, proof });
    if (update.mac !== mac || update.signatureId !== id || !validRelease(update.release) ||
        typeof update.blob !== "string" || update.blob.length > 21848) {
      throw new Error("The update server returned an invalid payload.");
    }
    const hashes = update.release.images[profileName];

    report("Downloading and verifying firmware…", 18);
    const [bootloader, partitionTable, app] = await Promise.all([
      fetchImage(profileName, update.release.version, "bootloader.bin"),
      fetchImage(profileName, update.release.version, "partition-table.bin"),
      fetchImage(profileName, update.release.version, "app.bin"),
    ]);
    const blob = Uint8Array.from(atob(update.blob), (char) => char.charCodeAt(0));
    checkApp(app, profile);
    if (classifyLayout(parseTable(partitionTable, profile.flashSizes[0])) !== profile.layout) {
      throw new Error("The release partition table does not match this profile.");
    }
    const plain = await unwrapBlob(blob, mac, signature);
    if (await sha256(plain) !== update.release.keystoreSha256 ||
        new DataView(plain.buffer).getUint16(4, true) !== update.release.keystoreEntries) {
      throw new Error("The secrets blob does not match this board or keystore revision.");
    }
    if (await sha256(bootloader) !== hashes.bootloaderHash ||
        await sha256(partitionTable) !== hashes.tableHash ||
        await sha256(app) !== hashes.imageHash ||
        await sha256(blob) !== update.release.blobHash) {
      throw new Error("A release file failed its SHA-256 check.");
    }

    const padded = new Uint8Array((blob.length + 3) & ~3).fill(0xff);
    padded.set(blob);
    const firmware = [
      { data: bootloader, address: profile.bootOffset, md5: hashes.bootloaderMd5 },
      { data: partitionTable, address: TABLE_OFFSET, md5: hashes.tableMd5 },
    ];
    if (profile.otadata != null) {
      firmware.push({ data: new Uint8Array(OTADATA_LENGTH).fill(0xff), address: profile.otadata });
    }
    for (const address of profile.apps) {
      firmware.push({ data: app, address, md5: hashes.imageMd5 });
    }
    const secrets = { data: padded, address: profile.secrets, md5: update.release.blobMd5 };

    startedWriting = true;
    report("Writing firmware. Do not unplug USB.", 35);
    await loader.writeFlash({
      fileArray: firmware.map(({ data, address }) => ({ data, address })),
      flashSize: profile.flashSizeArg, flashMode: "dio", flashFreq: "80m",
      eraseAll: false, compress: true,
      reportProgress(index, written, total) {
        report("Writing firmware. Do not unplug USB.", 35 + 40 * (index + written / total) / (firmware.length + 1));
      },
    });
    await loader.writeFlash({
      fileArray: [{ data: secrets.data, address: secrets.address }],
      flashSize: profile.flashSizeArg, flashMode: "dio", flashFreq: "80m",
      eraseAll: false, compress: false,
    });
    report("Verifying written ranges…", 82);
    for (const file of [...firmware, secrets]) {
      if (!file.md5) continue;
      if ((await loader.flashMd5sum(file.address, file.data.length)).toLowerCase() !== file.md5) {
        throw new Error("Flash verification failed.");
      }
    }
    verified = true;
    report("Restarting the board…", 92);
    // Native USB-Serial/JTAG boards (Mugger on Waveshare/XIAO C5/C6) have no
    // DTR/RTS wired to EN/IO0, so the classic hard_reset does nothing and the
    // board stays in the stub. Use the JTAG reset sequence the internal
    // peripheral understands. UART-bridge boards (Monster) keep hard_reset.
    const usbJtag = await loader.chip.usesUsbJtagSerial(loader).catch(() => mugger);
    if (usbJtag) {
      logLine("Resetting via USB-Serial/JTAG…");
      await new UsbJtagSerialReset(transport).reset();
    } else {
      logLine("Resetting via RTS pin…");
      await loader.after("hard_reset");
    }
    await transport.disconnect();
    transport = null;
    const chosenRadio = mugger ? null : (options.radio || null);
    const consoleOk = await verifyRunning(port, profile, chosenRadio,
      options.consoleTimeout, logLine);
    return { verified: true, consoleConfirmed: consoleOk, mugger };
  } catch (error) {
    if (verified) return { verified: true, consoleConfirmed: false, mugger };
    const next = startedWriting
      ? (mugger
        ? " The write was interrupted. Reconnect USB, enter BOOT mode, and try again from this page."
        : " Reconnect USB and try again.")
      : "";
    throw new Error((error && error.message ? error.message : String(error)) + next);
  } finally {
    await transport?.disconnect().catch(() => {});
  }
}

if (typeof document !== "undefined" && document.querySelector) {
  const button = document.querySelector("#update");
  const status = document.querySelector("#status");
  const progress = document.querySelector("#progress");
  const hint = document.querySelector("#boot-hint");
  const logEl = document.querySelector("#log");
  const radioGroup = document.querySelector("#radio-kind");
  const kindInputs = [...document.querySelectorAll("input[name='kind']")];
  const radioInputs = [...document.querySelectorAll("input[name='radio']")];
  const appendLog = (line) => {
    if (!logEl) return;
    logEl.classList.add("visible");
    logEl.textContent += (logEl.textContent ? "\n" : "") + line;
    logEl.scrollTop = logEl.scrollHeight;
  };
  if (!button || !status || !progress) {
    // Loaded in tests without the page DOM.
  } else {
  const selectedKind = () => kindInputs.find((input) => input.checked)?.value;
  const selectedRadio = () => radioInputs.find((input) => input.checked)?.value;
  const refresh = (updatePrompt = true) => {
    const kind = selectedKind();
    if (hint) hint.hidden = kind !== "mugger";
    if (radioGroup) radioGroup.hidden = kind !== "monster";
    const needsRadio = kind === "monster" && !selectedRadio();
    button.disabled = !updateApi || !navigator.serial || !kind || needsRadio;
    if (!updatePrompt) return;
    if (!navigator.serial) {
      status.textContent = "Open this page in desktop Chrome or Edge over HTTPS.";
    } else if (!updateApi) {
      status.textContent = "Online updates are not available yet.";
    } else if (!kind) {
      status.textContent = "Select MonsterRF or Mugger, then connect the USB board.";
    } else if (needsRadio) {
      status.textContent = "Select the radio module: Classical CC1101 or M5Stack CC1101-Cap.";
    } else {
      status.textContent = "Connect the USB board, close any serial monitor, click Connect and flash, and choose the port.";
    }
  };
  refresh();
  for (const input of kindInputs) input.addEventListener("change", () => refresh());
  for (const input of radioInputs) input.addEventListener("change", () => refresh());
  button.addEventListener("click", async () => {
    const firmwareKind = selectedKind();
    if (!firmwareKind) return;
    const radio = firmwareKind === "monster" ? selectedRadio() : undefined;
    if (firmwareKind === "monster" && !radio) return;
    button.disabled = true;
    if (logEl) { logEl.textContent = ""; logEl.classList.remove("visible"); }
    try {
      const port = await navigator.serial.requestPort();
      progress.hidden = false;
      let lastStep = "";
      const result = await runUpdate(port, updateApi, (message, percent) => {
        status.textContent = message;
        progress.value = percent;
        if (message !== lastStep) { appendLog(`[${percent}%] ${message}`); lastStep = message; }
      }, { firmwareKind, radio, log: appendLog });
      progress.value = 100;
      status.textContent = result.consoleConfirmed
        ? "Update complete. The board started and self-test passed."
        : "Write verified. Restart the board to finish the running check.";
      appendLog(status.textContent);
    } catch (error) {
      progress.hidden = true;
      status.textContent = error.name === "NotFoundError"
        ? "No port selected. Click to try again."
        : (error.message || String(error));
      if (error.name !== "NotFoundError") appendLog("ERROR: " + status.textContent);
    } finally {
      button.disabled = false;
      refresh(false);
    }
  });
  }
}
