import { open, stat, writeFile } from "node:fs/promises";
import { NeoError } from "@neo/shared";
import { qcow2Header } from "../libvirt/qcow2-fixture.js";

// `qemu-img` for the mock host, which must work where no such program is: it answers `info` from the head of the file, and what it converts
// is an empty QCOW2 image of the same size, as the mock host holds no disk data. The head was judged by neod before; nothing is judged here.

const GIB = 2 ** 30;

/** How large the disk in the image is. A VHDX keeps that behind two tables: any size does here. */
async function virtualSize(file: string, format: string): Promise<number> {
	const bytes = (await stat(file)).size;
	const at = async (from: number, length: number) => {
		const handle = await open(file, "r");
		try {
			const out = Buffer.alloc(length);
			await handle.read(out, 0, length, from);
			return out;
		} finally {
			await handle.close();
		}
	};
	switch (format) {
		case "raw":
			return bytes;
		case "qcow2":
			return Number((await at(24, 8)).readBigUInt64BE(0));
		case "vmdk":
			return Number((await at(12, 8)).readBigUInt64LE(0)) * 512;
		case "vpc":
			return Number((await at(bytes - 512 + 48, 8)).readBigUInt64BE(0));
		default:
			return 8 * GIB;
	}
}

/** Runs the three commands neod gives: `info`, `convert` to QCOW2, `resize`. */
export async function mockQemuImg(args: readonly string[]): Promise<string> {
	const [command] = args;
	const format = args[args.indexOf("-f") + 1] ?? "raw";
	const files = args.slice(args.indexOf("--") + 1);
	const file = files[0] ?? "";
	if (command === "info") {
		const own = { name: "file", info: { format: "file" } };
		return JSON.stringify({
			filename: file,
			format,
			"virtual-size": await virtualSize(file, format),
			"actual-size": (await stat(file)).size,
			children: [own],
			...(format === "vmdk"
				? {
						"format-specific": {
							type: "vmdk",
							data: {
								"create-type": "monolithicSparse",
								extents: [{ filename: file, format: "SPARSE" }],
							},
						},
					}
				: {}),
		});
	}
	if (command === "convert" && files[1]) {
		const sizeBytes = await virtualSize(file, format);
		await writeFile(files[1], qcow2Header({ sizeBytes }), { mode: 0o600 });
		return "";
	}
	if (command === "resize" && files[1]) {
		await writeFile(file, qcow2Header({ sizeBytes: Number(files[1]) }));
		return "";
	}
	throw new NeoError(
		"INTERNAL",
		`The mock host has no qemu-img ${command ?? ""}`,
	);
}
