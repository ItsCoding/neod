import {
	HW_COPY,
	type HwCpuResult,
	type HwDiskMode,
	type HwDiskResult,
	type HwDrive,
	type HwMemoryResult,
	type HwNetworkResult,
	type HwPart,
	type HwResult,
	type HwVerdict,
	hwStrictWorst,
} from "@neo/shared";

// Reads the report of `install/hwcheck/run.sh` and the raw readings of the tools in it, and turns them into results with a verdict
// and a one-line summary. Nothing here runs a program. A line of the report that starts with "@@ " is the script's own; every line
// of a tool's output starts with "| " (see the script), so the text of a tool can never pass for a line of the script.

const MB = 1_000_000;
const MiB = 1024 * 1024;

export interface ReportBlock {
	name: string;
	lines: string[];
}

export interface ParsedReport {
	run: string | null;
	startedAt: number | null;
	mode: string | null;
	parts: string[];
	disk: HwDiskMode | null;
	/** `done` when the script reached its end, `failed` or `cancelled` when it said so, null when the report just stops. */
	end: "done" | "failed" | "cancelled" | null;
	/** The `@@ kv` lines of each section, last one wins (`file=` lines of the disk test are in `files`). */
	kv: Record<string, Record<string, string>>;
	raw: Record<string, string[]>;
	smart: ReportBlock[];
	samples: Array<{ t: number; mhz: number | null; tempC: number | null }>;
	files: Array<{ index: number; mib: number; ok: boolean; at: number | null }>;
}

const KV = /^@@ kv ([A-Za-z0-9_]+)=(.*)$/;

/** Splits a report into its kv lines, its raw blocks and its samples. Unknown or malformed lines are ignored. */
export function parseReport(text: string): ParsedReport {
	const out: ParsedReport = {
		run: null,
		startedAt: null,
		mode: null,
		parts: [],
		disk: null,
		end: null,
		kv: {},
		raw: {},
		smart: [],
		samples: [],
		files: [],
	};
	let section = "";
	let block: { kind: "raw" | "smart"; name: string; lines: string[] } | null =
		null;
	for (const line of text.split("\n")) {
		if (block) {
			if (line.startsWith("| ")) {
				block.lines.push(line.slice(2));
				continue;
			}
			if (line === `@@ end ${block.kind} ${block.name}`) {
				if (block.kind === "raw") out.raw[block.name] = block.lines;
				else out.smart.push({ name: block.name, lines: block.lines });
				block = null;
				continue;
			}
			if (line.startsWith("@@")) {
				// a block that never closed: keep what it has and read the line as usual
				if (block.kind === "raw") out.raw[block.name] = block.lines;
				else out.smart.push({ name: block.name, lines: block.lines });
				block = null;
			} else continue;
		}
		if (!line.startsWith("@@ ")) continue;
		const match = KV.exec(line);
		if (line.startsWith("@@ run ")) {
			const f = fields(line.slice("@@ run ".length));
			out.run = f.id ?? null;
			out.startedAt = f.started ? Number(f.started) * 1000 : null;
			out.mode = f.mode ?? null;
			out.parts = f.parts ? f.parts.split(",").filter(Boolean) : [];
			out.disk = f.disk === "quick" || f.disk === "full" ? f.disk : null;
		} else if (line.startsWith("@@ section ")) {
			section = line.slice("@@ section ".length).trim();
			out.kv[section] ??= {};
		} else if (line.startsWith("@@ end section ")) {
			section = "";
		} else if (line.startsWith("@@ begin raw ")) {
			block = {
				kind: "raw",
				name: line.slice("@@ begin raw ".length),
				lines: [],
			};
		} else if (line.startsWith("@@ begin smart ")) {
			block = {
				kind: "smart",
				name: line.slice("@@ begin smart ".length),
				lines: [],
			};
		} else if (line.startsWith("@@ sample ")) {
			const f = fields(line.slice("@@ sample ".length));
			const mhz = Number(f.mhz);
			const temp = Number(f.temp_mc);
			out.samples.push({
				t: Number(f.t) || out.samples.length + 1,
				mhz: f.mhz !== undefined && /^\d+$/.test(f.mhz) && mhz > 0 ? mhz : null,
				tempC:
					f.temp_mc !== undefined && /^\d+$/.test(f.temp_mc)
						? Math.round(temp / 100) / 10
						: null,
			});
		} else if (line === "@@ end done") out.end = "done";
		else if (line === "@@ end failed") out.end = "failed";
		else if (line === "@@ end cancelled") out.end = "cancelled";
		else if (match) {
			const key = match[1] as string;
			const value = match[2] as string;
			const file = /^file=(\d+) mib=(\d+) result=(ok|bad)(?: at=(\d+))?$/.exec(
				`${key}=${value}`,
			);
			if (file) {
				out.files.push({
					index: Number(file[1]),
					mib: Number(file[2]),
					ok: file[3] === "ok",
					at: file[4] === undefined ? null : Number(file[4]),
				});
				continue;
			}
			const target = out.kv[section || "_"] ?? {};
			target[key] = value;
			out.kv[section || "_"] = target;
		}
	}
	if (block) {
		if (block.kind === "raw") out.raw[block.name] = block.lines;
		else out.smart.push({ name: block.name, lines: block.lines });
	}
	return out;
}

