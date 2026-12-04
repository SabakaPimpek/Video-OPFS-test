const DOWNLOAD_CHUNK_SIZE = 4 * 1024 * 1024;
const DOWNLOAD_CHUNK_RETRIES = 8;
const DOWNLOAD_RETRY_BASE_MS = 800;

function matchesExpectedSize(file, expectedSize) {
  if (!file || file.size <= 0) {
    return false;
  }

  if (expectedSize == null) {
    return true;
  }

  return file.size === expectedSize;
}

function quotaMessage(name, error) {
  if (error?.name === "QuotaExceededError") {
    return `Brak miejsca w magazynie przy zapisie ${name}.`;
  }

  return error?.message || String(error);
}

function sleep(ms) {
  return new Promise(resolve => {
    window.setTimeout(resolve, ms);
  });
}

function parseContentRangeTotal(header) {
  if (!header) {
    return null;
  }

  const match = /\/(\d+|\*)\s*$/.exec(header);

  if (!match || match[1] === "*") {
    return null;
  }

  const total = Number(match[1]);
  return Number.isFinite(total) ? total : null;
}

function emitDownloadProgress(video, { loaded, total }) {
  window.dispatchEvent(
    new CustomEvent("signage-playlist-progress", {
      detail: {
        video,
        status: "downloading",
        loaded,
        bytesTotal: total
      }
    })
  );
}

async function probeRemoteSize(url) {
  try {
    const head = await fetch(url, { method: "HEAD", cache: "no-store" });

    if (head.ok) {
      const length = Number(head.headers.get("content-length"));

      if (Number.isFinite(length) && length > 0) {
        return length;
      }
    }
  } catch {
    // HEAD bywa zablokowane — poniżej Range 0-0.
  }

  const probe = await fetch(url, {
    cache: "no-store",
    headers: { Range: "bytes=0-0" }
  });

  if (probe.status === 206) {
    const total = parseContentRangeTotal(probe.headers.get("content-range"));

    if (total != null) {
      return total;
    }
  }

  if (probe.ok) {
    const length = Number(probe.headers.get("content-length"));

    if (Number.isFinite(length) && length > 0) {
      return length;
    }
  }

  return null;
}

async function resolveExpectedSize(video) {
  if (video.size != null && Number.isFinite(video.size) && video.size > 0) {
    return video.size;
  }

  return probeRemoteSize(video.url);
}

async function getLocalVideoFile(video) {
  const store = await getVideoStore();
  const existingFile = await store.get(video.name);

  if (!existingFile) {
    return null;
  }

  if (video.size != null) {
    return existingFile.size === video.size ? existingFile : null;
  }

  // Bez size w JSON: potwierdź kompletność względem serwera, żeby niepełny
  // plik po zerwaniu sieci nie był traktowany jako gotowy.
  try {
    const remoteSize = await probeRemoteSize(video.url);

    if (remoteSize != null) {
      return existingFile.size === remoteSize ? existingFile : null;
    }
  } catch {
    // Offline / błąd probe — zostaw lokalny plik (może być niepełny).
  }

  return existingFile;
}

async function fetchRangeChunk(url, offset, end) {
  const response = await fetch(url, {
    cache: "no-store",
    headers: {
      Range: `bytes=${offset}-${end}`
    }
  });

  return response;
}

async function writeChunkWithRetries(store, name, buffer, offset) {
  let lastError;

  for (let attempt = 1; attempt <= DOWNLOAD_CHUNK_RETRIES; attempt += 1) {
    try {
      return await store.writeBytes(name, buffer, offset);
    } catch (error) {
      lastError = error;

      if (error?.name === "QuotaExceededError") {
        throw error;
      }

      const delay = DOWNLOAD_RETRY_BASE_MS * 2 ** Math.min(attempt - 1, 4);
      console.warn(
        `Zapis chunka ${name} @${offset} nieudany (${attempt}/${DOWNLOAD_CHUNK_RETRIES}), ponawiam za ${delay} ms.`,
        error
      );
      await sleep(delay);
    }
  }

  throw lastError;
}

async function downloadChunkWithRetries(url, offset, end) {
  let lastError;

  for (let attempt = 1; attempt <= DOWNLOAD_CHUNK_RETRIES; attempt += 1) {
    try {
      const response = await fetchRangeChunk(url, offset, end);

      if (response.status === 206 || (response.status === 200 && offset === 0)) {
        return response;
      }

      throw new Error(`HTTP ${response.status} przy Range ${offset}-${end}`);
    } catch (error) {
      lastError = error;
      const delay = DOWNLOAD_RETRY_BASE_MS * 2 ** Math.min(attempt - 1, 4);
      console.warn(
        `Pobieranie chunka ${offset}-${end} nieudane (${attempt}/${DOWNLOAD_CHUNK_RETRIES}), ponawiam za ${delay} ms.`,
        error
      );
      await sleep(delay);
    }
  }

  throw lastError;
}

