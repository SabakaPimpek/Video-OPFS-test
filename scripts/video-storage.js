// Baza aplikacji z URL skryptu — działa na GitHub Pages nawet bez trailing slash.
const SIGNAGE_APP_BASE = new URL(
  "../",
  document.currentScript?.src || location.href
).href;

window.SIGNAGE_APP_BASE = SIGNAGE_APP_BASE;

const videoWorker = new Worker(
  new URL("scripts/video-worker.js?v=3", SIGNAGE_APP_BASE).href
);

let nextRequestId = 0;
const pendingRequests = new Map();

videoWorker.addEventListener("message", event => {
  const data = event.data;

  if (!data || typeof data !== "object") {
    return;
  }

  if (data.type === "progress") {
    window.dispatchEvent(
      new CustomEvent("signage-playlist-progress", {
        detail: {
          video: data.video,
          status: "downloading",
          loaded: data.loaded,
          bytesTotal: data.bytesTotal
        }
      })
    );
    return;
  }

  const { id, result, error } = data;

  if (id == null || !pendingRequests.has(id)) {
    return;
  }

  const { resolve, reject } = pendingRequests.get(id);
  pendingRequests.delete(id);

  if (error) {
    const err = new Error(error.message || "Błąd workera wideo");
    err.name = error.name || "Error";
    reject(err);
    return;
  }

  resolve(result);
});

videoWorker.addEventListener("error", event => {
  const message = event.message || "Nieobsługiwany błąd Web Workera wideo";

  for (const { reject } of pendingRequests.values()) {
    reject(new Error(message));
  }

  pendingRequests.clear();
});

function callVideoWorker(method, args = []) {
  return new Promise((resolve, reject) => {
    const id = (nextRequestId += 1);
    pendingRequests.set(id, { resolve, reject });
    videoWorker.postMessage({ id, method, args });
  });
}

function withPageAbsoluteUrl(video) {
  return {
    ...video,
    url: new URL(video.url, SIGNAGE_APP_BASE).href
  };
}

function getVideoStore() {
  return {
    kind: "opfs",

    has(name) {
      return callVideoWorker("has", [name]);
    },

    get(name) {
      return callVideoWorker("get", [name]);
    },

    getSize(name) {
      return callVideoWorker("getSize", [name]);
    },

    list() {
      return callVideoWorker("list");
    },

    delete(name) {
      return callVideoWorker("delete", [name]);
    }
  };
}

async function getLocalVideoFile(video) {
  return callVideoWorker("getLocalVideoFile", [withPageAbsoluteUrl(video)]);
}

async function ensureVideo(video) {
  return callVideoWorker("ensureVideo", [withPageAbsoluteUrl(video)]);
}

async function getVideoFromOPFS(video) {
  return ensureVideo(video);
}

async function getLocalVideoURL(video) {
  const file = await ensureVideo(video);
  return URL.createObjectURL(file);
}
