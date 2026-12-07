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
desktop Chrome or Edge. It authorizes the board with a private Worker, then
runs the same full-flash sequence as `universal_flasher.py`: bootloader,
partition table, application slot(s) and `secrets`. Partition-table
migrations stay a service operation. Mugger boards that need it show a BOOT
mode hint. The legacy ESP32-C5 installer remains at `advanced.html`.

Do not push this managed UI to `main` until the test Worker and hardware
checks have passed. Production GitHub Pages stays on this URL.

### Owner workflow

Keep `licenses.json`, the plaintext keystore, private enrollments, and
signing material out of this Pages repository. One CLI release feeds both
the Python flasher and this page. Profiles match `universal_flasher.py`:

| Profile | Board |
| --- | --- |
| `monster-c5` | Classic ESP32-C5, 8 MB OTA (16 MB physical with the 8 MB map is allowed) |
| `mugger-waveshare-c5` | MINI-KIT ESP32-C5, 4 MB factory |
| `mugger-xiao-c5` | XIAO ESP32-C5, 8 MB physical with the Mugger factory map |
| `mugger-xiao-c6` | XIAO ESP32-C6, 4 MB factory |

From the JanOS library's `tools/licensing` directory:

```sh
python3 import_web_release.py \
  --release releases/keystore-164-20261201-r2 \
  --licenses licenses.json \
  --device-records device-records \
  --profile-map profiles.json \
  --pages-out /path/to/janosrf-web-flasher \
  --records-out /path/outside/pages/private-upload
```

The importer copies `releases/<version>/<profile>/{bootloader,partition-table,app}.bin`
for Pages. Private JSON records are keyed `MAC-signature_id` and go to R2,
never to Pages. Entries and candidate blobs without license material or a
profile assignment are reported and skipped. For an ambiguous C5 8 MB board,
set the profile in `--profile-map` or `--default-profile`; otherwise the
record is not published and the page will refuse to write.

```sh
wrangler r2 object put janos-private-updates-test/devices/AABBCCDDEEFF-829bd81880d1e89d.json \
  --remote --file /path/outside/pages/private-upload/AABBCCDDEEFF-829bd81880d1e89d.json
```

Or pass `--upload --bucket janos-private-updates-test` to the importer.

### Backend setup

Create **one** Cloudflare account (the license owner). Enable R2 (a payment
method is required; usage stays inside the free allowance). Test resources
use the `-test` suffix so they cannot overwrite production.

```sh
cd worker
sh setup-test.sh
# After pasting the test D1 id into wrangler.toml:
wrangler d1 execute janos-update-challenges-test --env test --remote --file schema.sql
openssl rand -hex 32 | wrangler secret put CHALLENGE_KEY --env test
wrangler deploy --env test
```

Keep R2 public access disabled. Set `[env.test.vars] SITE_ORIGIN` to the
test Pages origin (`https://janos-flasher-test.pages.dev`). Set `updateApi`
in `update-config.mjs` to the test Worker HTTPS origin while testing. After
hardware sign-off, deploy production (`janos-update`,
`janos-private-updates`, `janos-update-challenges`) with
`SITE_ORIGIN = https://elpadrino26.github.io` and only then push this
frontend to `main`.

Run the local simulated tests with
`node --experimental-vm-modules --test worker/update.test.mjs device-update.test.mjs`.
The browser uses the locally vendored npm distribution of Espressif `esptool-js@0.7.1`.

### Protocol

The browser sends the base MAC and `signatureId` (`sha256(r||s)[:16]`) to
`POST /challenge`. It then proves possession of the eFuse license with a
domain-separated HMAC in `POST /update`. The Worker loads
`devices/{MAC}-{signatureId}.json` from private R2. The challenge expires
after two minutes and D1 atomically rejects reuse. CORS restricts browser
access to the configured origin. Device authorization comes from the proof.
The proof demonstrates access to the existing license material, which is
readable on provisioned devices. It is not hardware-backed attestation.
