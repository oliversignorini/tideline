// Vue bindings, the twin of `@tideline/react`: a Provider component holding the client
// `openClient` returns, and composables typed from the app's own collection and command
// definitions. Every read is a shallow ref kept current by the client's own subscribe.
import type { AnyApplier, Client, Collections, DataOf, Key, SyncStatus } from "@tideline/client";
import type { RowRef, Scope, Uuid } from "@tideline/protocol";
import {
  defineComponent,
  inject,
  onScopeDispose,
  provide,
  shallowRef,
  type InjectionKey,
  type PropType,
  type Ref,
} from "vue";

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

// shortcut: the local store exists only in the browser, and unlike the React bindings these
// read it during setup, so they have no server render; a Nuxt page would need a server snapshot.

/** A ref holding `read()`, updated whenever `subscribe` calls back, until the scope ends. */
function track<T>(read: () => T, subscribe: (listener: () => void) => () => void) {
  const value = shallowRef(read());
  onScopeDispose(subscribe(() => (value.value = read())));
  return value as Readonly<Ref<T>>;
}

/**
 * Makes the Provider and composables for one app from its definitions: the same `collections`
 * and `appliers` it opens the client with, so a collection's rows and a command's args are typed.
 */
export function createTideline<
  C extends Collections,
  Appliers extends Record<string, AnyApplier>,
>(definitions: { collections: C; appliers: Appliers }) {
  const key: InjectionKey<Client> = Symbol("tideline");

  function useClient() {
    const client = inject(key, null);
    if (!client) throw new Error("tideline composables must be used inside <Provider>.");
    return client;
  }

  /**
   * Holds `client`, which must be opened with every collection these composables are typed by.
   * shortcut: read once when each component sets up, so a new `client` needs a remount (give the
   * Provider a `:key`); re-subscribing on a swap waits until an app swaps clients.
   * A missing collection throws in setup, so Vue hands it to `app.config.errorHandler` rather than up.
   */
  const Provider = defineComponent({
    name: "TidelineProvider",
    props: { client: { type: Object as PropType<Client>, required: true } },
    setup(props, { slots }) {
      for (const kind of Object.keys(definitions.collections))
        if (!Object.hasOwn(props.client.collections, kind))
          throw new Error(`The client was opened without the collection "${kind}".`);
      provide(key, props.client);
      return () => slots.default?.();
    },
  });

  /**
   * Every row of `kind`, or those `key` names, pending commands' effects included, and whether
   * they are on hand: the first render of a kind still on disk is not loaded, never empty.
   * Updates when it changes.
   */
  function useCollection<Kind extends keyof C & string>(kind: Kind, key?: Key) {
    const collection = useClient().store.collection(kind);
    // The store holds whatever the server sent; the definition is the app's word for it.
    return track(() => collection.read(key), collection.subscribe) as Readonly<
      Ref<TypedRead<Kind, DataOf<C, Kind>>>
    >;
  }

  /** Runs `name`: the result shows at once, the promise gives the command id once queued. */
  function useCommand<Name extends keyof Appliers & string>(name: Name) {
    const { commands } = useClient();
    return (
      scope: Scope,
      args: Parameters<Appliers[Name]>[1],
      options?: { base_versions?: RowRef[] },
    ): Promise<Uuid> => commands.run(scope, name, args as Record<string, unknown>, options);
  }

  /** Online, how many commands wait for the server, and why the last sync failed. */
  function useSyncStatus(): Readonly<Ref<SyncStatus>> {
    const client = useClient();
    return track(client.status, client.subscribe);
  }

  return { Provider, useCollection, useCommand, useSyncStatus };
}
