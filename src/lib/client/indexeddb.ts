const DB_NAME = 'safelink_local_db';
const DB_VERSION = 1;

export interface CachedDeviceConfig {
  deviceId: string;
  deviceName: string;
  silentSosLabel: string;
  fallbackRecipientPhone: string | null;
  hasTestRecipient: boolean;
  updatedAt: string;
}

export interface CachedLocationReading {
  latitude: number;
  longitude: number;
  accuracy_meters: number | null;
  captured_at: string;
}

export interface LocalSosEvent {
  event_id: string;
  idempotency_key: string;
  local_state:
    | 'created_local'
    | 'server_received'
    | 'pending_cancel_window'
    | 'cancelled_false_alarm'
    | 'alert_sent_confirmed'
    | 'not_yet_sent'
    | 'safe_reported';
  server_status: string | null;
  trigger_type: 'hold_button' | 'manual_button' | 'silent_sos' | 'test_sos';
  is_test_mode: boolean;
  is_silent_mode: boolean;
  location: CachedLocationReading | null;
  client_created_at: string;
  server_received_at: string | null;
  dispatch_at: string | null;
  updated_at: string;
}

function openDatabase(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    if (typeof window === 'undefined' || !('indexedDB' in window)) {
      reject(new Error('IndexedDB unavailable'));
      return;
    }

    const request = window.indexedDB.open(DB_NAME, DB_VERSION);
    request.onupgradeneeded = () => {
      const db = request.result;
      if (!db.objectStoreNames.contains('kv')) {
        db.createObjectStore('kv');
      }
      if (!db.objectStoreNames.contains('sos_events')) {
        db.createObjectStore('sos_events', { keyPath: 'event_id' });
      }
    };
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error ?? new Error('Failed to open IndexedDB'));
  });
}

async function kvSet<T>(key: string, value: T): Promise<void> {
  const db = await openDatabase();
  return new Promise((resolve, reject) => {
    const tx = db.transaction('kv', 'readwrite');
    tx.objectStore('kv').put(value, key);
    tx.oncomplete = () => {
      db.close();
      resolve();
    };
    tx.onerror = () => {
      db.close();
      reject(tx.error ?? new Error('IndexedDB write failed'));
    };
  });
}

async function kvGet<T>(key: string): Promise<T | null> {
  const db = await openDatabase();
  return new Promise((resolve, reject) => {
    const tx = db.transaction('kv', 'readonly');
    const req = tx.objectStore('kv').get(key);
    req.onsuccess = () => {
      db.close();
      resolve((req.result as T | undefined) ?? null);
    };
    req.onerror = () => {
      db.close();
      reject(req.error ?? new Error('IndexedDB read failed'));
    };
  });
}

export async function saveDeviceConfig(config: CachedDeviceConfig): Promise<void> {
  try {
    await kvSet('device_config', config);
  } catch {
    // Best-effort offline cache
  }
}

export async function loadDeviceConfig(): Promise<CachedDeviceConfig | null> {
  try {
    return await kvGet<CachedDeviceConfig>('device_config');
  } catch {
    return null;
  }
}

export async function saveLatestLocation(reading: CachedLocationReading): Promise<void> {
  try {
    await kvSet('latest_location', reading);
  } catch {
    // Best-effort offline cache
  }
}

export async function loadLatestLocation(): Promise<CachedLocationReading | null> {
  try {
    return await kvGet<CachedLocationReading>('latest_location');
  } catch {
    return null;
  }
}

export async function saveLocalSosEvent(event: LocalSosEvent): Promise<void> {
  try {
    const db = await openDatabase();
    await new Promise<void>((resolve, reject) => {
      const tx = db.transaction('sos_events', 'readwrite');
      tx.objectStore('sos_events').put(event);
      tx.oncomplete = () => {
        db.close();
        resolve();
      };
      tx.onerror = () => {
        db.close();
        reject(tx.error ?? new Error('IndexedDB SOS write failed'));
      };
    });
  } catch {
    // Do not throw if storage quota is blocked in private browsing
  }
}
