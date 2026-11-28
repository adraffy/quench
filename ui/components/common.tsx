import { Check, Copy, ExternalLink } from "lucide-react";
import { useState } from "react";
import { useApp } from "../context.ts";
import { shortAddr } from "../lib/format.ts";
import { cn } from "../lib/utils.ts";
import { Button } from "./ui/button.tsx";
import { Tooltip, TooltipContent, TooltipTrigger } from "./ui/tooltip.tsx";

export function CopyButton({ text, className }: { text: string; className?: string }) {
	const [done, setDone] = useState(false);
	return (
		<Button
			type="button"
			variant="ghost"
			size="icon-xs"
			className={cn("text-muted-foreground", className)}
			title="copy"
			onClick={async () => {
				try {
					await navigator.clipboard.writeText(text);
					setDone(true);
					setTimeout(() => setDone(false), 1200);
				} catch {}
			}}
		>
			{done ? <Check className="text-success" /> : <Copy />}
		</Button>
	);
}

/** Address or tx hash: monospace, copyable, linked to the explorer when there is one. */
export function Hex({ value, kind = "address", short = false, nowrap = false, className }: { value: string; kind?: "address" | "tx"; short?: boolean; nowrap?: boolean; className?: string }) {
	const { explorer } = useApp();
	const href = explorer(kind, value);
	const text = short ? shortAddr(value) : value;
	return (
		<span className={cn("inline-flex min-w-0 items-center gap-0.5", className)}>
			<span className={cn("font-mono text-xs", short ? "truncate" : nowrap ? "whitespace-nowrap" : "break-all")} title={value}>{text}</span>
			<CopyButton text={value} />
			{href && (
				<Button asChild variant="ghost" size="icon-xs" className="text-muted-foreground">
					<a href={href} target="_blank" rel="noreferrer" title="open in explorer"><ExternalLink /></a>
				</Button>
			)}
		</span>
	);
}

export function Hint({ children, tip }: { children: React.ReactNode; tip: React.ReactNode }) {
	return (
		<Tooltip>
			<TooltipTrigger asChild>
				<span className="cursor-help underline decoration-dotted underline-offset-2">{children}</span>
			</TooltipTrigger>
			<TooltipContent className="max-w-xs">{tip}</TooltipContent>
		</Tooltip>
	);
}

export function Row({ label, children, className }: { label: React.ReactNode; children: React.ReactNode; className?: string }) {
	return (
		<div className={cn("grid grid-cols-[6.5rem_1fr] items-baseline gap-3 text-sm", className)}>
			<span className="flex items-center justify-end gap-1 text-right text-muted-foreground [&_svg]:size-3.5">{label}</span>
			<span className="min-w-0">{children}</span>
		</div>
	);
}

/** A version number, always in the same color: "v2". */
export function Ver({ n, className }: { n: number | string; className?: string }) {
	return <span className={cn("font-medium text-version", className)}>v{n}</span>;
}

/** A salt shaker (lucide has none), in lucide's style. */
export function SaltIcon({ className }: { className?: string }) {
	return (
		<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" className={cn("size-4", className)} aria-hidden="true">
			<path d="M7 11h10l-1 9.2a1 1 0 0 1-1 .8H9a1 1 0 0 1-1-.8z" />
			<path d="M7 11a5 5 0 0 1 10 0" />
			<path d="M10.5 7.5h.01M13.5 7.5h.01M12 5.5h.01" />
		</svg>
	);
}
