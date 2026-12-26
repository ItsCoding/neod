import { MEMORY_IMPORT_DEVICE } from "@neo/shared";
import { notInArray } from "drizzle-orm";
import { memorySession } from "../../db/schema.js";

/** Conversations a computer sent: imported web chats are left out. */
export const ofComputers = () =>
	notInArray(memorySession.deviceId, Object.values(MEMORY_IMPORT_DEVICE));
