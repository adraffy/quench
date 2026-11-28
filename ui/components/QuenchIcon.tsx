import { useId } from "react";

/** The quench app icon (diamond drop on a navy tile). Same artwork as ui/icon.svg. */
export function QuenchIcon({ className, size = 24 }: { className?: string; size?: number }) {
	const clip = useId();
	return (
		// width/height keep it small even if the stylesheet fails to load
		<svg viewBox="0 0 100 100" width={size} height={size} className={className} aria-hidden="true">
			<defs>
				<clipPath id={clip}>
					<path d="M50 12 C50 12 25 42 25 61 A25 25 0 0 0 75 61 C75 42 50 12 50 12 Z" />
				</clipPath>
			</defs>
			<rect width="100" height="100" rx="22" fill="#0F1B2D" />
			<g transform="translate(50 49) scale(1.12) translate(-50 -49)">
				<g clipPath={`url(#${clip})`}>
					<rect width="100" height="100" fill="#1755B8" />
					<polygon points="50,67 0,52 0,100 50,100" fill="#2E7FE6" />
					<polygon points="50,12 20,58 50,67" fill="#BFEAFF" />
					<polygon points="50,12 80,58 50,67" fill="#6CCBFF" />
				</g>
				<polyline points="18,57.4 50,67 82,57.4" fill="none" stroke="#0F1B2D" strokeWidth="3" strokeLinejoin="round" />
			</g>
		</svg>
	);
}
