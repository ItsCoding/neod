import { NeoError } from "@neo/shared";
import type { OpsModule } from "./ops.js";

// `drive.health` (drive health, `drive-health.ts` in @neo/shared). The operation is declared and not built yet: it refuses every
// drive and runs nothing.

export function createSmartModule(): OpsModule {
	return {
		unitNames: [],
		ops: {
			"drive.health": async () => {
				throw new NeoError("UNAVAILABLE", "Drive health cannot be read yet");
			},
		},
	};
}
