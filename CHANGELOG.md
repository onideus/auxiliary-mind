# Changelog

All notable changes to this project will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

Before 1.0, a minor version may contain breaking changes. Releases up to 0.14.0 were published under the project's former name, Context Library. Tool names are the ones each version shipped with; nine of them changed in 0.14.0.

## [Unreleased]

### Changed

- **Breaking:** The project is now Auxiliary Mind, and the names an installation depends on changed with it. ([#375](https://github.com/onideus/auxiliary-mind/pull/375))

  | | Old | New |
  |---|---|---|
  | Image | `ghcr.io/onideus/context-library` | `ghcr.io/onideus/auxiliary-mind` |
  | Compose service and container | `context-library` | `auxiliary-mind` |
  | `SERVER_NAME` default | `context-library` | `auxiliary-mind` |
  | `POSTGRES_DB` default | `context_library` | `auxiliary_mind` |
  | `POSTGRES_USER` default | `cl` | `auxmind` |

  An existing database keeps its old database and user names, so choose one of the three routes in [Upgrading from Context Library](docs/upgrading-from-context-library.md) before you start the new version: keep the old names, export and import, or rename in place. Then start once with `docker compose up -d --remove-orphans`, because the old container still holds the port.
- **Action needed:** Anything of your own that reaches the server by its old container name, such as a reverse proxy or another compose file, must use `auxiliary-mind`. The Postgres, embedding, reranker and tunnel containers are renamed in the same way. ([#375](https://github.com/onideus/auxiliary-mind/pull/375))
- `npm run export` names its files `auxiliary-mind-*.tar.gz`. Files exported under the old name still import. ([#375](https://github.com/onideus/auxiliary-mind/pull/375))

## [0.14.0] - 2026-11-04

### Added

- `ENTITY_TOOLS` decides whether the six entity tools are offered to clients: `true`, `false`, or `auto` (the default), which offers them when extraction or graph search is configured. ([#350](https://github.com/onideus/auxiliary-mind/pull/350))
- `npm run reindex` rebuilds the search index for tasks, notes and artifacts. Handoffs are included only when you ask for them, and the command exits with an error if anything could not be indexed. ([#339](https://github.com/onideus/auxiliary-mind/pull/339), [#342](https://github.com/onideus/auxiliary-mind/pull/342))
- The server sends clients a short set of instructions on how its tools fit together. ([#357](https://github.com/onideus/auxiliary-mind/pull/357))
- Setup guides for LM Studio and for Open WebUI with a local model. The Roo Code guide is gone. ([#326](https://github.com/onideus/auxiliary-mind/pull/326))

### Changed

- **Action needed:** Nine tools have new names. Update prompts, scripts and permission lists that use an old one. ([#339](https://github.com/onideus/auxiliary-mind/pull/339))

  | Old | New |
  |---|---|
  | `store_handoff` | `create_handoff` |
  | `patch_handoff` | `update_handoff` |
  | `store_artifact` | `create_artifact` |
  | `patch_artifact` | `edit_artifact` |
  | `str_replace_note` | `edit_note` |
  | `browse_entities` | `list_entities` |
  | `entity_relations` | `get_entity_relations` |
  | `run_extraction` | `create_extraction_run` |
  | `compare_extractions` | `compare_extraction_runs` |

- `edit_note` takes a list of edits that are applied together or not at all, as `edit_artifact` does. ([#339](https://github.com/onideus/auxiliary-mind/pull/339))
- **Action needed:** If you use the entity tools without having configured extraction, set `ENTITY_TOOLS=true`. Otherwise they are no longer listed. ([#350](https://github.com/onideus/auxiliary-mind/pull/350))
- Tool descriptions are about half as long, so the tool list takes up much less of a model's context. ([#357](https://github.com/onideus/auxiliary-mind/pull/357))

### Deprecated

- The nine old tool names above. They still work, each call is logged with the name to use instead, and they will be removed later. `LEGACY_TOOL_NAMES=false` turns them off now. ([#339](https://github.com/onideus/auxiliary-mind/pull/339))

### Removed

- **Breaking:** The `reindex` tool. Run `npm run reindex` from a source checkout instead. ([#339](https://github.com/onideus/auxiliary-mind/pull/339))

### Fixed

- Entity extraction through an API, and `npm run extract-entities`, no longer default to a model that has been retired. Both now use `claude-sonnet-5-5` unless you choose another. ([#367](https://github.com/onideus/auxiliary-mind/pull/367), [#368](https://github.com/onideus/auxiliary-mind/pull/368))

## [0.13.0] - 2026-11-01

### Added

- `supersede_note` marks a note as replaced by a newer one. The old note keeps its content and points to its successor. ([#296](https://github.com/onideus/auxiliary-mind/pull/296))
- Notes can expire: `valid_until` sets the date after which a note counts as expired. `list_notes` can filter by status. ([#296](https://github.com/onideus/auxiliary-mind/pull/296))
- `provenance` records where a note's content came from: stated, decided, inferred, fetched or derived. Existing notes show it as not recorded. ([#296](https://github.com/onideus/auxiliary-mind/pull/296))
- Every edit to a note keeps the earlier version. `get_note_history` reads them, `prune_note_history` trims one note, and `NOTE_HISTORY_MAX_VERSIONS` sets a limit for all (default: keep everything). ([#296](https://github.com/onideus/auxiliary-mind/pull/296))
- `update_note` and `supersede_note` accept `expected_version` and refuse the change if the note was edited in the meantime. ([#296](https://github.com/onideus/auxiliary-mind/pull/296))
- `str_replace_note` and `append_note` change part of a note without resending all of it. ([#280](https://github.com/onideus/auxiliary-mind/pull/280))
- `patch_artifact` makes one or more exact-text edits to an artifact, all or none. ([#316](https://github.com/onideus/auxiliary-mind/pull/316))
- `npm run export` and `npm run import` back up and restore a whole installation: database tables and handoff files in one archive. See [Backup, Export & Restore](docs/backup-restore.md). ([#270](https://github.com/onideus/auxiliary-mind/pull/270))
- Each GitHub release comes with a software bill of materials and the image's vulnerability scan report, and its notes give the image digest. ([#308](https://github.com/onideus/auxiliary-mind/pull/308))

### Changed

- `search_notes` and `search_context` return the current note in place of a superseded one and say that they did. Expired notes are left out. Pass `include_superseded` or `include_expired` to see them. ([#297](https://github.com/onideus/auxiliary-mind/pull/297))
- `delete_note` also deletes the note's history. A note it had replaced is linked to the next one in line, or becomes active again. ([#296](https://github.com/onideus/auxiliary-mind/pull/296))
- **Action needed:** `/sync/push` rejects an operation whose precondition is unknown or malformed, and one with any precondition on an insert or delete. Sync clients must send only `base_updated_at`, `expected_status` and `expected_version`. ([#296](https://github.com/onideus/auxiliary-mind/pull/296))
- A server run from source reports version `0.0.0-development`. Released images report their release number. ([#308](https://github.com/onideus/auxiliary-mind/pull/308))
- The published image is scanned with Trivy when it is built and again when it is released. ([#267](https://github.com/onideus/auxiliary-mind/pull/267), [#308](https://github.com/onideus/auxiliary-mind/pull/308))
- Updated the MCP SDK to 1.32, Hono to 4.13, zod to 4 and dotenv to 18. ([#300](https://github.com/onideus/auxiliary-mind/pull/300), [#306](https://github.com/onideus/auxiliary-mind/pull/306), [#311](https://github.com/onideus/auxiliary-mind/pull/311))

### Fixed

- Notes written through `/sync/push` are added to the search index. ([#296](https://github.com/onideus/auxiliary-mind/pull/296))
- `/sync/push` compares `base_updated_at` correctly for notes, and now checks it for artifacts too. ([#296](https://github.com/onideus/auxiliary-mind/pull/296))

### Security

- Updated the MCP SDK, zod, qs, fast-uri, proxy-addr, ip-address and body-parser. ([#300](https://github.com/onideus/auxiliary-mind/pull/300), [#279](https://github.com/onideus/auxiliary-mind/pull/279), [#292](https://github.com/onideus/auxiliary-mind/pull/292), [#314](https://github.com/onideus/auxiliary-mind/pull/314), [#315](https://github.com/onideus/auxiliary-mind/pull/315))

## [0.12.0] - 2026-09-07

### Added

- `search_context` reports `reranker_configured` next to `reranked`, so you can tell a reranker that is off from one that is failing. ([#259](https://github.com/onideus/auxiliary-mind/pull/259))
- `RERANKER_TIMEOUT_MS` sets how long a search waits for the reranker (default 3000). ([#259](https://github.com/onideus/auxiliary-mind/pull/259))

### Changed

- The server logs a warning with the reason whenever a configured reranker does not answer. ([#259](https://github.com/onideus/auxiliary-mind/pull/259))

### Security

- Updated fast-uri. ([#260](https://github.com/onideus/auxiliary-mind/pull/260))

## [0.11.1] - 2026-08-30

### Added

- `COMPACTION_MODE` controls what happens to a handoff when a newer one replaces it: `archive` (the new default), `off` to never shorten handoffs, or `in-place` for the earlier behavior. ([#256](https://github.com/onideus/auxiliary-mind/pull/256))
- `npm run audit-compaction` reports which handoffs were shortened and whether their original text can be recovered. `npm run rehydrate-handoffs` saves what can be recovered as plain text in the archive directory. ([#256](https://github.com/onideus/auxiliary-mind/pull/256))
- `/sync/*` endpoints that let another client, such as a mobile app, pull changes and push its own. Every request is refused until you set `SYNC_BEARER_TOKEN`. ([#221](https://github.com/onideus/auxiliary-mind/pull/221), [#227](https://github.com/onideus/auxiliary-mind/pull/227), [#243](https://github.com/onideus/auxiliary-mind/pull/243))
- `patch_handoff` accepts `expected_source`, and `update_task` and `update_artifact` accept `expected_status`. The change is refused if someone else got there first. ([#221](https://github.com/onideus/auxiliary-mind/pull/221))

### Changed

- A handoff is copied unchanged to `handoffs/archive/` in the data directory before it is shortened. This takes roughly twice the disk space for handoffs. ([#256](https://github.com/onideus/auxiliary-mind/pull/256))
- **Action needed:** To get back the text of handoffs that an earlier version shortened, run `npm run audit-compaction` and then `npm run rehydrate-handoffs -- --write` before you next reindex. Reindexing overwrites the text they recover from. ([#256](https://github.com/onideus/auxiliary-mind/pull/256))
- `update_task` and `update_artifact` return `STATUS_CONFLICT` when the status changed while the call was running. ([#221](https://github.com/onideus/auxiliary-mind/pull/221))

### Security

- Updated Hono, @hono/node-server, fast-uri, ip-address, qs and body-parser. ([#258](https://github.com/onideus/auxiliary-mind/pull/258))

## [0.11.0] - 2026-07-02

### Added

- An optional entity graph, off by default. With `ENTITY_EXTRACTION_ENABLED=true` the server extracts people, projects and other names, and how they relate, from handoffs and notes, using Ollama or an API you choose. `docker-compose.entities.yml` passes the settings to the container. ([#129](https://github.com/onideus/auxiliary-mind/pull/129), [#138](https://github.com/onideus/auxiliary-mind/pull/138), [#148](https://github.com/onideus/auxiliary-mind/pull/148))
- Six tools for the graph: `extract_entities`, `run_extraction`, `compare_extractions`, `list_extraction_runs`, `browse_entities` and `entity_relations`. ([#148](https://github.com/onideus/auxiliary-mind/pull/148))
- `ENTITY_GRAPH_ENABLED=true` lets `search_context` use the graph as a third ranking signal. ([#180](https://github.com/onideus/auxiliary-mind/pull/180))
- `get_latest_handoff` and `get_handoff` include `artifact_summary`, a live count of artifacts by status with the ones in progress. ([#168](https://github.com/onideus/auxiliary-mind/pull/168))
- `final: true` on `store_handoff` or `patch_handoff` marks the end of a session. `get_latest_handoff` then tells the next conversation whether it is resuming or starting fresh. ([#202](https://github.com/onideus/auxiliary-mind/pull/202))
- Tasks can have the scope `shared`, as notes and artifacts can. ([#202](https://github.com/onideus/auxiliary-mind/pull/202))
- One log line for each `/mcp` response, with the tool name, status, duration and size. Response content is logged only with `LOG_RESPONSE_BODIES=true`. ([#202](https://github.com/onideus/auxiliary-mind/pull/202))
- `/health` reports whether the embedding server is reachable. ([#202](https://github.com/onideus/auxiliary-mind/pull/202))
- `/health/ready` is back. It checks that the data directory is writable and answers 503 when it is not. ([#210](https://github.com/onideus/auxiliary-mind/pull/210))
- A guide to building an automated work pipeline on top of the server, in `docs/pipeline/`. ([#211](https://github.com/onideus/auxiliary-mind/pull/211))

### Changed

- **Action needed:** `docker-compose.embeddings.yml` publishes the embedding and reranker ports on `127.0.0.1` only. If another machine uses them, publish them on an address it can reach in a compose file of your own. ([#210](https://github.com/onideus/auxiliary-mind/pull/210))
- **Action needed:** `docker-compose.yml` needs Docker Compose 2.24 or later. In return, the `.env` file is optional. ([#210](https://github.com/onideus/auxiliary-mind/pull/210))
- **Action needed:** The error code for editing a locked artifact is now `CANNOT_MODIFY_LOCKED_ARTIFACT`, in capitals like the others. ([#210](https://github.com/onideus/auxiliary-mind/pull/210))
- `store_handoff` and `patch_handoff` return an error when they are given nothing to save. ([#168](https://github.com/onideus/auxiliary-mind/pull/168))

### Deprecated

- Task lists inside handoffs. They are still accepted, but they are not stored or returned. Use `create_task` and `update_task`. ([#193](https://github.com/onideus/auxiliary-mind/pull/193))

### Removed

- **Breaking:** `memory_deltas` in handoffs. It is no longer stored or returned. Keep lasting facts in notes. ([#193](https://github.com/onideus/auxiliary-mind/pull/193), [#202](https://github.com/onideus/auxiliary-mind/pull/202))
- The `document` and `transcript` content types of `search_context`, which never had any content. ([#210](https://github.com/onideus/auxiliary-mind/pull/210))

### Fixed

- An artifact with content always has a `content_hash` that matches it, through every change of status. ([#161](https://github.com/onideus/auxiliary-mind/pull/161), [#164](https://github.com/onideus/auxiliary-mind/pull/164), [#177](https://github.com/onideus/auxiliary-mind/pull/177))
- `get_handoff` returns `PARSE_ERROR` for a damaged file instead of failing. ([#210](https://github.com/onideus/auxiliary-mind/pull/210))

### Security

- Updated Hono and fast-uri. ([#219](https://github.com/onideus/auxiliary-mind/pull/219))

## [0.10.0] - 2026-05-11

### Security

- Updated Hono. ([#127](https://github.com/onideus/auxiliary-mind/pull/127))

## [0.9.0] - 2026-05-07

### Added

- Three MCP prompts that clients can offer as shortcuts: `session_start`, `architect` and `plan`. ([#110](https://github.com/onideus/auxiliary-mind/pull/110))
- Many tool responses include `next_step`, a hint on what to do with the result. ([#103](https://github.com/onideus/auxiliary-mind/pull/103))

### Changed

- Every artifact with content gets a `content_hash`, drafts included. The server computes it and replaces any value the caller sends. ([#115](https://github.com/onideus/auxiliary-mind/pull/115))

## [0.8.0] - 2026-05-01

### Added

- Compose profiles for ARM64 machines: `embeddings-arm64` and `reranker-arm64`. ([#71](https://github.com/onideus/auxiliary-mind/pull/71))
- An artifact that becomes `ready` gets a `content_hash`, a SHA-256 of its content. ([#85](https://github.com/onideus/auxiliary-mind/pull/85))

### Changed

- **Breaking:** The content of an artifact in status `ready`, `executing` or `completed` can no longer be changed. Set a `ready` artifact back to `draft` to edit it. ([#85](https://github.com/onideus/auxiliary-mind/pull/85))
- **Action needed:** Run `npx tsx scripts/backfill-content-hashes.ts` once from a source checkout to add hashes to artifacts that are already in one of those statuses. ([#85](https://github.com/onideus/auxiliary-mind/pull/85), [#86](https://github.com/onideus/auxiliary-mind/pull/86))
- Artifact types are stored and searched in lower case without surrounding spaces, so `Research` and `research` are the same type. Filtering by type finds an artifact saved earlier with capitals only after its type is saved again with `update_artifact`. ([#65](https://github.com/onideus/auxiliary-mind/pull/65))
- Descriptions of the search tools say when to call them and when not to, so assistants search more reliably. ([#77](https://github.com/onideus/auxiliary-mind/pull/77))

### Removed

- **Action needed:** `/health/ready`. Point monitoring at `/health`. (0.11.0 brings it back.) ([#48](https://github.com/onideus/auxiliary-mind/pull/48))

## [0.7.1] - 2026-04-18

Includes the changes made for 0.7.0, which was never tagged or released.

### Added

- Artifacts: a place for generated work such as prompts, research and templates, with a status from `draft` to `completed` and an order for running them. The tools are `store_artifact`, `get_artifact`, `list_artifacts`, `search_artifacts` and `update_artifact`, and `search_context` finds artifacts too. ([#39](https://github.com/onideus/auxiliary-mind/pull/39))
- Two artifacts of the same type cannot have the same `execution_order`, and `dependencies` must name artifacts that exist. ([#45](https://github.com/onideus/auxiliary-mind/pull/45))

### Fixed

- Notes saved while the embedding server is down are queued and indexed later, as handoffs and tasks already were. ([#39](https://github.com/onideus/auxiliary-mind/pull/39))

## [0.6.0] - 2026-04-17

### Added

- Notes: permanent, searchable knowledge that is separate from handoffs and tasks. The tools are `create_note`, `get_note`, `list_notes`, `search_notes`, `update_note` and `delete_note`. ([#18](https://github.com/onideus/auxiliary-mind/pull/18))
- `list_handoffs` and `get_handoff` for looking at earlier handoffs. ([#20](https://github.com/onideus/auxiliary-mind/pull/20))
- An optional reranker that improves the order of search results. Start it with the `reranker-gpu` or `reranker-cpu` profile and set `RERANKER_URL`. ([#17](https://github.com/onideus/auxiliary-mind/pull/17))
- `after` and `before` on `search_context` limit a search to a period. ([#17](https://github.com/onideus/auxiliary-mind/pull/17))
- A search alias file, set with `SEARCH_ALIAS_PATH`, that expands your own abbreviations in a query. ([#17](https://github.com/onideus/auxiliary-mind/pull/17))
- Handoffs and tasks saved while the embedding server is down are queued and indexed when it returns. `get_latest_handoff` shows the state in `embedding_status`. ([#21](https://github.com/onideus/auxiliary-mind/pull/21))
- `npm run compact-history` shortens older handoffs in one pass. ([#22](https://github.com/onideus/auxiliary-mind/pull/22))

### Changed

- When a new handoff is stored, the previous one is shortened: its `active_context` becomes a one-line summary and only the last three completed tasks stay. The original text remains in the search index. ([#22](https://github.com/onideus/auxiliary-mind/pull/22))
- `task_summary` in `get_latest_handoff` comes from the task database. It lists the most urgent tasks and those that are blocked, due this week or recently completed. ([#20](https://github.com/onideus/auxiliary-mind/pull/20))
- **Action needed:** `docker-compose.auth.yml` now runs the Cloudflare Tunnel itself. Set `TUNNEL_TOKEN`, point the tunnel's public hostname at `https://mcp-auth-proxy:443`, and stop any tunnel you were running separately. ([#16](https://github.com/onideus/auxiliary-mind/pull/16))
- Handoffs are limited to 100,000 characters, task titles to 500 and task context to 20,000. Larger input returns `PAYLOAD_TOO_LARGE`. ([#19](https://github.com/onideus/auxiliary-mind/pull/19))

### Fixed

- Short entity names and aliases match whole words only, not parts of other words. ([#17](https://github.com/onideus/auxiliary-mind/pull/17))

## [0.5.4] - 2026-04-17

### Added

- `npm run extract-entities` drafts an entity list from your handoffs, using the Anthropic API, for you to review. ([#14](https://github.com/onideus/auxiliary-mind/pull/14))
- `get_latest_handoff` reports in `evidence_pulled` whether a handoff was loaded. ([#14](https://github.com/onideus/auxiliary-mind/pull/14))

### Changed

- `docker-compose.embeddings.yml` publishes the embedding server on port 8090, so other programs can use it. ([#14](https://github.com/onideus/auxiliary-mind/pull/14))

## [0.5.3] - 2026-04-16

Tagged without a GitHub release.

### Changed

- The image no longer contains npm, npx or corepack, which the server does not use. ([#9](https://github.com/onideus/auxiliary-mind/pull/9))

## [0.5.2] - 2026-04-16

Tagged without a GitHub release. No image was published for this version.

### Security

- Updated npm and the system packages in the image. ([#8](https://github.com/onideus/auxiliary-mind/pull/8))

## [0.5.1] - 2026-04-16

Tagged without a GitHub release.

### Added

- Entities: list the people, projects and systems you refer to in a file set with `ENTITY_SEED_PATH`. Search results then include their scope and constraints, and a notice when results mix work and personal content. ([#5](https://github.com/onideus/auxiliary-mind/pull/5))
- The compose setup is split into files you combine: core, Postgres, embeddings and sign-in proxy. The core runs without a database. ([f10c66a](https://github.com/onideus/auxiliary-mind/commit/f10c66a))
- `embeddings-gpu` and `embeddings-cpu` profiles for running the embedding server with or without an NVIDIA GPU. ([#2](https://github.com/onideus/auxiliary-mind/pull/2))
- `CORS_ORIGINS` sets which web origins may call the server. ([#1](https://github.com/onideus/auxiliary-mind/pull/1))

### Changed

- **Breaking:** The image, compose service, database and database user have new default names. To keep a 0.5.0 database, set `POSTGRES_DB` and `POSTGRES_USER` to the names in your old compose file. ([f10c66a](https://github.com/onideus/auxiliary-mind/commit/f10c66a))
- `docker-compose.yml` uses a published image instead of building one. ([#3](https://github.com/onideus/auxiliary-mind/pull/3))
- Handoffs are kept forever by default. `RETENTION_COUNT` was 5000 and is now 0, meaning no limit. ([#1](https://github.com/onideus/auxiliary-mind/pull/1))

### Fixed

- `/health/ready` checks that the data directory can be written to, not only that it exists. ([#1](https://github.com/onideus/auxiliary-mind/pull/1))

### Security

- Updated path-to-regexp. ([#3](https://github.com/onideus/auxiliary-mind/pull/3))

## 0.5.0 - 2026-04-10

First public release. It has no tag.

### Added

- Handoffs that carry session state from one conversation to the next: `store_handoff`, `get_latest_handoff` and `patch_handoff`.
- Tasks in PostgreSQL with full-text search: `create_task`, `get_task`, `list_tasks`, `update_task` and `search_tasks`.
- `search_context`, which searches handoffs and tasks by meaning and by keyword, and `reindex`, which rebuilds its index.
- Docker Compose setup with sign-in through an external proxy.

[Unreleased]: https://github.com/onideus/auxiliary-mind/compare/v0.14.0...HEAD
[0.14.0]: https://github.com/onideus/auxiliary-mind/compare/v0.13.0...v0.14.0
[0.13.0]: https://github.com/onideus/auxiliary-mind/compare/v0.12.0...v0.13.0
[0.12.0]: https://github.com/onideus/auxiliary-mind/compare/v0.11.1...v0.12.0
[0.11.1]: https://github.com/onideus/auxiliary-mind/compare/v0.11.0...v0.11.1
[0.11.0]: https://github.com/onideus/auxiliary-mind/compare/v0.10.0...v0.11.0
[0.10.0]: https://github.com/onideus/auxiliary-mind/compare/v0.9.0...v0.10.0
[0.9.0]: https://github.com/onideus/auxiliary-mind/compare/v0.8.0...v0.9.0
[0.8.0]: https://github.com/onideus/auxiliary-mind/compare/v0.7.1...v0.8.0
[0.7.1]: https://github.com/onideus/auxiliary-mind/compare/v0.6.0...v0.7.1
[0.6.0]: https://github.com/onideus/auxiliary-mind/compare/v0.5.4...v0.6.0
[0.5.4]: https://github.com/onideus/auxiliary-mind/compare/v0.5.3...v0.5.4
[0.5.3]: https://github.com/onideus/auxiliary-mind/compare/v0.5.2...v0.5.3
[0.5.2]: https://github.com/onideus/auxiliary-mind/compare/v0.5.1...v0.5.2
[0.5.1]: https://github.com/onideus/auxiliary-mind/commits/v0.5.1
