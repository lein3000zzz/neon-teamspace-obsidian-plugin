/** A sync engine over the memory vault and the fake Neon, with timers the test runs by hand. */

import { MemoryBases } from "../../src/sync/index-store";
import { PathLinks } from "../../src/sync/links";
import { SyncEngine, type SyncApi, type SyncSettings, type Timers } from "../../src/sync/engine";
import type { FirstSyncPlan, SyncProgress } from "../../src/sync/result";
import { MemoryStateFiles, StateStore } from "../../src/sync/state";
import { FakeNeon } from "./neon";
import { MemoryVault } from "./vault";

/** Timers that fire when the test says time has passed. */
export class ManualTimers implements Timers {
  private next = 1;
  private readonly pending = new Map<number, { at: number; callback: () => void }>();
  now = 1_765_000_000_000;

  setTimeout(callback: () => void, ms: number): number {
    const id = this.next;
    this.next += 1;
    this.pending.set(id, { at: this.now + ms, callback });
    return id;
  }

  clearTimeout(id: number): void {
    this.pending.delete(id);
  }

  /** Moves time on, firing what falls due. */
  advance(ms: number): void {
    this.now += ms;
    for (const [id, timer] of [...this.pending]) {
      if (timer.at <= this.now) {
        this.pending.delete(id);
        timer.callback();
      }
    }
  }
}

export interface Harness {
  neon: FakeNeon;
  vault: MemoryVault;
  engine: SyncEngine;
  bases: MemoryBases;
  files: MemoryStateFiles;
  timers: ManualTimers;
  settings: SyncSettings;
  plans: FirstSyncPlan[];
  /** What the first sync's question answers. */
  answer: { yes: boolean };
  /** Whether the root folder may be connected, as an empty one may at first connect. */
  root: { empty: boolean };
  /** The progress the engine told of. */
  progress: SyncProgress[];
  /** Whether the device holds a connection: without, the engine has no client of Neon. */
  connected: { yes: boolean };
  /** What the engine waits on before it reads the vault: nothing, unless a test says so. */
  ready: { wait: () => Promise<void> };
  /** A new engine over the same vault, state and bases: the plugin started again. */
  restart(): SyncEngine;
  /**
   * The app quits: from now on nothing reaches the vault or the state, as a process killed
   * mid-sync leaves them. `restart` brings it back.
   */
  kill(): never;
  workspace: string;
  teamspace: string;
}

/** A workspace, Acme, with a teamspace, General, and an engine to sync it into `Neon`. */
export function harness(
  options: {
    neon?: FakeNeon;
    vault?: MemoryVault;
    device?: string;
    /** The vault's `data.json`, which a sync tool carries between devices, for its sync mark. */
    shared?: { mark: string | null };
  } = {},
): Harness {
  const neon = options.neon ?? new FakeNeon();
  const workspace = neon.workspaceList[0]?.id ?? neon.addWorkspace("Acme");
  const teamspace =
    neon.teamspaceList.get(workspace)?.[0]?.id ?? neon.addTeamspace(workspace, "General");
  const vault = options.vault ?? new MemoryVault();
  const bases = new MemoryBases();
  const files = new MemoryStateFiles();
  const timers = new ManualTimers();
  vault.now = () => timers.now;
  const settings: SyncSettings = {
    server: "https://neon.example.com",
    root: "Neon",
    attachments: "_attachments",
    workspaces: [workspace],
    syncs: true,
  };
  const plans: FirstSyncPlan[] = [];
  const answer = { yes: true };
  const root = { empty: true };
  const progress: SyncProgress[] = [];
  const connected = { yes: true };
  const ready = { wait: () => Promise.resolve() };
  let refs = 0;
  const make = (): SyncEngine =>
    new SyncEngine({
      api: (): SyncApi | null => (connected.yes ? neon : null),
      vault,
      links: new PathLinks(() => [...vault.files.keys()]),
      states: new StateStore(files, options.device ?? "device-1"),
      bases,
      settings: () => settings,
      lineBreaks: () => "hard",
      claimRoot: () => Promise.resolve(root.empty),
      onProgress: (entry) => progress.push(entry),
      confirmFirstSync: (plan) => {
        plans.push(plan);
        return Promise.resolve(answer.yes);
      },
      timers,
      now: () => timers.now,
      newRef: () => {
        refs += 1;
        return `ref-${refs}`;
      },
      sleep: () => Promise.resolve(),
      vaultReady: () => ready.wait(),
      ...(options.shared === undefined
        ? {}
        : {
            mark: {
              read: () => options.shared!.mark,
              write: (mark: string) => {
                if (!dead) options.shared!.mark = mark;
                return Promise.resolve();
              },
            },
          }),
    });
  const result: Harness = {
    neon,
    vault,
    engine: make(),
    bases,
    files,
    timers,
    settings,
    plans,
    answer,
    root,
    progress,
    connected,
    ready,
    workspace,
    teamspace,
    restart: () => {
      dead = false;
      vault.beforeChange = null;
      result.engine.stop();
      result.engine = make();
      return result.engine;
    },
    kill: () => {
      dead = true;
      vault.beforeChange = () => {
        throw new Error("The app quit.");
      };
      throw new Error("The app quit.");
    },
  };
  let dead = false;
  const write = files.write.bind(files);
  files.write = (name, text) => (dead ? Promise.resolve() : write(name, text));
  // The bases, a store of their own, stop with the app too.
  const put = bases.put.bind(bases);
  const prune = bases.prune.bind(bases);
  bases.put = (...args) => (dead ? Promise.resolve() : put(...args));
  bases.prune = (...args) => (dead ? Promise.resolve() : prune(...args));
  return result;
}

/**
 * The SHA-256 digests under way. Node works out a Web Crypto digest on a thread of its own, so
 * it settles on no promise a test can drain, and may settle after a timer set later: the stamp
 * an event handler takes, or the checksum of a state save, can outlast a turn of the loop.
 */
const digests = new Set<Promise<ArrayBuffer>>();
const subtle = globalThis.crypto.subtle;
const digest = subtle.digest.bind(subtle);
subtle.digest = (algorithm, data) => {
  const done = digest(algorithm, data);
  digests.add(done);
  const forget = (): void => {
    digests.delete(done);
  };
  done.then(forget, forget);
  return done;
};

/** Waits for the engine's event handling, which runs on promises and on SHA-256 digests. */
export async function settle(): Promise<void> {
  do {
    for (let i = 0; i < 20; i += 1) await Promise.resolve();
    await Promise.allSettled([...digests]);
    await new Promise((resolve) => setTimeout(resolve, 0));
  } while (digests.size > 0);
}
