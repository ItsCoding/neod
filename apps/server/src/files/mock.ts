import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { mkdir, readdir, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import {
	DATA_DISK_FOLDER,
	DATA_SLOTS,
	dataDiskPath,
	FILES,
	HOME_FOLDERS,
	MachineUuid,
} from "@neo/shared";
import type { Db } from "../db/open.js";
import { TerminalTargets } from "../terminal/targets.js";
import {
	createLocalExecutor,
	type FilesExecutor,
	HelperUnavailable,
} from "./executor.js";
import type { BuildMachineFiles } from "./machines.js";
import { type NodeProbe, probeMessage } from "./node-lookup.js";
import { FilesService } from "./service.js";

/** The machines of the mock seed that have terminal access with `NEO_MOCK_MACHINES=1`, by UUID and name. */
const MOCK_ENROLLED = [
	["6f1d1c52-0f0b-4c35-8f0e-4d7d2f6a0a01", "dev-debian-01"],
	// on the second box, so it is listed with `NEO_MOCK_BOX=1` only
	["6f1d1c52-0f0b-4c35-8f0e-4d7d2f6a0b01", "media-server"],
] as const;
/** The mock machine without Node.js, to look at that state. */
const MOCK_WITHOUT_NODE = "media-server";

/** A machine's own tree: a few files in the home folder and in `/etc`. Seeded once. */
function seedMockMachine(folder: string, name: string): void {
	if (existsSync(folder)) return;
	const home = join(folder, "home", "user");
	const etc = join(folder, "etc");
	mkdirSync(join(home, "notes"), { recursive: true });
	mkdirSync(etc, { recursive: true });
	writeFileSync(
		join(home, "README.md"),
		`# ${name}\n\nThe files of a pretend machine of the mock host.\n`,
	);
	writeFileSync(join(home, "notes", "todo.txt"), "check the logs\n");
	writeFileSync(join(home, ".profile"), "# a hidden file\n");
	writeFileSync(join(etc, "hostname"), `${name}\n`);
	writeFileSync(join(etc, "hosts"), `127.0.0.1 localhost\n127.0.1.1 ${name}\n`);
	const uid = process.getuid?.() ?? 1000;
	const gid = process.getgid?.() ?? 1000;
	writeFileSync(
		join(etc, "passwd"),
		`user:x:${uid}:${gid}::/home/user:/bin/sh\n`,
	);
	writeFileSync(join(etc, "group"), `user:x:${gid}:\n`);
}

/**
 * The files of the mock host's machines: one folder per machine UUID below `root`, served by the files helper in this
 * process. The mock's "machines" are the developer's computer, so a call about a machine's files must never be run there.
 */
export function mockMachineFiles(
	root: string,
	options: { maxUploadBytes?: number } = {},
): BuildMachineFiles {
	return ({ id, name }) => {
		// the folder is named by the UUID, and by nothing that could leave `root`
		const folder = join(root, MachineUuid.parse(id));
		seedMockMachine(folder, name);
		const verdict: NodeProbe =
			name === MOCK_WITHOUT_NODE
				? { ok: false, reason: "missing" }
				: { ok: true, version: "v22.0.0", path: "/usr/bin/node" };
		const executor: FilesExecutor = verdict.ok
			? createLocalExecutor({
					root: folder,
					home: "/home/user",
					user: "user",
					// owners are named from the machine's own files, not from this computer's
					accountFiles: {
						passwd: join(folder, "etc", "passwd"),
						group: join(folder, "etc", "group"),
					},
				})
			: {
					start: () =>
						Promise.reject(new HelperUnavailable(probeMessage(name, verdict))),
				};
		return {
			service: new FilesService({
				executor,
				user: "user",
				machine: name,
				placesExist: true,
				maxUploadBytes:
					options.maxUploadBytes ?? FILES.DEFAULT_MAX_UPLOAD_BYTES,
			}),
			probe: () => Promise.resolve(verdict),
		};
	};
}

/** `NEO_MOCK_MACHINES=1`: gives the two machines above terminal access, so their files can be looked at. */
export function enrolMockMachines(db: Db, now: number): void {
	const targets = new TerminalTargets({ db, machines: () => [] });
	for (const [id, name] of MOCK_ENROLLED) {
		targets.save(
			{ id, name },
			{ user: "user", hostKeyAlias: `neo-vm-${id}`, tmux: true },
			now,
		);
	}
}

/**
 * The folder the mock host's file browser works in. The mock host has no login user to become, so the browser shows
 * this folder as its root (`/`) and the files helper runs in the server process. Seeded once, when the folder is empty,
 * so a development panel has something to browse.
 */
export async function seedMockFiles(root: string): Promise<void> {
	await mkdir(root, { recursive: true });
	if ((await readdir(root)).length > 0) return;
	await mkdir(join(root, "projects", "demo"), { recursive: true });
	await mkdir(join(root, "notes"), { recursive: true });
	// the folders neod makes in a home folder: the first Favorites (the mock host's home is `/`)
	for (const name of HOME_FOLDERS)
		await mkdir(join(root, name), { recursive: true });
	await writeFile(
		join(root, "README.md"),
		"# Mock host\n\nThis folder is the file browser's root on the mock host.\n",
	);
	await writeFile(join(root, "notes", "todo.txt"), "buy milk\nwrite docs\n");
	await writeFile(join(root, "projects", "demo", "main.py"), "print('hi')\n");
	await writeFile(join(root, ".profile"), "# a hidden file\n");
	await symlink("notes/todo.txt", join(root, "todo-link"));
	// The places served by the neo user on a real host: a share, the stacks and the VM images.
	await mkdir(join(root, "mnt", "neo", "nas", "isos"), { recursive: true });
	await writeFile(join(root, "mnt", "neo", "nas", "share.txt"), "on the NAS\n");
	for (const name of ["private", "movies"])
		await mkdir(join(root, "mnt", "neo", name), { recursive: true });
	// Where the mock helper puts a mounted drive (Disk > Drives).
	await mkdir(join(root, "media", "neo"), { recursive: true });
	// The places of data disks: what the mock helper says is on its spare drive (packages/host/src/mock/data-disks.ts).
	for (const slot of DATA_SLOTS)
		await mkdir(join(root, dataDiskPath(slot), DATA_DISK_FOLDER), {
			recursive: true,
		});
	for (const name of ["documents", "movies", "photos"])
		await mkdir(join(root, dataDiskPath("disk1"), name), { recursive: true });
	await writeFile(
		join(root, dataDiskPath("disk1"), "photos", "list.txt"),
		"beach\nmountains\n",
	);
	await mkdir(join(root, "srv", "stacks", "demo"), { recursive: true });
	await writeFile(
		join(root, "srv", "stacks", "demo", "compose.yaml"),
		"services: {}\n",
	);
	await mkdir(join(root, "var", "lib", "libvirt", "images"), {
		recursive: true,
	});
	await writeFile(
		join(root, "var", "lib", "libvirt", "images", "disk.img"),
		"not a real disk",
	);
}
