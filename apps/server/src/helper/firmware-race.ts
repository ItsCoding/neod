import {
	existsSync,
	mkdirSync,
	readdirSync,
	readFileSync,
	renameSync,
	symlinkSync,
	unlinkSync,
	writeFileSync,
} from "node:fs";
import { join } from "node:path";
import {
	createFirmwareModule,
	defaultFirmwareDeps,
	type FirmwareDeps,
} from "./firmware.js";
import { runOp } from "./ops.js";

// The swap race of I-1 as a scenario that needs a real /proc (Linux): the swtpm user renames its `tpm2` folder and puts
// a symlink to somewhere else in its place while the helper is between opening the folder and the renames. The helper
// must go on in the folder it opened and touch nothing of the decoy. Used by a unit test (on Linux) and, bundled, by
// the real-host test that runs it inside the dev target.

const UUID = "0c6f3a52-9d41-4a4e-8d57-3f6e7b1c2a10";
const NAME = "win11";
const b64 = (text: string) => Buffer.from(text).toString("base64");

/** Returns what went wrong (empty when the helper stayed in its folder). `root` is an empty folder. */
export async function runSwapRace(root: string): Promise<string[]> {
	const problems: string[] = [];
	const nvram = join(root, "nvram");
	const swtpm = join(root, "swtpm");
	const run = join(root, "run");
	const decoy = join(root, "decoy");
	const tpm = join(swtpm, UUID, "tpm2");
	const kept = join(root, "kept");
	for (const dir of [nvram, swtpm, run, join(run, "swtpm"), decoy, tpm])
		mkdirSync(dir, { recursive: true });
	mkdirSync(kept, { mode: 0o700 });
	writeFileSync(join(root, "qemu.conf"), 'swtpm_user = "tss"\n');
	const uid = process.getuid?.() ?? 0;
	writeFileSync(join(root, "passwd"), `tss:x:${uid}:${uid}::/:/bin/false\n`);
	writeFileSync(join(root, "group"), `tss:x:${uid}:\n`);
	writeFileSync(join(tpm, "tpm2-00.permall"), "OLD");
	writeFileSync(join(decoy, "tpm2-00.permall"), "DECOY");
	writeFileSync(join(decoy, "unit.service"), "KEEP");

	// The swap happens at the nth time the helper reaches `point`.
	const state: { swap: "off" | "armed" | "done" } = { swap: "off" };
	const swapped = () => state.swap === "done";
	let when: { point: "opened" | "file"; nth: number } = {
		point: "opened",
		nth: 1,
	};
	let seen = 0;
	const deps: FirmwareDeps = {
		...defaultFirmwareDeps(),
		nvramDir: nvram,
		swtpmDir: swtpm,
		keptDir: kept,
		qemuRunDir: run,
		swtpmRunDir: join(run, "swtpm"),
		qemuConf: join(root, "qemu.conf"),
		passwd: join(root, "passwd"),
		group: join(root, "group"),
		rootUid: uid,
		hook: (point) => {
			if (state.swap !== "armed" || point !== when.point) return;
			seen += 1;
			if (seen < when.nth) return;
			state.swap = "done";
			renameSync(tpm, `${tpm}.moved`);
			symlinkSync(decoy, tpm);
		},
	};
	const module = createFirmwareModule(deps);
	const write = (step: string, extra: object = {}) =>
		runOp(module.ops as never, "vm.firmware.write", {
			name: NAME,
			uuid: UUID,
			step,
			...extra,
		});
	const decoyIntact = (when: string) => {
		const names = readdirSync(decoy).sort();
		if (names.join(",") !== "tpm2-00.permall,unit.service")
			problems.push(`${when}: the decoy folder has ${names.join(",")}`);
		if (readFileSync(join(decoy, "tpm2-00.permall"), "utf8") !== "DECOY")
			problems.push(`${when}: the decoy file changed`);
		if (readFileSync(join(decoy, "unit.service"), "utf8") !== "KEEP")
			problems.push(`${when}: the decoy unit changed`);
	};

	// 1. the swap happens after the folders are open and before the staged files are written
	// (stage first looks for kept copies and discards leftovers, each of which opens the folders once: the swap is at the third opening)
	state.swap = "armed";
	when = { point: "opened", nth: 3 };
	seen = 0;
	await write("stage", {
		tpm: [{ name: "tpm2-00.permall", data: b64("NEW") }],
	});
	if (!swapped()) problems.push("the swap did not happen during stage");
	decoyIntact("stage");
	const moved = `${tpm}.moved`;
	if (!existsSync(join(moved, "tpm2-00.permall.neo-new")))
		problems.push("stage did not write into the folder it opened");

	// 2. put things back, then swap again between the plan and the renames of a commit
	unlinkSync(tpm);
	renameSync(moved, tpm);
	await write("stage", {
		tpm: [{ name: "tpm2-00.permall", data: b64("NEW") }],
	});
	state.swap = "armed";
	when = { point: "file", nth: 1 };
	seen = 0;
	await write("commit");
	if (!swapped()) problems.push("the swap did not happen during commit");
	decoyIntact("commit");
	if (readFileSync(join(moved, "tpm2-00.permall"), "utf8") !== "NEW")
		problems.push("commit did not swap the file in the folder it opened");

	// 3. what the steps replaced is kept aside (the helper says so), and it comes from the folder it opened, never from the decoy
	const sets = join(kept, UUID);
	const aside = (existsSync(sets) ? readdirSync(sets) : []).flatMap((set) =>
		readdirSync(join(sets, set)).map((file) =>
			readFileSync(join(sets, set, file), "utf8"),
		),
	);
	if (!aside.includes("OLD"))
		problems.push("the file the commit replaced was not kept aside");
	if (aside.some((text) => text !== "OLD" && text !== "NEW"))
		problems.push("something from outside the folder was kept aside");
	return problems;
}

if (process.argv[2] === "--run-race") {
	const root = process.argv[3] ?? "";
	runSwapRace(root).then(
		(problems) => {
			process.stdout.write(`${JSON.stringify(problems)}\n`);
			process.exit(problems.length === 0 ? 0 : 1);
		},
		(error) => {
			process.stderr.write(`${String(error)}\n`);
			process.exit(2);
		},
	);
}
