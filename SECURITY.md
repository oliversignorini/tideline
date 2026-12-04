# Security

## Reporting a vulnerability

Report it privately through GitHub: [Security → Report a vulnerability](https://github.com/oliversignorini/tideline/security/advisories/new). Please don't open a public issue.

Say what you found, how to reproduce it and which package and version it affects. You'll get an answer within a week.

## Supported versions

The latest release. tideline is pre-1.0: fixes ship as a new patch version, not as backports.

## What counts

tideline sits between a browser and a host app's data, so these are in scope:

- a client reading or changing rows in a scope the host's hooks refused;
- a client seeing a row the host's row hook left out;
- a command running twice, or a rejected command's writes surviving;
- anything that lets one user's local copy reach another user in the same browser.

Who may read or write a scope is decided by the host app's own hooks. A hook that answers wrongly is a bug in that app, not in tideline.
