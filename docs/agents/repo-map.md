# Repo map

`docs/map/` answers two questions before an edit: what is this thing called in the code, and what else moves if I change it? It is the System map form of [icm-architect](https://github.com/RinDig/icm-architect) (MIT); the full method is its [system-map.md](https://github.com/RinDig/icm-architect/blob/main/references/system-map.md).

## Using one

Find the noun, open what its "Hits" names, then edit. **The code wins**: if the map is wrong, or your change makes it wrong, fix the map in the same PR.

## When a repo needs one

When agents or people change code they can't hold in their head. Not for a dozen files: there `AGENTS.md` is enough. A repo without a map is fine; never add an empty `docs/map/`, a stub card or a placeholder cluster.

## Two sizes

- **Small:** `CONTEXT.md` (nouns by cluster, name collisions) and `effects.md` (what a change hits). Start here. Example: slipway's `docs/map/`.
- **Cards:** for a repo whose nouns outgrow two files. `AGENTS.md` is the catalog (clusters, live / leftover / ghost, name collisions), with one card per noun in `objects/<cluster>/`, copied from `_templates/object.md`. A cluster with no cards yet is a "not written" row in the catalog, not a folder. Example: tectm-v2's `docs/map/`.

## Rules

- **Cite `path:line`** from the repo root for every claim, and stamp each cluster or card with the date and commit it was checked at. Lines drift, so name the symbol too. A map that already cites path and symbol without lines keeps its style.
- **Label what is in force.** _Live_: in force. _Leftover_: present, off the main path; touch only if it is the task. _Ghost_: named somewhere, not wired; don't build against it.
- **Hits / Does not hit, first-order only.** "Does not hit" names the obvious next thing that stays put, and why.
- **Point, don't restate.** Meanings stay in `GLOSSARY.md`, reasons in `docs/adr/`, behaviour in the existing docs. Link to them.
- **A person approves the cluster list** before anything is written.

## Building one

Stop after each slice; a person reads it before the next starts.

1. **Inventory.** Write no files. List the nouns (types, tables, durable files), group them into clusters by the question an editor asks rather than by folder, and mark each live, leftover or ghost. Propose the clusters, the size and the first cluster to fill.
2. **Approval.** The person agrees or changes that list. Ask them what outside the repo depends on it (other repos, scheduled jobs, agents, configs): no search here finds those.
3. **One cluster.** Small form: copy `CONTEXT.md` and `effects.md` from `standards/repo-skeleton/docs/map/` in `oliversignorini/dotfiles`. Card form: start from tectm-v2's catalog and `_templates/object.md`. Fill the cluster that changes most, check every citation and every Hits / Does not hit against the code, and add one line to the repo's `AGENTS.md` pointing at the map.
4. **Cold test.** Give a fresh agent a real change in that cluster and only the map. It should name what the change hits and what it does not. Fix what it got wrong before going on.
5. **The rest**, a cluster or a small batch at a time, checked the same way. A wrong "Hits" costs more than a missing one, so leave out what you did not check.
