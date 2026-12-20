import type { Shown } from "@neo/server";

// What Claude Code will run is shown as text: every hidden character is a visible marker already (the server made it, and also
// marked the marker's own brackets, so typed text cannot pass for one). Nothing here is HTML, Markdown or a link.

const MARKER = /(⟨U\+[0-9A-F]{4,6}⟩)/;

function withNonAscii(text: string, keyBase: string) {
	const parts: React.ReactNode[] = [];
	let run = "";
	let index = 0;
	for (const char of text) {
		if (
			char.codePointAt(0) !== undefined &&
			(char.codePointAt(0) as number) > 0x7e
		) {
			if (run) parts.push(run);
			run = "";
			parts.push(
				<span key={`${keyBase}-${index}`} className="cv-nonascii">
					{char}
				</span>,
			);
		} else run += char;
		index += 1;
	}
	if (run) parts.push(run);
	return parts;
}

export function ShownText({
	value,
	command = false,
}: {
	value: Shown;
	/** A command: characters beyond ASCII (a look-alike letter) are highlighted. */
	command?: boolean;
}) {
	const pieces = value.text.split(MARKER);
	return (
		<>
			<pre className="cv-pre cv-shown">
				{pieces.map((piece, i) =>
					i % 2 === 1 ? (
						// biome-ignore lint/suspicious/noArrayIndexKey: static pieces of one text
						<span key={i} className="cv-hidden-char">
							{piece}
						</span>
					) : command ? (
						// biome-ignore lint/suspicious/noArrayIndexKey: static pieces of one text
						<span key={i}>{withNonAscii(piece, String(i))}</span>
					) : (
						piece
					),
				)}
			</pre>
			{value.hidden > 0 ? (
				<div className="cv-cap cv-hidden-note">
					{value.hidden === 1
						? "1 hidden character made visible"
						: `${value.hidden} hidden characters made visible`}
				</div>
			) : null}
			{command && value.nonAscii ? (
				<div className="cv-cap cv-hidden-note">
					Characters beyond plain ASCII are highlighted.
				</div>
			) : null}
		</>
	);
}

/** A short shown text inside a line (a label, a title): the same markers, no block. */
export function ShownInline({ value }: { value: Shown }) {
	return (
		<span className="cv-shown-inline">
			{value.text.split(MARKER).map((piece, i) =>
				i % 2 === 1 ? (
					// biome-ignore lint/suspicious/noArrayIndexKey: static pieces of one text
					<span key={i} className="cv-hidden-char">
						{piece}
					</span>
				) : (
					piece
				),
			)}
		</span>
	);
}
