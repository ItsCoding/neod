import {
	mkdirSync,
	mkdtempSync,
	realpathSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll } from "vitest";
import { runHelperPowerContract } from "../../../../packages/host/src/contract/helper.contract.js";
import { createRealHelper } from "../../../../packages/host/src/helper-client.js";
import { createOps, defaultOpsDeps } from "./ops.js";
import { defaultPowerDeps } from "./power.js";
import { createHelperServer } from "./protocol.js";

// The real client against the real server code on a unix socket, over a temporary powercap tree (the NUC's are root-only):
// the same contract as the mock. Every fixture call starts a helper of its own, because the real operation allows one call a
// second.
let dir = "";
const closers: (() => void)[] = [];
let count = 0;

beforeAll(() => {
	dir = realpathSync(mkdtempSync(join(tmpdir(), "neo-power-contract-")));
	const powercap = join(dir, "powercap");
	for (const [entry, name, energy] of [
		["intel-rapl:0", "package-0", "12345678901"],
		["intel-rapl:0:0", "core", "9876543210"],
	] as const) {
		mkdirSync(join(powercap, entry), { recursive: true });
		writeFileSync(join(powercap, entry, "name"), `${name}\n`);
		writeFileSync(join(powercap, entry, "energy_uj"), `${energy}\n`);
		writeFileSync(
			join(powercap, entry, "max_energy_range_uj"),
			"65532610987\n",
		);
	}
});
afterAll(() => {
	for (const close of closers) close();
	rmSync(dir, { recursive: true, force: true });
});

runHelperPowerContract("real client, real server code", async () => {
	const socket = join(dir, `h${count++}.sock`);
	const server = createHelperServer({
		handlers: createOps({
			...defaultOpsDeps(() => "0.0.0-test"),
			power: {
				...defaultPowerDeps(),
				powercapDir: join(dir, "powercap"),
				devicesDir: join(dir, "devices"),
			},
		}),
		audit: () => {},
	});
	await new Promise<void>((resolve) => server.server.listen(socket, resolve));
	closers.push(() => server.server.close());
	return { helper: createRealHelper({ socket, timeoutMs: 10_000 }) };
});
