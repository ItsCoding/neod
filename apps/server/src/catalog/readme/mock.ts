// The README fetch of the mock host (development and the end-to-end tests): no network is reached. Any repository has a README
// that names a few images; the images are drawn here as small PNG files.

import { crc32, deflateSync } from "node:zlib";
import type { Answer, Transport } from "./fetch.js";

function chunk(type: string, data: Buffer): Buffer {
	const head = Buffer.alloc(8);
	head.writeUInt32BE(data.length, 0);
	head.write(type, 4, "latin1");
	const crc = Buffer.alloc(4);
	crc.writeUInt32BE(crc32(Buffer.concat([head.subarray(4), data])), 0);
	return Buffer.concat([head, data, crc]);
}

/** A PNG of one colour with a lighter band, `width` x `height` pixels. */
export function mockPng(
	width: number,
	height: number,
	rgb: [number, number, number],
) {
	const row = Buffer.alloc(1 + width * 3);
	const rows: Buffer[] = [];
	for (let y = 0; y < height; y += 1) {
		const line = Buffer.from(row);
		const band = y > height * 0.35 && y < height * 0.5;
		for (let x = 0; x < width; x += 1)
			for (let c = 0; c < 3; c += 1)
				line[1 + x * 3 + c] = Math.min(255, (rgb[c] ?? 0) + (band ? 70 : 0));
		rows.push(line);
	}
	const ihdr = Buffer.alloc(13);
	ihdr.writeUInt32BE(width, 0);
	ihdr.writeUInt32BE(height, 4);
	ihdr[8] = 8;
	ihdr[9] = 2;
	return Buffer.concat([
		Buffer.from("89504e470d0a1a0a", "hex"),
		chunk("IHDR", ihdr),
		chunk("IDAT", deflateSync(Buffer.concat(rows))),
		chunk("IEND", Buffer.alloc(0)),
	]);
}

const README = `# A project

A small self-hosted app. It keeps your things on your own box.

![Overview](docs/overview.png)

<p align="center"><img src="docs/library.png" alt="The library view" width="400"></p>

![Badge](https://img.shields.io/badge/build-passing-green.svg)

## Features

- Fast and small
- Works offline, see the [guide](docs/guide.md) or the [site](https://example.org/site)

\`\`\`sh
docker compose up -d
\`\`\`
`;

function answer(status: number, type: string, body: Buffer): Answer {
	return {
		status,
		headers: { "content-type": type, "content-length": String(body.length) },
		body: (async function* () {
			yield body;
		})(),
		destroy: () => {},
	};
}

export const mockReadmeTransport: Transport = async (url) => {
	if (/\/README\.md$/.test(url.pathname))
		return answer(200, "text/plain; charset=utf-8", Buffer.from(README));
	if (url.pathname.endsWith("/docs/overview.png"))
		return answer(200, "image/png", mockPng(640, 400, [40, 90, 150]));
	if (url.pathname.endsWith("/docs/library.png"))
		return answer(200, "image/png", mockPng(640, 400, [120, 70, 140]));
	return answer(404, "text/plain", Buffer.from("Not found"));
};
