import { describe, expect, test, vi } from "vitest";
import type { Delivery } from "../notify/service.js";
import { createDownloadedNotice } from "./downloaded-notice.js";

const HOUR = 3_600_000;
const sent: Delivery = { idle: false, delivered: 1, failed: 0, held: 0 };

function rig(on = true) {
	const now = { t: 1_000_000 };
	const notify = {
		eventOn: vi.fn(() => on),
		send: vi.fn(async () => sent),
	};
	const log = vi.fn();
	const tell = createDownloadedNotice({ notify, clock: () => now.t, log });
	return { now, notify, log, tell };
}
const link = { id: "L1", title: "photo.jpg" };

describe("the message that a link was downloaded", () => {
	test("names the file, goes to push only, and opens the links", async () => {
		const r = rig();
		await r.tell(link);
		expect(r.notify.send).toHaveBeenCalledWith(
			{
				key: "drop.downloaded:L1",
				kind: "drop.downloaded",
				title: "Downloaded from your link",
				body: "photo.jpg was downloaded.",
				href: "/drop/links",
			},
			{ only: "push" },
		);
	});

	test("comes once an hour for each link, also when two downloads end together", async () => {
		const r = rig();
		await Promise.all([r.tell(link), r.tell(link)]);
		r.now.t += HOUR - 1;
		await r.tell(link);
		expect(r.notify.send).toHaveBeenCalledTimes(1);
		await r.tell({ id: "L2", title: "other.zip" });
		expect(r.notify.send).toHaveBeenCalledTimes(2);
		r.now.t += 1;
		await r.tell(link);
		expect(r.notify.send).toHaveBeenCalledTimes(3);
	});

	test("is not sent while the switch is off, and that does not use up the hour", async () => {
		const r = rig(false);
		await r.tell(link);
		expect(r.notify.send).not.toHaveBeenCalled();
		r.notify.eventOn.mockReturnValue(true);
		await r.tell(link);
		expect(r.notify.send).toHaveBeenCalledTimes(1);
	});

	test("nothing counts as said while no device gets push messages, and a failure throws nothing", async () => {
		const r = rig();
		r.notify.send.mockResolvedValueOnce({ ...sent, idle: true, delivered: 0 });
		await r.tell(link);
		await r.tell(link);
		expect(r.notify.send).toHaveBeenCalledTimes(2);
		r.notify.send.mockRejectedValueOnce(new Error("photo.jpg"));
		await r.tell({ id: "L3", title: "x" });
		expect(r.log).toHaveBeenCalledTimes(1);
		expect(JSON.stringify(r.log.mock.calls)).not.toContain("photo.jpg");
	});
});
