import { randomBytes } from "node:crypto";
import { isKnownZone, NeoError } from "@neo/shared";
import type { HostTime, HostTimeStatus } from "../ports.js";

// The clock, the zone and the name of the mock host: one made-up state the mock helper writes and the mock driver reads.
// A restart of neod is pretended: a moment after it is asked for, "what neod started with" becomes the new state.

// as `timedatectl list-timezones` prints it, with `Factory`, which neod leaves out
const LISTED = [
	"Factory",
	"Africa/Cairo",
	"America/Argentina/Buenos_Aires",
	"America/Los_Angeles",
	"America/New_York",
	"Asia/Kolkata",
	"Asia/Tokyo",
	"Australia/Sydney",
	"Europe/Berlin",
	"Europe/Lisbon",
	"Europe/London",
	"Europe/Vienna",
	"UTC",
];
const ZONES = LISTED.filter(isKnownZone);

export interface MockHostSettingsOptions {
	zone?: string;
	hostName?: string;
	/** False: a host without a time service. */
	ntp?: boolean;
	/** How long after it is asked for the pretended restart of neod takes place. Default 1500. */
	restartMs?: number;
	/** A host on which a rename to this name stopped before its end; the name before it is the host's. */
	unfinishedRename?: string;
	/** A host on which cloud-init writes /etc/hosts at every start. */
	cloudInit?: boolean;
}

export interface MockHostSettings {
	readonly zones: readonly string[];
	status(): HostTimeStatus;
	hostName(): string;
	running(): { id: string; zone: string; hostName: string };
	setZone(zone: string): void;
	setNtp(enabled: boolean): void;
	/** The name is checked by the operation's schema before it gets here. */
	setName(name: string): void;
	unfinishedRename(): { to: string; was: string | null } | null;
	cloudInit(): boolean;
	/** neod is restarted: a moment later what it "started with" is the state of now. */
	restart(): void;
}

const newId = () => randomBytes(8).toString("hex");

export function createMockHostSettings(
	opts: MockHostSettingsOptions = {},
): MockHostSettings {
	let zone = opts.zone ?? "Europe/Berlin";
	let hostName = opts.hostName ?? "neo-host";
	let unfinished = opts.unfinishedRename
		? { to: opts.unfinishedRename, was: hostName }
		: null;
	const supported = opts.ntp ?? true;
	let enabled = supported;
	let running = { id: newId(), zone, hostName };

	return {
		zones: ZONES,
		status: () => ({
			zone,
			ntp: { supported, enabled, synchronized: enabled },
		}),
		hostName: () => hostName,
		running: () => running,
		setZone(next) {
			if (!ZONES.includes(next))
				throw new NeoError(
					"INVALID",
					"That time zone is not in the host's list",
				);
			zone = next;
		},
		setNtp(next) {
			if (!supported)
				throw new NeoError("UNAVAILABLE", "This host has no time service");
			enabled = next;
		},
		setName(name) {
			hostName = name;
			unfinished = null;
		},
		unfinishedRename: () => unfinished,
		cloudInit: () => opts.cloudInit ?? false,
		restart() {
			setTimeout(() => {
				running = { id: newId(), zone, hostName };
			}, opts.restartMs ?? 1500).unref?.();
		},
	};
}

export function createMockTime(settings: MockHostSettings): HostTime {
	return {
		status: async () => settings.status(),
		zones: async () => [...settings.zones],
		hostName: async () => settings.hostName(),
		unfinishedRename: async () => settings.unfinishedRename(),
		cloudInit: async () => settings.cloudInit(),
		running: () => settings.running(),
	};
}
