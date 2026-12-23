import type { ReactNode } from "react";
import { Empty, Skeleton } from "@/components/ui/empty";
import "../files.css";

/** What stands where the list would be: the folder is being read, cannot be shown, or has nothing to show. */
export function FolderState(
	props:
		| { state: "loading" }
		| {
				state: "error" | "empty";
				title: string;
				text?: string;
				actions?: ReactNode;
		  },
) {
	if (props.state === "loading")
		return (
			<div className="fb-state" aria-busy="true">
				<Skeleton lines={7} />
			</div>
		);
	return (
		<div className="fb-state">
			<Empty
				icon={props.state === "error" ? "alert-circle" : "folder"}
				title={props.title}
				text={props.text}
				actions={props.actions}
			/>
		</div>
	);
}
