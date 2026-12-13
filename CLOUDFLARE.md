# Cloudflare — co jest czym w tym deploymencie

To jest **testowy** web flasher JanosRF. Działa w Chrome/Edge przez Web Serial.
Produkcyjny adres z planu (`https://elpadrino26.github.io/janosrf-web-flasher/`) **jeszcze nie jest podpięty** pod ten updater — tam nadal stary ręczny flasher.

Żywa strona testowa:

**https://janos-flasher-test.pages.dev/**

---

## Konta

| Co | Kto |
|---|---|
| Cloudflare | `janosrf@proton.me`, account id `ed225eb1a5d4371ce2a007793b910a29` |
| Subdomena workers.dev | `janosrf` → `*.janosrf.workers.dev` |
| GitHub (stary Pages) | `elpadrino26/janosrf-web-flasher` — **nie używany** przez nowy updater, dopóki nie zrobimy push na `main` |

W Cloudflare logujesz się na konto **janosrf**, nie na GitHuba.

---

## Kod na dysku Maca

| Ścieżka | Co to |
|---|---|
| `/Users/jan/kod/janosrf-web-flasher` | Strona, Worker, testy. Nowe pliki są lokalnie, często jeszcze nie na `git push`. |
| `/Users/jan/kod/thin/janos_subghz_lib/tools/licensing` | CLI `universal_flasher.py`, importer, wydanie firmware, `licenses.json`. |

Importer pełnych wydań: `tools/licensing/import_web_release.py`.
Pierwotne wydanie: `tools/licensing/releases/keystore-164-20261201-r2/`. Aktualne wydanie testowej strony: `web-20261209-dce547521e13`, przygotowane przez [`publish_test_release.py`](publish_test_release.py).

---

## Mapa Cloudflare (to, co naprawdę istnieje)

```
Konto janosrf
│
├── Pages:  janos-flasher-test
│           https://janos-flasher-test.pages.dev
│           • HTML/JS flashera
│           • publiczne binarki firmware
│
├── Worker: janos-update-test
│           https://janos-update-test.janosrf.workers.dev
│           • POST /challenge
│           • POST /update
│           • secret CHALLENGE_KEY
│           • CORS tylko z pages.dev
│
├── R2:     janos-private-updates-test
│           obiekty devices/<MAC>-<signatureId>.json
│           • proofKey (HMAC)
│           • hashe wszystkich profili firmware
│           • zaszyfrowany blob secrets (JNS1)
│
├── D1:     janos-update-challenges-test
│           tabela spent_challenges
│           • zużyte tokeny challenge (~2 min, cron czyści)
│
└── KV:     puste — flasher go nie używa
```

Nazwy **bez** `-test` (`janos-update`, `janos-private-updates`, `janos-update-challenges`) są w `worker/wrangler.toml` jako szablon produkcji. **Nie są utworzone ani wdrożone.**

---

## Co jest czym, jednym zdaniem

- **Pages** = publiczna strona + publiczne `bootloader` / tablica / `app.bin`.
- **Worker** = prywatne API: „czy to Lab5?” i wydanie blobu secrets.
- **R2** = szafka z JSON-em per płytka (MAC + podpis z eFuse). Public access wyłączony.
- **D1** = jednorazowe challenge’e, żeby nie dało się powtórzyć tego samego proofa.
- **KV** = nic.

Licencja na chipie **nie wybiera** Monster vs Mugger. To robi user na stronie. Licencja tylko mówi: ta płytka jest Lab5.

---

## Skąd biorą się binarki

Przeglądarka **nie** woła Workera po firmware. Ściąga je z Pages, z tego samego origin co strona:

```
https://janos-flasher-test.pages.dev/releases/web-20261209-dce547521e13/<profil>/bootloader.bin
https://janos-flasher-test.pages.dev/releases/web-20261209-dce547521e13/<profil>/partition-table.bin
https://janos-flasher-test.pages.dev/releases/web-20261209-dce547521e13/<profil>/app.bin
```

`app.bin` to opakowany **`projectZero.bin`** (Monster) albo **`mugger.bin`**. Na Pages nie ma nazwy `projectZero.bin`.

W dashboardzie: **Workers & Pages → `janos-flasher-test`**.

Na dysku te same pliki:

`/Users/jan/kod/thin/janos_subghz_lib/tools/licensing/web_test_state/public-releases/web-20261209-dce547521e13/<profil>/app.bin`

Blob secrets **nie** leży obok `app.bin`. Jest w R2, w JSON-ie płytki, i wraca tylko przez `POST /update` po HMAC.

NVS i stary secrets z chipa **nie idą przez Cloudflare**. Chrome ich też nie zrzuca na dysk.

---

## Jak wygląda jeden flash

1. User na stronie wybiera **MonsterRF** albo **Mugger**, potem port USB.
2. Chrome (esptool-js, 115200) czyta z eFuse: MAC, `blk1`, podpis `r||s`.
3. ECDSA na wpiętym kluczu publicznym JanOS. Zły podpis → `Not a Lab5 board?`
4. Chip + rozmiar flasha + wybór usera → profil:

   | Wybór | Sprzęt | Profil |
   |---|---|---|
   | MonsterRF | ESP32-C5, 8 lub 16 MB | `monster-c5` |
   | Mugger | ESP32-C5, 4 MB | `mugger-waveshare-c5` |
   | Mugger | ESP32-C5, 8 MB | `mugger-xiao-c5` |
   | Mugger | ESP32-C6, 4 MB | `mugger-xiao-c6` |

