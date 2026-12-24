# memory-bench

Measures search databases (LanceDB, Qdrant, sqlite-vec) and local embedding models on one million text pieces, for the coming
"memory" feature. It is a tool for a developer's machine, not part of neod: it has its own `package.json` and lockfile, outside
the pnpm workspace, and everything runs in containers of one image.

## Usage

```sh
sh scripts/memory-bench/run.sh <stage>...   # or: all
```

| stage     | network | what it does                                                                       |
| --------- | ------- | ---------------------------------------------------------------------------------- |
| `prepare` | yes     | fetches the pinned sources and model files, writes `pieces.jsonl`                  |
| `check`   | no      | every native package and the Qdrant server start under the limits of a measurement |
| `models`  | no      | what five local embedding models find, searched in several ways                    |
| `speed`   | no      | how fast and how big they are, on a quiet machine                                  |
| `vectors` | no      | `vectors.f32`, one million rows for the database measurements                      |

Needs Docker, four CPUs and, for the measurements, 8 GB of memory for one container. Data goes to `$MEMORY_BENCH_DIR`
(default `~/.cache/neod-memory-bench`), never into the repository; containers run as the calling user. The corpus takes 3.5 GB
there (1.2 GB of it `pieces.jsonl`), the image about 4 GB; a first `prepare` takes about four minutes.

Every stage except `prepare` runs with `--cpus 4 --cpuset-cpus 0-3 --memory 8g --memory-swap 8g --network none`.

## Results and running again

A stage stores `results/<name>.json` through a temporary file and a rename. A stored result is not measured again; a
`{"failed": "..."}` one is. A container the kernel killed for its memory gets `{"failed": "ran out of memory"}`. To measure
again, delete the file. `prepare` also cuts again by itself when `sources.json`, `prepare.mjs` or `lib/chunk.mjs` changed, or
when `pieces.jsonl` is gone; delete the other results then, they belong to the old pieces.

## The pieces

