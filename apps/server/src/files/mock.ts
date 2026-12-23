import { mkdir, readdir, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { HOME_FOLDERS } from "@neo/shared";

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
