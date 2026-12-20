import clsx from "clsx";
import { useState } from "react";
import { hueOf } from "./store-model";

/** The app's icon from the catalog checkout on this box, or a tile with its first letter. */
export function AppIcon({
	app,
	size = "md",
}: {
	app: { key: string; name: string; icon: string | null };
	size?: "sm" | "md" | "xl";
}) {
	const [failed, setFailed] = useState(false);
	const style = { "--h": hueOf(app.key) } as React.CSSProperties;
	const image = app.icon !== null && !failed;
	return (
		<span
			className={clsx("sto-ico", `sto-ico-${size}`, image && "sto-ico-img")}
			style={style}
			aria-hidden="true"
		>
			{image ? (
				<img
					src={`/api/catalog/icon/${app.key}`}
					alt=""
					loading="lazy"
					onError={() => setFailed(true)}
				/>
			) : (
				app.name.charAt(0).toUpperCase()
			)}
		</span>
	);
}