`pieces.jsonl` holds one JSON object per line: `id` (0 to 999,999, the line number), `project`, `kind` (`de`, `en`, `code`),
`path` (in the source; the article's title for Wikipedia), `time` (milliseconds since 1970, spread over two years) and `text`
(at most 1200 UTF-16 units, pieces of one document overlap by up to 150). The same sources give the same file, byte for byte;
`results/prepare.json` holds its SHA-256.

Left out: binary files, JSON (data, not text to search), files over 1 MB, lock files, `*.gen.ts`, minified files, the kernel's generated register headers, and
pieces that repeat an earlier one exactly.

## Embedding models

`models` runs one container per model and one that searches what they stored. Each model is used as its card says
(`lib/embed.mjs` quotes it), and its vectors for five texts are compared with `reference.json`, which holds what the reference
implementation (sentence-transformers, full precision) says: cosine at least 0.98 for a quantised file, 0.999 for full
precision. `sh scripts/memory-bench/reference/run-reference.sh` makes that file again, in throwaway Python containers with
network; the bench image has no Python.

| model          | numbers     | file                                    | licence                                 |
| -------------- | ----------- | --------------------------------------- | --------------------------------------- |
| `e5-small`     | 384         | int8, 7-bit weights (for AVX2, no VNNI) | MIT                                     |
| `granite-107m` | 384         | full precision (there is no other)      | Apache-2.0                              |
| `arctic-m-v2`  | 256         | int8, 7-bit weights                     | Apache-2.0                              |
| `bekko-a25m`   | 384         | the default file (int8 token table)     | MIT                                     |
| `gemma-2`      | 256 and 768 | q8                                      | Apache-2.0, and a use policy (see note) |

The int8 file of e5-small is the conversion in `Xenova/multilingual-e5-small`: the one in the model's own repository uses all
8 bits of the weights, which is right for AVX-512 VNNI and can overflow on a processor with AVX2 only.

The card of EmbeddingGemma 2 says "License: Apache 2.0" and also "Deployments must adhere to the [Gemma Prohibited Use
Policy](https://ai.google.dev/gemma/prohibited_use_policy)." Read both before shipping it.

Quality is measured with the 40 questions of `queries.json` (German and English, asking German pages, English docs and code,
each also written in the other language) on a pool of pieces that holds every expected one: 50,000, or 15,000 with the same
shares for a model that would need more than 90 minutes for 50,000. A question counts when an expected path is among the
first 10 paths. The ways of searching (`results/quality.json`):

| way             | the list                                                                                                  |
| --------------- | --------------------------------------------------------------------------------------------------------- |
| `words`         | SQLite FTS5 with bm25, the words joined by OR, no model                                                   |
| `plain`         | by meaning alone                                                                                          |
| `allWords`      | `plain` joined with `words` (reciprocal rank, k = 60, the best 100 pieces of each)                        |
| `balanced`      | the best German, English and code paths in turns; the language is told from the text (`lib/language.mjs`) |
| `balancedRare`  | `balanced` joined with the words that are in at most 0.1 % of the pieces, at half the weight              |
| `bothLanguages` | `plain` for the question and for the question in the other language, joined                               |
| `bothBalanced`  | the same with `balanced`                                                                                  |

One question is 2.5 points of all 40, 10 points of a group of 10 and 20 of a group of 5.

`speed` is the only source of speed numbers, because `models` may run beside other work. It refuses to start while more than
`MEMORY_BENCH_MAX_BUSY` processors (default 1) are busy or another container of this tool runs, and looks again before each
model. Three rounds, the models one after another: each embeds the same 3,000 pieces one at a time (`gemma-2` every sixth of them), answers single questions,
is started with its file out of the page cache and in it, and has its peak memory taken. `results/speed.json` holds the middle
of the three, the spread, and which values differ by more than 10 %; each run also stores what others used of the processors
before and during it. `MEMORY_BENCH_SPEED_MODELS` names the models to measure (default all); a left-out one is
stored as "not measured".

`vectors` writes `vectors.f32` (little-endian 32 bit floats, one row per piece in the order of `pieces.jsonl`, length 1),
`vectors-real.u8` (1 for an embedded row, 0 for a slightly moved copy of one). The model is the one in
`MEMORY_BENCH_VECTOR_MODEL`, or the fastest one of `speed` that passed the reference check; the vectors of the questions are in
`eval/queries-<model>.f32`. It embeds, beside the pieces the quality measurement already embedded, as many as
`MEMORY_BENCH_VECTOR_HOURS` (default 5) allow at the speed of the `speed` stage, spread over all projects and kinds, and
fills up with copies; `results/vectors.json` says how many are real. Stopped half way, it goes on where it was; once
finished, more hours need `vectors.f32` deleted. It is no measurement and may run beside other work.

## Sources

`sources.json` pins each one: a full commit id for a git repository (checked after the fetch), a SHA-256 for a file (checked
before use, a mismatch stops the run).

| source  | content                                                                                     | licence      |
| ------- | ------------------------------------------------------------------------------------------- | ------------ |
| neod    | this project's own code and docs, from GitHub                                               | AGPL-3.0     |
| mdn-de  | MDN in German (`mdn/translated-content-de`)                                                 | CC BY-SA 2.5 |
| wiki-de | one file of the German Wikipedia dump of 2023-11-01 (`wikimedia/wikipedia` on Hugging Face) | CC BY-SA 3.0 |
| mdn-en  | MDN in English (`mdn/content`)                                                              | CC BY-SA 2.5 |
| node    | `lib` and `doc` of Node.js                                                                  | MIT          |
| linux   | parts of the Linux kernel                                                                   | GPL-2.0      |

Projects have uneven sizes on purpose: `kernel-drivers` holds 30 % of the pieces, `kernel-core` 1 %, `kernel-mm` 0.1 %. A
project in `sources.json` takes `all` its pieces, a `count` of them, or a share of what is left.

The model files are pinned the same way, at a commit of their repository on Hugging Face and by SHA-256.

The image also downloads: the base image (by digest), the npm packages of `package-lock.json` (by their integrity hashes) and
the Qdrant v1.21.0 server (by SHA-256, the static musl build).

## Adding a stage

1. Write `<name>.mjs` here. It reads and writes in `process.env.MEMORY_BENCH_DIR` and stores what it measured with
   `runStage("<result>", process.env.MEMORY_BENCH_DIR, async () => ({ ... }))` from `lib/stage.mjs`.
2. In `run.sh`, add the name to `STAGES` and a function: `stage_<name>() { measure <result> node <name>.mjs; }`. One stage may
   call `measure` several times, once per result (for example one per database).

The image copies every file of this folder. A model file a stage needs goes into `files` in `sources.json` as
`{ "url": "...", "sha256": "...", "dest": "models/<name>/<file>" }`; `prepare` fetches it into the data folder, because the
other stages have no network.

## The databases

`test-engines`, then one stage per engine, follow the stage that makes the vectors. `test-engines` tries every engine with
made-up pieces; each other one measures one engine with all pieces. Run them one at a time on a machine that does nothing
else:

```sh
sh scripts/memory-bench/run.sh test-engines
sh scripts/memory-bench/run.sh sqlite-per-project   # results/engine-sqlite-per-project.json
sh scripts/memory-bench/run.sh compare-words        # after sqlite-vec and any others
```

| stage                | engine                                                  | index                          |
| -------------------- | ------------------------------------------------------- | ------------------------------ |
| `lancedb`            | LanceDB                                                 | one table                      |
| `qdrant`             | Qdrant                                                  | one collection, its own server |
| `sqlite-vec`         | SQLite, FTS5, sqlite-vec, exact and 1 bit               | one file                       |
| `sqlite-per-project` | SQLite, FTS5, sqlite-vec 1 bit                          | one file per project           |
| `vec1-per-project`   | SQLite, FTS5, SQLite's `vec1` (built in the Dockerfile) | one file per project           |
| `zvec-per-project`   | Zvec                                                    | one collection per project     |

With one file per project, deleting a project is removing its files. A search of all projects asks each file and joins the
answers: by distance for meaning, and for words by BM25 computed again with the counts of all files (SQLite), or by the
scores as they are (Zvec, which tells no counts). `byRank` joins by places instead, to compare. Only some files are open at
once (`PER_PROJECT.maxOpen`, `ZVEC.maxOpen`).

In the three SQLite engines with FTS5, very common words do not choose the pieces of a word search, they only count in
their order (`WORDS` in `engines/settings.mjs`, the rule in `lib/words.mjs`). With the way `plain` every word chooses; it
is measured beside the default, and `compare-words` says how much of what one common index finds with `plain` each engine
and way finds (`results/words-agreement.json`).

The million is measured unattended, so everything has a time limit. A step of one engine that takes longer is noted in
`unfinished` of its result ("not finished after N minutes") and the next step follows (`MEMORY_BENCH_<STEP>_MINUTES`, the
steps and their minutes are `MINUTES` in `bench-engine.mjs`); without the load or the index there is nothing to measure,
and the result says so. A row of searches ends after `MEMORY_BENCH_ROW_MINUTES` (10) and says how many it did. A container
that runs longer than `MEMORY_BENCH_ENGINE_MINUTES` (300) is ended; its partial result stays. `run.sh` stops at a stage
that fails, so run the engines one call at a time:

```sh
for stage in sqlite-vec sqlite-per-project vec1-per-project lancedb qdrant compare-words; do
	sh scripts/memory-bench/run.sh "$stage"
done
```

`zvec-per-project` is not part of the million run, and `all` leaves it out: in the rehearsal with 100,000 pieces (no final
numbers) one search over 300 projects took 228 s and loading peaked at 2.3 GB. It still runs when named.

The index is built anew in `engines/<name>/` of the data folder. `results/exact.json` holds the exact neighbours all engines
are compared with, `results/engine-<name>.partial.json` what was measured before a run died. A stored result is only used again
for the same input, settings and code; otherwise it is renamed to `.previous.json`. All index and search settings, with their
reasons, are in `engines/settings.mjs`.

To run beside another measurement, give the run its own names and the processors the other does not use:
`MEMORY_BENCH_IMAGE`, `MEMORY_BENCH_DIR`, `MEMORY_BENCH_CPUSET` (default `0-3`), `MEMORY_BENCH_MEMORY` (default `8g`).

In the results, `search.<words|meaning|both>.<filter>` has the times in milliseconds (`cold`: the first search after a restart
with the files dropped from the page cache), `found10` the share of the exact 10 that a meaning search returned, `answered`
how many of the asked questions have an expected document among the first 10. `wordWays.<way>` has the times of another way
to search words, and `sameAsDefault`, the share of its 10 that the default returns too. `firstSearch` is the time to open
after a restart and of the first search without a filter; `memory.allProjects` is the memory of a process that only searched
all projects. `manyProjects` indexes the first 30,000 pieces again as 300 projects of 100: files, size, first search, times
and memory (`MEMORY_BENCH_MANY`, `MEMORY_BENCH_MANY_PIECES`; a row of searches ends after `MEMORY_BENCH_MANY_SECONDS`, 30,
and says how many it did). Memory is the PSS of the engine's processes;
`anon` of it cannot be dropped, `file` is mapped files. `delete` searches every file for the bytes of a marker (`markerGone`),
of texts only the deleted project holds (`textsLeft`) and of the marker's vector (`vectorGone`). Such a search proves nothing
where `delete.seenBefore` shows it saw nothing before either: LanceDB and Qdrant store text compressed. For those,
`proof.deletedRowsLeft` (no deleted row remains) and, for LanceDB, `filesKept` 0 (every file was written anew) are the
evidence.
