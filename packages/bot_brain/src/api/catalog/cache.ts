/** TTL と件数の両方を制限し、満杯になったら最後に使ってから最も古い結果を捨てる。 */
export function createCatalogCache<T>(capacity = 512) {
  const entries = new Map<string, { expiresAt: number; value: T }>();

  return {
    get(key: string, now = Date.now()): T | undefined {
      const entry = entries.get(key);
      if (!entry) return undefined;
      entries.delete(key);
      if (entry.expiresAt <= now) return undefined;
      entries.set(key, entry);
      return entry.value;
    },
    set(key: string, value: T, expiresAt: number): void {
      entries.delete(key);
      if (entries.size >= capacity) {
        const oldest = entries.keys().next();
        if (!oldest.done) entries.delete(oldest.value);
      }
      entries.set(key, { expiresAt, value });
    },
  };
}
