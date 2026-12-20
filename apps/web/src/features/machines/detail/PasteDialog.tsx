import { Keymap } from "@neo/shared";
import { useState } from "react";
import { Banner } from "@/components/ui/banner";
import { Button } from "@/components/ui/button";
import { Dialog } from "@/components/ui/dialog";
import { Checkbox, Field, Select, Textarea } from "@/components/ui/fields";
import {
	clipboardSupported,
	readLocalClipboard,
} from "@/features/machines/console/clipboard";
import type { TypeResult } from "@/features/machines/console/useVnc";

const LAYOUT_LABEL: Record<Keymap, string> = {
	"en-us": "English (US)",
	"en-gb": "English (UK)",
	de: "German",
	"de-ch": "Swiss German",
	fr: "French",
	es: "Spanish",
	it: "Italian",
};

const LAYOUTS = Keymap.options.map((value) => ({
	value,
	label: LAYOUT_LABEL[value],
}));

/**
 * Types text into the guest as keystrokes. Where the browser lets the page read the clipboard (HTTPS or localhost) it
 * also offers "Paste clipboard", which fills the box with the local clipboard so the text can be checked before it is
 * sent. The layout decides which key each character is typed with, so it defaults to the machine's keymap.
 */
export function PasteDialog({
	machine,
	keymap,
	onSend,
	onClose,
}: {
	machine: string;
	keymap: Keymap | null;
	onSend: (text: string, layout: Keymap) => Promise<TypeResult>;
	onClose: () => void;
}) {
	const [text, setText] = useState("");
	const [layout, setLayout] = useState<Keymap>(keymap ?? "en-us");
	const [enter, setEnter] = useState(false);
	const [busy, setBusy] = useState(false);
	const [problem, setProblem] = useState<string | null>(null);
	const canRead = clipboardSupported();

	async function send() {
		if (!text) return;
		setBusy(true);
		setProblem(null);
		const result = await onSend(enter ? `${text}\n` : text, layout);
		setBusy(false);
		if (result.unsupported.length > 0) {
			const shown = [...new Set(result.unsupported)].slice(0, 8).join(" ");
			setProblem(
				`${result.unsupported.length} character${result.unsupported.length === 1 ? "" : "s"} cannot be typed with this layout and were skipped: ${shown}. Pick another layout to type them.`,
			);
			return;
		}
		onClose();
	}

	return (
		<Dialog
			open
			onOpenChange={(open) => {
				if (!open) onClose();
			}}
			title={`Paste into ${machine}`}
			subtitle="The text is typed into the guest key by key, so it works with every guest."
			icon="clipboard"
			footer={
				<>
					<Button onClick={onClose}>Cancel</Button>
					<Button
						variant="primary"
						icon="send"
						loading={busy}
						disabled={text === ""}
						onClick={() => void send()}
					>
						Send to guest
					</Button>
				</>
			}
		>
			{problem ? (
				<Banner kind="warn" title="Some characters were skipped">
					{problem}
				</Banner>
			) : null}
			<Field label="Text" htmlFor="paste-text">
				<Textarea
					id="paste-text"
					mono
					rows={5}
					value={text}
					placeholder="sudo apt update && sudo apt full-upgrade"
					onChange={(event) => setText(event.target.value)}
				/>
			</Field>
			<Field
				label="Keyboard layout"
				htmlFor="paste-layout"
				help="Characters are typed the way this layout writes them. It should match the layout set inside the guest."
			>
				<Select
					id="paste-layout"
					value={layout}
					options={LAYOUTS}
					onChange={(event) => setLayout(event.target.value as Keymap)}
				/>
			</Field>
			<Checkbox
				label="Press Enter afterwards"
				checked={enter}
				onChange={(event) => setEnter(event.target.checked)}
			/>
			{canRead ? (
				<Button
					icon="clipboard"
					onClick={() => {
						void readLocalClipboard().then((clip) => {
							if (clip !== null) setText(clip);
						});
					}}
				>
					Paste clipboard
				</Button>
			) : null}
		</Dialog>
	);
}
