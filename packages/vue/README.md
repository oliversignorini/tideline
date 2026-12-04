# @tideline/vue

Vue bindings for [tideline](https://github.com/oliversignorini/tideline), local-first sync for the stack you already have. A `Provider` and three composables, typed from your own collections and appliers.

```sh
pnpm add @tideline/client @tideline/vue
```

```ts
import { createTideline } from "@tideline/vue";

export const { Provider, useCollection, useCommand, useSyncStatus } = createTideline({
  collections,
  appliers,
});
```

In a component under `Provider`:

```ts
const notes = useCollection("note"); // reads the local copy
const create = useCommand("notes.create"); // shows at once, syncs in the background
const status = useSyncStatus();

create(scope, { id: crypto.randomUUID(), title: "New note" });
```

Mount with a client from [`@tideline/client`](https://www.npmjs.com/package/@tideline/client)'s `openClient`:

```ts
createApp(() => h(Provider, { client }, () => h(App))).mount("#app");
```

Docs: [the repo's README](https://github.com/oliversignorini/tideline#readme)

MIT
