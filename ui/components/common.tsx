import { BookMarked, Check, CircleQuestionMark, Copy, ExternalLink, FileCode2, FolderSearch, X } from "lucide-react";
import { useState } from "react";
import { api, ApiError } from "../api.ts";
import { useApp } from "../context.ts";
import type { DocsTopic } from "../lib/docs.ts";
import { DOCS } from "../lib/docs.ts";
import { shortAddr } from "../lib/format.ts";
import { cn } from "../lib/utils.ts";
import { Button } from "./ui/button.tsx";
import { Tooltip, TooltipContent, TooltipTrigger } from "./ui/tooltip.tsx";

/**
 * Copy text. The Clipboard API is missing over plain http on a LAN address (not a secure context)
 * and can be refused (Safari, an unfocused page), so fall back to a selected textarea + execCommand.
 * Text still loading is handed over as a promise: Safari refuses a copy that starts after a click's fetch.
 */
export async function copyText(text: string | Promise<string>): Promise<boolean> {
	try {
		if (typeof text === "string") await navigator.clipboard.writeText(text);
		else await navigator.clipboard.write([new ClipboardItem({ "text/plain": text.then((t) => new Blob([t], { type: "text/plain" })) })]);
		return true;
	} catch {}
	const ta = document.createElement("textarea");
	try {
		ta.value = await text;
	} catch {
		return false; // it didn't load
	}
	ta.setAttribute("readonly", "");
	ta.style.position = "fixed";
	ta.style.opacity = "0";
	document.body.append(ta);
	ta.select();
	let ok = false;
	try {
		ok = document.execCommand("copy");
	} catch {}
	ta.remove();
	return ok;
}

/** An icon, or with a `label` a small button. `text` can be loaded when it's clicked. */
export function CopyButton({ text, label, title = "copy", className }: { text: string | (() => Promise<string>); label?: string; title?: string; className?: string }) {
	const [state, setState] = useState<"idle" | "done" | "failed">("idle");
	return (
		<Button
			type="button"
			variant="ghost"
			size={label ? "xs" : "icon-xs"}
			className={cn("text-muted-foreground", className)}
			title={state !== "failed" ? title : typeof text === "string" ? "couldn't copy; select the text instead" : "couldn't copy"}
			onClick={async () => {
				setState((await copyText(typeof text === "string" ? text : text())) ? "done" : "failed");
				setTimeout(() => setState("idle"), 1500);
			}}
		>
			{state === "done" ? <Check className="text-success" /> : state === "failed" ? <X className="text-destructive" /> : <Copy />} {label}
		</Button>
	);
}

/**
 * Address or tx hash: monospace, copyable, linked to the explorer when there is one. `nowrap` keeps a
 * full one on one line; "sm" lets it wrap on a phone, where it wouldn't fit.
 */
export function Hex({ value, kind = "address", short = false, nowrap = false, className }: { value: string; kind?: "address" | "tx"; short?: boolean; nowrap?: boolean | "sm"; className?: string }) {
	const { explorer } = useApp();
	const href = explorer(kind, value);
	const text = short ? shortAddr(value) : value;
	return (
		<span className={cn("inline-flex min-w-0 items-center gap-0.5", className)}>
			<span className={cn("font-mono text-xs", short ? "truncate" : nowrap === "sm" ? "break-all sm:whitespace-nowrap" : nowrap ? "whitespace-nowrap" : "break-all")} title={value}>{text}</span>
			<CopyButton text={value} />
			{href && (
				<Button asChild variant="ghost" size="icon-xs" className="text-muted-foreground">
					<a href={href} target="_blank" rel="noreferrer" title="open in explorer"><ExternalLink /></a>
				</Button>
			)}
		</span>
	);
}

