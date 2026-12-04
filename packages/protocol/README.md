# @tideline/protocol

The wire protocol of [tideline](https://github.com/oliversignorini/tideline), local-first sync for the stack you already have: its TypeScript types, JSON schema, an in-memory reference server and the conformance suite every server adapter must pass.

```sh
pnpm add @tideline/protocol
```

| Import                           | What it holds                                               |
| -------------------------------- | ----------------------------------------------------------- |
| `@tideline/protocol`             | The types, `PROTOCOL_VERSION` and `PROTOCOL_HEADER`         |
| `@tideline/protocol/server`      | `createReferenceServer`, `CommandError`                     |
| `@tideline/protocol/conformance` | The conformance suite, to run against an adapter's base URL |
| `@tideline/protocol/demo`        | The notes demo the suite expects an adapter to serve        |

App code rarely imports this package directly: [`@tideline/client`](https://www.npmjs.com/package/@tideline/client) and the server adapters depend on it.

The contract itself is one page: [docs/protocol.md](https://github.com/oliversignorini/tideline/blob/main/docs/protocol.md). The protocol has its own integer version (now 1), apart from the package version.

MIT
