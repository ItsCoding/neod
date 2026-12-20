import { useMemo } from "react";
import { qrModel } from "./qr";

/** A QR code as an SVG, with the quiet zone a scanner needs around it. A white square under black modules, in both themes. */
export function QrCode({ value, label }: { value: string; label: string }) {
	const { size, path } = useMemo(() => qrModel(value), [value]);
	return (
		<svg
			className="drp-qr"
			role="img"
			aria-label={label}
			viewBox={`-4 -4 ${size + 8} ${size + 8}`}
			shapeRendering="crispEdges"
		>
			<rect x={-4} y={-4} width={size + 8} height={size + 8} fill="white" />
			<path d={path} fill="black" />
		</svg>
	);
}