function fields(text: string): Record<string, string> {
	const out: Record<string, string> = {};
	for (const part of text.split(" ")) {
		const at = part.indexOf("=");
		if (at > 0) out[part.slice(0, at)] = part.slice(at + 1);
	}
	return out;
}

const num = (value: string | undefined): number | null => {
	if (value === undefined || !/^-?\d+(\.\d+)?$/.test(value)) return null;
	return Number(value);
};

const worst = (verdicts: HwVerdict[]): HwVerdict => {
	if (verdicts.includes("bad")) return "bad";
	if (verdicts.includes("warning")) return "warning";
	if (verdicts.includes("good")) return "good";
	return "unknown";
};

const gib = (bytes: number): string => {
	const value = bytes / (1024 * MiB);
	return value >= 100
		? `${Math.round(value)} GB`
		: `${Math.round(value * 10) / 10} GB`;
};

// ---- memory ----

/** Speed, slots and the number of modules from `dmidecode -t memory`. A box without it (a virtual machine) gives nulls. */
export function parseDmidecode(lines: string[]): {
	speedMTs: number | null;
	slotsUsed: number | null;
	slotsTotal: number | null;
} {
	let total = 0;
	let used = 0;
	const speeds: number[] = [];
	let current: {
		installed: boolean;
		speed: number | null;
		conf: number | null;
	} | null = null;
	const close = () => {
		if (!current) return;
		total += 1;
		if (current.installed) {
			used += 1;
			const s = current.conf ?? current.speed;
			if (s !== null) speeds.push(s);
		}
		current = null;
	};
	for (const raw of lines) {
		const line = raw.trim();
		if (line === "Memory Device") {
			close();
			current = { installed: false, speed: null, conf: null };
			continue;
		}
		if (/^Handle 0x/.test(line)) {
			close();
			continue;
		}
		if (!current) continue;
		const size = /^Size:\s*(.+)$/.exec(line);
		if (size) {
			current.installed = /^\d+\s*(MB|GB|TB|kB)/i.test(size[1] ?? "");
			continue;
		}
		const speed =
			/^(Configured Memory Speed|Configured Clock Speed|Speed):\s*(\d+)\s*(MT\/s|MHz)/.exec(
				line,
			);
		if (speed) {
			const value = Number(speed[2]);
			if (speed[1] === "Speed") current.speed = value;
			else current.conf = value;
		}
	}
	close();
	if (total === 0) return { speedMTs: null, slotsUsed: null, slotsTotal: null };
	return {
		speedMTs: speeds.length > 0 ? Math.min(...speeds) : null,
		slotsUsed: used,
		slotsTotal: total,
	};
}

