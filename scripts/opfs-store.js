const OPFS_PROBE_NAME = ".__signage_opfs_probe__";

async function getOpfsRoot() {
  if (!navigator.storage?.getDirectory) {
    throw new Error("Ta przeglądarka nie obsługuje OPFS.");
  }

  return navigator.storage.getDirectory();
}

async function probeOpfsWritable(root) {
  const handle = await root.getFileHandle(OPFS_PROBE_NAME, {
    create: true
  });

  try {
    const writable = await handle.createWritable();
    await writable.close();
  } finally {
    await root.removeEntry(OPFS_PROBE_NAME).catch(() => {});
  }
}

function createOpfsStoreFromRoot(root) {
  return {
    kind: "opfs",

    async has(name) {
      try {
        const handle = await root.getFileHandle(name);
        const file = await handle.getFile();
        return file.size > 0;
      } catch (error) {
        if (error.name === "NotFoundError") {
          return false;
        }

        throw error;
      }
    },

    async get(name) {
      try {
        const handle = await root.getFileHandle(name);
        const file = await handle.getFile();

        if (file.size === 0) {
          return null;
        }

        return file;
      } catch (error) {
        if (error.name === "NotFoundError") {
          return null;
        }

        throw error;
      }
    },

    async getSize(name) {
      try {
        const handle = await root.getFileHandle(name);
        const file = await handle.getFile();
        return file.size;
      } catch (error) {
        if (error.name === "NotFoundError") {
          return 0;
        }

        throw error;
      }
    },

    // Strumień HTTP → OPFS. SyncAccessHandle + okresowy flush: po zerwaniu
    // sieci zostają już zapisane bajty i następne pobranie wznawia od offsetu.
    async appendFromStream(name, stream, offset = 0, options = {}) {
      const flushEvery = options.flushEvery ?? 1024 * 1024;
      const onProgress = options.onProgress;
      const handle = await root.getFileHandle(name, {
        create: true
      });

      if (typeof handle.createSyncAccessHandle !== "function") {
        throw new Error(
          "Ta przeglądarka nie obsługuje synchronicznego zapisu OPFS w workerze."
        );
      }

      const access = await handle.createSyncAccessHandle();

      try {
        if (access.getSize() !== offset) {
          access.truncate(offset);
        }

        let writtenAt = offset;
        let sinceFlush = 0;
        const reader = stream.getReader();

        while (true) {
          const { done, value } = await reader.read();

          if (done) {
            break;
          }

          if (!value?.byteLength) {
            continue;
          }

          const wrote = access.write(value, { at: writtenAt });
          writtenAt += wrote;
          sinceFlush += wrote;

          if (sinceFlush >= flushEvery) {
            access.flush();
            sinceFlush = 0;
            onProgress?.(writtenAt);
          }
        }

        access.flush();
        onProgress?.(writtenAt);
        return writtenAt;
      } finally {
        try {
          access.flush();
        } catch {
          // ignore — close i tak zwalnia uchwyt
        }

        access.close();
      }
    },

    async delete(name) {
      try {
        await root.removeEntry(name);
      } catch (error) {
        if (error.name !== "NotFoundError") {
          throw error;
        }
      }
    },

    async list() {
      const items = [];

      for await (const [name, handle] of root.entries()) {
        if (handle.kind !== "file" || name === OPFS_PROBE_NAME) {
          continue;
        }

        const file = await handle.getFile();
        items.push({ name, size: file.size });
      }

      return items;
    }
  };
}

async function createOpfsStore() {
  const root = await getOpfsRoot();
  await probeOpfsWritable(root);
  return createOpfsStoreFromRoot(root);
}
