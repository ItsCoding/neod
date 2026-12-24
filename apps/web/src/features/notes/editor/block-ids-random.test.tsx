// Two devices doing random things to one page, one of them sometimes offline, the other sometimes an editor as released
// (no ids of its own for what it makes). Fixed seeds: a failure names its seed and repeats. More of them:
// `NEO_BLOCK_IDS_SEEDS=500 NEO_BLOCK_IDS_STEPS=150`.
//
// Each device edits only its own lines (by the letter in their text): what Yjs does when two split the same line is not
// what is looked at here. Renumbering touches the lines of both.
import { BlockSelectionPlugin } from "@platejs/selection/react";
import { YjsPlugin } from "@platejs/yjs/react";
import type { TElement } from "platejs";
import { createPlateEditor, type PlateEditor } from "platejs/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { Awareness } from "y-protocols/awareness";
import * as Y from "yjs";
import { repairBlockIds } from "./block-ids";
import { NotesProvider, type SocketLike } from "./collab";
import { NotesEditorKit } from "./plugins";
import { installEditorDom } from "./test-dom";
import { FakeNotesServer } from "./test-socket";

const env = (name: string, fallback: number) =>
	Number(
		(globalThis as { process?: { env: Record<string, string> } }).process?.env[
			name
		] ?? fallback,
	);
const SEEDS = env("NEO_BLOCK_IDS_SEEDS", 50);
const STEPS = env("NEO_BLOCK_IDS_STEPS", 80);
vi.setConfig({ testTimeout: 30_000 + SEEDS * STEPS * 40 });

beforeEach(() => {
	installEditorDom();
});

/** mulberry32: the same numbers for the same seed. */
function random(seed: number) {
	let a = seed;
	const next = () => {
		a = (a + 0x6d2b79f5) | 0;
		let t = Math.imul(a ^ (a >>> 15), 1 | a);
		t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
		return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
	};
	return {
		below: (n: number) => Math.floor(next() * n),
		chance: (p: number) => next() < p,
	};
}

const settle = async () => {
	for (let i = 0; i < 8; i++) await Promise.resolve();
};

type Device = {
	letter: string;
	released: boolean;
	editor: PlateEditor;
	provider: NotesProvider;
	online: boolean;
	close: () => void;
};

async function join(
	server: FakeNotesServer,
	letter: string,
	released: boolean,
): Promise<Device> {
	const ydoc = new Y.Doc();
	const awareness = new Awareness(ydoc);
	const provider = new NotesProvider({
		doc: ydoc,
		awareness,
		options: {
			url: "ws://panel/ws/notes/abcdefghij12",
			createSocket: server.createSocket as (url: string) => SocketLike,
		},
	});
	const kit = released
		? NotesEditorKit.filter(
				(plugin) => !["nodeId", "blockIdRepair"].includes(plugin.key),
			)
		: NotesEditorKit;
	const editor = createPlateEditor({
		// (as in the app, where `NodeId` is on; in tests it is off unless asked for)
		nodeId: {},
		plugins: [
			...kit,
			YjsPlugin.configure({
				options: { ydoc, awareness, providers: [provider as never] },
			}),
		],
		skipInitialization: true,
	}) as unknown as PlateEditor;
	provider.connect();
	await settle();
	await editor.getApi(YjsPlugin).yjs.init({ autoConnect: false });
	await settle();
	return {
		letter,
		released,
		editor,
		provider,
		online: true,
		close: () => {
			editor.getApi(YjsPlugin).yjs.destroy();
			provider.destroy();
			awareness.destroy();
		},
	};
}

type Block = { type: string; id?: string; children: { text: string }[] };

const blocks = (editor: PlateEditor) => editor.children as unknown as Block[];
const textOf = (block: Block) => block.children.map((c) => c.text).join("");
const tokensOf = (text: string) => text.match(/[AB]\d+;/g) ?? [];
const own = (device: Device) =>
	blocks(device.editor).flatMap((block, i) =>
		textOf(block).startsWith(device.letter) ? [i] : [],
	);
const ownTokens = (device: Device) =>
	blocks(device.editor)
		.flatMap((block) => tokensOf(textOf(block)))
		.filter((token) => token.startsWith(device.letter))
		.sort();

/** The stored page: its top blocks. */
const stored = (server: FakeNotesServer): Block[] =>
	(
		server.doc.get("content", Y.XmlText).toDelta() as { insert: Y.XmlText }[]
	).map(({ insert }) => ({
		...(insert.getAttributes() as { type: string; id?: string }),
		children: [
			{
				text: (insert.toDelta() as { insert: string }[])
					.map((part) => part.insert)
					.join(""),
			},
		],
	}));

const shape = (page: Block[], withIds: boolean) =>
	page.map((block) =>
		JSON.stringify([
			block.type,
			textOf(block),
			withIds ? (block.id ?? null) : null,
		]),
	);

