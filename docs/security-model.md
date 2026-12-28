# Security Model

> **Status.** This is the design for version 1.0, and parts of it are not in the
> current release. Until 1.0, deploy the server as the
> [Security section of the README](../README.md#security) says.

This document says what Auxiliary Mind protects, whom it protects it from, and
how. Changes to sign-in, the dashboard, file storage and the installer are
checked against it.

To report a problem, see [SECURITY.md](../SECURITY.md).

## 1. What it protects

- **Stored content:** session state, tasks, notes, artifacts and files.
- **The search index**, which holds text copied from that content.
- **The entity graph**, when extraction is turned on: names and relations taken
  from that content.
- **The change log and the audit log**, which show what changed and when.
- **Backups**, which hold the stored content and its history.
- **Secrets:** sign-in keys, access tokens, the database password and the keys
  for optional AI providers.

All of it belongs to one person. There are no roles: whoever is signed in can
read and change everything the tools reach.

## 2. Who it defends against

1. **A web page open in the owner's browser**, which can send requests to
   addresses on the owner's machine.
2. **Another device on the same network.**
3. **The open internet**, when the owner makes the server reachable from it.
4. **A connected client that misbehaves**, or a model misled by text it read.
5. **Someone holding a copy of a backup.**
6. **A compromised dependency or release.**

## 3. What it does not defend against

- **Someone with administrator access to the host.** They can read the files,
  the database and the server's memory. The server does not encrypt what it
  stores; disk encryption on the host covers a lost or stolen disk.
- **The AI provider and the clients the owner connects.** They see whatever they
  are given.
- **The accuracy of stored text.** The server keeps what it is told and does not
  judge whether it is true.
- **Several users sharing one instance.** They would not be separated from each
  other.

## 4. Entry points

| Entry point | Used by | What guards it at 1.0 |
|---|---|---|
| `/mcp` | AI clients | Request checks; a token in `builtin` mode; the external proxy in `proxy` mode; the loopback address in `none` mode |
| Sign-in, registration and token endpoints, with their `.well-known` documents | AI clients and the owner's browser | Public by design, and present only in `builtin` mode. Request checks, attempt limits, a limit on registered clients, exact redirect addresses |
| Setup page | The owner, once | A single-use secret that expires; locks after setup |
| Dashboard | The owner's browser | Its own sign-in session; view and search only |
| File upload and download | A client or browser holding an address | Off by default. A random address that expires within minutes; size limits |
| `/sync/*` | Sync clients | Request checks and its own bearer token. Every request is refused until the owner sets one |
| `/health`, `/health/ready` | Monitoring | Open. They return status, version, uptime and whether storage and embeddings respond, and no stored content |
| Database and embedding ports | The server; the owner on the host | Published on the host's loopback address only; the database also needs its password |
| Operator scripts (export, import, reindex and others) | The owner on the host | Access to the host. They are not reachable over the network |

### Outgoing connections

The server connects only to the services below. It sends no telemetry, usage
statistics or crash reports.

| Connection | When | What it receives |
|---|---|---|
| PostgreSQL | From Tier 2 up | All stored records. Session files and uploaded files stay on disk |
| Embedding server | When search by meaning is set up (Tier 3) | Text of stored content as it is indexed, and search queries |
| Reranker | When configured | The search query and the text of the candidate results |
| Extraction provider: Ollama, or an API the owner chooses | Off by default; only when the owner sets it up | The text to extract from, inside a prompt, and the owner's key for that API |
| The connected client's own model | Only when a client asks for extraction that way | The text to extract from |
| A client's metadata document | During sign-in in `builtin` mode | An ordinary HTTPS request, with nothing from storage |

The bundled embedding and reranking services run on the owner's hardware and
download their models from Hugging Face on first start. The address of each
service comes from configuration, so an owner who points one at a hosted service
sends that text there.

One operator script, `npm run extract-entities`, sends the text of saved
handoffs to the Anthropic API with the owner's key. It runs only when the owner
starts it.

## 5. Controls

### Sign-in mode

One setting with three values decides who signs clients in.

| Mode | Meaning |
|---|---|
| `builtin` | The server signs its owner in. `/mcp` needs a token on every interface, loopback included |
| `proxy` | An external proxy handles sign-in, with the owner's own identity provider behind it |
| `none` | No sign-in, for a server that only its own machine can reach |

An installation that has never set it keeps its earlier behavior, and the server
says so at startup.

### Request checks

1.0 checks requests itself in every mode that is set, and does not rely on a
proxy to do it:

- The `Host` name must be on an allow-list. The two health endpoints are exempt,
  because monitors call them by any name.
- An `Origin` header, when present, must be allowed. Command-line clients
  normally send none.
- `/mcp` takes only JSON.

By default the server listens on loopback. The container listens on all of its
own interfaces, and the ports published on the host decide who can reach it.
Access from another machine goes over HTTPS, which the tunnel or reverse proxy
in front of the server provides.

### Built-in sign-in

Built-in sign-in follows OAuth 2.1 for a single owner. It supports what real
clients need and refuses everything else.

- PKCE is required, with S256 only.
- Authorization codes are short-lived and work once.
- Refresh tokens rotate. A second use of an old one is detected and ends that
  sign-in.
- Tokens are bound to this server's address and can be revoked.
- Redirect addresses match exactly. The one exception is the port of a loopback
  address, which command-line clients choose at run time.
- The server's public address comes from configuration, never from request
  headers.
- Registered clients are limited in number and expire.
- Client metadata documents are fetched over HTTPS only and from public
  addresses only, without following redirects, and with time and size limits.

### Static token

Command-line clients that cannot sign in through a browser can use a fixed
token. The server keeps only its hash and compares in constant time.

### Secrets

- Sign-in tokens are stored as hashes. The owner's password is stored with a
  memory-hard function. Signing keys are in files that only the server can read.
- What the owner supplies through the environment (the database password,
  provider keys and the `/sync` token) is as safe as that environment. Anyone
  who can read the `.env` file or inspect the container can read them.
- If sign-in state cannot be read, requests are refused. Elsewhere the project
  logs a failure and continues with less; sign-in is the one exception.

### First run and recovery

- Setup needs a single-use secret that expires, and locks afterwards.
- Recovery is a command on the host, never a web page.
- Limits on sign-in attempts are designed so that a stranger cannot use them to
  lock the owner out.

### File storage

File storage is optional and off by default.

- A tool hands out a random address that is itself the credential. It expires
  after minutes, and an upload address works once.
- The server keeps only the hash of that address and leaves the address out of
  its log.
- The size of a file and the total space are capped.
- Files are always sent as downloads, never displayed. Their type is read from
  their content, not taken from the sender.

### Pages

- The dashboard shows and searches. It changes nothing that is stored.
- Stored text is shown as text, never as markup.
- Pages have a strict content security policy, cannot be framed, and are
  protected against forms posted from other sites.
- The dashboard has its own session cookie. Client tokens do not open it.

### Stored text is data

A client may hand stored text to a model that follows instructions it finds
there. The server cannot prevent that. It limits the harm and makes it visible:

- Each note can record where its content came from: stated by the owner, decided,
  inferred, fetched or derived. The client supplies this, so it is a label and
  not proof.
- Tools that only read are marked as such, so a client can ask before the others
  run.
- Earlier versions of notes are kept, so a bad change can be found and undone.

### Forgetting

- Hiding and permanent removal are different operations. Hidden content is still
  stored.
- Permanent removal also covers search entries and history, and leaves an audit
  entry without the content.
- Backups made earlier keep what they held.

### Backups

An export contains all stored content, in readable form, and should be kept as
carefully as the data itself. Sign-in keys are left out by default or stored
encrypted. The server uploads backups nowhere.
[backup-restore.md](backup-restore.md) describes the format.

### Releases

- Images are scanned for known vulnerabilities before they are published and
  again when they are released.
- Each release comes with a software bill of materials and its scan report.
- The build's third-party actions are pinned by commit.
- The installer checks what it downloads and creates secrets from the system's
  random source.

### Logs

Logs hold the method, path, status, duration, size and tool name of a request,
and error messages. Request bodies and tokens are not logged. Response bodies
contain stored content; they are logged, shortened, only when the owner turns
that on for debugging.

## 6. Attackers against entry points

| Attacker | Main controls | What risk remains |
|---|---|---|
| A web page in the owner's browser | `Host` and `Origin` checks, JSON only, sign-in; on the dashboard, its own session and protection against forms from other sites | A browser fault or extension that acts as the owner |
| Another device on the network | Loopback by default; database and embedding ports on loopback; sign-in when the server is opened to the network | In `none` mode, an owner who publishes the port removes the main barrier |
| The open internet | Sign-in by the server or by the proxy, attempt limits, HTTPS in front | A stolen owner password or token; in `proxy` mode, the proxy and identity provider; a leaked file address until it expires |
| A misbehaving client or misled model | Revocable tokens, read-only marks, note origin and versions, separate hide and removal, audit log | It can read everything the tools reach until its access is revoked, and permanent removal is undone only from a backup |
| Someone with a copy of a backup | Sign-in keys left out or encrypted | All stored content is readable unless the owner encrypts the backup |
| A compromised dependency or release | Scans, bill of materials, pinned actions, installer checks | Harmful code that no scanner knows about |

## 7. Rules for changes

A change that adds an entry point, an outgoing connection or a stored secret:

1. updates this file in the same pull request, and
2. adds a test for each control it relies on.
