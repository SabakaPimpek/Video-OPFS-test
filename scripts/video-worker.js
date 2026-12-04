importScripts("opfs-store.js");

const DOWNLOAD_CHUNK_SIZE = 4 * 1024 * 1024;
const DOWNLOAD_CHUNK_RETRIES = 8;
const DOWNLOAD_RETRY_BASE_MS = 800;

let storePromise = null;

function getStore() {
  if (!storePromise) {
    storePromise = createOpfsStore();
  }

  return storePromise;
}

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
    setTimeout(resolve, ms);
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
  self.postMessage({
    type: "progress",
    video,
    loaded,
    bytesTotal: total
  });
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
  const store = await getStore();
  const existingFile = await store.get(video.name);

  if (!existingFile) {
    return null;
  }

  if (video.size != null) {
    return existingFile.size === video.size ? existingFile : null;
  }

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
  return fetch(url, {
    cache: "no-store",
    headers: {
      Range: `bytes=${offset}-${end}`
    }
  });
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

async function ensureVideo(video) {
  const store = await getStore();
  const existingFile = await getLocalVideoFile(video);

  if (existingFile) {
    console.log("Film dostępny lokalnie:", video.name, "(opfs)");
    return existingFile;
  }

  try {
    return await downloadResumableToOpfs(store, video);
  } catch (error) {
    throw new Error(quotaMessage(video.name, error));
  }
}

const api = {
  async kind() {
    const store = await getStore();
    return store.kind;
  },

  async has(name) {
    const store = await getStore();
    return store.has(name);
  },

  async get(name) {
    const store = await getStore();
    return store.get(name);
  },

  async getSize(name) {
    const store = await getStore();
    return store.getSize(name);
  },

  async list() {
    const store = await getStore();
    return store.list();
  },

  async delete(name) {
    const store = await getStore();
    return store.delete(name);
  },

  getLocalVideoFile,
  ensureVideo
};

self.onmessage = async event => {
  const { id, method, args = [] } = event.data || {};

  if (id == null || typeof method !== "string") {
    return;
  }

  try {
    const handler = api[method];

    if (typeof handler !== "function") {
      throw new Error(`Nieznana metoda workera: ${method}`);
    }

    const result = await handler(...args);
    self.postMessage({ id, result });
  } catch (error) {
    self.postMessage({
      id,
      error: {
        name: error?.name || "Error",
        message: error?.message || String(error)
      }
    });
  }
};