/** A salt shaker, for CREATE2 and CREATE3 salts (Lucide has none; this follows Tabler's, which is drawn the same way). */
export function SaltShaker({ className }: { className?: string }) {
	return (
		<svg viewBox="0 0 24 24" width={24} height={24} fill="none" stroke="currentColor" strokeWidth={2} strokeLinecap="round" strokeLinejoin="round" className={className} aria-hidden="true">
			<path d="M12 13v.01M10 16v.01M14 16v.01" />
			<path d="M7.5 8h9l-.281-2.248a2 2 0 0 0-1.985-1.752h-4.468a2 2 0 0 0-1.986 1.752z" />
			<path d="M7.5 8l-1.612 9.671a2 2 0 0 0 1.973 2.329h8.278a2 2 0 0 0 1.973-2.329l-1.612-9.671" />
		</svg>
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

/** A "?" that opens the part of the docs about something, or a text link when it has children. */
export function HelpLink({ topic, children }: { topic: DocsTopic; children?: React.ReactNode }) {
	const { session } = useApp();
	const { path, about } = DOCS[topic];
	const link = { href: session.docs + path, target: "_blank", rel: "noreferrer", title: `Docs: ${about}` };
	if (children) return <a {...link} className="inline-flex items-center gap-1 underline-offset-2 hover:underline">{children} <ExternalLink className="size-3 opacity-50" /></a>;
	return <a {...link} aria-label={link.title} className="text-muted-foreground hover:text-foreground"><CircleQuestionMark className="size-3.5!" /></a>;
}

export function Row({ label, children, className, wide = false }: { label: React.ReactNode; children: React.ReactNode; className?: string; wide?: boolean }) {
	return (
		<div className={cn("grid items-baseline gap-3 text-sm", wide ? "grid-cols-[5.5rem_1fr]" : "grid-cols-[4.25rem_1fr]", className)}>
			<span className="flex items-center justify-end gap-1 text-right text-muted-foreground [&_svg]:size-3.5">{label}</span>
			<span className="min-w-0">{children}</span>
		</div>
	);
}

/** A version number, always in the same color: "v2". */
export function Ver({ n, className }: { n: number | string; className?: string }) {
	return <span className={cn("font-medium text-version", className)}>v{n}</span>;
}

/**
 * Show a file (or folder) of the project, its records or quench's settings in the system file manager.
 * Only when the page is on the machine quench runs on; elsewhere it renders nothing.
 */
export function ShowFile({ path, label = "Show file", className }: { path: string; label?: string; className?: string }) {
	const { session } = useApp();
	const [error, setError] = useState<string>();
	if (!session.reveal) return null;
	return (
		<Button
			type="button"
			variant="outline"
			size="xs"
			className={cn(error && "border-destructive text-destructive", className)}
			title={error ?? `Show in ${session.reveal}`}
			onClick={() => {
				setError(undefined);
				api("/api/reveal", { path }).catch((e) => setError(e instanceof ApiError ? e.message : (e as Error).message));
			}}
		>
			<FolderSearch /> {label}
		</Button>
	);
}

/** A contract's icon: a blue file, or a brown book for a library. */
export function ContractIcon({ library, className }: { library?: boolean; className?: string }) {
	return library
		? <BookMarked className={cn("shrink-0 text-library", className)} aria-label="library" />
		: <FileCode2 className={cn("shrink-0 text-contract", className)} />;
}

/**
 * A NatSpec comment: in the comment color, keeping its line breaks, with `backticked` code in
 * monospace (how NatSpec usually marks code).
 */
export function Natspec({ text, className }: { text: string; className?: string }) {
	const parts = text.split(/(`[^`\n]+`)/);
	return (
		<span className={cn("whitespace-pre-line text-comment", className)}>
			{parts.map((p, i) => (p.length > 2 && p.startsWith("`") && p.endsWith("`") ? <code key={i} className="font-mono text-[0.92em]">{p.slice(1, -1)}</code> : p))}
		</span>
	);
}

/**
 * Content (an icon and a name) that, for a browser on quench's machine, is a button showing `path`
 * in the file manager, with a padded hover; elsewhere it's plain. Negative margins keep it in place.
 */
export function Revealable({ path, what, className, children }: { path: string; what: string; className?: string; children: React.ReactNode }) {
	const { session } = useApp();
	const [error, setError] = useState<string>();
	if (!session.reveal) return <div className={className}>{children}</div>;
	return (
		<button
			type="button"
			className={cn(className, "-mx-2.5 -my-1.5 rounded-lg px-2.5 py-1.5 text-left hover:bg-accent", error && "text-destructive")}
			title={error ?? `Show ${what} in ${session.reveal}`}
			onClick={() => {
				setError(undefined);
				api("/api/reveal", { path }).catch((e) => setError(e instanceof ApiError ? e.message : (e as Error).message));
			}}
		>
			{children}
		</button>
	);
}
