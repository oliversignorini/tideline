"use client";

import { collection, openClient, type ApplierTx, type Client } from "@tideline/client";
import { createTideline } from "@tideline/react";
import { useEffect, useState, type ReactNode } from "react";

/**
 * tideline in the browser, written by `tideline init`. This file is yours: one collection per synced
 * kind, one applier per command, and `TidelineSync` around the pages that read them.
 */

/** An example row as the browser holds it. TODO: the shape your server's rows hook sends. */
export interface Item {
  title: string;
  created_at: string;
}

export const collections = { item: collection<Item>() };
type Tx = ApplierTx<typeof collections>;

/** Each command's instant local result; the server's answer replaces it. */
export const appliers = {
  // Pure: the caller stamps id and created_at when it makes the command.
  "items.create": (tx: Tx, args: { id: string; title: string; created_at: string }) =>
    tx.put("item", args.id, { title: args.title, created_at: args.created_at }),
};

/** Where `tideline init` mounted the server's routes. */
export const TIDELINE_URL = "__TIDELINE_URL__";

/** Bump it when a collection's shape changes: every browser drops its copy and pulls again. */
export const SCHEMA_HASH = "1";

export const { Provider, useCollection, useCommand, useSyncStatus } = createTideline({
  collections,
  appliers,
});

/** Opens this user's local copy of `scopes` and keeps it synced; `fallback` shows until it opens. */
export function TidelineSync({
  userId,
  scopes,
  fallback,
  children,
}: {
  userId: string;
  scopes: string[];
  fallback: ReactNode;
  children: ReactNode;
}) {
  const [client, setClient] = useState<Client>();
  const [failed, setFailed] = useState<string>();
  const key = scopes.join(",");
  useEffect(() => {
    let opened: Client | undefined;
    let gone = false;
    void openClient({
      // One local database per user and scopes: a shared browser never shows one user another's data.
      name: `tideline-${userId}-${key}`,
      schemaHash: SCHEMA_HASH,
      url: TIDELINE_URL,
      scopes: key.split(","),
      collections,
      appliers,
    }).then(
      (c) => {
        if (gone) c.close();
        else setClient((opened = c));
      },
      // No IndexedDB (a private window in some browsers), or no Web Locks (not https or localhost).
      (error: unknown) => setFailed(error instanceof Error ? error.message : String(error)),
    );
    return () => {
      gone = true;
      opened?.close();
    };
  }, [userId, key]);

  if (failed) return <p role="alert">The offline copy did not open: {failed}</p>;
  if (!client) return fallback;
  return <Provider client={client}>{children}</Provider>;
}
