import {
	type HwcheckStartArgs,
	type HwcheckStatusResult,
	NeoError,
	type SmartReadResult,
} from "@neo/shared";

// The hardware check of the mock host: the same helper operations as the real ones (`hwcheck.start/status/cancel`, `smart.read`)
// with a scripted run, so the panel and its screens can be built and tested without a drive to write to or memory to fill. The
// run takes `durationMs` (default 12 s, `NEO_MOCK_HWCHECK_MS`) and ends with a report in exactly the format of install/hwcheck/run.sh.
// `NEO_MOCK_HWCHECK=bad-disk` makes the disk read back wrong ("holds less than it claims"), `throttle` makes the processor slow
// down, `fault` puts a memory fault in, `no-start` takes the order and never runs the check (a unit that does not come up: the box goes
// on saying `idle`). The four tools are "missing" until a start with the owner's agreement installs them.

export interface MockHwcheckOptions {
	durationMs?: number;
	/** `ok`, `bad-disk`, `throttle`, `fault` or `no-start`. Default: the `NEO_MOCK_HWCHECK` of the environment, else `ok`. */
	scenario?: string;
	/** `false`: the tools are installed from the start. Default: they are missing. */
	toolsMissing?: boolean;
}

const MIB = 1024 * 1024;
const ALL_PACKAGES = ["fio", "memtester", "smartmontools", "sysbench"] as const;

const NVME = {
	device: { name: "/dev/nvme0", type: "nvme", protocol: "NVMe" },
	model_name: "Example NVMe 1TB",
	user_capacity: { bytes: 1000204886016 },
	smart_support: { available: true, enabled: true },
	smart_status: { passed: true },
	nvme_smart_health_information_log: {
		critical_warning: 0,
		temperature: 41,
		percentage_used: 4,
		power_on_hours: 2468,
		media_errors: 0,
	},
	temperature: { current: 41 },
	power_on_time: { hours: 2468 },
};

const block = (kind: string, name: string, text: string): string =>
	`@@ begin ${kind} ${name}\n${text
		.split("\n")
		.map((l) => `| ${l}`)
		.join("\n")}\n@@ end ${kind} ${name}`;

export interface MockHwcheck {
	call(
		op: "hwcheck.start" | "hwcheck.status" | "hwcheck.cancel" | "smart.read",
		args: unknown,
	): unknown;
}

