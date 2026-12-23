import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { describe, expect, test } from "vitest";

// A box runs one agent process for every log view and shell that is open, so those load only what they need. The built agent
// is started with a hook that names every module it loads. The arguments are refused on purpose: no Docker is asked.

const AGENT = fileURLToPath(
	new URL("../../dist/agent/main.js", import.meta.url),
);
const HOOK = `import { registerHooks } from "node:module";
registerHooks({ load(url, context, next) { process.stderr.write("load " + url + "\\n"); return next(url, context); } });`;

async function run(open: object) {
	const child = spawn(
		process.execPath,
		["--import", `data:text/javascript,${encodeURIComponent(HOOK)}`, AGENT],
		{
			env: {
				PATH: process.env.PATH,
				NEO_AGENT_RELEASE: "1.0.0",
				NEO_AGENT_MACHINE_ID: "test",
			},
		},
	);
	let out = "";
	let err = "";
	child.stdout.on("data", (chunk) => {
		out += chunk;
	});
	child.stderr.on("data", (chunk) => {
		err += chunk;
	});
	child.stdin.write(`${JSON.stringify(open)}\n`);
	await new Promise((resolve) => child.on("close", resolve));
	return {
		answers: out
			.split("\n")
			.filter(Boolean)
			.map((line) => JSON.parse(line)),
		loaded: err
			.split("\n")
			.filter((line) => line.startsWith("load "))
			.map((line) => line.slice(5)),
	};
}

/** The whole of a package, the other drivers, and every operation the streams do not have. */
const HEAVY =
	/(shared|host)\/dist\/index\.js|\/dist\/(libvirt|mock|real|remote)\/|\/(full-ops|ops|vm-ops|docker-ops|release-ops|net-ops)\.js|box-vm|machines\.js|backups\.js/;

describe("what the agent loads for a stream", () => {
	test.each(["docker.logs", "docker.shell"])(
		"%s: the two stream operations and nothing of the others",
		async (op) => {
			const { answers, loaded } = await run({ kind: "stream", op, args: {} });
			expect(answers[1]).toMatchObject({
				ok: false,
				error: { code: "INVALID" },
			});
			expect(loaded.some((url) => url.endsWith("/agent/stream-ops.js"))).toBe(
				true,
			);
			expect(loaded.filter((url) => HEAVY.test(url))).toEqual([]);
		},
		30_000,
	);
});