export function memoryResult(p: ParsedReport): HwMemoryResult | undefined {
	const kv = p.kv.memory;
	if (!kv) return undefined;
	const totalKb = num(kv.mem_total_kb);
	const availKb = num(kv.mem_avail_kb);
	const testedMib = num(kv.mem_tested_mib) ?? 0;
	const exit = num(kv.memtester_exit);
	const totalBytes = totalKb === null ? null : totalKb * 1024;
	// memtester takes less than it was asked for when the system will not lock that much, and says so ("got 1000MB (...), trying
	// mlock ...locked."): the last such line is what it really tested. Without one the planned size stands.
	let lockedBytes: number | null = null;
	for (const line of p.raw.memtester ?? []) {
		const m = /^got\s+\d+MB \((\d+) bytes\), trying mlock \.\.\.locked/.exec(
			line,
		);
		if (m?.[1]) lockedBytes = Number(m[1]);
	}
	const plannedBytes = testedMib * MiB;
	const testedBytes =
		lockedBytes !== null && plannedBytes > 0
			? Math.min(lockedBytes, plannedBytes)
			: plannedBytes;
	const dmi = parseDmidecode(p.raw.dmidecode ?? []);
	const failures = (p.raw.memtester ?? []).filter((l) =>
		l.includes("FAILURE"),
	).length;
	const share =
		totalBytes && totalBytes > 0 ? Math.min(1, testedBytes / totalBytes) : null;
	let verdict: HwVerdict;
	let summary: string;
	let faults: number | null = null;
	const how =
		totalBytes !== null && testedBytes > 0
			? `Tested ${gib(testedBytes)} of ${gib(totalBytes)}${share !== null ? ` (${Math.round(share * 100)} %)` : ""}.`
			: "";
	if (testedMib === 0 || kv.memtester === "skipped") {
		verdict = "unknown";
		summary = "Not enough free memory to run the test.";
	} else if (exit === null) {
		verdict = "unknown";
		summary = "The memory test did not finish.";
	} else if (failures > 0 || (exit <= 7 && (exit & 6) !== 0)) {
		// memtester's own codes are 0 to 7 (bit 1: could not start, 2: stuck address, 4: another test failed). A code above 7 is a
		// signal or a shell's answer (killed, out of memory, crashed): it shows nothing wrong with the memory.
		faults = Math.max(failures, 1);
		verdict = "bad";
		summary = `The memory test found ${faults === 1 ? "a fault" : `${faults} faults`}. ${how} Do not trust this memory.`;
	} else if (exit === 0) {
		faults = 0;
		verdict = "good";
		summary = `No faults. ${how}`;
	} else {
		verdict = "unknown";
		summary = `The memory test could not run to its end (code ${exit}).`;
	}
	return {
		verdict,
		summary: summary.trim(),
		totalBytes,
		availableBytes: availKb === null ? null : availKb * 1024,
		testedBytes,
		testedShare: share,
		speedMTs: dmi.speedMTs,
		slotsUsed: dmi.slotsUsed,
		slotsTotal: dmi.slotsTotal,
		faults,
		note: HW_COPY.memory,
	};
}

// ---- SMART ----

type Json = Record<string, unknown>;
const isObj = (v: unknown): v is Json =>
	typeof v === "object" && v !== null && !Array.isArray(v);
const obj = (v: unknown): Json => (isObj(v) ? v : {});
const asNum = (v: unknown): number | null =>
	typeof v === "number" && Number.isFinite(v) ? v : null;
const asStr = (v: unknown): string | null =>
	typeof v === "string" && v.trim() !== "" ? v.trim().slice(0, 100) : null;

/** The note of a drive whose reading did not parse (cut off, garbled): its health is not known, and a disk test is not good then. */
const SMART_UNREADABLE = "SMART gave no readable answer.";

