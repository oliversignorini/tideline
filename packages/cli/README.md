# @tideline/cli

`tideline init` adds [tideline](https://github.com/oliversignorini/tideline), local-first sync for the stack you already have, to an app.

```sh
pnpm dlx @tideline/cli init
```

It finds the stack (Next.js + Drizzle, or Django with an optional web app beside it) and writes the glue: the routes, the server hooks and a browser file. Then it prints the install command for the packages and the next steps.

- It creates files and appends marked blocks. It never overwrites a file of yours.
- Every hook it writes refuses until you fill it in, so nothing syncs by accident.
- The files are yours afterwards: edit them freely.

| Option                    | What it does                      |
| ------------------------- | --------------------------------- |
| `--stack django\|drizzle` | Skip detection and name the stack |
| `--dry-run`               | Print the plan, write nothing     |

Docs: [the repo's README](https://github.com/oliversignorini/tideline#readme)

MIT
