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
