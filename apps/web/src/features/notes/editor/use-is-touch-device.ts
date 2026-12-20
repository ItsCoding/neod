import { useEffect, useState } from "react";

export function useIsTouchDevice() {
	const [isTouchDevice, setIsTouchDevice] = useState(false);
	useEffect(() => {
		const update = () =>
			setIsTouchDevice(
				"ontouchstart" in window || navigator.maxTouchPoints > 0,
			);
		window.addEventListener("resize", update);
		update();
		return () => window.removeEventListener("resize", update);
	}, []);
	return isTouchDevice;
}