/** One drive from the JSON of `smartctl --json -a`. Never throws: a reading it cannot use is an `unknown` drive. */
export function parseSmartJson(text: string, device: string): HwDrive {
	const base: HwDrive = {
		device: device.slice(0, 60),
		model: null,
		kind: "other",
		sizeBytes: null,
		health: "unknown",
		wearPercent: null,
		powerOnHours: null,
		temperatureC: null,
		badBlocks: null,
		verdict: "unknown",
		note: "",
	};
	let json: unknown;
	try {
		json = JSON.parse(text);
	} catch {
		return { ...base, note: SMART_UNREADABLE };
	}
	if (!isObj(json)) return { ...base, note: SMART_UNREADABLE };
	const dev = obj(json.device);
	const type = asStr(dev.type) ?? "";
	const protocol = asStr(dev.protocol) ?? "";
	const kind: HwDrive["kind"] =
		type === "nvme" || protocol === "NVMe"
			? "nvme"
			: protocol === "ATA" || type === "sat" || type === "ata"
				? "sata"
				: "other";
	const model = asStr(json.model_name) ?? asStr(json.model_family);
	const size =
		asNum(obj(json.user_capacity).bytes) ?? asNum(json.nvme_total_capacity);
	const support = obj(json.smart_support);
	const status = obj(json.smart_status);
	const passed = typeof status.passed === "boolean" ? status.passed : null;
	const nvme = obj(json.nvme_smart_health_information_log);
	let hours =
		asNum(obj(json.power_on_time).hours) ?? asNum(nvme.power_on_hours);
	let temperature =
		asNum(obj(json.temperature).current) ?? asNum(nvme.temperature);
	let wear: number | null = null;
	let bad: number | null = null;
	const notes: string[] = [];
	let critical = 0;

	if (kind === "nvme") {
		wear = asNum(nvme.percentage_used);
		bad = asNum(nvme.media_errors);
		critical = asNum(nvme.critical_warning) ?? 0;
		const spare = asNum(nvme.available_spare);
		const threshold = asNum(nvme.available_spare_threshold);
		if (spare !== null && threshold !== null && spare < threshold)
			notes.push("The spare area is below its limit.");
		if (critical !== 0) notes.push("The drive reports a critical warning.");
	} else {
		const table = Array.isArray(obj(json.ata_smart_attributes).table)
			? (obj(json.ata_smart_attributes).table as unknown[])
			: [];
		let reallocated = 0;
		let pending = 0;
		let seen = false;
		for (const entry of table) {
			const attr = obj(entry);
			const id = asNum(attr.id);
			const raw = asNum(obj(attr.raw).value);
			const value = asNum(attr.value);
			if (id === null) continue;
			if (id === 5 && raw !== null) {
				reallocated += raw;
				seen = true;
			}
			if ((id === 197 || id === 198) && raw !== null) {
				pending += raw;
				seen = true;
			}
			if (id === 9 && hours === null && raw !== null) hours = raw;
			if (id === 194 && temperature === null && raw !== null)
				temperature = raw & 0xff;
			// the normalised value of these counts down from 100: the wear is what is gone
			if (
				[177, 231, 233, 202].includes(id) &&
				value !== null &&
				value <= 100 &&
				wear === null
			)
				wear = 100 - value;
		}
		if (seen) bad = reallocated + pending;
		if (reallocated > 0) notes.push(`${reallocated} reallocated sectors.`);
		if (pending > 0)
			notes.push(`${pending} sectors waiting to be reallocated.`);
	}

	let health: HwDrive["health"] = "unknown";
	if (support.available === false) {
		notes.unshift("This drive does not offer SMART.");
	} else if (passed === true) health = "passed";
	else if (passed === false) health = "failed";

	let verdict: HwVerdict = "unknown";
	if (health === "failed" || critical !== 0 || (wear !== null && wear >= 100))
		verdict = "bad";
	else if (
		(bad !== null && bad > 0) ||
		(wear !== null && wear >= 90) ||
		(temperature !== null && temperature >= 70) ||
		notes.some((n) => n.startsWith("The spare area"))
	)
		verdict = "warning";
	else if (health === "passed") verdict = "good";
	if (health === "failed") notes.unshift("SMART says this drive is failing.");
	if (wear !== null && wear >= 90 && wear < 100)
		notes.push(`${wear} % of its life is used.`);
	if (temperature !== null && temperature >= 70)
		notes.push(`It is hot (${temperature} °C).`);

	return {
		...base,
		model,
		kind,
		sizeBytes: size,
		health,
		wearPercent: wear,
		powerOnHours: hours,
		temperatureC: temperature,
		badBlocks: bad,
		verdict,
		note: notes.join(" ").slice(0, 300),
	};
}

/** Every drive of the raw readings the script (and `smart.read`) writes: one `@@ begin smart <device>` block each. */
export function parseSmartText(text: string): HwDrive[] {
	return parseSmartBlocks(parseReport(text).smart);
}

