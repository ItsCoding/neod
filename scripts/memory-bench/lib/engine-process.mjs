// An engine that runs inside a process runs in one of its own, the way neod would run it: an index that needs too much
// memory or crashes then takes only itself down, and a long search blocks nothing. The messages are
// `{ call, method, args }` to the engine and `{ call, result }` or `{ call, error }` back; their cost is part of every time
// measured. The other end is lib/engine-host.mjs.
import { fork } from "node:child_process";
import { fileURLToPath } from "node:url";

const HOST = fileURLToPath(new URL("./engine-host.mjs", import.meta.url));
const METHODS = [
	"insert",
	"buildIndex",
	"rebuild",
	"searchVector",
	"searchText",
	"searchHybrid",
	"deleteProject",
	"compact",
	"proof",
	"info",
];

/** Starts the module's `openHere(dir, dims, options)` in a new process and gives the engine that speaks to it. */
export const inChild = async (moduleUrl, dir, dims, options = {}) => {
	const child = fork(
		HOST,
		[moduleUrl, dir, String(dims), JSON.stringify(options)],
		{
			// Typed arrays arrive as they are.
			serialization: "advanced",
			stdio: ["ignore", "inherit", "inherit", "ipc"],
			// Lance warns on every search about a coming change.
			env: { ...process.env, LANCEDB_LOG: "error" },
		},
	);
	const waiting = new Map();
	let calls = 0;
	let gone;
	const exited = new Promise((resolve) => {
		child.on("exit", (code, signal) => {
			gone = new Error(
				`the engine process ended (${signal ?? `exit ${code}`})`,
			);
			for (const { reject } of waiting.values()) reject(gone);
			waiting.clear();
			resolve();
		});
	});
	const answer = (call) =>
		new Promise((resolve, reject) => {
			if (gone) return reject(gone);
			waiting.set(call, { resolve, reject });
		});
	child.on("message", ({ call, result, error }) => {
		const promise = waiting.get(call);
		waiting.delete(call);
		if (error === undefined) promise?.resolve(result);
		else promise?.reject(new Error(error));
	});
	const request = (method, args) => {
		const call = ++calls;
		const promise = answer(call);
		if (!gone) child.send({ call, method, args });
		return promise;
	};

	// Call 0 is the opening.
	await answer(0);
	return {
		...Object.fromEntries(
			METHODS.map((method) => [method, (...args) => request(method, args)]),
		),
		pids: () => (gone ? [] : [child.pid]),
		diskPaths: () => [dir],
		async close() {
			if (!gone) await request("close", []);
			await exited;
		},
	};
};
