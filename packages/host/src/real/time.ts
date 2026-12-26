import { randomBytes } from "node:crypto";
import { readlinkSync } from "node:fs";
import { readdir, readFile } from "node:fs/promises";
import { hostname } from "node:os";
import { join } from "node:path";
import {
	hostNameProblem,
	isKnownZone,
	NeoError,
	plainLine,
	TIME_ZONE_PATTERN,
} from "@neo/shared";
import { execFileResult } from "../exec.js";
import type { HostExec, HostTime, HostTimeStatus } from "../ports.js";

const TIMEDATECTL = "/usr/bin/timedatectl";
const TIMEOUT_MS = 15_000;
const SHOWN = ["Timezone", "CanNTP", "NTP", "NTPSynchronized"];
const CLOUD_WRITES_HOSTS =
	/^[ \t]*manage_etc_hosts:[ \t]*["']?([Tt]rue|localhost|template)/m;

export interface RealTimeOptions {
	exec?: HostExec;
	/** Root of the tree that holds /etc. Defaults to "/". */
	root?: string;
	/** The name of this process. Default: `os.hostname()`. */
	processName?: () => string;
}

/**
 * The clock, the zone and the name, read without root: `timedatectl show` (any user may ask timedated), `/etc/hostname` and
 * the `/etc/localtime` link. neo.service has `ProtectHostname=yes`, so the name of the process stays the one it started with.
 */
export function createRealTime(opts: RealTimeOptions = {}): HostTime {
	const exec = opts.exec ?? execFileResult;
	const root = opts.root ?? "/";

	const linked = (): string => {
		try {
			const target = readlinkSync(join(root, "etc/localtime"));
			const at = target.indexOf("zoneinfo/");
			return at === -1 ? "UTC" : target.slice(at + "zoneinfo/".length);
		} catch {
			// no link: the system runs on UTC
			return "UTC";
		}
	};
	const started = {
		id: randomBytes(8).toString("hex"),
		zone: linked(),
		hostName: (opts.processName ?? hostname)(),
	};

	async function timedatectl(args: string[]): Promise<string> {
		const out = await exec(TIMEDATECTL, args, { timeoutMs: TIMEOUT_MS });
		if (out.code !== 0)
			throw new NeoError(
				"UNAVAILABLE",
				`The host did not say what time it is: ${plainLine(out.stderr) || `exit ${out.code}`}`,
			);
		return out.stdout;
	}

	let zones: string[] | null = null;
	return {
		async status(): Promise<HostTimeStatus> {
			const text = await timedatectl([
				"show",
				...SHOWN.map((name) => `--property=${name}`),
			]);
			const fields = new Map<string, string>();
			for (const line of text.split("\n")) {
				const at = line.indexOf("=");
				if (at > 0) fields.set(line.slice(0, at), line.slice(at + 1).trim());
			}
			return {
				zone: fields.get("Timezone") || "UTC",
				ntp: {
					supported: fields.get("CanNTP") === "yes",
					enabled: fields.get("NTP") === "yes",
					synchronized: fields.get("NTPSynchronized") === "yes",
				},
			};
		},
		async zones() {
			zones ??= (await timedatectl(["list-timezones"]))
				.split("\n")
				.map((line) => line.trim())
				.filter((line) => TIME_ZONE_PATTERN.test(line) && isKnownZone(line));
			return zones;
		},
		async hostName() {
			const text = await readFile(join(root, "etc/hostname"), "utf8");
			const line = text
				.split("\n")
				.map((l) => l.trim())
				.find((l) => l !== "" && !l.startsWith("#"));
			return line ?? started.hostName;
		},
		async unfinishedRename() {
			// written by install/host/set-name.sh, which removes it when it is through
			const text = await readFile(
				join(root, "etc/neo/host-rename"),
				"utf8",
			).catch(() => "");
			const named = (key: string) => {
				const name = new RegExp(`^${key}=(.*)$`, "m").exec(text)?.[1] ?? "";
				return hostNameProblem(name) === null ? name : null;
			};
			const to = named("to");
			return to === null ? null : { to, was: named("was") };
		},
		async cloudInit() {
			// the same question install/host/set-name.sh asks before it touches anything
			const text = (path: string) =>
				readFile(join(root, path), "utf8").catch(() => "");
			if (/^#.*manage_etc_hosts/m.test(await text("etc/hosts"))) return true;
			const more = await readdir(join(root, "etc/cloud/cloud.cfg.d")).catch(
				() => [],
			);
			const configs = await Promise.all(
				[
					"etc/cloud/cloud.cfg",
					...more
						.filter((name) => name.endsWith(".cfg"))
						.map((name) => `etc/cloud/cloud.cfg.d/${name}`),
				].map(text),
			);
			return configs.some((config) => CLOUD_WRITES_HOSTS.test(config));
		},
		running: () => started,
	};
}
