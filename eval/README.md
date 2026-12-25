# Search test set

`npm run eval` asks a real server the questions of a test set and scores what its search tools return. It shows whether a change to search makes it find more or less.

| File | Content |
|---|---|
| `golden.synthetic.json` | Fictional records and questions about them |
| `baseline.keyword.json` | The committed result of a keyword-only run |
| `baseline.wiring.json` | The committed result of a run with a stand-in for the embedding server |

## Run it

```bash
# Synthetic set. Full search if EMBEDDING_URL is set, keyword search only if not.
npm run eval

# Keyword search only, compared with the committed baseline.
npm run eval -- --mode keyword --compare eval/baseline.keyword.json

# Keyword search and the main search, without a model, compared with the committed baseline.
npm run eval -- --mode wiring --compare eval/baseline.wiring.json

# Full search, with the report written to a file.
npm run eval -- --mode full --out data/eval/full.json

# Your own questions, against a running server.
npm run eval -- --set local --url http://localhost:3100/mcp
```

The synthetic set needs a Postgres server with pgvector, named by the `PG*` variables, and a user that may create databases. The run makes its own database and its own server and removes both at the end, also after Ctrl-C or when the terminal is closed. Connect to Postgres directly: a pooler that opens another database than the one asked for is refused. Full mode also needs an embedding server at `EMBEDDING_URL`; `RERANKER_*` and `ENTITY_GRAPH_*` are passed on. The command reads a `.env` in the checkout for these variables. The server that it starts does not. If your `.env` names a deployment, the temporary database is made on that Postgres server, next to the real one, which is not touched.

If the run is killed outright, a database can stay behind. Its name starts with `auxmind_eval_`. Check that no other run is using it, then remove it with `DROP DATABASE`.

Exit codes:

| Code | Meaning |
|---|---|
| 0 | Measured, and no drop if `--compare` was given |
| 1 | Measured, and something got worse than in the `--compare` report |
| 2 | Could not measure: wrong arguments, no database, an unknown reply, or reports that cannot be compared. Also when the temporary database or folder could not be removed |

A run that is stopped from outside can also end with the code of the signal, such as 130.

## What the numbers mean

There are two columns. **main** is the main search. **keyword** is the search per type (notes, tasks, artifacts); a record's rank is its best position in any of those lists. A column is `unavailable` when the server cannot offer it, such as the main search without an embedding server.

| Metric | Meaning | Cases |
|---|---|---|
| `recall_at_1`, `_5`, `_10` | Share of the expected records within the first 1, 5 or 10 results | Those that expect a record |
| `mrr` | 1 divided by the rank of the first expected record; 0 if it is not in the first 10 | Those that expect a record |
| `no_record` | Share where nothing came back | Those that expect nothing |
| `clean` | Share where no forbidden record is shown, such as a replaced note | Those with `forbid` |
| `answer_shown` | Share where the answer can be read in the result, not cut off | Those with `answer` |

With `--compare`, a drop is a lower metric, a record that was found and now is not, a `no_record`, `clean` or `answer_shown` that was true and now is not, or a column that became unavailable. Single cases count because one case won can hide one case lost in an average.

Reports of different sets, modes or versions of the set file are refused. Keyword, wiring and full reports are never compared with each other. Full numbers also depend on the embedding model, so compare only full reports made with the same one.

## What `wiring` measures

The main search needs an embedding server, so keyword mode does not measure it at all. Wiring mode starts a stand-in that has no model: a vector is the count of a text's words, so texts that share words are near each other and the same text gives the same vector on every machine. The main search then runs with everything around the model: filters, redirects, joins, aliases and cut-offs.

It shows that the main search still works around the model as before. It says nothing about how well a real model finds things. It also does not notice changes to the type and date filters, the removal of duplicates, a result text cut somewhat shorter, or the `search_query:` mark that a real model depends on. Never compare a wiring report with a full one, and never commit a full baseline made with a stand-in. `EMBEDDING_*`, `RERANKER_*` and `ENTITY_GRAPH_*` are ignored in this mode.

## Your own set

Write your questions to `data/eval/golden.json`. `data/` is not in version control; keep it that way.

```json
{
  "cases": [
    {
      "id": "q1",
      "query": "what did we decide about the lantern oil",
      "expect": ["note:3f0c6f0e-6f0b-4a53-9a55-0d6a3f1f2b11"],
      "forbid": ["note:9b1f7a52-2c55-4d0e-8f3e-5a7c1d2e3f44"],
      "answer": "rapeseed",
      "scope": "work"
    }
  ]
}
```

- `id` is `q` and a number. It is printed and written to the report, so it must say nothing about the question.
- `expect` and `forbid` name records: `note:<uuid>`, `task:<uuid>`, `artifact:<uuid>` or `handoff:<file name>`. An empty `expect` means that nothing should be found.
- `forbid`, `answer` and `scope` are optional.

The run only calls search tools. It never writes to the server. Set `EVAL_BEARER_TOKEN` if the server needs a bearer token.

The report and the output hold case ids, ranks, rates and tool names, and no question, record id or text. The report is safe to share; the set is not. `commit` in a report is the commit of the checkout that ran the command, not that of the server at `--url`.

## Rules for changes

1. **A change to search** runs the compare against both baselines. If it wins some cases and loses others on purpose, it commits new baselines and names the lost cases in its pull request. A change made for a real model, such as another similarity threshold, may commit a new wiring baseline too, with its reason.
2. **A change to the set** goes in its own commit, before the search change, with new baselines measured on unchanged search code. Keep the set under 40 records: past that, the vector index can leave records out, and wiring mode can fail by chance.

New baselines are written with `--out` in place of `--compare` in the two commands above.

The baselines do not notice everything. For example, a note search that ignores the rank can still pass, because few cases have a wrong record that could come first.

The misses in the baselines are there on purpose. Do not change the set to improve the numbers.

- A renamed search tool needs one entry in `scripts/eval/adapter.ts`.
- If a tool group becomes optional, turn it on in `serverEnv` in `scripts/eval.ts`.
