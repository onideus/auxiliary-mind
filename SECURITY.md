# Security Policy

Auxiliary Mind stores one person's notes, tasks and session history, so reports
about how that data is protected are welcome.

## Reporting a problem

Report it privately through GitHub: open the repository's **Security** tab and
choose **Report a vulnerability**, or go straight to
<https://github.com/onideus/auxiliary-mind/security/advisories/new>.

Please do not open a public issue, pull request or discussion for it.

## What helps

- The version, as reported by `/health`.
- How the server is deployed: compose files used, what sits in front of it, and
  which optional parts are turned on.
- The steps to reproduce it, and what someone could do with it.

Leave out your own stored data, tokens and passwords. Made-up records show the
problem just as well.

## What to expect

One person maintains this project, so there is no promised response time.

Fixes are published in a release, together with a GitHub security advisory where
one is warranted. If you want to be credited, say so in the report and give the
name to use.

## Supported versions

Fixes go into the latest release. Please check that the problem is still there
before you report it.

## Scope

In scope: the code in this repository and the container images it publishes.

Problems in a dependency, or in the separate sign-in proxy
([mcp-auth-proxy](https://github.com/sigbit/mcp-auth-proxy)), belong with that
project. If the cause is the way this project uses or configures it, report it
here.

## How the server is protected

[docs/security-model.md](docs/security-model.md) describes what the server
protects, from whom, and with which controls.
