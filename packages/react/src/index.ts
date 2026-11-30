// React bindings: a Provider holding an open client, and hooks typed from the app's own
// collection and command definitions. Every read is `useSyncExternalStore` on the local store.
// Client-only: no server snapshot, since the local store exists only in the browser.
import type { Applier, Commands, LocalStore, Sync, SyncStatus } from "@tideline/client";
import type { RowRef, Scope, Uuid } from "@tideline/protocol";
import {
  createContext,
  createElement,
  useCallback,
  useContext,
  useSyncExternalStore,
  type ReactNode,
} from "react";

/** What the Provider holds: the pieces `@tideline/client` opens. */
export interface Client {
  store: LocalStore;
  commands: Commands;
  sync: Sync;
}

/** A row of `kind` with its data typed. */
export interface TypedRow<Kind extends string, Data> extends RowRef {
  kind: Kind;
  data: Data;
}

/**
 * Makes the Provider and hooks for one app. `Collections` maps each kind to its row data;
 * `Appliers` is the type of the appliers object passed to `openCommands`, so a command's args
 * are its applier's.
 */
export function createTideline<
  Collections extends Record<string, unknown>,
  Appliers extends Record<string, Applier<never>>,
>() {
  const Context = createContext<Client | null>(null);

  function useClient() {
    const client = useContext(Context);
    if (!client) throw new Error("tideline hooks must be used inside <Provider>.");
    return client;
  }

  function Provider({ client, children }: { client: Client; children?: ReactNode }) {
    return createElement(Context.Provider, { value: client }, children);
  }

  /** Every row of `kind`, pending commands' effects included. Re-renders when it changes. */
  function useCollection<Kind extends keyof Collections & string>(
    kind: Kind,
  ): readonly TypedRow<Kind, Collections[Kind]>[] {
    const collection = useClient().store.collection(kind);
    // The store holds whatever the server sent; the type is the app's word for it.
    return useSyncExternalStore(collection.subscribe, collection.all) as readonly TypedRow<
      Kind,
      Collections[Kind]
    >[];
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
  function useSyncStatus(): SyncStatus {
    const { sync } = useClient();
    return useSyncExternalStore(sync.subscribe, sync.status);
  }

  return { Provider, useCollection, useCommand, useSyncStatus };
}
