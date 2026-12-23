// Every interface, function, event and error in the build, by selector, topic, name or signature.

import { Braces, ChevronRight, FileText, Globe, Loader2, Search } from "lucide-react";
import { useEffect, useMemo, useState } from "react";
import type { Hex } from "viem";
import type { SelectorEntry, SelectorKind } from "../../src/selectors.ts";
import { contractName, hashSignature, KINDS, searchSelectors, selectorsMarkdown, wholeHex } from "../../src/selectors.ts";
import type { OnlineSignatures } from "../../src/signatures.ts";
import type { ContractInfo } from "../api.ts";
import { api } from "../api.ts";
import { useApp } from "../context.ts";
import { saveFile } from "../lib/format.ts";
import { cn } from "../lib/utils.ts";
import { CopyButton } from "./common.tsx";
import type { ContractTab } from "./ContractDialog.tsx";
import { ContractDialog, loadDetail } from "./ContractDialog.tsx";
import { ExportMenu } from "./ExportMenu.tsx";
import { Button } from "./ui/button.tsx";
import { Input } from "./ui/input.tsx";

const LABEL: Record<SelectorKind, string> = { interface: "Interfaces", function: "Functions", event: "Events", error: "Errors" };
const COLOR: Record<SelectorKind, string> = { interface: "text-kind-interface", function: "text-kind-function", event: "text-kind-event", error: "text-kind-error" };
/** Rows shown before "Show all"; contracts named on a row before "+3". */
const ROWS = 200;
const NAMED = 4;

/** What was typed last, kept while on another tab. */
let last: { query: string; kind?: SelectorKind } = { query: "" };

export function Selectors() {
	const { contracts } = useApp();
	const [entries, setEntries] = useState<SelectorEntry[]>();
	const [error, setError] = useState<string>();
	const [query, setQuery] = useState(last.query);
	const [kind, setKind] = useState(last.kind);
	const [all, setAll] = useState(false);
	const [open, setOpen] = useState<{ contract: ContractInfo; tab: ContractTab }>();
	last = { query, kind };

	// again after a rebuild
	useEffect(() => {
		let live = true;
		api<SelectorEntry[]>("/api/selectors").then((e) => live && setEntries(e), (e) => live && setError((e as Error).message));
		return () => void (live = false);
	}, [contracts]);

	const matches = useMemo(() => searchSelectors(entries ?? [], query), [entries, query]);
	const byId = useMemo(() => new Map(contracts.map((c) => [c.id, c])), [contracts]);
	const rows = kind ? matches.filter((e) => e.kind === kind) : matches;
	const contractOf = (id: string) => byId.get(id) ?? contracts.find((c) => c.fqn === id);
	const show = (id: string, tab: ContractTab = "abi") => {
		const contract = contractOf(id);
		if (contract) setOpen({ contract, tab });
	};

	return (
		<main className="mx-auto grid max-w-6xl gap-4 p-4 sm:p-6">
			<h1 className="sr-only">Selectors</h1>
			<div className="flex flex-wrap items-center gap-2">
				<div className="relative min-w-0 flex-1 basis-80">
					<Search className="pointer-events-none absolute top-1/2 left-2.5 size-4 -translate-y-1/2 text-muted-foreground" />
					<Input
						autoFocus
						aria-label="Search selectors"
						value={query}
						onChange={(e) => {
							setQuery(e.target.value);
							setAll(false);
						}}
						placeholder="0x9061b923, a name, or transfer(address,uint256)"
						spellCheck={false}
						className="pl-8 font-mono text-xs"
					/>
				</div>
				<div role="group" aria-label="Show" className="flex flex-wrap gap-1">
					{[undefined, ...KINDS].map((k) => (
						<Button key={k ?? "all"} variant={kind === k ? "secondary" : "ghost"} size="sm" aria-pressed={kind === k} onClick={() => setKind(k)}>
							<span className={k && COLOR[k]}>{k ? LABEL[k] : "All"}</span> <span className="text-muted-foreground">{k ? matches.filter((e) => e.kind === k).length : matches.length}</span>
						</Button>
					))}
				</div>
				{rows.length > 0 && <ExportRows rows={rows} kind={kind} filtered={!!kind || !!query.trim()} />}
			</div>

			{error && <p className="text-sm text-destructive">{error}</p>}
			{!entries && !error && <div className="flex justify-center py-16 text-muted-foreground"><Loader2 className="animate-spin" /></div>}
			{entries && matches.length === 0 && <NotHere key={query} query={query} empty={!entries.length} />}
			{entries && matches.length > 0 && rows.length === 0 && (
				<p className="py-8 text-center text-sm text-muted-foreground">
					No {LABEL[kind!].toLowerCase()} match. <button type="button" className="text-primary underline-offset-2 hover:underline" onClick={() => setKind(undefined)}>Show the others</button>
				</p>
			)}
			{rows.length > 0 && (
				<div className="divide-y rounded-lg border bg-card">
					{(all ? rows : rows.slice(0, ROWS)).map((e) => <EntryRow key={`${e.kind} ${e.path ?? ""} ${e.signature}`} entry={e} contractOf={contractOf} onContract={show} />)}
				</div>
			)}
			{!all && rows.length > ROWS && <Button variant="outline" size="sm" className="justify-self-center" onClick={() => setAll(true)}>Show all {rows.length.toLocaleString("en-US")}</Button>}
			{open && <ContractDialog contract={open.contract} tab={open.tab} onTab={(tab) => setOpen({ ...open, tab })} onClose={() => setOpen(undefined)} />}
		</main>
	);
}

