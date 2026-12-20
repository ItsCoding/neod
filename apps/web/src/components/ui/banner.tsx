import type { ReactNode } from "react";
import { Icon, type IconName } from "@/components/icons";

const ICONS: Record<"info" | "warn" | "error" | "success", IconName> = {
	info: "info",
	warn: "alert-triangle",
	error: "alert-circle",
	success: "check-circle",
};

export function Banner({
	kind = "info",
	title,
	children,
	action,
}: {
	kind?: "info" | "warn" | "error" | "success";
	title?: string;
	children?: ReactNode;
	/** Usually a small `<Button size="sm">`. */
	action?: ReactNode;
}) {
	return (
		<div
			className={`banner banner-${kind}`}
			role={kind === "error" ? "alert" : "status"}
		>
			<span className="bi">
				<Icon name={ICONS[kind]} size="sm" />
			</span>
			<div className="bt">
				{title ? <b>{title}</b> : null}
				{children ? <p>{children}</p> : null}
			</div>
			{action}
		</div>
	);
}
