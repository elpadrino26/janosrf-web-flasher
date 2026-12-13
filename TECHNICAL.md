# Flasher JanosRF — dokumentacja techniczna

Dwa flashery wgrywają ten sam zestaw obrazów na licencjonowaną płytkę Lab5.
Różnią się transportem i tym, co robią po zapisie.

| | Web | Python |
|---|---|---|
| Gdzie | Chrome/Edge, [janos-flasher-test.pages.dev](https://janos-flasher-test.pages.dev/) | `universal_flasher.py` na Macu |
| Zapis | vendored esptool-js 0.7.1, Web Serial | esptool z ESP-IDF, port szeregowy |
| Autoryzacja | ECDSA z eFuse + HMAC do Workera | ECDSA z eFuse + lokalny release |
| Po flashu | `subghz_status` musi zgłosić `mode=Idle` | `subghz_selftest` i liczba kluczy KeeLoq |

Produkcyjny GitHub Pages (`https://elpadrino26.github.io/janosrf-web-flasher/`) to **stary ręczny flasher**. Managed UI nie idzie na `main`, dopóki flash na sprzęcie nie jest zaakceptowany.

Krótka mapa konta Cloudflare jest w [`CLOUDFLARE.md`](CLOUDFLARE.md). Ten plik opisuje, jak kontynuować pracę.

---

## Gdzie co leży

### Web flasher — `/Users/jan/kod/janosrf-web-flasher`

| Plik | Rola |
|---|---|
| `index.html` | Strona: wybór Mugger/Monster, pod-opcje radia Monster, pasek postępu, konsola techniczna `#log` |
| `advanced.html` | Stary ręczny flasher ESP32-C5 (bez Workera) |
| `device-update.mjs` | Cały przebieg flasha w przeglądarce: ROM, Worker, zapis, reset, komendy UART |
| `update-protocol.mjs` | Profile, offsety, ECDSA, HMAC, JNS1, wybór profilu |
| `update-config.mjs` | `updateApi` — origin Workera. Teraz test: `https://janos-update-test.janosrf.workers.dev` |
| `publish_test_release.py` | Publikacja czterech profili na testowych Pages i R2, z kontrolą hashy oraz kopią rekordów |
| `esptool.bundle.mjs` | Vendored `esptool-js@0.7.1` (ESPLoader, Transport, UsbJtagSerialReset) |
| `device-update.test.mjs` | Testy przebiegu flasha na atrapie portu |
| `worker/index.mjs` | `POST /challenge` i `POST /update` |
| `worker/wrangler.toml` | Produkcja (szablon, niewdrożony) i `[env.test]` |
| `worker/update.test.mjs` | Testy Workera |
| `worker/setup-test.sh` | Jednorazowe utworzenie zasobów testowych |

Testy lokalne:

```sh
cd /Users/jan/kod/janosrf-web-flasher
node --experimental-vm-modules --test device-update.test.mjs worker/update.test.mjs
```

### Python — `/Users/jan/kod/thin/janos_subghz_lib/tools/licensing`

| Plik | Rola |
|---|---|
| `universal_flasher.py` | `collect`, `build-release`, `check-release`, `flash` |
| `import_web_release.py` | Z lokalnego release robi publiczne binarki na Pages i prywatne JSON-y do R2 |
| `build_secrets.py` | Szyfruje keystore do bloba JNS1 per płytka |
| `partner_tool.py` | esptool/espefuse: chip, MAC, eFuse |
| `flash_layout.py` | Odczyt i klasyfikacja tablicy partycji |
| `licenses.json` | Podpisy licencji. Zostaje na Macu |
| `releases/keystore-164-20261201-r2/` | Pierwotne pełne wydanie: obrazy, bloby, `manifest.json` |

Aktualna wersja web testu to `web-20261209-dce547521e13`; kopia jej obrazów i rekordów jest w `tools/licensing/web_test_state/`.

Plaintext keystore i `janos_priv.pem` nie wchodzą do repozytorium Pages ani do R2.

---

## Profile i mapa flasha

Wybór Mugger/Monster robi użytkownik. Licencja mówi tylko, że płytka jest Lab5. C5 4 MB nie może być Monsterem.

| Profil | Firmware | Chip | Flash fizyczny | Boot | Aplikacja | secrets |
|---|---|---|---|---|---|---|
| `monster-c5` | Monster | ESP32-C5 | 8 lub 16 MB | `0x2000` | `0x20000` i `0x410000`, otadata `0x17000` kasowane `0xFF` | `0x1a000` |
| `mugger-waveshare-c5` | Mugger | ESP32-C5 | 4 MB | `0x2000` | `0x20000` (factory) | `0x18000` |
| `mugger-xiao-c5` | Mugger | ESP32-C5 | 8 MB | `0x2000` | `0x20000` | `0x18000` |
| `mugger-xiao-c6` | Mugger | ESP32-C6 | 4 MB | `0x0` | `0x20000` | `0x18000` |

Wspólne: tablica partycji `0x10000` (długość `0xc00`), NVS `0x11000`/`0x6000` (web flasher go nie rusza), secrets to `0x4000` z blobem JNS1 dopełnionym `0xFF`. Tryb flasha: DIO, 80 MHz. Obraz aplikacji w release nazywa się `app.bin` (w środku `projectZero.bin` albo `mugger.bin`).

Web: `chooseProfile()` w `update-protocol.mjs`. Python: `--firmware` + `--board` → `BOARD_TO_PROFILE`.

---

## Web flasher — przebieg

Chrome albo Edge. Web Serial. Port musi być wolny (zamknięty monitor CLI).

### UI (`index.html`)

1. Wybór **Mugger** albo **MonsterRF**.
2. Tylko Monster pokazuje radio: **Classical CC1101** (`discrete`) albo **M5Stack CC1101-Cap** (`capa`). Reguła CSS `.kind[hidden] { display: none }` — bez niej `display: grid` przebija atrybut `hidden` i opcje widać też na Muggerze.
3. Przycisk jest zablokowany, dopóki Monster nie ma wybranego radia.
4. Żółty pasek: flash trwa kilka minut, nie odłączać USB.
5. `<pre id="log">` dostaje linie esptool-js i komendy UART.

### `runUpdate` (`device-update.mjs`)

1. **Monster: wejście w ROM.** Port 115200, sondowanie `get_radio` aż przyjdzie `[RADIO] END` (albo konsola milczy, bo płytka już jest w ROM). Potem `download` i czekanie na `Rebooting into download mode`. Mugger tego nie robi — user wchodzi w BOOT ręcznie (BOOT trzymany, tap RESET, puścić BOOT).
2. **Połączenie esptool.** `ESPLoader` z `baudrate: 460800` dla obu firmware. `main()` i tak synchronizuje się na 115200, ładuje stub i dopiero podnosi baud. Gdy stub nie odpowie na 460800, esptool-js sam wraca do 115200 i ładuje stub ponownie. Terminal `{write, writeLine}` idzie do konsoli na stronie.
3. **Tożsamość.** MAC, `BLK1`, podpis `r||s` z eFuse (`0x600b4800` na C5, `0x600b0800` na C6). ECDSA P-256 kluczem z `janosPubKey`. Zły podpis → `Not a Lab5 board?`. Rozmiar flasha z `detectFlashSize()`.
4. **Profil.** `chooseProfile(firmwareKind, {chip, flashSize})`.
5. **Tablica partycji.** Tylko Monster. `readFlash(0x10000, 0xc00)` z timeoutem 3 s. Odczyt na USB-JTAG C5 w esptool-js wisi i zatruwa następny `writeFlash` („Serial data stream stopped”), więc **Mugger w ogóle nie woła FLASH_READ**. Gdy odczyt się uda i layout na chipie nie zgadza się z wybranym firmware, flash jest odrzucany. Migracja layoutu to operacja serwisowa (`--migrate` w Pythonie).
6. **Worker.** `POST /challenge` z `{mac, signatureId}`. `signatureId` to pierwsze 16 hex znaków `sha256(r||s)`. Przeglądarka liczy HMAC (`janos-web-update-auth-v1`) i woła `POST /update`. Odpowiedź: metadane release (hashe wszystkich profili) i blob secrets base64. `proofKey` zostaje w R2.
7. **Binarki z Pages**, ten sam origin co strona:

   `releases/<version>/<profil>/{bootloader,partition-table,app}.bin`

   SHA-256 musi zgadzać się z JSON-em Workera. Blob JNS1 odszyfrowany kluczem HKDF z podpisu eFuse (`janos-secrets-v1`). W środku keystore `KATK`.
8. **Zapis.** Najpierw bootloader, tablica, na Monsterze otadata `0xFF`, sloty aplikacji — kompresja włączona. Potem secrets osobnym `writeFlash` z `compress: false` (nieskompresowany blob wyłączyłby kompresję kolejnych plików w tym samym wywołaniu). MD5 zakresów. Od tego momentu błąd konsoli jest miękki: zapis jest już `verified`.
9. **Reset sprzętowy.** Monster C5 zwalnia DTR/IO0 i uzbraja LP WDT przez `writeReg`, zgodnie z esptool Python: klucz `0x50D83AA1` do `0x600B1C18`, timeout `2000` do `0x600B1C04`, konfiguracja `0xD0000102` do `0x600B1C00`, a następnie blokada rejestru. Bundlowany esptool-js nie implementuje `watchdogReset` dla C5. Gdy przygotowanie WDT zawiedzie przed uzbrojeniem, flasher próbuje impulsu RTS/EN. Mugger zachowuje reset USB-Serial/JTAG albo impuls RTS/EN, zależnie od interfejsu. Rozłączenie USB podczas resetu jest dopuszczalne. Potem zamknij transport i ponawiaj otwarcie konsoli 115200.
10. **Konsola 115200** — osobna sesja, jeden czytnik na cały czas trwania komend. Opis niżej.

Gdy zapis przeszedł, ale automatycznego restartu lub odpowiedzi konsoli nie potwierdzono, strona pokazuje: `Write verified. Automatic restart or running check could not be confirmed. Restart the board and check its console.`

### Komendy UART po flashu (to, co jest w kodzie teraz)

Jedna pętla `reader.read()` składa bufor. Krótkie, osobne czytniki gubią odpowiedź.

**Mugger** nie ma komendy `reboot` (`Unrecognized command`). Konsola jest otwierana ze zwolnionymi DTR i RTS. Odpowiedzi są składane z kolejnych fragmentów Web Serial; warunek `mode=Idle` jest oceniany dopiero po całym wierszu. Mugger standardowo nadaje ostatni sygnał po starcie, więc początkowe `mode=Transmit` nie jest błędem.

1. Otwórz port, od razu załóż reader.
2. Ponawiaj pustą linię, aż pojawi się prompt `mugger>` (komenda wysłana podczas bootu może zginąć).
3. Ponawiaj `subghz_status` co 500 ms w tej samej sesji, gdy tryb to `Transmit`, najwyżej 10 s lub do ogólnego limitu kontroli. Nie zamykaj i nie otwieraj ponownie portu podczas tego nadawania — USB-Serial/JTAG może wtedy zresetować płytkę.
4. Sukces wymaga `[SUBGHZ_STATUS] mode=Idle`; `freq`, `keys` i `rssi` są ignorowane. Po upływie limitu lub innym trybie zakończ kontrolę bez kolejnego połączenia.

**Monster**

1. Po resecie ponawiaj `get_radio`, aż przyjdzie `[RADIO] module=...` i `[RADIO] END`. Sam log `BOARD READY` mógł zginąć podczas ponownego otwierania portu.
2. `set_radio discrete` albo `set_radio capa`. Czekaj na nowe `[RADIO] END`, odrzuć `[RADIO] failed`, potem potwierdź wybrany moduł przez `get_radio`.
3. `subghz_status` i ten sam warunek `mode=Idle`.
4. Na końcu `sd_status`; sukces wymaga `SD_OK`. `SD_NONE` kończy kontrolę jako nieudaną.

Web **nie** woła `subghz_selftest` po zapisie. Python dodatkowo sprawdza liczbę kluczy KeeLoq.

---

## Worker

Konto `janosrf@proton.me`, account id `ed225eb1a5d4371ce2a007793b910a29`.

| Zasób | Nazwa testowa | Co trzyma |
|---|---|---|
| Pages | `janos-flasher-test` | HTML/JS i publiczne binarki |
| Worker | `janos-update-test` | API |
| R2 | `janos-private-updates-test` | `devices/<MAC>-<signatureId>.json` |
| D1 | `janos-update-challenges-test` | zużyte challenge, TTL 120 s, cron co 15 min |
| KV | puste | flasher go nie używa |

Nazwy bez `-test` w `worker/wrangler.toml` to szablon produkcji. Nie są wdrożone.

CORS puszcza tylko `Origin: https://janos-flasher-test.pages.dev` (`SITE_ORIGIN` w `[env.test.vars]`). Adres konkretnego deployu `https://<hash>.janos-flasher-test.pages.dev` dostanie 403. W testach otwieraj alias, nie hash.

`POST /challenge` zwraca `timestamp.random.hmac`, ważne 2 minuty. `POST /update` sprawdza podpis serwera, ładuje JSON z R2, weryfikuje HMAC płytki, wstawia `random` do D1 (`INSERT OR IGNORE`). Drugi raz ten sam challenge → 403. Brak rekordu albo zły proof → 403, w przeglądarce `Not a Lab5 board?`. Sukces zwraca `release` i `blob`. `proofKey` nie wraca.

Rekord R2: `proofKey`, `release` (wersja, hashe keystore, hashe obrazów **wszystkich** profili, hash bloba), `blob` JNS1. Ten sam MAC może mieć dwa obiekty, gdy podpis w `licenses.json` i na eFuse się różnią. Worker szuka wyłącznie żywego `signatureId`.

---

## Logowanie do Cloudflare i deploy

Dashboard: [dash.cloudflare.com](https://dash.cloudflare.com) na konto **janosrf** (`janosrf@proton.me`), nie konto GitHub.

CLI, z katalogu flashera:

```sh
cd /Users/jan/kod/janosrf-web-flasher
npx wrangler login
npx wrangler whoami
```

`login` otwiera przeglądarkę (OAuth). `whoami` ma pokazać account `ed225eb1a5d4371ce2a007793b910a29`. Token ląduje w katalogu wranglera użytkownika. Nie commituj go.

Gdy `whoami` jest na złym koncie, `npx wrangler logout`, potem `login` i w przeglądarce wybierz konto janosrf.

### Tylko strona (HTML/JS)

Katalog stagingowy aktualnego wydania (`tools/licensing/web_test_state/runs/web-20261209-dce547521e13/pages`) zawiera `releases/`. Skopiowanie samych skryptów na pusty katalog opublikuje stronę bez firmware.

```sh
STAGING=/Users/jan/kod/thin/janos_subghz_lib/tools/licensing/web_test_state/runs/web-20261209-dce547521e13/pages
cp index.html advanced.html update-config.mjs update-protocol.mjs \
   device-update.mjs esptool.bundle.mjs esptool.LICENSE "$STAGING/"
npx wrangler pages deploy "$STAGING" \
  --project-name janos-flasher-test --commit-dirty=true
```

Po deployu twardy refresh aliasu. Hash w outputcie wranglera (`https://<hash>.janos-flasher-test.pages.dev`) jest tym samym deploymentem, ale Worker odrzuci z niego API.

### Worker

```sh
cd /Users/jan/kod/janosrf-web-flasher/worker
npx wrangler deploy --env test
```

Sekret `CHALLENGE_KEY` (64 hex) jest już ustawiony. Podmiana: `openssl rand -hex 32 | npx wrangler secret put CHALLENGE_KEY --env test`. Stare challenge od razu przestają pasować. Plaintextu w dashboardzie nie widać.

### Nowe binarki na stronie testowej

Uruchom `python3.13 publish_test_release.py` według [`MONSTERRF_TEST_RELEASE.md`](MONSTERRF_TEST_RELEASE.md). Skrypt sprawdza cztery profile, publikuje Pages i aktualizuje wszystkie istniejące rekordy R2. Nowe płytki lub zmiana keystore wymagają pełnego wydania przez `universal_flasher.py build-release` i `import_web_release.py`. Blob secrets na Pages nie leży.

### Czego nie robić

- Nie `git push` managed UI na GitHub `main`.
- Nie wdrażać nazw bez `-test`.
- Nie włączać publicznego dostępu do R2.
- Nie wkładać `licenses.json`, plaintext keystore ani `proofKey` do Pages.

Produkcja, gdy sprzęt będzie zaakceptowany: Worker `janos-update` z `SITE_ORIGIN = https://elpadrino26.github.io`, `updateApi` w `update-config.mjs` na ten Worker, dopiero potem push frontu.

---

## Python — `universal_flasher.py`

Katalog: `/Users/jan/kod/thin/janos_subghz_lib/tools/licensing`. Zależność: `cryptography`, esptool z ESP-IDF (`partner_tool.find_esptool()`). Na macOS port `tty.*` jest podmieniany na `cu.*`.

```sh
python3.13 universal_flasher.py collect \
  --port /dev/cu.usbmodemXXXX --out device.json

python3.13 universal_flasher.py flash \
  --port /dev/cu.usbmodemXXXX \
  --release releases/keystore-164-20261201-r2 \
  --firmware monster \
  --radio discrete

python3.13 universal_flasher.py flash \
  --port /dev/cu.usbmodemXXXX \
  --release releases/keystore-164-20261201-r2 \
  --firmware mugger \
  --board waveshare-c5
```

`--board`: `monster-c5`, `waveshare-c5`, `xiao-c5`, `xiao-c6`. Bez `--board` skrypt sam wybiera z nazwy w eFuse i rozmiaru flasha. `--check-only` kończy na preflight. `--migrate` wymaga `--backup-dir` i jest jedyną drogą zmiany layoutu monster ↔ mugger.

`build-release` i `check-release` są po stronie właściciela (plaintext keystore, `licenses.json`). Partner odpala `collect` i `flash`. Żadne z nich nie pali eFuse.

### `flash` krok po kroku

1. **Monster: konsola 115200.** DTR i RTS zgaszone przy otwarciu, żeby sam `open()` nie zresetował płytki w trakcie bootu. Pętla pisze `get_radio` co 1,5 s, aż przyjdzie `[RADIO] END` i (`BOARD READY` albo brak markerów bootu — konsola była już gotowa). Potem `download`. Na końcu `esptool chip-id` przy 115200 i `--before no-reset` musi dostać odpowiedź ROM. Sam log `Rebooting into download mode` nie wystarcza.
2. **Mugger** tego kroku nie ma. Płytka ma już być w download mode (BOOT).
3. **Tożsamość.** `chip-id` / eFuse summary: MAC, BLK1, `BLOCK_USR_DATA` (r), `BLOCK_KEY0` (s). ECDSA na kluczu z `components/janos_security/include/license_keys.h`. Nazwa płytki z `BLOCK_KEY1`.
4. **Rozmiar flasha.** `flash-id`. Gdy esptool pisze Unknown, gęstość jest czytana z SFDP. Baud preflight Monster jest wymuszony na 115200. Mugger zostaje na `--baud` (domyślnie 460800).
5. **Release lokalny.** Obrazy i blob JNS1 z katalogu `--release`, nie z sieci. Blob odszyfrowany tym samym kluczem co w przeglądarce. Zły layout bez `--migrate` przerywa przed jakimkolwiek zapisem.
6. **Radio.** Monster: `--radio discrete|capa`. Gdy flagi nie ma, a layout na chipie jest już monster i to nie migracja, wartość jest czytana z NVS (`namespace radio`, klucz `module`: 0 = discrete, 1 = capa) narzędziem IDF `nvs_tool.py` (`IDF_PATH`). Inaczej błąd. Mugger przyjmuje tylko `discrete` albo brak flagi.
7. **Backup** zanim cokolwiek zostanie skasowane: NVS i secrets, przy `--migrate` cały flash. Katalog `flash-backups/<MAC>-<czas>/` z `backup.json` i SHA-256. Uprawnienia katalogu `0700`, plików `0600`.
8. **Zapis.**
   - Monster, `flash_monster_session`: jedna sesja stubu. Start 115200. `--flash-baud 460800` (domyślne `auto` zostaje przy 115200) robi `change_baud` i odczyt tablicy partycji jako próbę. Zła próba przerywa **przed** erase. Potem kasowany jest region secrets i otadata (albo cały flash przy migracji), `write_flash` firmware ze kompresją, secrets bez kompresji, opcjonalnie przywrócony NVS, `verify_flash`. Reset to `watchdog_reset`. Rozłączenie USB w trakcie resetu jest oczekiwane.
   - Mugger: `erase-region` secrets (albo `erase-flash` przy migracji), jeden `write-flash` (DIO, 80m, rozmiar 4 MB) bootloadera, tablicy, aplikacji i secrets, osobno NVS gdy był przywracany, `verify-flash` każdego zakresu. C5 kończy `watchdog-reset` (`reset_c5_into_firmware`). C6 kończy `hard-reset`.
9. **Konsola 115200, do 30 s na otwarcie portu.** `verify_console`:
   - Monster i podane `--radio`: `set_radio <discrete|capa>` musi zwrócić `[RADIO] END` i nie `[RADIO] failed`, potem `get_radio` musi pokazać `module=` tej samej wartości.
   - Oba firmware: `subghz_selftest`, marker `[SELFTEST_END]`, linia `KeeLoq keystore N-keys ... (n=<N>) OK` musi mieć `N` z `manifest.json` → `keystore_entries`.

Python **nie** wysyła `reboot` ani `subghz_status`. Reset po zapisie robi esptool (watchdog / hard reset), a nie komenda UART.

### Różnice, o które łatwo się potknąć

| | Web | Python |
|---|---|---|
| Skąd firmware | Pages + blob z Workera | katalog `--release` |
| Baud zapisu | 460800, sam spadek do 115200 | Monster: 115200, 460800 tylko `--flash-baud 460800` po udanej próbie tablicy. Mugger: 460800 |
| Odczyt tablicy na Muggerze | pominięty (wiszący FLASH_READ w esptool-js) | normalny `read-flash` esptoola |
| Reset po zapisie | Monster C5: LP WDT, Mugger: USB-JTAG albo RTS/EN; potem komendy | watchdog (C5) albo hard reset (C6) |
| Monster po starcie | ponawiaj `get_radio`, `set_radio`, potwierdź `get_radio`, `subghz_status`, `sd_status` | `set_radio` + `get_radio` + `subghz_selftest` |
| Mugger po starcie | prompt `mugger>`, tylko `subghz_status` | tylko `subghz_selftest` |
| Warunek sukcesu konsoli | `[SUBGHZ_STATUS] mode=Idle` | selftest i liczba kluczy |
| Backup / migracja | brak | jest |
| NVS | nietknięty | backup, przy migracji tego samego layoutu przywracany |

Konsola UART i ROM nie mogą trzymać portu jednocześnie. Przed web flasherem zamknij `idf.py monitor` / `screen`.
