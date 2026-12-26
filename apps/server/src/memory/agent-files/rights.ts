import { type MemoryAgentRights, NeoError } from "@neo/shared";
import { asc, eq, isNull } from "drizzle-orm";
import type { Db } from "../../db/open.js";
import { memoryAgentRight, memoryDevice, setting } from "../../db/schema.js";

// Who may use "Agent files": the Assistant unless switched off, a computer only once switched on for it.

const KEY = "memory.agentFiles";

export interface AgentRights {
	get(): MemoryAgentRights;
	assistant(): boolean;
	setAssistant(allowed: boolean): void;
	computer(deviceId: string): boolean;
	setComputer(deviceId: string, allowed: boolean): void;
}

export function createAgentRights(db: Db, clock: () => number): AgentRights {
	const assistant = () => {
		const row = db.select().from(setting).where(eq(setting.key, KEY)).get();
		return (
			(row?.value as { assistant?: boolean } | undefined)?.assistant !== false
		);
	};
	const computer = (deviceId: string) =>
		db
			.select({ allowed: memoryAgentRight.allowed })
			.from(memoryAgentRight)
			.innerJoin(memoryDevice, eq(memoryDevice.id, memoryAgentRight.deviceId))
			.where(eq(memoryAgentRight.deviceId, deviceId))
			.all()
			.some((row) => row.allowed);
	return {
		assistant,
		computer,
		get: () => ({
			assistant: assistant(),
			computers: db
				.select({ id: memoryDevice.id, name: memoryDevice.name })
				.from(memoryDevice)
				.where(isNull(memoryDevice.revokedAt))
				.orderBy(asc(memoryDevice.createdAt))
				.all()
				.map((device) => ({ ...device, allowed: computer(device.id) })),
		}),
		setAssistant(allowed) {
			const value = { assistant: allowed };
			db.insert(setting)
				.values({ key: KEY, value, updatedAt: clock() })
				.onConflictDoUpdate({
					target: setting.key,
					set: { value, updatedAt: clock() },
				})
				.run();
		},
		setComputer(deviceId, allowed) {
			const device = db
				.select({ revokedAt: memoryDevice.revokedAt })
				.from(memoryDevice)
				.where(eq(memoryDevice.id, deviceId))
				.get();
			if (!device || device.revokedAt !== null)
				throw new NeoError("NOT_FOUND", "No such computer");
			db.insert(memoryAgentRight)
				.values({ deviceId, allowed })
				.onConflictDoUpdate({
					target: memoryAgentRight.deviceId,
					set: { allowed },
				})
				.run();
		},
	};
}