export function createMockHwcheck(
	opts: MockHwcheckOptions = {},
	now: () => number = Date.now,
): MockHwcheck {
	const duration =
		opts.durationMs ?? Number(process.env.NEO_MOCK_HWCHECK_MS ?? 12_000);
	const scenario = opts.scenario ?? process.env.NEO_MOCK_HWCHECK ?? "ok";
	let missing: string[] = opts.toolsMissing === false ? [] : [...ALL_PACKAGES];
	let current: {
		args: HwcheckStartArgs;
		startedAt: number;
		cancelledAt: number | null;
	} | null = null;

	const smartText = (): string =>
		block("smart", "/dev/nvme0", JSON.stringify(NVME));

	function report(args: HwcheckStartArgs, startedAt: number): string {
		const lines = [
			"@@ neo-hwcheck 1",
			`@@ run id=${args.run} started=${Math.floor(startedAt / 1000)} mode=check parts=${args.parts.join(",")} disk=${args.disk}`,
		];
		if (args.parts.includes("memory"))
			lines.push(
				"@@ section memory",
				"@@ kv mem_total_kb=16384000",
				"@@ kv mem_avail_kb=14000000",
				"@@ kv mem_tested_mib=10900",
				block(
					"raw",
					"dmidecode",
					[
						"Memory Device",
						"\tSize: 8 GB",
						"\tSpeed: 3200 MT/s",
						"\tConfigured Memory Speed: 3200 MT/s",
						"Memory Device",
						"\tSize: 8 GB",
						"\tSpeed: 3200 MT/s",
						"\tConfigured Memory Speed: 3200 MT/s",
					].join("\n"),
				),
				block(
					"raw",
					"memtester",
					scenario === "fault"
						? "Stuck Address : setting 3\nFAILURE: 0xa5a5a5a5 != 0xa5a5a5a4 at offset 0x00001000."
						: "Stuck Address : setting 3\nok",
				),
				`@@ kv memtester_exit=${scenario === "fault" ? 2 : 0}`,
				"@@ end section memory",
			);
		if (args.parts.includes("disk")) {
			const planned = args.disk === "full" ? 800_000 : 10_240;
			const bad = scenario === "bad-disk";
			lines.push(
				"@@ section disk",
				`@@ kv disk_mode=${args.disk}`,
				"@@ kv disk_fs_total_mib=953000",
				"@@ kv disk_free_mib=900000",
				`@@ kv disk_planned_mib=${planned}`,
				"@@ kv disk_file_mib=1024",
				smartText(),
				"@@ kv disk_direct=1",
				`@@ kv disk_written_mib=${planned}`,
				"@@ kv disk_stopped=none",
				`@@ kv disk_verified_mib=${bad ? Math.floor(planned / 2) : planned}`,
				"@@ kv disk_cache=verified",
				`@@ kv disk_readback=${bad ? "bad" : "ok"}`,
				...(bad ? [`@@ kv disk_bad_at=${Math.floor(planned / 2) * MIB}`] : []),
				block(
					"raw",
					"fio_read",
					'{"jobs":[{"read":{"bw_bytes":3100000000},"write":{"bw_bytes":0}}]}',
				),
				block(
					"raw",
					"fio_write",
					'{"jobs":[{"read":{"bw_bytes":0},"write":{"bw_bytes":2400000000}}]}',
				),
				"@@ end section disk",
			);
		}
		if (args.parts.includes("cpu")) {
			const slow = scenario === "throttle";
			lines.push(
				"@@ section cpu",
				"@@ kv cpu_model=Example CPU 3000 @ 3.00GHz",
				"@@ kv cpu_threads=8",
				"@@ kv cpu_cores=4",
				block("raw", "sysbench_single", "    events per second:  1180.40"),
				"@@ kv sysbench_single_exit=0",
				block("raw", "sysbench_multi", "    events per second:  4410.75"),
				"@@ kv sysbench_multi_exit=0",
				...Array.from({ length: 30 }, (_, i) => {
					const mhz = slow && i >= 10 ? 2400 : 4200;
					const temp = slow && i >= 10 ? 93000 : 68000;
					return `@@ sample t=${i + 1} mhz=${mhz} temp_mc=${temp}`;
				}),
				"@@ kv throttle_before=4 0",
				`@@ kv throttle_after=4 ${slow ? 12 : 0}`,
				"@@ end section cpu",
			);
		}
		lines.push("@@ end done");
		return lines.join("\n");
	}

	function status(): HwcheckStatusResult {
		if (!current)
			return {
				state: "idle",
				run: null,
				part: null,
				percent: 0,
				message: "",
				startedAt: null,
				endedAt: null,
				missing: missing as HwcheckStatusResult["missing"],
				report: null,
			};
		const { args, startedAt, cancelledAt } = current;
		const base = {
			run: args.run,
			startedAt,
			missing: missing as HwcheckStatusResult["missing"],
		};
		if (cancelledAt !== null)
			return {
				...base,
				state: "cancelled",
				part: null,
				percent: 0,
				message: "Cancelled",
				endedAt: cancelledAt,
				report: "@@ neo-hwcheck 1\n@@ end cancelled\n",
			};
		const elapsed = now() - startedAt;
		if (elapsed >= duration)
			return {
				...base,
				state: "done",
				part: null,
				percent: 100,
				message: "Finished",
				endedAt: startedAt + duration,
				report: report(args, startedAt),
			};
		const share = elapsed / Math.max(1, duration);
		const index = Math.min(
			args.parts.length - 1,
			Math.floor(share * args.parts.length),
		);
		return {
			...base,
			state: "running",
			part: args.parts[index] ?? null,
			percent: Math.floor(share * 100),
			message: "Testing",
			endedAt: null,
			report: null,
		};
	}

	return {
		call(op, args) {
			if (op === "hwcheck.status") return status();
			if (op === "hwcheck.cancel") {
				if (current && status().state === "running")
					current.cancelledAt = now();
				return { ok: true };
			}
			if (op === "smart.read") {
				if (status().state === "running")
					throw new NeoError("CONFLICT", "A hardware check is already running");
				if (missing.includes("smartmontools"))
					throw new NeoError(
						"UNAVAILABLE",
						"smartmontools is not installed on this box",
					);
				return {
					text: smartText(),
					truncated: false,
				} satisfies SmartReadResult;
			}
			const start = args as HwcheckStartArgs;
			if (status().state === "running")
				throw new NeoError("CONFLICT", "A hardware check is already running");
			if (missing.length > 0 && !start.install)
				throw new NeoError(
					"CONFLICT",
					`These packages are needed and not installed: ${missing.join(", ")}. Ask the owner first.`,
				);
			if (start.install) missing = [];
			if (scenario === "no-start") return { ok: true };
			current = { args: start, startedAt: now(), cancelledAt: null };
			return { ok: true };
		},
	};
}
