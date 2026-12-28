import {
	NeoError,
	type StackDataId,
	stackDataAt,
	VolumeName,
} from "@neo/shared";
import {
	type Document,
	isMap,
	isScalar,
	isSeq,
	parseDocument,
	type YAMLMap,
	YAMLSeq,
} from "yaml";
import type { DataUse } from "./items.js";

// The one place that writes where an app's data lies into neod's override. The deploy uses it on the override it has just built, the
// move on the one the app runs from. The volume's name and the folder come from neod's own rows; from the compose file only the names of
// the services and the places inside the containers are taken.

/** One piece as Compose is to mount it. */
export interface PlacedData {
	id: StackDataId;
	kind: "volume" | "folder";
	/** The name of the volume in the compose file; not used for a folder. */
	key: string;
	uses: readonly DataUse[];
	volume: string;
	/** The folder on the data disk, or null for a volume Docker keeps on the system disk. */
	path: string | null;
}

/** What a folder of the stack is called among the volumes of the override. */
export const folderVolumeKey = (id: StackDataId): string =>
	`neod-data-${id.slice(-8)}`;

const bare = (target: string) => target.replace(/(.)\/+$/, "$1");

function mapAt(doc: Document, path: string[]): YAMLMap {
	const there = doc.getIn(path, true);
	if (isMap(there)) return there;
	doc.setIn(path, doc.createNode({}));
	return doc.getIn(path, true) as YAMLMap;
}

/** `override` with these pieces at their places. Everything else in it stays as it is, tags included. */
export function placeData(
	override: string,
	placed: readonly PlacedData[],
): string {
	if (placed.length === 0) return override;
	const doc = parseDocument(override);
	if (doc.errors.length > 0 || !isMap(doc.contents))
		throw new NeoError("INTERNAL", "The generated override cannot be read");
	const volumes = mapAt(doc, ["volumes"]);
	for (const piece of placed) {
		// a row that is not of neod's own making names nothing Docker is to mount
		if (
			!VolumeName.safeParse(piece.volume).success ||
			(piece.path !== null && stackDataAt(piece.path) === null)
		)
			throw new NeoError(
				"INTERNAL",
				"The place of the app's data is not valid",
			);
		const key = piece.kind === "volume" ? piece.key : folderVolumeKey(piece.id);
		volumes.set(
			key,
			doc.createNode({
				name: piece.volume,
				driver: "local",
				// Docker mounts that folder and nothing else. A folder that is not there is an error: Docker never makes this one.
				...(piece.path === null
					? {}
					: {
							driver_opts: { type: "none", o: "bind", device: piece.path },
						}),
			}),
		);
		if (piece.kind === "volume") continue;
		for (const use of piece.uses) {
			const service = mapAt(doc, ["services", use.service]);
			const list: unknown = service.get("volumes", true);
			const seq = isSeq(list) ? list : new YAMLSeq();
			if (seq !== list) service.set("volumes", seq);
			seq.items = seq.items.filter((item) => {
				const target = isMap(item) ? item.get("target", true) : null;
				return !(
					isScalar(target) && bare(String(target.value)) === bare(use.target)
				);
			});
			seq.add(
				doc.createNode({
					type: "volume",
					source: key,
					target: use.target,
					read_only: use.readOnly,
					// a folder starts as empty as it is; Docker would fill an empty volume from the image
					volume: { nocopy: true },
				}),
			);
		}
	}
	return doc.toString({ lineWidth: 0 });
}