async function downloadResumableToOpfs(store, video) {
  let expectedSize = await resolveExpectedSize(video);
  let offset = await store.getSize(video.name);

  if (expectedSize != null && offset > expectedSize) {
    console.warn(
      "Lokalny plik dłuższy niż oczekiwany, zaczynam od zera:",
      video.name,
      offset,
      ">",
      expectedSize
    );
    await store.delete(video.name);
    offset = 0;
  }

  if (expectedSize != null && offset === expectedSize && offset > 0) {
    return store.get(video.name);
  }

  if (offset > 0) {
    console.log(
      "Wznawiam pobieranie:",
      video.name,
      "od",
      offset,
      expectedSize != null ? `/ ${expectedSize}` : ""
    );
  } else {
    console.log("Pobieranie filmu (OPFS, Range):", video.name);
  }

  // Serwer bez Range — jeden strumień (bez resume w środku pipeTo).
  if (offset === 0) {
    const first = await downloadChunkWithRetries(
      video.url,
      0,
      DOWNLOAD_CHUNK_SIZE - 1
    );

    if (first.status === 200) {
      console.warn(
        "Serwer nie obsługuje Range — pełne pobranie bez wznawiania:",
        video.name
      );
      const file = await store.put(video.name, first);

      if (expectedSize != null && !matchesExpectedSize(file, expectedSize)) {
        await store.delete(video.name);
        throw new Error(
          `Zapisany plik ${video.name} ma rozmiar ${file.size} B, oczekiwano ${expectedSize} B`
        );
      }

      return file;
    }

    const total = parseContentRangeTotal(first.headers.get("content-range"));

    if (total != null) {
      expectedSize = total;
    }

    const buffer = await first.arrayBuffer();
    await writeChunkWithRetries(store, video.name, buffer, 0);
    offset = await store.getSize(video.name);
    emitDownloadProgress(video, {
      loaded: offset,
      total: expectedSize
    });
  }

  while (expectedSize == null || offset < expectedSize) {
    const end =
      expectedSize == null
        ? offset + DOWNLOAD_CHUNK_SIZE - 1
        : Math.min(offset + DOWNLOAD_CHUNK_SIZE - 1, expectedSize - 1);

    if (expectedSize != null && offset >= expectedSize) {
      break;
    }

    let response;

    try {
      response = await downloadChunkWithRetries(video.url, offset, end);
    } catch (error) {
      if (offset > 0) {
        console.warn(
          "Range niedostępne przy wznowieniu — od zera:",
          video.name,
          error
        );
        await store.delete(video.name);
        return downloadResumableToOpfs(store, video);
      }

      throw error;
    }

    if (response.status !== 206) {
      throw new Error(
        `Nie można wznowić ${video.name}: serwer zwrócił HTTP ${response.status} dla Range ${offset}-${end}`
      );
    }

    const total = parseContentRangeTotal(response.headers.get("content-range"));

    if (total != null) {
      expectedSize = total;
    }

    const buffer = await response.arrayBuffer();

    if (buffer.byteLength === 0) {
      break;
    }

    const requestedLength = end - offset + 1;
    await writeChunkWithRetries(store, video.name, buffer, offset);
    offset = await store.getSize(video.name);
    emitDownloadProgress(video, {
      loaded: offset,
      total: expectedSize
    });

    if (expectedSize != null && offset >= expectedSize) {
      break;
    }

    // Krótszy chunk bez znanego total → EOF.
    if (expectedSize == null && buffer.byteLength < requestedLength) {
      break;
    }
  }

  const file = await store.get(video.name);

  if (!file) {
    throw new Error(`Brak pliku po pobraniu: ${video.name}`);
  }

  if (expectedSize != null && file.size !== expectedSize) {
    throw new Error(
      `Zapisany plik ${video.name} ma rozmiar ${file.size} B, oczekiwano ${expectedSize} B`
    );
  }

  console.log("Zapisano w OPFS:", video.name, file.size, "B");
  return file;
}

async function downloadToCacheStore(store, video) {
  console.log("Pobieranie filmu (Cache API, bez resume):", video.name);

  let lastError;

  for (let attempt = 1; attempt <= DOWNLOAD_CHUNK_RETRIES; attempt += 1) {
    try {
      const response = await fetch(video.url, { cache: "no-store" });

      if (!response.ok || !response.body) {
        throw new Error(
          `Nie udało się pobrać ${video.name}: HTTP ${response.status}`
        );
      }

      const file = await store.put(video.name, response);

      if (!matchesExpectedSize(file, video.size)) {
        await store.delete(video.name);
        throw new Error(
          `Zapisany plik ${video.name} ma rozmiar ${file.size} B, oczekiwano ${video.size} B`
        );
      }

      console.log("Zapisano w Cache API:", video.name, file.size, "B");
      return file;
    } catch (error) {
      lastError = error;

      if (error?.name === "QuotaExceededError") {
        throw error;
      }

      await store.delete(video.name).catch(() => {});
      const delay = DOWNLOAD_RETRY_BASE_MS * 2 ** Math.min(attempt - 1, 4);
      console.warn(
        `Pobieranie ${video.name} nieudane (${attempt}/${DOWNLOAD_CHUNK_RETRIES}), ponawiam za ${delay} ms.`,
        error
      );
      await sleep(delay);
    }
  }

  throw lastError;
}

async function ensureVideo(video) {
  const store = await getVideoStore();
  const existingFile = await getLocalVideoFile(video);

  if (existingFile) {
    console.log("Film dostępny lokalnie:", video.name, "(" + store.kind + ")");
    return existingFile;
  }

  try {
    if (store.kind === "opfs") {
      return await downloadResumableToOpfs(store, video);
    }

    return await downloadToCacheStore(store, video);
  } catch (error) {
    throw new Error(quotaMessage(video.name, error));
  }
}

async function getVideoFromOPFS(video) {
  return ensureVideo(video);
}

async function getLocalVideoURL(video) {
  const file = await ensureVideo(video);
  return URL.createObjectURL(file);
}
