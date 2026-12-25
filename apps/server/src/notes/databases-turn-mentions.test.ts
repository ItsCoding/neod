// "Turn into to-do list" with items that hold mentions: nothing of them is lost, and the index names the page each
// mention now stands on.
import { mentionElement } from "@neo/shared";
import { expect, test } from "vitest";
import { cid, setup } from "../../test/notes-databases.js";
import { createMentionIndex } from "./mentions.js";
import { createNoteContentSource } from "./readers.js";

const UUID = "0b1f7f7e-0000-4000-8000-000000000001";
const line = () => ({
	type: "p",
	children: [
		{ text: "update " },
		mentionElement("machine", UUID, "build-vm"),
		{ text: "" },
	],
});

test("the entry's page keeps the mention and is what names the thing, until the entry is deleted", async () => {
	const t = await setup();
	const index = createMentionIndex({
		db: t.db,
		store: t.app.store,
		events: t.app.service.events,
	});
	index.start();
	const made = await t.dbs.fromList({
		parentId: null,
		title: "Errands",
		items: [{ title: "update build-vm", done: false, content: [line()] }],
		commandId: cid(),
	});
	await index.flush();
	const [found, ...more] = index.naming("machine", UUID);
	expect(more).toEqual([]);
	expect(found).toMatchObject({
		title: "update build-vm",
		folder: "Errands",
		snippet: "update build-vm",
	});
	const content = await createNoteContentSource(t.app.store).slateJson(
		found?.id as string,
	);
	expect(JSON.stringify(content)).toContain(`"ref":"${UUID}"`);

	const entry = t.db.$client
		.prepare("select id from note_entry where database_id = ?")
		.pluck()
		.get(made.id) as string;
	await t.dbs.change({
		id: made.id,
		commandId: cid(),
		commands: [{ op: "entry.delete", entry, at: 1 }],
	});
	await index.flush();
	expect(index.naming("machine", UUID)).toEqual([]);
	index.stop();
});