export function parseSmartBlocks(blocks: ReportBlock[]): HwDrive[] {
	return blocks
		.slice(0, 32)
		.map((b) => parseSmartJson(b.lines.join("\n"), b.name));
}

// ---- disk ----

/** MB/s of a fio run from its JSON (`jobs[0].read|write.bw_bytes`); null when there is none. */
export function parseFio(
	lines: string[],
	direction: "read" | "write",
): number | null {
	try {
		const json = JSON.parse(lines.join("\n")) as unknown;
		const jobs = obj(json).jobs;
		if (!Array.isArray(jobs) || jobs.length === 0) return null;
		const bw = asNum(obj(obj(jobs[0])[direction]).bw_bytes);
		return bw === null || bw <= 0 ? null : Math.round((bw / MB) * 10) / 10;
	} catch {
		return null;
	}
}

export function diskResult(p: ParsedReport): HwDiskResult | undefined {
	const kv = p.kv.disk;
	if (!kv) return undefined;
	const mode: HwDiskMode = kv.disk_mode === "full" ? "full" : "quick";
	const drives = parseSmartBlocks(p.smart);
	const plannedBytes = (num(kv.disk_planned_mib) ?? 0) * MiB;
	const writtenBytes = (num(kv.disk_written_mib) ?? 0) * MiB;
	const verifiedBytes = (num(kv.disk_verified_mib) ?? 0) * MiB;
	const fsBytes = kv.disk_fs_total_mib
		? (num(kv.disk_fs_total_mib) ?? 0) * MiB
		: null;
	const freeBefore = kv.disk_free_mib
		? (num(kv.disk_free_mib) ?? 0) * MiB
		: null;
	const rereadOk = num(kv.disk_reread_ok) ?? 0;
	const stopped = kv.disk_stopped ?? "none";
	const skipped = kv.disk_test !== undefined || plannedBytes === 0;
	// "good" needs complete evidence, "bad" needs the hardware itself shown wrong (a block that came back wrong or missing, a drive
	// that answered with an input/output error). Everything else (a read back that is missing, cut off or not from the disk, a write
	// that stopped for any other reason, a tool that failed) is "unknown", with its reason.
	const cacheVerified = kv.disk_cache === "verified";
	const badKind = kv.disk_bad_kind ?? "";
	let skipReason: HwDiskResult["skipReason"] = null;
	let readBack: HwDiskResult["readBack"];
	if (skipped) {
		readBack = "skipped";
		skipReason =
			kv.disk_test === "skipped_no_openssl" ? "no_openssl" : "no_room";
	} else if (kv.disk_readback === "bad") {
		readBack = "bad";
	} else if (kv.disk_readback === "ok" && verifiedBytes > 0) {
		readBack = cacheVerified ? "ok" : "unverified";
	} else if (kv.disk_readback === "unstable" && rereadOk > 0) {
		readBack = "unstable";
	} else {
		readBack = "skipped";
		if (kv.disk_readback === "error") skipReason = "read_error";
		else if (kv.disk_readback === "none" || kv.disk_readback === "ok")
			skipReason = "nothing_written";
	}
	// what the tools said when a write or a read failed
	let problem: HwDiskResult["problem"] = null;
	const clip = (text: string | undefined): string =>
		(text ?? "").trim().slice(0, 200);
	if (!skipped) {
		if (stopped === "io_error")
			problem = { kind: "io_error", text: clip(kv.disk_write_error) };
		else if (readBack === "bad" && badKind === "io_error")
			problem = { kind: "io_error", text: clip(kv.disk_first_bad_dd) };
		else if (stopped === "write_error")
			problem = { kind: "write_error", text: clip(kv.disk_write_error) };
		else if (kv.disk_readback === "error")
			problem = { kind: "read_error", text: clip(kv.disk_read_error) };
	}
	const ioError = problem?.kind === "io_error";
	const stoppedEarly =
		!skipped && stopped !== "none" && writtenBytes < plannedBytes;
	const readMBps = parseFio(p.raw.fio_read ?? [], "read") ?? null;
	let writeMBps = parseFio(p.raw.fio_write ?? [], "write");
	if (writeMBps === null) {
		const seconds = num(kv.disk_write_seconds);
		if (seconds && seconds > 0 && writtenBytes > 0)
			writeMBps = Math.round((writtenBytes / MB / seconds) * 10) / 10;
	}
	const badAt = readBack === "bad" ? (num(kv.disk_bad_at) ?? 0) : null;
	const used =
		fsBytes !== null && freeBefore !== null
			? Math.max(0, fsBytes - freeBefore)
			: 0;
	const holds = readBack === "bad" && !ioError ? used + verifiedBytes : null;
	// a test that did not write everything it meant to, for any reason, is not a whole test
	const incomplete =
		stoppedEarly ||
		stopped === "enospc" ||
		stopped === "write_error" ||
		stopped === "io_error";
	const coversAll =
		mode === "full" &&
		!stoppedEarly &&
		(readBack === "ok" || readBack === "bad");

	// A drive whose reading did not parse is not "good" and not "fine": nobody knows its health. A drive that does not offer SMART
	// at all (a virtual disk) is a different case: there is simply no health to read.
	const unreadable = drives.some((d) => d.note === SMART_UNREADABLE);
	const verdicts: HwVerdict[] = [];
	const driveVerdict = worst(drives.map((d) => d.verdict));
	if (driveVerdict !== "unknown") verdicts.push(driveVerdict);
	if (unreadable) verdicts.push("unknown");
	if (ioError || readBack === "bad") verdicts.push("bad");
	else if (readBack === "unstable") verdicts.push("warning");
	else if (readBack === "ok" && !incomplete) verdicts.push("good");
	else verdicts.push("unknown"); // skipped, unverified, stopped early, not written whole
	const verdict = hwStrictWorst(verdicts);

	const worn = drives.find((d) => d.wearPercent !== null)?.wearPercent ?? null;
	const sick = drives.find(
		(d) => d.verdict === "bad" || d.verdict === "warning",
	);
	let summary: string;
	if (ioError) {
		summary = `The drive answered with an input/output error${problem?.text ? ` (${problem.text})` : ""} while the test files were ${stopped === "io_error" ? "written" : "read back"}. Do not trust this disk.`;
	} else if (readBack === "bad") {
		const claim = fsBytes !== null ? gib(fsBytes) : "what it claims";
		summary =
			holds !== null
				? `Holds less than it claims. Test data came back wrong or missing; it seems to hold about ${gib(holds)} of ${claim}. Do not trust this disk.`
				: "Holds less than it claims. Test data came back wrong or missing. Do not trust this disk.";
	} else if (sick && sick.verdict === "bad") {
		summary = `${sick.model ?? sick.device}: ${sick.note || "SMART reports a problem."}`;
	} else if (problem?.kind === "write_error") {
		summary = `The write test stopped with an error that is not the disk filling up${problem.text ? ` (${problem.text})` : ""}, so it is not complete and nothing is known about whether the disk holds what it claims.${verifiedBytes > 0 ? ` What was written before it (${gib(verifiedBytes)}) read back right.` : ""}`;
	} else if (readBack === "unstable") {
		summary = `Not proven bad, but worth watching: ${rereadOk === 1 ? "1 test file" : `${rereadOk} test files`} came back wrong at first and right when read again.${
			!cacheVerified
				? " The others may have been read from the cache, not from the disk."
				: incomplete
					? " The test was not complete."
					: " The others read back right."
		} Run the check again, and look at the cable and the SMART values of the drive.`;
	} else if (readBack === "skipped") {
		const why =
			skipReason === "no_openssl"
				? "openssl is not installed on that box, so no test file could be made"
				: skipReason === "nothing_written"
					? "the free space went before the first test file could be written"
					: skipReason === "no_room"
						? "not enough free space"
						: skipReason === "read_error"
							? `the test files could not be read back${problem?.text ? `: ${problem.text}` : ""}`
							: "it was cancelled or did not finish";
		summary =
			(drives.length > 0
				? `Health read for ${drives.length === 1 ? "one drive" : `${drives.length} drives`}. `
				: "SMART gave nothing. ") +
			`The write test did not run (${why}), so nothing is known about whether the disk holds what it claims.`;
	} else if (readBack === "unverified") {
		summary = `${HW_COPY.cacheUnverified}${worn !== null ? ` Wear ${worn} %.` : ""}`;
	} else if (stopped === "enospc") {
		summary = `The disk filled up after ${gib(writtenBytes)} of ${gib(plannedBytes)}, so the test is not complete and does not show that the disk holds what it claims. Something else may have used the space; run it again. The part that was tested (${gib(verifiedBytes)}) read back right.`;
	} else if (stoppedEarly) {
		summary = `The test stopped early (${gib(writtenBytes)} of ${gib(plannedBytes)}) because the free space shrank, so it is not complete and does not show that the disk holds what it claims. The part that was tested (${gib(verifiedBytes)}) read back right.`;
	} else if (mode === "quick") {
		summary = `The part that was tested (${gib(verifiedBytes)}) is fine: every test file came back right.${worn !== null ? ` Wear ${worn} %.` : ""}`;
	} else {
		summary = `Holds what it claims over the free space: ${gib(verifiedBytes)} written and read back right.${worn !== null ? ` Wear ${worn} %.` : ""}`;
	}
	if (unreadable && readBack !== "bad" && !ioError)
		summary += " The health of a drive could not be read.";

	let note = "";
	if (mode === "quick") note = HW_COPY.quickDisk;
	else note = HW_COPY.fullDisk;
	if (drives.length === 0 || drives.every((d) => d.health === "unknown"))
		note +=
			" No SMART health was available (a virtual disk or a drive that does not offer it).";

	return {
		verdict,
		summary: summary.slice(0, 400),
		mode,
		drives,
		fileSystemBytes: fsBytes,
		freeBytesBefore: freeBefore,
		plannedBytes,
		writtenBytes,
		verifiedBytes,
		readBack,
		rereadOk,
		skipReason,
		problem,
		badAtBytes: badAt,
		holdsAboutBytes: holds,
		stoppedEarly,
		coversAllFreeSpace: coversAll,
		readMBps,
		writeMBps,
		note: note.slice(0, 400),
	};
}

