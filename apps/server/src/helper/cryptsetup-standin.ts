import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

// A cryptsetup for the tests of disk-key-child.ts. It has the keyslots of one volume in a file and takes its keys the way the real
// one does (2.7.5, the one of Debian 13): from a file it opens by its name, or for `-` from its standard input. So a call that
// could not hand over a key fails here too. It runs in the test itself, or as a program: node cryptsetup-standin.ts <state> <args>.

export interface StandinState {
	volume: string;
	/** What opens each keyslot, in base64. */
	slots: Record<string, string>;
	/** The names the volume was opened under. */
	open: { name: string; slot: string; readOnly: boolean }[];
	/** The first words of the calls, with the keyslot they were about. */
	log: string[];
}

const VALUES = new Set([
	"--key-slot",
	"--key-file",
	"--type",
	"--pbkdf",
	"--pbkdf-memory",
	"--pbkdf-force-iterations",
	"--iter-time",
	"--header-backup-file",
	"--uuid",
]);
const FLAGS = new Set(["--batch-mode", "--test-passphrase", "--readonly"]);

/** Exit codes: 1 wrong use or another failure, 2 no key opens it. */
export function standin(
	path: string,
	argv: string[],
	stdin: () => Buffer,
): number {
	const [verb = "", ...rest] = argv;
	const options = new Map<string, string>();
	const words: string[] = [];
	for (let i = 0, only = false; i < rest.length; i += 1) {
		const arg = rest[i] as string;
		if (only || !arg.startsWith("--")) words.push(arg);
		else if (arg === "--") only = true;
		else if (FLAGS.has(arg)) options.set(arg, "");
		else {
			const [name = "", value] = arg.split(/=(.*)/s);
			if (!VALUES.has(name)) return 1;
			options.set(name, value ?? (rest[++i] as string));
		}
	}
	const state = JSON.parse(readFileSync(path, "utf8")) as StandinState;
	const save = () => writeFileSync(path, JSON.stringify(state));
	let input: Buffer | null = null;
	const read = (name: string | undefined): string => {
		if (name !== undefined && name !== "-")
			return readFileSync(name).toString("base64");
		// it can be read once
		if (input !== null) throw new Error("standard input was read before");
		input = stdin();
		return input.toString("base64");
	};
	const opened = (secret: string, but?: string) =>
		Object.keys(state.slots).find(
			(n) => n !== but && state.slots[n] === secret,
		);
	const slot = options.get("--key-slot");
	state.log.push(
		[
			options.has("--test-passphrase") ? "test" : verb,
			verb === "luksKillSlot" ? words[1] : slot,
		]
			.filter((w) => w !== undefined)
			.join(" "),
	);
	save();
	try {
		switch (verb) {
			case "open": {
				const secret = read(options.get("--key-file"));
				if (slot !== undefined && state.slots[slot] === undefined) return 1;
				const by = slot ?? opened(secret);
				if (by === undefined || state.slots[by] !== secret) return 2;
				if (options.has("--test-passphrase")) return 0;
				if (words[1] === undefined) return 1;
				state.open.push({
					name: words[1],
					slot: by,
					readOnly: options.has("--readonly"),
				});
				save();
				return 0;
			}
			case "luksFormat": {
				state.volume = options.get("--uuid") ?? "";
				state.slots = { [slot ?? "0"]: read(options.get("--key-file")) };
				save();
				return 0;
			}
			case "luksAddKey": {
				if (slot === undefined) return 1;
				if (opened(read(options.get("--key-file"))) === undefined) return 2;
				const added = read(words[1]);
				if (added === "" || state.slots[slot] !== undefined) return 1;
				state.slots[slot] = added;
				save();
				return 0;
			}
			case "luksKillSlot": {
				const gone = words[1] ?? "";
				if (state.slots[gone] === undefined) return 1;
				if (opened(read(options.get("--key-file")), gone) === undefined)
					return 2;
				delete state.slots[gone];
				save();
				return 0;
			}
			case "luksHeaderBackup": {
				const to = options.get("--header-backup-file");
				if (to === undefined || existsSync(to)) return 1;
				writeFileSync(to, standinHeader(state));
				return 0;
			}
			default:
				return 1;
		}
	} catch {
		return 1;
	}
}

/** The start of a LUKS2 header: the magic, the version, the id at byte 168. The keyslots follow as text. */
export function standinHeader(
	state: Pick<StandinState, "volume" | "slots">,
): Buffer {
	const header = Buffer.alloc(4096);
	Buffer.from([0x4c, 0x55, 0x4b, 0x53, 0xba, 0xbe, 0, 2]).copy(header);
	header.write(state.volume, 168, "utf8");
	return Buffer.concat([header, Buffer.from(JSON.stringify(state.slots))]);
}

if (process.argv[1] === fileURLToPath(import.meta.url))
	process.exitCode = standin(process.argv[2] ?? "", process.argv.slice(3), () =>
		readFileSync(0),
	);
