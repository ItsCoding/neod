import type { BackupItemView } from "@neo/shared";
import { AccountTab } from "../icloud/AccountTab";
import { FoldersIncluded } from "./included/FoldersIncluded";
import { MachineIncluded } from "./included/MachineIncluded";
import { NeoIncluded } from "./included/NeoIncluded";
import {
	ServerFoldersIncluded,
	ServerProjectIncluded,
} from "./included/ServerIncluded";
import { StackIncluded } from "./included/StackIncluded";

/** "What is included": the choices of the item, by kind. */
export function IncludedTab({ item }: { item: BackupItemView }) {
	switch (item.kind) {
		case "neo":
			return <NeoIncluded />;
		case "machine":
			return <MachineIncluded item={item} />;
		case "stack":
			return <StackIncluded item={item} />;
		case "host-folders":
			return <FoldersIncluded item={item} />;
		case "server-folders":
			return <ServerFoldersIncluded item={item} />;
		case "server-project":
		case "server-container":
			return <ServerProjectIncluded item={item} />;
		case "icloud":
			return <AccountTab />;
	}
}
