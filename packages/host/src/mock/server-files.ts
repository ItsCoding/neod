import { existsSync } from "node:fs";
import {
	mkdir,
	mkdtemp,
	open,
	rename,
	symlink,
	writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

// The files of the mock host's pretend servers (design 2026-12-23, section 5): one folder per address, seeded once, served by
// the fake SFTP server, so that neod's own SFTP side runs against it.

/** The account's home on a pretend server, as a client sees it. */
export const MOCK_SERVER_HOME = "/home/user";
const BIG_BYTES = 50 * 1024 * 1024;

async function seed(home: string): Promise<void> {
	await mkdir(join(home, "logs"), { recursive: true });
	await mkdir(join(home, "releases/1"), { recursive: true });
	await mkdir(join(home, "releases/2"), { recursive: true });
	await writeFile(join(home, "README.txt"), "A pretend server of neod.\n");
	await writeFile(join(home, "logs/app.log"), "started\nlistening on :3000\n");
	await symlink("releases/2", join(home, "current"));
	// sparse: it takes no room, and is large enough to watch a transfer
	const big = await open(join(home, "big.bin"), "w");
	await big.truncate(BIG_BYTES);
	await big.close();
	await writeFile(
		join(home, "Übersicht – résumé 2026 (final) 概要.txt"),
		"A long name that is not ASCII.\n",
	);
}

/** The folder that is "/" on the pretend server at an address, made at its first use below `base`. */
export function createMockServerFolders(
	base?: string,
): (address: string) => Promise<string> {
	let top: Promise<string> | undefined;
	const made = new Map<string, Promise<string>>();
	const make = async (address: string): Promise<string> => {
		top ??= base ? Promise.resolve(base) : mkdtemp(join(tmpdir(), "neo-mock-"));
		// a name of its own, whatever the address says
		const root = join(
			await top,
			"ssh-servers",
			`at-${address.replace(/[^A-Za-z0-9.-]/g, "_")}`,
		);
		const home = join(root, MOCK_SERVER_HOME);
		if (!existsSync(home)) {
			// seeded beside its place and moved there, so that a half-made folder is never served
			const fresh = `${root}.new`;
			await seed(join(fresh, MOCK_SERVER_HOME));
			await rename(fresh, root);
		}
		return root;
	};
	return (address) => {
		let folder = made.get(address);
		if (!folder) {
			folder = make(address);
			made.set(address, folder);
		}
		return folder;
	};
}
