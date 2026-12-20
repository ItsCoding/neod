// The one table of formats: adding a source format is one entry in ADAPTERS.

import type { CatalogApp, CatalogFormat, CatalogSource } from "@neo/shared";
import { convertCaprover } from "./caprover.js";
import { convertCasaOS } from "./casaos.js";
import { convertCompose } from "./compose.js";
import { convertCoolify, type Refusal } from "./coolify.js";
import { convertDokploy } from "./dokploy.js";
import { convertRuntipi } from "./runtipi.js";
import type { SourceFiles } from "./source.js";
import { convertUmbrel } from "./umbrel.js";

export type Adapter = (
	input: SourceFiles,
	refused: Refusal | undefined,
	source: CatalogSource,
) => CatalogApp | { skip: string };

/** Every format that reads a `SourceFiles` (Coolify keeps its single template file). */
export const ADAPTERS: Record<Exclude<CatalogFormat, "coolify">, Adapter> = {
	caprover: convertCaprover,
	compose: convertCompose,
	casaos: convertCasaOS,
	dokploy: convertDokploy,
	runtipi: convertRuntipi,
	umbrel: convertUmbrel,
};

export function convertAny(
	format: CatalogFormat,
	t: { file?: string; text?: string; input?: SourceFiles },
	refused: Refusal | undefined,
	source: CatalogSource,
): CatalogApp | { skip: string } {
	if (format === "coolify")
		return t.file === undefined || t.text === undefined
			? { skip: "missing source files" }
			: convertCoolify({ file: t.file, text: t.text }, refused);
	return t.input
		? ADAPTERS[format](t.input, refused, source)
		: { skip: "missing source files" };
}
