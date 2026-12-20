import {
	fstatSync,
	lstatSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	realpathSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll } from "vitest";
import {
	runHelperAutoUpdateContract,
	runHelperContract,
	runHelperDiskContract,
} from "../../../../packages/host/src/contract/helper.contract.js";
import { createRealHelper } from "../../../../packages/host/src/helper-client.js";
import { createOps, defaultOpsDeps } from "./ops.js";
import { createHelperServer } from "./protocol.js";

// The real client against the real server code on a unix socket in a temp directory, over temp roots. Only qemu-img is
// replaced (helper.test.ts runs the real one), and the descriptor's path is found by inode instead of /proc so the
// suite also runs off Linux. The /proc check has its own tests (ops.test.ts, helper.test.ts).
let dir = "";
let socket = "";
let close: () => void = () => {};

/** The path of an open descriptor, found by looking for its inode in the two roots. */
const byInode =
	(roots: string[]) =>
	async (fd: number): Promise<string> => {
		const open = fstatSync(fd);
		for (const root of roots)
			for (const name of readdirSync(root)) {
				const st = lstatSync(join(root, name));
				if (st.ino === open.ino && st.dev === open.dev) return join(root, name);
			}
		return "";
	};

beforeAll(async () => {
	dir = realpathSync(mkdtempSync(join(tmpdir(), "neo-helper-contract-")));
	const logs = join(dir, "logs");
	const images = join(dir, "images");
	mkdirSync(logs);
	mkdirSync(images);
	writeFileSync(join(logs, "haos.log"), "one\ntwo\nthree\n");
	writeFileSync(
		join(images, "haos-disk0.qcow2"),
		Buffer.from([0x51, 0x46, 0x49, 0xfb, 0, 0, 0, 0]),
	);
	const deps = {
		...defaultOpsDeps(() => "0.0.0-test"),
		logRoot: logs,
		imageRoot: images,
		resolveFd: byInode([logs, images]),
		// No mount table of this machine is read: nothing is a mount point, so every scan root is refused.
		disk: {
			readMounts: async () => "",
			probe: async () => ({ type: "ext4", sizeBytes: 0, freeBytes: 0 }),
			walk: async () => {
				throw new Error("the contract test never walks");
			},
			now: Date.now,
		},
		runTool: async () =>
			JSON.stringify({
				format: "qcow2",
				"virtual-size": 1024,
				"actual-size": 512,
			}),
	};
	const helper = createHelperServer({
		handlers: createOps(deps),
		audit: () => {},
	});
	socket = join(dir, "h.sock");
	await new Promise<void>((resolve) => helper.server.listen(socket, resolve));
	close = () => helper.server.close();
});
afterAll(() => {
	close();
	rmSync(dir, { recursive: true, force: true });
});

runHelperContract(
	"real client, real server code",
	() => ({
		helper: createRealHelper({ socket, timeoutMs: 10_000 }),
		knownDomain: "haos",
		unknownDomain: "nothing-here",
		knownVolume: "haos-disk0.qcow2",
		unknownVolume: "nothing.qcow2",
	}),
	() =>
		createRealHelper({ socket: "/nonexistent/helper.sock", timeoutMs: 1000 }),
);

// Only refusals: the arguments are rejected before the helper reads or writes anything of the host.
runHelperAutoUpdateContract("real client, real server code", () => ({
	helper: createRealHelper({ socket, timeoutMs: 10_000 }),
}));

runHelperDiskContract("real client, real server code", () => ({
	helper: createRealHelper({ socket, timeoutMs: 10_000 }),
}));