// ---- processor ----

export function parseSysbench(lines: string[]): number | null {
	for (const line of lines) {
		const m = /events per second:\s*([0-9]+(?:\.[0-9]+)?)/.exec(line);
		if (m) return Number(m[1]);
	}
	return null;
}

export function cpuResult(p: ParsedReport): HwCpuResult | undefined {
	const kv = p.kv.cpu;
	if (!kv) return undefined;
	const single = parseSysbench(p.raw.sysbench_single ?? []);
	const multi = parseSysbench(p.raw.sysbench_multi ?? []);
	// Both runs must have ended on their own (exit 0) and given a score. A score from a run that was cut off (the owner cancelled,
	// the kernel killed sysbench) or a report that never says how the run ended is not a whole measurement.
	const complete =
		single !== null &&
		multi !== null &&
		num(kv.sysbench_single_exit) === 0 &&
		num(kv.sysbench_multi_exit) === 0;
	const samples = p.samples;
	const clocks = samples
		.filter((s) => s.mhz !== null)
		.map((s) => s.mhz as number);
	const temps = samples
		.filter((s) => s.tempC !== null)
		.map((s) => s.tempC as number);
	const hasSensors = temps.length > 0;
	const startClock =
		clocks.length > 0 ? Math.max(...clocks.slice(0, 10)) : null;
	const endClock = clocks.length > 0 ? Math.min(...clocks.slice(-10)) : null;
	const tempMax = temps.length > 0 ? Math.max(...temps) : null;
	const before = (kv.throttle_before ?? "0 0").split(" ").map(Number);
	const after = (kv.throttle_after ?? "0 0").split(" ").map(Number);
	const counted = (after[1] ?? 0) > (before[1] ?? 0);
	const slowed =
		clocks.length >= 20 &&
		startClock !== null &&
		endClock !== null &&
		endClock < startClock * 0.85;
	const throttled = counted || slowed;
	const hot = tempMax !== null && tempMax >= 90;
	let verdict: HwVerdict;
	const bits: string[] = [];
	if (single === null && multi === null) {
		verdict = "unknown";
		bits.push("The processor test did not give a result.");
	} else {
		// slowing down or running hot is a finding that stands even when the run did not end; "good" needs both runs to be whole
		verdict = throttled || hot ? "warning" : complete ? "good" : "unknown";
		if (!complete)
			bits.push(
				`The processor test did not run to its end (${single === null ? "no result with one thread" : "one thread done"}, ${multi === null ? "no result with all threads" : "all threads done"}${num(kv.sysbench_multi_exit) !== 0 || num(kv.sysbench_single_exit) !== 0 ? ", sysbench did not end normally" : ""}).`,
			);
		else if (single !== null && multi !== null)
			bits.push(
				`${Math.round(single)} events/s with one thread, ${Math.round(multi)} with all.`,
			);
		if (throttled)
			bits.push(
				counted
					? "The processor slowed itself down under load (the kernel counted thermal throttling)."
					: `The clock fell from ${startClock} to ${endClock} MHz under load.`,
			);
		else if (hot) bits.push(`It reached ${tempMax} °C.`);
		else if (hasSensors) bits.push(`Peak ${tempMax} °C; no throttling.`);
		else
			bits.push(
				"No temperature to read here (a virtual machine?), so throttling could not be judged.",
			);
	}
	return {
		verdict,
		summary: bits.join(" ").slice(0, 400),
		model:
			kv.cpu_model && kv.cpu_model !== "unknown"
				? kv.cpu_model.slice(0, 120)
				: null,
		cores: num(kv.cpu_cores),
		threads: num(kv.cpu_threads),
		singleScore: single,
		multiScore: multi,
		clockStartMHz: startClock,
		clockEndMHz: endClock,
		temperatureMaxC: tempMax,
		throttled,
		hasSensors,
		note: hasSensors
			? ""
			: "No clock or temperature sensors were found, so throttling cannot be seen.",
	};
}

