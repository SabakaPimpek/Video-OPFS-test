# Dokumentacja techniczna — kiosk w WebView

Krótki opis, jak ta strona trzyma filmy lokalnie, synchronizuje playlistę i odtwarza je bez mostków JS–Android.

## Problem

Kiosk na **Android WebView** ma działać offline po wstępnym pobraniu, bez natywnego magazynu plików i bez `JavascriptInterface`. Lista filmów przychodzi z JSON (lokalnego lub zdalnego). Pliki MP4 są dociągane z sieci i zostają w **OPFS** (Origin Private File System). Odtwarzanie idzie przez `URL.createObjectURL(File)`, bez Service Workera i bez Cache API.

Host Android nie jest częścią tego repozytorium — tu jest tylko warstwa web.

## Magazyn: OPFS w Web Workerze

| Mechanizm | Do czego | Dlaczego tu |
| --- | --- | --- |
| **OPFS** (`navigator.storage.getDirectory` + `createWritable`) | Duże pliki, zapis chunkami z Range | Jedyny backend. Plik da się odczytać jako `File` i podać do `<video>` jako blob URL. |
| **Web Worker** (`scripts/video-worker.js`) | Pobieranie + zapis OPFS poza wątkiem UI | Sync i Range download nie blokują odtwarzania / zegara. |
| **IndexedDB** | Małe rekordy, metadane | **Nie** na wielogigabajtowe MP4. |
| **Cache API / Service Worker** | — | **Usunięte.** Filmy i app shell nie idą przez SW. |

Implementacja OPFS: `scripts/opfs-store.js` (ładowane w workerze przez `importScripts`). RPC z okna: `scripts/video-storage.js`. Pobieranie Range + resume: w workerze.

Przy starcie `scripts/index.js` wyrejestrowuje ewentualne legacy Service Workery i czyści stare cache’e Workbox / Cache API.

## Detekcja możliwości

Backend to wyłącznie OPFS. Worker przy pierwszym użyciu robi probe zapisu (`.__signage_opfs_probe__`). Brak API / stary Chromium (~przed 102) → błąd w panelu diagnostycznym, bez fallbacku.

Panel diagnostyczny pokazuje backend **OPFS (worker)**, `navigator.storage.estimate()` (usage/quota), wynik `persist()` i postęp sync.

## Format playlisty i sync

Jakość z `?quality=1080|2160` (domyślnie 2160) → `playlist-1080.json` / `playlist-2160.json`.

```json
{
  "version": 1,
  "updatedAt": "2026-10-17T12:00:00Z",
  "videos": [
    {
      "id": "cityhall",
      "url": "https://cdn.example.com/CityHall_3840x2160_4k.mp4",
      "name": "CityHall_3840x2160_4k.mp4",
      "size": 123456789
    }
  ]
}
```

Wymagane: `name`, `url`. `id` opcjonalne (domyślnie `name`). `size` opcjonalne — gdy jest, lokalny plik o innym rozmiarze jest pobierany ponownie.

Algorytm (`startPlaylistSync`, co 5 minut i przy starcie):

1. Pobierz JSON (`fetch` z `cache: "no-store"`). Udany wynik trafia do `localStorage`.
2. Przy błędzie sieci: kopia z `localStorage`, a jeśli jej nie ma — lista plików już w OPFS.
3. **Gdy jest sieć:** usuń lokalne filmy, których nie ma na liście (`name`).
4. Dla każdego wpisu: jeśli plik jest i `size` się zgadza — użyj lokalnego; w przeciwnym razie dociągnij w workerze (`ensureVideo`, Range + resume).
5. Player dostaje gotową listę (`id`/`name`).
6. Po pierwszym gotowym filmie `play()` startuje sam (muted + playsinline). Klik w stronę to fallback polityki autoplay.

Kodeki na Androidzie: **H.264 + AAC w MP4**.

## Gapless: dwa elementy `<video>`

W `index.html` są `playerA` i `playerB`. Jeden jest `active` (widoczny), drugi ładuje następny klip.

Przy `ended` aktywnego: następny ma już źródło (blob URL), `currentTime = 0`, `play()`, ewentualnie `requestVideoFrameCallback`, potem zamiana klas CSS. Stary player jest pauzowany. Przy jednej pozycji na liście ten sam klip odtwarza się od zera.

Źródło zawsze z OPFS (przez workera → `File` → blob URL), nigdy bezpośrednio z sieci w `<video src>`.

## Uruchomienie

### Lokalnie (Chrome)

Strona musi iść z **http(s) origin** (OPFS i Worker nie działają z `file://`). Przykład:

```bash
npx --yes serve .
```

Otwórz origin w Chrome. Panel „Diagnostyka” powinien pokazać **OPFS (worker)**. Playlista z repo wskazuje na `video/*.mp4`.

Offline: po pełnym sync wyłącz sieć (DevTools) i odśwież — powinny grać już zapisane pliki.

### Android WebView

1. Serwuj stronę przez **HTTPS** (lub zaufany origin kiosku).
2. Włącz JavaScript. **Bez** `JavascriptInterface` — ta aplikacja go nie potrzebuje.
3. Aktualny System WebView z Play (OPFS od Chromium ~102+).
4. Filmy: H.264/AAC MP4. Autoplay: `muted` + `playsinline` w HTML.
5. Na urządzeniu sprawdź panel: backend, persist, quota, autoplay.

## Znane limity

- **`persist()` nie jest gwarancją.** Aplikacja woła `navigator.storage.persist()`; Chrome/WebView może odmówić.
- **Quota.** Duże 4K szybko zapełniają limit originu. Brak miejsca to czytelny błąd (`QuotaExceededError`) w panelu.
- **4K.** Dekodowanie zależy od SoC i WebView.
- **Bez SW.** Offline app shell wymaga, żeby WebView trzymał stronę w pamięci / własnym cache hosta — ta warstwa web tego nie cache’uje.
- **Autoplay.** Jeśli polityka zablokuje `play()`, wystarczy klik (listener na `window`).
- **Probe OPFS** nie oznacza, że quota wystarczy na wszystkie klipy — to tylko test zapisu.
