// The Qdrant server as a process of its own, spoken to over HTTP on the loopback; words are searched by its BM25 text index.
// Settings and their reasons are in settings.mjs.
//
// Deleting: a delete only marks points. `compact` has the vacuum optimizer rewrite every segment with a marked point (on its
// own it waits for 20 %), and then pushes the write-ahead log on, which keeps the points as they were sent until newer writes
// have filled it.
import { spawn } from "node:child_process";
import {
	closeSync,
	mkdirSync,
	openSync,
	readdirSync,
	readFileSync,
	statSync,
	writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { HYBRID, QDRANT } from "./settings.mjs";

const COLLECTION = "/collections/pieces";
// Requests stay well under the server's limit of 32 MB.
const POINTS_PER_REQUEST = 500;
// More than the log keeps: one closed segment of 32 MB beside the one being written.
const WAL_FILLER_MB = 128;
const VACUUM = { deleted_threshold: 0.2, vacuum_min_vector_number: 1000 };

const configOf = () => `storage:
  storage_path: ./storage
  snapshots_path: ./snapshots
service:
  host: 127.0.0.1
  http_port: ${QDRANT.port}
  grpc_port: null
  enable_static_content: false
cluster:
  enabled: false
telemetry_disabled: true
log_level: WARN
`;

const filterOf = ({ project, kind, since } = {}) => {
	const must = [];
	if (project !== undefined)
		must.push({ key: "project", match: { value: project } });
	if (kind !== undefined) must.push({ key: "kind", match: { value: kind } });
	if (since !== undefined) must.push({ key: "time", range: { gte: since } });
	return must.length ? { must } : undefined;
};

const hitsOf = (answer) =>
	answer.points.map(({ id, score }) => ({ id, score }));

export const open = async (dir, dims) => {
	mkdirSync(dir, { recursive: true });
	writeFileSync(join(dir, "config.yaml"), configOf());
	const log = openSync(join(dir, "qdrant.log"), "a");
	const server = spawn(
		"qdrant",
		["--config-path", "config.yaml", "--disable-telemetry"],
		{ cwd: dir, stdio: ["ignore", log, log] },
	);
	closeSync(log);
	let gone;
	const exited = new Promise((resolve) => {
		const end = (why) => {
			gone ??= `qdrant ended (${why})`;
			resolve();
		};
		server.on("error", (error) => end(error.message));
		server.on("exit", (code, signal) => end(signal ?? `exit ${code}`));
	});

	const url = `http://127.0.0.1:${QDRANT.port}`;
	const request = async (method, path, body) => {
		const send = () =>
			fetch(url + path, {
				method,
				headers: { "content-type": "application/json" },
				body: body && JSON.stringify(body),
			});
		let response;
		try {
			// The server may close a connection that was kept for the next request just as it is used: a read is sent again.
			response = await (method === "GET" ? send().catch(send) : send());
		} catch (error) {
			throw new Error(gone ?? `${method} ${path}: ${error.cause ?? error}`);
		}
		const text = await response.text();
		if (!response.ok)
			throw new Error(
				`qdrant ${method} ${path}: ${response.status} ${text.slice(0, 500)}`,
			);
		return text.startsWith("{") ? JSON.parse(text).result : text;
	};

	// Ready once it has loaded what it holds. The exit is looked for first: the port could belong to another one.
	for (;;) {
		await sleep(50);
		if (gone)
			throw new Error(
				`${gone}: ${readFileSync(join(dir, "qdrant.log"), "utf8").slice(-1000)}`,
			);
		if (await request("GET", "/readyz").catch(() => false)) break;
	}

	const exists = await request("GET", `${COLLECTION}/exists`);
	if (!exists.exists) {
		await request("PUT", COLLECTION, {
			vectors: {
				size: dims,
				distance: QDRANT.distance,
				memory: QDRANT.vectorsMemory,
			},
			quantization_config: { scalar: QDRANT.quantization },
			hnsw_config: QDRANT.hnsw,
			optimizers_config: { indexing_threshold: 0 },
		});
		for (const [field, schema] of [
			...Object.entries(QDRANT.payloadIndexes),
			["text", QDRANT.text],
		])
			await request("PUT", `${COLLECTION}/index?wait=true`, {
				field_name: field,
				field_schema: schema,
			});
	}

	/** Waits until no optimizer runs or waits. */
	const idle = async () => {
		for (let calm = 0; calm < 3; ) {
			await sleep(500);
			const collection = await request("GET", COLLECTION);
			if (collection.optimizer_status !== "ok")
				throw new Error(
					`qdrant optimizer: ${JSON.stringify(collection.optimizer_status)}`,
				);
			// After a restart, work that waits is only taken up when something changes.
			if (collection.status === "grey")
				await request("PATCH", COLLECTION, { optimizers_config: {} });
			const { running, summary } = await request(
				"GET",
				`${COLLECTION}/optimizations`,
			);
			const busy =
				collection.status !== "green" ||
				running.length > 0 ||
				summary.queued_optimizations > 0 ||
				collection.update_queue.length > 0;
			calm = busy ? 0 : calm + 1;
		}
	};

	/** The folders of replaced segments go only after a later flush (every 5 s). */
	const removedSegments = async () => {
		const folder = join(dir, "storage/collections/pieces/0/segments");
		for (let seconds = 0; ; seconds++) {
			const { segments_count } = await request("GET", COLLECTION);
			if (readdirSync(folder).length <= segments_count) return;
			if (seconds > 120) throw new Error("qdrant keeps replaced segments");
			await sleep(1000);
		}
	};

	/** Writes until no segment of the write-ahead log that is there now remains. The writes match no point. */
	const emptyWal = async () => {
		const wal = join(dir, "storage/collections/pieces/0/wal");
		const segments = () =>
			readdirSync(wal)
				.filter((name) => /^(open|closed)-/.test(name))
				.flatMap((name) => {
					try {
						const stat = statSync(join(wal, name));
						// A file keeps these when it is renamed on being closed.
						return [`${stat.ino}:${stat.birthtimeMs}`];
					} catch {
						return [];
					}
				});
		const old = new Set(segments());
		const filler = "x".repeat(1 << 20);
		for (let i = 0; i < WAL_FILLER_MB; i++)
			await request("POST", `${COLLECTION}/points/payload?wait=true`, {
				payload: { filler },
				filter: filterOf({ project: "" }),
			});
		// Old segments go after the next flush (every 5 s).
		for (let seconds = 0; segments().some((s) => old.has(s)); seconds++) {
			if (seconds > 120) throw new Error("qdrant keeps old write-ahead log");
			await sleep(1000);
		}
	};

	const vectorQuery = (vector) => ({
		query: Array.from(vector),
		params: { quantization: QDRANT.search },
	});
	// BM25 over the text index of the payload field.
	const textQuery = (text) => ({
		query: { text: { query: text } },
		using: "text",
	});
	const query = async (body) =>
		hitsOf(await request("POST", `${COLLECTION}/points/query`, body));

	/** The segments of the collection, as telemetry tells them. */
	const segmentsOf = async () => {
		const telemetry = await request("GET", "/telemetry?details_level=10");
		return telemetry.collections.collections
			.flatMap((collection) => collection.shards ?? [])
			.flatMap((shard) => shard.local?.segments ?? [])
			.map((segment) => segment.info);
	};

	return {
		async insert(rows) {
			for (let at = 0; at < rows.length; at += POINTS_PER_REQUEST)
				await request("PUT", `${COLLECTION}/points?wait=true`, {
					points: rows
						.slice(at, at + POINTS_PER_REQUEST)
						.map(({ id, project, kind, time, text, vector }) => ({
							id,
							vector: Array.from(vector),
							payload: { project, kind, time, text },
						})),
				});
		},
		async buildIndex() {
			await request("PATCH", COLLECTION, {
				optimizers_config: { indexing_threshold: QDRANT.indexingThreshold },
			});
			await idle();
		},
		/** The optimizers' work that waits from earlier writes. */
		settle: idle,
		// Another ef_construct makes it build every HNSW graph again; the other indexes stay.
		async rebuild() {
			const { config } = await request("GET", COLLECTION);
			const { ef_construct } = QDRANT.hnsw;
			await request("PATCH", COLLECTION, {
				hnsw_config: {
					ef_construct:
						config.hnsw_config.ef_construct === ef_construct
							? ef_construct + 1
							: ef_construct,
				},
			});
			await idle();
		},
		searchVector: (vector, k, filter) =>
			query({ ...vectorQuery(vector), limit: k, filter: filterOf(filter) }),
		searchText: (text, k, filter) =>
			query({ ...textQuery(text), limit: k, filter: filterOf(filter) }),
		// Qdrant's own reciprocal rank fusion.
		searchHybrid(text, vector, k, filter) {
			const limit = Math.max(k, HYBRID.candidates);
			const both = { limit, filter: filterOf(filter) };
			return query({
				prefetch: [
					{ ...vectorQuery(vector), ...both },
					{ ...textQuery(text), ...both },
				],
				query: { rrf: { k: HYBRID.rrfK } },
				limit: k,
			});
		},
		async deleteProject(project) {
			await request("POST", `${COLLECTION}/points/delete?wait=true`, {
				filter: filterOf({ project }),
			});
		},
		async compact() {
			// The smallest values the server takes: every segment with a deleted point and at least 100 points.
			await request("PATCH", COLLECTION, {
				optimizers_config: {
					deleted_threshold: 0.0000001,
					vacuum_min_vector_number: 100,
				},
			});
			await idle();
			await request("PATCH", COLLECTION, { optimizers_config: VACUUM });
			await emptyWal();
			await idle();
			await removedSegments();
		},
		async proof() {
			const segments = await segmentsOf();
			return {
				deletedRowsLeft: segments.reduce(
					(sum, segment) => sum + (segment.num_deleted_vectors ?? 0),
					0,
				),
				segments: segments.length,
			};
		},
		async info() {
			const collection = await request("GET", COLLECTION);
			return {
				rows: collection.points_count,
				indexedVectors: collection.indexed_vectors_count,
				segments: collection.segments_count,
			};
		},
		pids: () => (gone ? [] : [server.pid]),
		diskPaths: () => [dir],
		async close() {
			server.kill("SIGTERM");
			const killed = setTimeout(() => server.kill("SIGKILL"), 60_000);
			await exited;
			clearTimeout(killed);
		},
	};
};
