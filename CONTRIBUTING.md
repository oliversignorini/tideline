# Contributing

Thanks for looking. tideline is young and maintained by one person, so the most useful things right now are bug reports with a way to reproduce them, and questions about anything the docs leave unclear. Open an [issue](https://github.com/oliversignorini/tideline/issues) before a large change, so we agree on the shape first.

## Setup

You need Node 22.18+, pnpm, [uv](https://docs.astral.sh/uv/) (for the Django adapter) and Docker (for the Laravel adapter and the Supabase demo).

```sh
pnpm bootstrap   # pnpm install, plus uv sync in adapters/django
pnpm check       # lint and typecheck everything
pnpm test        # unit tests, every package
```

`AGENTS.md` lists every command and what lives in each folder. It is written for coding agents and is just as accurate for people.

## The rules that matter

- **The protocol is the contract.** A behaviour change lands in [`docs/protocol.md`](docs/protocol.md) and the conformance suite first, then in the client and every adapter. Every adapter must pass the suite: `pnpm conformance <base-url>`.
- **An adapter never decides who may see or change a row.** It asks the host app's hooks.
- **Test first for logic.** No test that only restates the code.
- **Decisions are written down.** A choice that shapes the design gets a numbered entry in [`docs/architecture/decisions.md`](docs/architecture/decisions.md). Domain words are in [`GLOSSARY.md`](GLOSSARY.md).

## Pull requests

1. Branch from `beta` and open the pull request into `beta`. `main` only moves at a release.
2. Use [conventional commits](https://www.conventionalcommits.org/): `fix(client): ...`, `feat(django): ...`.
3. If you changed a package, add a changeset: `pnpm changeset`, one line for the changelog. Docs-only and test-only changes don't need one.
4. Run `pnpm check` and the tests you touched before you ask for a review.

Until 1.0, a change that breaks the protocol bumps the minor version; anything else bumps the patch. All packages share one version. How a release happens: [`docs/releasing.md`](docs/releasing.md).

## Security

Don't open a public issue for a vulnerability. See [SECURITY.md](SECURITY.md).

## License

By contributing you agree that your work is released under the [MIT license](LICENSE).
