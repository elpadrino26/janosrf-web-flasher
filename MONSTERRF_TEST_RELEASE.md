# Publikacja binarek MonsterRF i Mugger na stronie testowej

Skrypt [`publish_test_release.py`](publish_test_release.py) publikuje cztery profile na **https://janos-flasher-test.pages.dev/**. Domyślne źródła:

| Profil | Katalog z binarkami |
| --- | --- |
| `monster-c5` | `/Users/jan/kod/thin/projectZero_thin/ESP32C5/binaries-esp32c5` |
| `mugger-waveshare-c5` | `/Users/jan/kod/Mugger/waveshare-c5-minikit` |
| `mugger-xiao-c5` | `/Users/jan/kod/Mugger/xiaoc5` |
| `mugger-xiao-c6` | `/Users/jan/kod/Mugger/xiaoc6` |

Skrypt używa istniejących prywatnych rekordów R2 jako źródła `blob` i `proofKey`. Zmienia w nich tylko wersję wydania oraz hashe publicznych obrazów. **Keystore musi pozostać bez zmian.** Nie dotyka produkcyjnego GitHub Pages ani Workera.

## Uruchomienie

Z katalogu tego repozytorium:

```sh
python3.13 publish_test_release.py --dry-run
python3.13 publish_test_release.py --dry-run-cloud
python3.13 publish_test_release.py
```

Pierwsze polecenie sprawdza lokalne obrazy i listę kluczy urządzeń. Drugie dodatkowo pobiera i sprawdza bieżące rekordy R2, tworzy katalog stagingowy, ale niczego nie publikuje. Trzecie publikuje Pages, porównuje przez HTTPS wszystkie 12 nowych binarek i pliki strony z lokalnymi plikami, aktualizuje rekordy R2 i odczytuje je ponownie. Na koniec wykonuje próbę `/challenge` → `/update` i sprawdza, czy Worker zwraca nową wersję.

Przed uruchomieniem musisz być zalogowany we Wranglerze na konto **janosrf@proton.me** (ID `ed225eb1a5d4371ce2a007793b910a29`). Jeśli skrypt zgłosi problem z logowaniem:

```sh
cd worker
npx wrangler login
cd ..
```

Na tym komputerze `worker/node_modules/.bin/wrangler` jest już zainstalowany. Gdyby go brakowało, wykonaj `cd worker && npm ci`.

## Stan i wznowienie

Domyślny katalog stanu to `/Users/jan/kod/thin/janos_subghz_lib/tools/licensing/web_test_state`, **poza repozytorium strony**. Zawiera listę kluczy R2, kopie rekordów sprzed publikacji, obrazy poprzednich wydań i pliki nowego deploymentu. Nie publikuj tego katalogu ani nie dodawaj go do Git.

Przy pierwszym uruchomieniu lista kluczy jest pobierana z istniejącej kopii `/tmp/janos-r2-all` (obecnie **131** plików). Jeżeli kopia została usunięta, wskaż inną pełną kopię prywatnych rekordów przez `--record-keys-dir /ścieżka/do/katalogu`. Skrypt używa z niej tylko nazw plików, a treść rekordów zawsze odczytuje z R2. Przy kolejnych uruchomieniach korzysta z zachowanej listy w katalogu stanu.

Wersja wydania składa się z daty UTC i skrótu wszystkich 12 obrazów. Ponowne uruchomienie z tymi samymi binarkami w tym samym dniu wznawia tę samą wersję. Jeżeli wysyłka R2 przerwie się w połowie, uruchom polecenie ponownie. Pages zachowuje wówczas obrazy starego i nowego wydania.

## Kontrola i cofnięcie

Po komunikacie `SUCCESS` otwórz **https://janos-flasher-test.pages.dev/** w Chrome lub Edge i odśwież stronę. Skrypt potwierdza dostępność binarek, rekordów i odpowiedź Workera w chmurze. Próbę flashowania i start firmware na fizycznej płytce wykonaj osobno.

Jeżeli chcesz przywrócić poprzednie rekordy R2, użyj wersji wypisanej przez skrypt. Kopia znajduje się w `web_test_state/runs/<wersja>/previous-records/`:

```sh
STATE=/Users/jan/kod/thin/janos_subghz_lib/tools/licensing/web_test_state
VERSION=web-YYYYMMDD-xxxxxxxxxxxx
for file in "$STATE/runs/$VERSION/previous-records"/*.json; do
  worker/node_modules/.bin/wrangler r2 object put \
    "janos-private-updates-test/devices/${file##*/}" --remote --file "$file"
done
```

Stare binarki zostają na Pages, więc po przywróceniu rekordów adresy poprzedniego wydania nadal działają. Nowe urządzenia lub zmiana keystore wymagają osobnego procesu przygotowania licencji i pełnego wydania.
