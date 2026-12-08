/**
 * Enough of IndexedDB, in memory, for the base store's tests: one version, object stores with
 * keys given on `put`, `get`, `put`, `delete` and `getAllKeys` over a key range of array keys.
 * Requests answer on a later turn, as IndexedDB's do.
 */

type Key = string | unknown[];

interface Range {
  lower: unknown[];
  upper: unknown[];
}

class FakeRequest<T> {
  result!: T;
  error: DOMException | null = null;
  onsuccess: (() => void) | null = null;
  onerror: (() => void) | null = null;
  onupgradeneeded: (() => void) | null = null;

  answer(result: T, upgrade = false): void {
    setTimeout(() => {
      this.result = result;
      if (upgrade) this.onupgradeneeded?.();
      this.onsuccess?.();
    }, 0);
  }
}

class FakeStore {
  constructor(
    private readonly data: Map<string, { key: Key; value: unknown }>,
    private readonly transaction: FakeTransaction,
  ) {}

  get(key: Key): FakeRequest<unknown> {
    const request = new FakeRequest<unknown>();
    request.answer(this.data.get(JSON.stringify(key))?.value);
    return request;
  }

  put(value: unknown, key: Key): FakeRequest<Key> {
    this.transaction.writes.push(() => this.data.set(JSON.stringify(key), { key, value }));
    const request = new FakeRequest<Key>();
    request.answer(key);
    return request;
  }

  delete(key: Key): FakeRequest<undefined> {
    this.transaction.writes.push(() => this.data.delete(JSON.stringify(key)));
    const request = new FakeRequest<undefined>();
    request.answer(undefined);
    return request;
  }

  getAllKeys(range: Range): FakeRequest<Key[]> {
    const request = new FakeRequest<Key[]>();
    const keys = [...this.data.values()]
      .map((entry) => entry.key)
      .filter((key) => Array.isArray(key) && key[0] === range.lower[0]);
    request.answer(keys);
    return request;
  }
}

class FakeTransaction {
  readonly writes: Array<() => void> = [];
  oncomplete: (() => void) | null = null;
  onerror: (() => void) | null = null;
  onabort: (() => void) | null = null;
  error: DOMException | null = null;

  constructor(private readonly data: Map<string, { key: Key; value: unknown }>) {
    // It commits once the requests made in it have answered.
    setTimeout(() => {
      setTimeout(() => {
        for (const write of this.writes) write();
        this.oncomplete?.();
      }, 0);
    }, 0);
  }

  objectStore(): FakeStore {
    return new FakeStore(this.data, this);
  }
}

class FakeDatabase {
  readonly stores = new Map<string, Map<string, { key: Key; value: unknown }>>();
  readonly objectStoreNames = { contains: (name: string) => this.stores.has(name) };

  createObjectStore(name: string): void {
    this.stores.set(name, new Map());
  }

  transaction(name: string): FakeTransaction {
    return new FakeTransaction(this.stores.get(name)!);
  }

  close(): void {}
}

/** An IndexedDB of databases in memory. */
export class FakeIndexedDb {
  readonly databases = new Map<string, FakeDatabase>();

  open(name: string): FakeRequest<FakeDatabase> {
    const request = new FakeRequest<FakeDatabase>();
    const known = this.databases.get(name);
    const db = known ?? new FakeDatabase();
    this.databases.set(name, db);
    request.result = db;
    request.answer(db, known === undefined);
    return request;
  }
}

export const fakeRanges = {
  bound: (lower: unknown[], upper: unknown[]): Range => ({ lower, upper }),
};
