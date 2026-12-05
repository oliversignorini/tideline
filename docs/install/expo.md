# Add tideline to an Expo app

An Expo app keeps its copy in SQLite instead of IndexedDB. The server side is unchanged: follow [keel.md](keel.md) or [skiff.md](skiff.md) for the adapter, and point the phone at the same route. This page covers only what differs on the phone.

Unlike the keel and skiff guides, this one is not replayed on a fresh app (there is no Expo template yet). What is checked: `packages/client/src/client.test.ts` opens a client on this driver, with no Web Locks and no BroadcastChannel as on React Native, and syncs a command through it.

## 1. Install the packages

```sh
npx expo install @tideline/client @tideline/react expo-sqlite
```

Add `@tideline/*` to the app's Dependabot config as one group, as the [keel](keel.md) and [skiff](skiff.md) guides do, and read [Upgrading](upgrading.md) before a bump: a phone keeps its old client until the person installs the new build.

## 2. Pass the SQLite driver to `openClient`

`openClient` takes a `storage` driver; without one it opens IndexedDB, which React Native doesn't have. Give tideline a database of its own: the driver wraps each write in `BEGIN..COMMIT` on that connection, so an app transaction open on it would break that.

```tsx
import { openClient, openSqliteStorage, type Client } from '@tideline/client'
import { fetch } from 'expo/fetch'
import { openDatabaseAsync } from 'expo-sqlite'

import { appliers, collections, SCHEMA_HASH } from './tideline'

export async function openNotes(userId: string, token: string): Promise<Client> {
  // One database per user, as in the browser.
  const db = await openDatabaseAsync(`tideline-notes-${userId}.db`)
  return openClient({
    name: `notes-${userId}`,
    schemaHash: SCHEMA_HASH,
    storage: await openSqliteStorage(db),
    // An absolute URL: there is no page origin to resolve a relative one against.
    url: 'https://app.example.com/api/tideline',
    headers: { authorization: `Bearer ${token}` },
    // expo/fetch streams the response body, which the live stream reads.
    fetch,
    scopes: [userId],
    collections,
    appliers,
  })
}
```

`client.close()` closes the database too. The rest (the `Provider`, `useCollection`, `useCommand`) is the same as the React section of the web guides.

## What is different off the browser

- **One client, no tabs.** The SQLite driver says only one process opens its database, so `openClient` leads at once with no Web Locks and tells no other tab (React Native has neither). Open one client per database in the app. A browser page without Web Locks (not a secure context) refuses to open instead.
- **Online state.** The default `network` reads `navigator.onLine`, which React Native doesn't set, so it always counts as online and a failed round just retries. Pass `network` (`{ online, subscribe }`) backed by `@react-native-community/netinfo` to sync the moment the phone comes back.
- **Globals the client uses:** `crypto.getRandomValues` (command ids; add `react-native-get-random-values` at the app's entry if your runtime lacks it), `structuredClone` and `TextDecoder`. Check them on your Expo SDK before relying on it.
