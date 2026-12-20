// `npm run dev`: the Vite dev server (0.0.0.0:5173, proxies /api to the API) and the API with `node --watch`
// (port 3001, database in ./data/app.db). Either one ending stops the other.
import { spawn } from "node:child_process";

const API_PORT = "3001";
const children = [
	spawn(
		process.execPath,
		["--watch", "--watch-path=server", "server/index.ts"],
		{
			stdio: "inherit",
			env: { ...process.env, PORT: API_PORT, DB_PATH: "./data/app.db" },
		},
	),
	spawn(process.execPath, ["node_modules/vite/bin/vite.js"], {
		stdio: "inherit",
		env: { ...process.env, API_PORT },
	}),
];

let stopping = false;
const stop = (code) => {
	if (stopping) return;
	stopping = true;
	for (const child of children) child.kill("SIGTERM");
	process.exitCode = code;
};
for (const child of children) child.on("exit", (code) => stop(code ?? 1));
for (const signal of ["SIGINT", "SIGTERM"]) process.on(signal, () => stop(0));
