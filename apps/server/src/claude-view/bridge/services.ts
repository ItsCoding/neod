import type { Db } from "../../db/open.js";
import type { RunScript } from "../probe.js";
import { ArmRegistry } from "./arm.js";
import { writeSettledAudit } from "./audit.js";
import { BridgeInbox } from "./inbox.js";
import { ClaudeSender } from "./sender.js";
import { BridgeServer } from "./server.js";
import { BridgeSetup } from "./setup.js";
import { readOwnerCommands, verifyBridgeToken } from "./tokens.js";

/** What the app holds of the mod sender (`AppServices.claudeBridge`). */
export interface ClaudeBridgeServices {
	inbox: BridgeInbox;
	sender: ClaudeSender;
	arms: ArmRegistry;
	setup: BridgeSetup;
	server: BridgeServer;
}

/** The mod sender's parts, wired together: a message that settles is audited, the sender reads the owner's list from the database. */
export function createClaudeBridge(deps: {
	db: Db;
	now: () => number;
	run: RunScript;
	/** The private folder of the per-machine sockets; default: made on the first listen. */
	dir?: string;
}): ClaudeBridgeServices {
	const inbox = new BridgeInbox({
		now: deps.now,
		onSettled: (key, view, audit) =>
			writeSettledAudit(deps.db, deps.now(), key, view, audit),
	});
	const arms = new ArmRegistry(deps.now);
	return {
		inbox,
		arms,
		sender: new ClaudeSender({
			inbox,
			arms,
			now: deps.now,
			ownerCommands: () => readOwnerCommands(deps.db),
		}),
		setup: new BridgeSetup({
			db: deps.db,
			now: deps.now,
			run: deps.run,
		}),
		server: new BridgeServer({
			inbox,
			verify: (target, token) => verifyBridgeToken(deps.db, target, token),
			...(deps.dir !== undefined ? { dir: deps.dir } : {}),
		}),
	};
}
