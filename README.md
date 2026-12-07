# janosrf-web-flasher

Webowy flasher firmware JanosRF na **ESP32-C5** (GitHub Pages + Web Serial / esptool-js).

## Strona

https://elpadrino26.github.io/janosrf-web-flasher/

Wymaga **Chrome** lub **Edge** (Web Serial API).

## Ręczny flasher JanOS ESP32-C5

1. Podłącz ESP32-C5 USB-UART.
2. Otwórz stronę powyżej i wybierz **Manual flasher for JanOS ESP32-C5**.
3. Kliknij **Połącz** i wybierz port szeregowy.
4. Kliknij **Flashuj** — domyślnie używane są biny z `latest/`.
5. Opcjonalnie nadpisz poszczególne pliki lokalnymi `.bin`.

## Mapa flasha

| Offset     | Plik                   | Źródło domyślne              |
|------------|------------------------|------------------------------|
| `0x2000`   | `bootloader.bin`       | `latest/bootloader.bin`      |
| `0x10000`  | `partition-table.bin`  | `latest/partition-table.bin` |
| `0x20000`  | `projectZero.bin`      | `latest/projectZero.bin` (`ota_0`) |
| `0x410000` | `projectZero.bin`      | ten sam plik (`ota_1`)       |

Ten sam obraz aplikacji jest zapisywany w obu slotach OTA, żeby po flashu zawsze wstawał nowy firmware niezależnie od `otadata`.

Parametry (jak w CLI):

```bash
esptool --chip esp32c5 \
  -b 460800 \
  --before=default-reset \
  --after=hard-reset \
  write-flash \
  --flash-mode dio \
  --flash-freq 80m \
  --flash-size 8MB \
  0x2000 bootloader.bin \
  0x10000 partition-table.bin \
  0x20000 projectZero.bin \
  0x410000 projectZero.bin
```

## Aktualizacja firmware

Wgraj nowe pliki do katalogu `latest/` (te same nazwy) i wypchnij na `main`. Ręczny flasher pobierze nowe biny z Pages.

## Managed updates for JanOS and Mugger

The landing page detects the board after the user selects a serial port in
desktop Chrome or Edge. It obtains an update for that MAC from a private
Worker. The legacy ESP32-C5 installer is still available at
`advanced.html`.

The managed updater writes only the app slot(s) and the existing `secrets`
partition. It requires the installed table to match the release table
byte-for-byte, including the IDF padding. Use the manual recovery procedure
for devices that need a partition-table or bootloader migration. The update
can be retried via the same URL in BOOT mode if USB disconnects mid-write.

### Owner workflow

Keep `licenses.json`, original blobs, the plaintext keystore, private
enrollments, and signing material out of this Pages repository. For each
device, select one of these release profiles:

| Profile | Controller and partition map |
| --- | --- |
| `janos-classic-c5` | Classic ESP32-C5, 8 MB with two OTA slots |
| `janos-xiao-c5` | XIAO ESP32-C5, 8 MB with two OTA slots |
| `mugger-minikit-c5` | MINI-KIT ESP32-C5, 4 MB factory |
| `mugger-xiao-c5` | XIAO ESP32-C5, 4 MB factory |
| `mugger-xiao-c6` | XIAO ESP32-C6, 4 MB factory |

Use a release built and tested for the physical board. The app header and
partition table identify the chip and flash layout. The enrollment selects
the board's wiring profile when several boards share a chip and layout.
From the JanOS library's `tools/licensing` directory, make an enrollment:

```sh
python3 export_web_update.py --mac AABBCCDDEEFF --profile janos-classic-c5 \
  --version 1.7.7-r1 --app /path/to/projectZero.bin \
  --partition-table /path/to/partition-table.bin --plaintext keystore_plaintext.bin \
  --licenses licenses.json --previous /path/to/known-working/AABBCCDDEEFF.bin \
  --out-dir /path/outside/pages/private-upload
```

If the license copy is stale, substitute `--port <serial-port>` for
`--licenses` and `--previous` on a board you can connect locally. Replace
`AABBCCDDEEFF` with the board's actual base MAC. The exporter validates
the prior blob or reads eFuse and generates a fresh blob. It makes a
separate authentication key and emits only the metadata, authentication key
and encrypted blob in the private record. Never upload a record to Pages.

### Backend setup

From `worker/`, with an authenticated Cloudflare Wrangler CLI:

```sh
wrangler r2 bucket create janos-private-updates
wrangler d1 create janos-update-challenges
# Set the returned database ID in wrangler.toml, then:
wrangler d1 execute janos-update-challenges --remote --file schema.sql
openssl rand -hex 32 | wrangler secret put CHALLENGE_KEY
wrangler deploy
```

Keep R2 public access disabled. If deploying Pages at a different origin,
update `SITE_ORIGIN` in the Worker configuration before deploying. Keep the
Worker's audit, request-body capture and client telemetry free of eFuse bytes,
proofs and enrollment payloads.

With the release app staged at
`releases/<profile>/<version>/app.bin`, use that exact file in the exporter,
then upload the private record:

```sh
wrangler r2 object put janos-private-updates/devices/AABBCCDDEEFF.json \
  --remote --file /path/outside/pages/private-upload/AABBCCDDEEFF.json
```

Set `updateApi` in `update-config.mjs` to the deployed HTTPS Worker origin.
Verify a device for each enrolled profile before publishing. Check boot and
the keystore log, preserved user data, wrong-board and wrong-layout rejection,
and retry after a USB disconnection. Run the local simulated tests with
`node --experimental-vm-modules --test worker/update.test.mjs device-update.test.mjs`
using Node 24. The browser uses the locally vendored npm distribution of Espressif `esptool-js@0.7.1`.

### Protocol

The browser sends the normalized base MAC to `POST /challenge`. It then
proves access to the existing per-device license using a domain-separated
HMAC in `POST /update`. The challenge expires after two minutes and D1
atomically rejects reuse. The Worker returns the image version and digests
and the device's encrypted blob after a valid proof. CORS restricts browser
access to the configured origin. Device authorization comes from the proof.
The proof demonstrates access to the existing license material, which is
readable on provisioned devices. It is not hardware-backed attestation.
