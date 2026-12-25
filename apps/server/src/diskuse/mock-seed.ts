import {
	type MockDriveScenario,
	mockDriveHistory,
	mockDriveReading,
	mockDrives,
} from "@neo/host";
import { hostZone } from "../backups/time.js";
import { MOCK_BOX_ID } from "../boxes/mock.js";
import type { Db } from "../db/open.js";
import { diskDrive, diskDriveDay } from "../db/schema.js";
import { driveTitleOf, summaryOf } from "../disk/health/service.js";
import { driveKey } from "./contract.js";
import { dayKey, dayLength, dayStart, shiftDay } from "./days.js";

/**
 * Fills what the mock host's drives were written to before today (the counting writes today itself). Does nothing unless the
 * host is the mock one, and nothing when there are days already.
 */
export function seedMockDrives(
	db: Db,
	o: {
		host: string;
		scenario: MockDriveScenario;
		/** The mock second box is there (`NEO_MOCK_BOX=1`). */
		secondBox: boolean;
		now: number;
	},
): void {
	if (o.host !== "mock") return;
	if (db.select().from(diskDriveDay).limit(1).get()) return;
	const zone = hostZone();
	const today = dayKey(o.now, zone);
	const drives = [false, true].flatMap(
		(secondBox) => mockDrives({ usb: true, at: o.now, secondBox }).drives,
	);
	db.transaction((tx) => {
		for (const history of mockDriveHistory(o.scenario)) {
			if (history.box === "second" && !o.secondBox) continue;
			const box = history.box === "second" ? MOCK_BOX_ID : "local";
			const drive = drives.find((d) => d.id === history.driveId);
			if (!drive) continue;
			const key = driveKey(box, drive.id);
			const read = history.lastRead;
			const readAt = read
				? dayStart(shiftDay(today, -read.daysAgo), zone) +
					(read.hour * 60 + read.minute) * 60_000
				: null;
			// a box that is away keeps what it said; one that answers says it again
			const summary = readAt === null ? null : summaryOf(drive, false);
			tx.insert(diskDrive)
				.values({
					box,
					drive: key,
					driveId: drive.id,
					ownBytes: history.days.reduce((a, b) => a + b, 0),
					countedSince: dayStart(shiftDay(today, -history.days.length), zone),
					seenAt: readAt ?? o.now,
					...(summary && readAt !== null
						? {
								summary,
								title: driveTitleOf(drive.bus, false, drive.sizeBytes),
								bus: drive.bus,
								size: drive.sizeBytes,
								readAt,
								reading: {
									reading: mockDriveReading({
										scenario: o.scenario,
										driveId: drive.id,
										at: readAt,
									}),
									previousHot: false,
								},
							}
						: {}),
				})
				.run();
			history.days.forEach((written, i) => {
				const day = shiftDay(today, -(i + 1));
				tx.insert(diskDriveDay)
					.values({
						box,
						drive: key,
						day,
						writeBytes: written,
						coveredMs:
							i === 0 && readAt !== null
								? readAt - dayStart(day, zone)
								: dayLength(day, zone),
					})
					.run();
			});
		}
	});
}