async function run(seed: number) {
	const rnd = random(seed);
	const server = new FakeNotesServer();
	const root = server.doc.get("content", Y.XmlText);
	["A1;", "A2;", "B3;", "B4;"].forEach((text, i) => {
		const block = new Y.XmlText();
		block.setAttribute("type", "p");
		// as released: lines that share an id
		block.setAttribute("id", i === 0 ? "first" : "shared");
		block.insert(0, text);
		root.insertEmbed(i, block);
	});
	const a = await join(server, "A", false);
	const b = await join(server, "B", seed % 2 === 0);
	const devices = [a, b];
	let count = 4;
	const expected = new Set(["A1;", "A2;", "B3;", "B4;"]);
	const token = (device: Device) => {
		count += 1;
		const made = `${device.letter}${count};`;
		expected.add(made);
		return made;
	};
	const log: string[] = [];
	// what each device has selected: only changes from the other one come between that and the delete
	const chosen = new Map<Device, string>();

	const act = async (device: Device) => {
		const { editor } = device;
		const mine = own(device);
		const at = mine[rnd.below(mine.length)];
		// a selection is mostly acted on next
		const choice = chosen.has(device) && rnd.chance(0.6) ? 7 : rnd.below(11);
		const selection = device.released
			? undefined
			: editor.getApi(BlockSelectionPlugin).blockSelection;
		log.push(`${device.letter}${device.online ? "" : "(off)"} ${choice} ${at}`);
		// (in the app, typing and clicking elsewhere end a block selection too)
		if (choice < 7 || choice === 9) {
			selection?.clear();
			chosen.delete(device);
		}
		if (at === undefined || choice === 0) {
			// a new line of its own at the end of the page or somewhere in it
			const to = rnd.below(blocks(editor).length + 1);
			editor.tf.insertNodes(
				{ type: "p", children: [{ text: token(device) }] } as TElement,
				{ at: [to] },
			);
		} else if (choice <= 2) {
			editor.tf.select(editor.api.end([at]) as never);
			editor.tf.insertText(token(device));
		} else if (choice <= 4) {
			// Enter at the start of the line or behind one of its tokens
			const ends = [0];
			for (const t of tokensOf(textOf(blocks(editor)[at] as Block)))
				ends.push((ends.at(-1) as number) + t.length);
			editor.tf.select({
				path: [at, 0],
				offset: ends[rnd.below(ends.length)] as number,
			});
			editor.tf.insertBreak();
		} else if (choice === 5) {
			// a pasted copy, with the id of the line it was copied from
			// (often the line the other device has selected)
			const other = chosen.get(devices.find((d) => d !== device) as Device);
			const from = ((rnd.chance(0.5) &&
				blocks(editor).find((n) => textOf(n) === other)) ||
				blocks(editor)[rnd.below(blocks(editor).length)]) as Block;
			editor.tf.insertNodes(
				{
					type: "p",
					id: from.id,
					children: [{ text: token(device) }],
				} as TElement,
				// above it, or anywhere above this device's line
				{
					at: [
						rnd.chance(0.5)
							? Math.min(blocks(editor).indexOf(from), at)
							: rnd.below(at + 1),
					],
				},
			);
		} else if (choice === 6) {
			if (selection) {
				repairBlockIds(editor);
				const id = blocks(editor)[at]?.id as string;
				selection.set(id);
				chosen.set(device, textOf(blocks(editor)[at] as Block));
			}
		} else if (choice <= 8) {
			if (selection) {
				// what is selected goes, and nothing else
				const held = editor.getOption(BlockSelectionPlugin, "selectedIds");
				const meant = blocks(editor).filter((n) => held?.has(n.id as string));
				const picked = chosen.get(device);
				expect(meant.map(textOf), "the block that was selected").toEqual(
					picked === undefined ? [] : [picked],
				);
				const gone = meant.flatMap((n) => tokensOf(textOf(n)));
				const before = blocks(editor).flatMap((n) => tokensOf(textOf(n)));
				editor.getTransforms(BlockSelectionPlugin).blockSelection.removeNodes();
				const after = blocks(editor).flatMap((n) => tokensOf(textOf(n)));
				expect(after.sort()).toEqual(
					before.filter((t) => !gone.includes(t)).sort(),
				);
				for (const t of gone) expected.delete(t);
				selection.clear();
				chosen.delete(device);
			} else {
				for (const t of tokensOf(textOf(blocks(editor)[at] as Block)))
					expected.delete(t);
				editor.tf.removeNodes({ at: [at] });
			}
		} else if (choice === 9) {
			await settle();
			editor.undo();
			await settle();
			for (const t of expected)
				if (t.startsWith(device.letter)) expected.delete(t);
			const now = ownTokens(device);
			expect(new Set(now).size, "undo doubles nothing").toBe(now.length);
			for (const t of now) expected.add(t);
		} else if (!device.released) {
			const before = blocks(editor).map(textOf);
			repairBlockIds(editor);
			expect(blocks(editor).map(textOf)).toEqual(before);
		}
		await settle();
	};

	try {
		for (let step = 0; step < STEPS; step++) {
			const device = devices[rnd.below(2)] as Device;
			if (rnd.chance(0.08)) {
				device.online = !device.online;
				if (device.online) device.provider.connect();
				else device.provider.disconnect();
				await settle();
			}
			await act(device);
		}
		for (const device of devices) {
			if (!device.online) device.provider.connect();
			await settle();
		}
		// the next action
		repairBlockIds(a.editor);
		await settle();

		const page = stored(server);
		expect(shape(blocks(a.editor), true)).toEqual(shape(page, true));
		expect(shape(blocks(b.editor), !b.released)).toEqual(
			shape(page, !b.released),
		);
		const ids = page.map((block) => block.id);
		expect(ids).not.toContain(undefined);
		expect(new Set(ids).size).toBe(ids.length);
		expect(page.flatMap((n) => tokensOf(textOf(n))).sort()).toEqual(
			[...expected].sort(),
		);
	} catch (error) {
		console.log(`seed ${seed}:\n${log.join("\n")}`);
		throw error;
	} finally {
		a.close();
		b.close();
	}
}

describe("two devices doing random things", () => {
	it(`end with one page, unique ids and every text once (${SEEDS} seeds)`, async () => {
		for (let seed = 1; seed <= SEEDS; seed++) {
			try {
				await run(seed);
			} catch (error) {
				throw new Error(`seed ${seed}: ${(error as Error).message}`);
			}
		}
	});
});
