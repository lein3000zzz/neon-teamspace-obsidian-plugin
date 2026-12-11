import type { BaseStore } from "../sync/index-store";

/** The object store of base texts, keyed by `[pageId, revision]`. */
const STORE = "bases";

function done<T>(request: IDBRequest<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error ?? new Error("IndexedDB refused the request."));
  });
}

function finished(transaction: IDBTransaction): Promise<void> {
  return new Promise((resolve, reject) => {
    transaction.oncomplete = () => resolve();
    transaction.onerror = () =>
      reject(transaction.error ?? new Error("IndexedDB refused the change."));
    transaction.onabort = () =>
      reject(transaction.error ?? new Error("IndexedDB gave up the change."));
  });
}

/**
 * The base texts in IndexedDB, in a database of this device's own: every vault on a desktop
 * shares one origin, and so one set of databases, so the name carries the device's id, which is
 * the vault's own on this device.
 */
export class IndexedDbBases implements BaseStore {
  private opened: Promise<IDBDatabase> | null = null;
  /** Closed as the plugin unloads: nothing opens the database again after. */
  private closed = false;

  constructor(
    private readonly name: string,
    private readonly factory: IDBFactory = indexedDB,
    private readonly ranges: Pick<typeof IDBKeyRange, "bound"> = IDBKeyRange,
  ) {}

  private db(): Promise<IDBDatabase> {
    if (this.closed) return Promise.reject(new Error("The plugin stopped: the bases are closed."));
    if (this.opened === null) {
      const request = this.factory.open(this.name, 1);
      request.onupgradeneeded = () => {
        if (!request.result.objectStoreNames.contains(STORE))
          request.result.createObjectStore(STORE);
      };
      this.opened = done(request);
      this.opened.catch(() => {
        this.opened = null;
      });
    }
    return this.opened;
  }

  async get(pageId: string, revision: string): Promise<string | null> {
    const db = await this.db();
    const value: unknown = await done(
      db
        .transaction(STORE, "readonly")
        .objectStore(STORE)
        .get([pageId, revision]) as IDBRequest<unknown>,
    );
    return typeof value === "string" ? value : null;
  }

  async put(pageId: string, revision: string, markdown: string): Promise<void> {
    const db = await this.db();
    const transaction = db.transaction(STORE, "readwrite");
    transaction.objectStore(STORE).put(markdown, [pageId, revision]);
    await finished(transaction);
  }

  async prune(pageId: string, keep: string | null): Promise<void> {
    const db = await this.db();
    const transaction = db.transaction(STORE, "readwrite");
    const store = transaction.objectStore(STORE);
    // Every key of the page: arrays sort after strings, so `[pageId, []]` is past them all.
    const keys = await done(store.getAllKeys(this.ranges.bound([pageId], [pageId, []])));
    for (const key of keys) {
      if (Array.isArray(key) && key[1] !== keep) store.delete(key);
    }
    await finished(transaction);
  }

  async revisions(pageId: string): Promise<string[]> {
    const db = await this.db();
    const store = db.transaction(STORE, "readonly").objectStore(STORE);
    const keys = await done(store.getAllKeys(this.ranges.bound([pageId], [pageId, []])));
    return keys.flatMap((key) =>
      Array.isArray(key) && typeof key[1] === "string" ? [key[1]] : [],
    );
  }

  /** Closes the database, as the plugin unloads. */
  close(): void {
    this.closed = true;
    void this.opened?.then((db) => db.close()).catch(() => undefined);
    this.opened = null;
  }
}
