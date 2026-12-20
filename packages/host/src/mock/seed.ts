import type { HostSample } from "@neo/shared";

// 2026-10-27T12:00:00Z
export const SEED_TIMESTAMP = Date.UTC(2026, 9, 27, 12, 0, 0);

// Values from the click dummy Home page (docs/design/click-dummy/js/data.js, HOST).
// GB is 10^9 bytes; network rates are bytes per second (48 Mbit/s down, 6.2 Mbit/s up).
export function seedSample(timestamp: number): HostSample {
	return {
		timestamp,
		cpuPercent: 23,
		load1: 1.2,
		load5: 0.9,
		load15: 0.7,
		memory: {
			total: 32_000_000_000,
			used: 14_200_000_000,
			cache: 6_100_000_000,
		},
		disk: {
			total: 931_000_000_000,
			used: 412_000_000_000,
			readBps: 12_000_000,
			writeBps: 3_000_000,
		},
		network: [{ iface: "br0", rxBps: 6_000_000, txBps: 775_000 }],
		temperatureC: 54,
	};
}
