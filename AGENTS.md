# <repo name>

<One paragraph: what this is, who uses it, where it runs.>

## Commands

- Install: `<cmd>`
- Dev: `<cmd>`
- Lint + typecheck: `<cmd>`
- Unit tests: `<cmd>`
- E2E: `<cmd>`

## Layout

<The folders that matter and what lives in each.>

## Rules

- Branch first, from `beta`; PR into `beta`. `beta` is released onto `main` as a tagged release (version tag + changelog). Conventional commits.
- Test first for logic. Run lint, typecheck and the touched tests before you say it is done.
- Domain terms: `GLOSSARY.md`. Decisions: `docs/adr/NNNN-*.md`. See `docs/agents/`.
- Never read or commit secrets; only `.env.example` is tracked.

## Agent skills

- Issue tracker: `docs/agents/issue-tracker.md`
- Triage labels: `docs/agents/triage-labels.md`
- Domain docs: `docs/agents/domain.md`
