// React bindings: a Provider holding the client `openClient` returns, and hooks typed from the
// app's own collection and command definitions. Every read is `useSyncExternalStore`.
import type { AnyApplier, Client, Collections, DataOf, Key } from "@tideline/client";
import type { RowRef, Scope, Uuid } from "@tideline/protocol";
import {
  createContext,
  createElement,
  useCallback,
  useContext,
  useSyncExternalStore,
  type ReactNode,
} from "react";

/** A row of `kind` with its data typed. */
export interface TypedRow<Kind extends string, Data> extends RowRef {
  kind: Kind;
  data: Data;
}

/** A read of a collection: `loaded` is false until the rows asked for are on hand. */
export interface TypedRead<Kind extends string, Data> {
  loaded: boolean;
  rows: readonly TypedRow<Kind, Data>[];
}

// shortcut: the local store exists only in the browser, so a server render shows nothing
// loaded and an offline, idle status; hydrate-from-server data would need a server snapshot API.
const SERVER_READ = { loaded: false, rows: [] };
const SERVER_STATUS = { online: false, pending: 0, error: undefined };

/** Each prefetch promise that rejected, and why, for a suspended render to throw. */
const failed = new WeakMap<Promise<void>, unknown>();

/**
 * Makes the Provider and hooks for one app from its definitions: the same `collections` and
 * `appliers` it opens the client with, so a collection's rows and a command's args are typed.
 */
export function createTideline<
  C extends Collections,
  Appliers extends Record<string, AnyApplier>,
>(definitions: { collections: C; appliers: Appliers }) {
  const Context = createContext<Client | null>(null);

  function useClient() {
    const client = useContext(Context);
    if (!client) throw new Error("tideline hooks must be used inside <Provider>.");
    return client;
  }

  /** Holds `client`, which must be opened with every collection these hooks are typed by. */
  function Provider({ client, children }: { client: Client; children?: ReactNode }) {
    for (const kind of Object.keys(definitions.collections))
      if (!Object.hasOwn(client.collections, kind))
        throw new Error(`The client was opened without the collection "${kind}".`);
    return createElement(Context.Provider, { value: client }, children);
  }

  /**
   * Every row of `kind`, or those `key` names, pending commands' effects included, and whether
   * they are on hand: the first render of a kind still on disk is not loaded, never empty.
   * Re-renders when it changes. With `suspend`, suspends to the nearest `<Suspense>` until
   * loaded (an on-demand kind read without a key never loads: give it a key).
   */
  function useCollection<Kind extends keyof C & string>(
    kind: Kind,
    key?: Key,
    options?: { suspend?: boolean },
  ): TypedRead<Kind, DataOf<C, Kind>> {
    const client = useClient();
    const collection = client.store.collection(kind);
    // The store holds whatever the server sent; the definition is the app's word for it.
    const read = useSyncExternalStore(
      collection.subscribe,
      () => collection.read(key),
      () => SERVER_READ,
    ) as TypedRead<Kind, DataOf<C, Kind>>;
    // A failed load settles the promise too: React renders again and, still not loaded, waits
    // for the retry's promise. A refused set keeps its one rejected promise: its error goes to
    // the error boundary.
    if (options?.suspend && !read.loaded) {
      const loading = client.prefetch(kind, key);
      if (failed.has(loading)) throw failed.get(loading);
      loading.catch((error: unknown) => failed.set(loading, error));
      throw loading;
    }
    return read;
  }

  /** Runs `name`: the result shows at once, the promise gives the command id once queued. */
  function useCommand<Name extends keyof Appliers & string>(name: Name) {
    const { commands } = useClient();
    return useCallback(
      (
        scope: Scope,
        args: Parameters<Appliers[Name]>[1],
        options?: { base_versions?: RowRef[] },
      ): Promise<Uuid> => commands.run(scope, name, args as Record<string, unknown>, options),
      [commands, name],
    );
  }

  /** Online, how many commands wait for the server, and why the last sync failed. */
  function useSyncStatus() {
    const client = useClient();
    return useSyncExternalStore(client.subscribe, client.status, () => SERVER_STATUS);
  }

  return { Provider, useCollection, useCommand, useSyncStatus };
}