/** The rows that match, all of them even when only the first are shown, as a file. */
function ExportRows({ rows, kind, filtered }: { rows: SelectorEntry[]; kind?: SelectorKind; filtered: boolean }) {
	const name = kind ? LABEL[kind].toLowerCase() : "selectors";
	const one = rows.length === 1;
	return (
		<ExportMenu
			title={filtered ? `The ${one ? "row that matches" : `${rows.length} rows that match`}` : `Everything in this build: ${rows.length} rows`}
			items={[
				{ label: "JSON", note: "each row, with its contracts", icon: <Braces />, save: () => saveFile(`${JSON.stringify(rows, null, 2)}\n`, `${name}.json`) },
				{ label: "Markdown table", note: "for a README", icon: <FileText />, save: () => saveFile(selectorsMarkdown(rows), `${name}.md`, "text/markdown") },
			]}
		/>
	);
}

/** A selector (4 bytes) or an event's topic (32), always whole: a shortened topic looks like a selector. */
function HexCell({ hex, kind }: { hex: Hex; kind: SelectorKind }) {
	return (
		<span className={cn("flex min-w-0 items-center gap-1 font-mono text-xs", COLOR[kind])} title={HEX_TITLE[kind]}>
			<span className="min-w-0 break-all">{hex}</span> <CopyButton text={hex} />
		</span>
	);
}

const HEX_TITLE: Record<SelectorKind, string> = { interface: "ERC-165 interface id", function: "selector", event: "topic 0", error: "selector" };

/** Hex, kind, signature, and the contracts that have it, each a button to its ABI; an interface opens to its functions. */
function EntryRow({ entry: e, contractOf, onContract }: { entry: SelectorEntry; contractOf(id: string): ContractInfo | undefined; onContract(id: string, tab?: ContractTab): void }) {
	const [open, setOpen] = useState(false);
	const inherited = e.functions?.some((f) => f.inherited);
	const own = e.kind === "interface" ? contractOf(`${e.path}:${e.name}`) : undefined;
	return (
		<div className="grid gap-2 px-3 py-2">
			<div className="grid items-center gap-x-3 gap-y-1 sm:grid-cols-[4.5rem_7.5rem_minmax(0,1fr)_minmax(0,18rem)]">
				<span className={cn("text-xs max-sm:hidden", COLOR[e.kind])}>{e.kind}</span>
				<div className={cn("flex items-center justify-between gap-2", e.kind === "event" && "sm:col-span-2")}>
					{e.hex ? <HexCell hex={e.hex} kind={e.kind} /> : <span className="py-1 text-xs text-muted-foreground" title={e.note}>no id</span>}
					<span className={cn("text-xs sm:hidden", COLOR[e.kind])}>{e.kind}</span>
				</div>
				{e.kind === "interface" ? (
					<div className="min-w-0">
						<div className="flex flex-wrap items-center gap-x-2">
							<button type="button" aria-expanded={open} className="flex items-center gap-1 text-sm font-medium" onClick={() => setOpen(!open)}>
								<ChevronRight className={cn("size-3.5 shrink-0 text-muted-foreground transition-transform", open && "rotate-90")} /> {e.name}
								<span className="font-normal text-muted-foreground">{e.functions!.length}</span>
							</button>
							{own && <CopyButton label="Copy ABI" title="copy its ABI as JSON, with what it inherits" text={() => loadDetail(own.id).then((d) => JSON.stringify(d.abi, null, 2))} />}
						</div>
						<button type="button" className="block max-w-full truncate pl-4.5 font-mono text-[11px] text-muted-foreground underline-offset-2 hover:underline" title={`Source of ${e.path}`} onClick={() => onContract(`${e.path}:${e.name}`, "source")}>{e.path}</button>
					</div>
				) : (
					<span className={cn("min-w-0 font-mono text-xs break-all", e.kind === "event" && "sm:col-span-2 sm:col-start-2 sm:row-start-2")}><Signature text={e.signature} /></span>
				)}
				<Contracts ids={e.contracts} title={e.kind === "interface" ? "has all its functions" : undefined} onContract={onContract} />
			</div>
			{e.note && <p className="text-xs text-muted-foreground">No interface id: {e.note}.</p>}
			{open && (
				<div className="grid gap-0.5 border-l-2 border-primary/30 pl-3 sm:ml-[13.5rem]">
					{e.functions!.map((f) => (
						<div key={f.signature} className="flex flex-wrap items-center gap-x-3">
							<HexCell hex={f.hex} kind="function" />
							<span className="min-w-0 font-mono text-xs break-all"><Signature text={f.signature} /></span>
							{f.inherited && <span className="text-xs text-muted-foreground">inherited</span>}
						</div>
					))}
					{!e.functions!.length && <p className="text-xs text-muted-foreground">No functions.</p>}
					{inherited && <p className="pt-1 text-xs text-muted-foreground">The id leaves out inherited functions, as <code className="font-mono">type({e.name}).interfaceId</code> does.</p>}
				</div>
			)}
		</div>
	);
}