// ---- network (measured by box 1) ----

export function networkResult(o: {
	peer: string;
	upBytes: number;
	upMs: number;
	downBytes: number;
	downMs: number;
	seconds: number;
}): HwNetworkResult {
	const mbps = (bytes: number, ms: number): number | null =>
		ms > 0 && bytes > 0
			? Math.round(((bytes * 8) / 1e6 / (ms / 1000)) * 10) / 10
			: null;
	const up = mbps(o.upBytes, o.upMs);
	const down = mbps(o.downBytes, o.downMs);
	let verdict: HwVerdict;
	let summary: string;
	// each direction has to have run for most of its time: a stream that broke after a second says nothing about the link
	const whole = o.upMs >= o.seconds * 800 && o.downMs >= o.seconds * 800;
	if (up === null || down === null) {
		verdict = "unknown";
		summary = "The network test gave no result.";
	} else if (!whole) {
		verdict = "unknown";
		summary = `The network test was cut short (${Math.round(o.upMs / 1000)} s up, ${Math.round(o.downMs / 1000)} s down of ${o.seconds} s each), so its speed shows nothing.`;
	} else {
		const low = Math.min(up, down);
		const high = Math.max(up, down);
		// a slow measurement through ssh is not proof that the network card or the cable is wrong: at worst a warning
		verdict = low < 500 || high > low * 2 ? "warning" : "good";
		summary = `${Math.round(up)} Mbit/s to ${o.peer}, ${Math.round(down)} Mbit/s back, through ssh.`;
		if (low < 500 && low >= 50) summary += " Below what a gigabit link gives.";
		else if (low < 50) summary += " Very slow.";
		else if (high > low * 2) summary += " The two directions differ a lot.";
	}
	return {
		verdict,
		summary,
		peer: o.peer.slice(0, 60),
		upMbps: up,
		downMbps: down,
		seconds: o.seconds,
		via: "ssh",
		note: HW_COPY.network,
	};
}

// ---- everything ----

/** The results of the parts the unit ran (memory, disk, cpu). A part that is not in the report has no result. */
export function buildResult(report: string, want: readonly HwPart[]): HwResult {
	const p = parseReport(report);
	const result: HwResult = {};
	if (want.includes("memory")) {
		const r = memoryResult(p);
		if (r) result.memory = r;
	}
	if (want.includes("disk")) {
		const r = diskResult(p);
		if (r) result.disk = r;
	}
	if (want.includes("cpu")) {
		const r = cpuResult(p);
		if (r) result.cpu = r;
	}
	return result;
}
