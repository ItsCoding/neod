import { z } from "zod";

const Bytes = z.number().int().nonnegative();
const BytesPerSecond = z.number().nonnegative();

export const HostSample = z.object({
	// UTC epoch milliseconds
	timestamp: z.number().int().nonnegative(),
	cpuPercent: z.number().min(0).max(100),
	load1: z.number().nonnegative(),
	load5: z.number().nonnegative(),
	load15: z.number().nonnegative(),
	memory: z.object({
		total: Bytes,
		used: Bytes,
		cache: Bytes,
	}),
	disk: z.object({
		total: Bytes,
		used: Bytes,
		readBps: BytesPerSecond,
		writeBps: BytesPerSecond,
	}),
	network: z.array(
		z.object({
			iface: z.string(),
			rxBps: BytesPerSecond,
			txBps: BytesPerSecond,
		}),
	),
	temperatureC: z.number().optional(),
});

export type HostSample = z.infer<typeof HostSample>;