/** The name stands out from its parameters. */
function Signature({ text }: { text: string }) {
	const at = text.indexOf("(");
	return at < 0 ? text : <>{text.slice(0, at)}<span className="text-muted-foreground">{text.slice(at)}</span></>;
}

function Contracts({ ids, title, onContract }: { ids: string[]; title?: string; onContract(id: string): void }) {
	const [all, setAll] = useState(false);
	const shown = all ? ids : ids.slice(0, NAMED);
	return (
		<div className="flex min-w-0 flex-wrap gap-1 sm:justify-end">
			{shown.map((id) => (
				<button key={id} type="button" title={`${id}${title ? ` ${title}` : ""}`} className="max-w-full truncate rounded-md border px-1.5 text-[11px] leading-[18px] hover:bg-accent" onClick={() => onContract(id)}>{contractName(id)}</button>
			))}
			{ids.length > shown.length && <button type="button" className="px-1 text-[11px] leading-[18px] text-primary underline-offset-2 hover:underline" onClick={() => setAll(true)}>+{ids.length - shown.length}</button>}
		</div>
	);
}

/** Nothing in the build matches: what a signature hashes to, or a selector or topic to look up online. */
function NotHere({ query, empty }: { query: string; empty: boolean }) {
	const [online, setOnline] = useState<OnlineSignatures | "loading">();
	const [error, setError] = useState<string>();
	const hex = wholeHex(query);
	const hashed = hashSignature(query);
	const search = () => {
		setOnline("loading");
		setError(undefined);
		api<OnlineSignatures>(`/api/signatures?hex=${hex}`).then(setOnline, (e) => {
			setOnline(undefined);
			setError((e as Error).message);
		});
	};
	if (empty && !query.trim()) return <p className="py-8 text-center text-sm text-muted-foreground">This build has no functions, events or errors.</p>;
	return (
		<div className="grid justify-items-center gap-3 rounded-lg border bg-card px-4 py-8 text-sm">
			<p className="text-muted-foreground">Nothing in this build matches.</p>
			{hashed && (
				<div className="grid min-w-0 gap-1 justify-self-stretch sm:justify-self-center">
					<p className="font-mono text-xs break-all">{hashed.signature}</p>
					<p className="flex items-center gap-2 text-xs text-muted-foreground">as a function or error <HexCell hex={hashed.selector} kind="function" /></p>
					<p className="flex items-center gap-2 text-xs text-muted-foreground"><span className="shrink-0">as an event</span> <HexCell hex={hashed.topic} kind="event" /></p>
				</div>
			)}
			{hex && (!online || online === "loading") && (
				<Button size="sm" variant="outline" disabled={!!online} title={`Sends ${hex} to Sourcify's signature database`} onClick={search}>
					{online ? <Loader2 className="animate-spin" /> : <Globe />} Search online
				</Button>
			)}
			{error && <p className="text-destructive">Couldn't search online: {error}</p>}
			{hex && online && online !== "loading" && (
				online.signatures.length ? (
					<div className="grid min-w-0 gap-1">
						{online.signatures.map((s) => <p key={s} className="flex min-w-0 items-center gap-1 font-mono text-xs"><span className="min-w-0 break-all">{s}</span> <CopyButton text={s} /></p>)}
						<p className="text-xs text-muted-foreground">{hex.length === 66 ? "An event" : "A function or error"}, from {online.source}.</p>
					</div>
				) : (
					<p className="text-muted-foreground">{online.source} doesn't know it either.</p>
				)
			)}
		</div>
	);
}
