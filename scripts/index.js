async function unregisterLegacyServiceWorkers() {
  if (!("serviceWorker" in navigator)) {
    return;
  }

  try {
    const registrations = await navigator.serviceWorker.getRegistrations();

    await Promise.all(
      registrations.map(registration => registration.unregister())
    );

    if (registrations.length) {
      console.log("Wyrejestrowano legacy Service Workery:", registrations.length);
    }
  } catch (error) {
    console.warn("Nie udało się wyrejestrować Service Workera:", error);
  }

  if (!("caches" in window)) {
    return;
  }

  try {
    const keys = await caches.keys();
    await Promise.all(keys.map(key => caches.delete(key)));

    if (keys.length) {
      console.log("Usunięto legacy Cache API:", keys.length);
    }
  } catch (error) {
    console.warn("Nie udało się wyczyścić Cache API:", error);
  }
}

function emitPersistStatus(granted, supported) {
  window.dispatchEvent(new CustomEvent("signage-storage-persist", {
    detail: { granted, supported }
  }));
}

async function enablePersistentStorage() {
  if (!navigator.storage?.persist) {
    console.warn("Persistent Storage nie jest obsługiwany.");
    emitPersistStatus(false, false);
    return false;
  }

  try {
    const alreadyPersistent = await navigator.storage.persisted();

    if (alreadyPersistent) {
      console.log("Dane witryny są już chronione przed automatyczną eksmisją.");
      emitPersistStatus(true, true);
      return true;
    }

    const granted = await navigator.storage.persist();

    console.log(
      granted
        ? "Przyznano trwałe przechowywanie danych."
        : "Przeglądarka nie przyznała trwałego przechowywania danych."
    );

    emitPersistStatus(granted, true);
    return granted;
  } catch (error) {
    console.error("Błąd Persistent Storage:", error);
    emitPersistStatus(false, true);
    return false;
  }
}

void unregisterLegacyServiceWorkers();
enablePersistentStorage();
startPlaylistSync();