5. `POST /challenge` → Worker podpisuje challenge.
6. Chrome liczy HMAC z podpisu chipa (`janos-web-update-auth-v1`) i woła `POST /update`.
7. Worker bierze `devices/<MAC>-<signatureId>.json` z R2. Brak rekordu albo zły proof → znowu `Not a Lab5 board?`
8. Chrome ściąga trzy biny z Pages dla wybranego profilu, sprawdza SHA-256 z JSON-a Workera, odszyfrowuje blob secrets kluczem z eFuse.
9. Zapis: bootloader, tablica, na Monsterze kasowanie otadata, sloty aplikacji, nowy blob secrets. Potem MD5, reset i sprawdzenie konsoli (`subghz_status`, `mode=Idle`; na Monsterze również `set_radio`, `get_radio` i `sd_status` z odpowiedzią `SD_OK`).

Jeśli na chipie jest już tablica monster, a user kliknął Mugger (albo odwrotnie), flash jest wstrzymany. Migracja layoutu to operacja serwisowa, nie ta strona.

CORS: Worker puszcza **tylko** Origin `https://janos-flasher-test.pages.dev`. Unikalny URL deployu (`https://xxxx.janos-flasher-test.pages.dev`) dostałby 403.

---

## Co leży w R2 (prywatne)

Klucz obiektu:

`devices/3844BEA4C8E0-9121a6d6ee2a8e66.json`

`signatureId` = pierwsze 16 hex znaków `sha256(r||s)` z **aktualnego** podpisu na chipie. Ten sam MAC może mieć dwa rekordy (inny podpis w `licenses.json` i inny na eFuse — tzw. candidate). CLI umie spaść na `manifest.candidates[MAC]`; Worker bez rekordu na żywy `signatureId` oddaje 403.

W JSON-ie m.in.:

- `proofKey` — nigdy nie wraca do przeglądarki
- `release.version`, hashe keystore i **hashe obrazów wszystkich czterech profili**
- `blob` — JNS1, ~2.4 KB, nie plaintext keystore

`licenses.json` i plaintext keystore **zostają na Macu** w `tools/licensing/`. Cloudflare ich nie ma.

---

## Gdzie klikać w dashboardzie Cloudflare

Po zalogowaniu na `janosrf`:

| Chcę zobaczyć | Ścieżka |
|---|---|
| Stronę i `app.bin` | Compute → Workers & Pages → **janos-flasher-test** |
| API | Compute → Workers & Pages → **janos-update-test** |
| Secret HMAC serwera | ten Worker → Settings → Variables and Secrets → `CHALLENGE_KEY` (plaintext niewidoczny) |
| JSON płytek | Storage → **R2** → `janos-private-updates-test` → `devices/` |
| Zużyte challenge | Storage → **D1** → `janos-update-challenges-test` |
| KV | Storage → KV → puste, tak ma być |

---

## Limity (dlaczego karta jest, a rachunek nie)

Karta pod R2 jest wymagana przez Cloudflare nawet na darmowym progu.

- **R2:** 10 GB przechowywania / miesiąc, egress darmowy. U nas ~131 JSON-ów po kilka KB.
- **Pages:** statyczne pliki (`app.bin` ~2.6 MB) bez limitu requestów i bandwidth.
- **Workers Free:** 100 000 requestów / dobę. Flash to dwa (`/challenge` + `/update`).
- Twardy limit kasy w Billing → Spend Management tnie **tylko Workers**, nie R2. Budget alert to tylko mail.

---

## Jak odświeżyć test (gdy zmieniasz kod)

Aktualizacja binarek **MonsterRF i Mugger** odbywa się przez skrypt opisany w [`MONSTERRF_TEST_RELEASE.md`](MONSTERRF_TEST_RELEASE.md). Skrypt przygotowuje wydanie, Pages i rekordy R2.

Z katalogu flashera, po `wrangler login` na koncie janosrf:

```sh
# Worker (API)
cd worker
npx wrangler deploy --env test
cd ..

# Sama zmiana kodu strony: użyj stagingu aktualnego wydania z kompletem releases/.
STAGING=/Users/jan/kod/thin/janos_subghz_lib/tools/licensing/web_test_state/runs/web-20261209-dce547521e13/pages
cp index.html advanced.html update-config.mjs update-protocol.mjs \
  device-update.mjs esptool.bundle.mjs esptool.LICENSE "$STAGING/"
npx wrangler pages deploy "$STAGING" \
  --project-name janos-flasher-test --commit-dirty=true
```

Nowe binarki wszystkich czterech profili publikuj przez `python3.13 publish_test_release.py`. Nowe płytki i zmiana keystore wymagają osobnego pełnego wydania w `tools/licensing/`.

Nie wypychaj managed UI na GitHub `main`, dopóki flash na sprzęcie nie jest zaakceptowany. Produkcja: najpierw Worker `janos-update` z `SITE_ORIGIN = https://elpadrino26.github.io`, dopiero potem push Pages.
