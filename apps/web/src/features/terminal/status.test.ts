import { describe, expect, it } from "vitest";
import {
	attachmentOf,
	STATUS_LABEL,
	sessionStatus,
	statusDescription,
} from "./status";
import { DEVICE, PHONE, session } from "./test-socket";

const attach = (device: typeof DEVICE) => ({
	device,
	attachedAt: 1,
	lastSeenAt: 2,
});

describe("session status", () => {
	it("maps every state to one of the four words", () => {
		const here = session({ controller: attach(DEVICE) });
		const elsewhere = session({ controller: attach(PHONE) });
		const mirroring = session({
			controller: attach(PHONE),
			mirrors: [attach(DEVICE)],
		});
		const nobody = session({ controller: null, mirrors: [] });
		const ended = session({ state: "ended", controller: null });

		expect(sessionStatus(here, DEVICE)).toBe("running");
		expect(sessionStatus(elsewhere, DEVICE)).toBe("running");
		expect(sessionStatus(mirroring, DEVICE)).toBe("running");
		expect(sessionStatus(nobody, DEVICE)).toBe("waiting");
		expect(sessionStatus(ended, DEVICE)).toBe("ended");
		// this device has let go of it (its own socket says so)
		expect(sessionStatus(here, DEVICE, true)).toBe("detached");
		// an ended session stays ended
		expect(sessionStatus(ended, DEVICE, true)).toBe("ended");
		expect(Object.values(STATUS_LABEL)).toEqual([
			"Running",
			"Waiting for you",
			"Detached",
			"Ended",
		]);
	});

	it("says who is attached for a running session and nothing else for the rest", () => {
		expect(
			statusDescription(session({ controller: attach(DEVICE) }), DEVICE),
		).toBe("Running: controlling here");
		expect(
			statusDescription(session({ controller: attach(PHONE) }), DEVICE),
		).toBe("Running: attached on another device");
		expect(
			statusDescription(
				session({ controller: attach(PHONE), mirrors: [attach(DEVICE)] }),
				DEVICE,
			),
		).toBe("Running: mirroring");
		expect(statusDescription(session({ controller: null }), DEVICE)).toBe(
			"Waiting for you",
		);
		expect(attachmentOf(session({ controller: null }), DEVICE)).toBe("none");
	});
});
