type Storable = string | number | boolean | null;

const memoryFallback = new Map<string, string>();

function readRaw(key: string): string | null {
  try {
    if (typeof window !== "undefined" && window.localStorage) {
      return window.localStorage.getItem(key);
    }
  } catch {
    // ignore storage restriction
  }
  return memoryFallback.get(key) ?? null;
}

function writeRaw(key: string, val: string): boolean {
  memoryFallback.set(key, val);
  try {
    if (typeof window !== "undefined" && window.localStorage) {
      window.localStorage.setItem(key, val);
    }
    return true;
  } catch {
    return false;
  }
}

function deleteRaw(key: string): boolean {
  memoryFallback.delete(key);
  try {
    if (typeof window !== "undefined" && window.localStorage) {
      window.localStorage.removeItem(key);
    }
    return true;
  } catch {
    return false;
  }
}

export const storage = {
  async getItem<T = Storable>(key: string, fallback: T): Promise<T> {
    try {
      const raw = readRaw(key);
      if (raw === null) return fallback;
      return JSON.parse(raw) as T;
    } catch {
      return fallback;
    }
  },

  async setItem(key: string, value: Storable): Promise<boolean> {
    try {
      return writeRaw(key, JSON.stringify(value));
    } catch {
      return false;
    }
  },

  async removeItem(key: string): Promise<boolean> {
    return deleteRaw(key);
  },

  async secureGet<T = string | null>(key: string, fallback: T): Promise<T> {
    return storage.getItem<T>(key, fallback);
  },

  async secureSet(key: string, value: Storable): Promise<boolean> {
    return storage.setItem(key, value);
  },

  async secureRemove(key: string): Promise<boolean> {
    return storage.removeItem(key);
  },
};
