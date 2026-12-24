import type { MockVolumeFiles } from "./volume-read.js";

// One small file of each kind a click opens (and one it only downloads), for the mock host's volume browser: demos and e2e.

/** A PNG of one orange pixel. */
const PNG = Buffer.from(
	"iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGP42iMPAAQaAaESzkSpAAAAAElFTkSuQmCC",
	"base64",
);

/** A picture with a script in it, which must not run: an SVG is only ever shown as a picture. */
const SVG = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 120 80" width="120" height="80">
<rect width="120" height="80" fill="#3b7" />
<script>document.title = "ran";</script>
</svg>
`;

const PDF = `%PDF-1.4
1 0 obj << /Type /Catalog /Pages 2 0 R >> endobj
2 0 obj << /Type /Pages /Kids [3 0 R] /Count 1 >> endobj
3 0 obj << /Type /Page /Parent 2 0 R /MediaBox [0 0 200 200] >> endobj
trailer << /Root 1 0 R >>
%%EOF
`;

/** Silence: 8 kHz, one channel, 8 bits. */
function wav(seconds: number): Buffer {
	const samples = seconds * 8000;
	const file = Buffer.alloc(44 + samples, 128);
	file.write("RIFF", 0, "ascii");
	file.writeUInt32LE(36 + samples, 4);
	file.write("WAVEfmt ", 8, "ascii");
	file.writeUInt32LE(16, 16);
	file.writeUInt16LE(1, 20);
	file.writeUInt16LE(1, 22);
	file.writeUInt32LE(8000, 24);
	file.writeUInt32LE(8000, 28);
	file.writeUInt16LE(1, 32);
	file.writeUInt16LE(8, 34);
	file.write("data", 36, "ascii");
	file.writeUInt32LE(samples, 40);
	return file;
}

export function demoMedia(folder: string): MockVolumeFiles {
	return {
		[`${folder}/notes.txt`]: "A note in a volume.\n",
		[`${folder}/picture.png`]: { type: "file", content: PNG },
		[`${folder}/drawing.svg`]: SVG,
		[`${folder}/manual.pdf`]: PDF,
		[`${folder}/tone.wav`]: { type: "file", content: wav(0.5) },
		// half an hour, in more pieces than one: something to seek in
		[`${folder}/long.wav`]: { type: "file", content: wav(1800) },
		[`${folder}/data.bin`]: { type: "file", content: Buffer.alloc(16) },
		[`${folder}/page.html`]: "<!doctype html><title>Not shown</title>\n",
	};
}
