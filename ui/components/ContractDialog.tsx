// A contract's source files (everything compiled for it), its ABI with NatSpec, and its storage layout.

import { AlertTriangle, Braces, Check, Copy, Database, Download, FileCode2, Library, Loader2 } from "lucide-react";
import { useEffect, useMemo, useState } from "react";
import type { Abi, AbiEvent, AbiFunction, AbiParameter } from "viem";
import { toEventSelector, toFunctionSelector, toFunctionSignature } from "viem";
import type { ContractInfo, StorageLayout } from "../api.ts";
import { api, apiBlob } from "../api.ts";
import { saveFile } from "../lib/format.ts";
import { cn } from "../lib/utils.ts";
import { CopyButton, copyText, Natspec, ShowFile } from "./common.tsx";
import { Badge } from "./ui/badge.tsx";
import { Button } from "./ui/button.tsx";
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from "./ui/dialog.tsx";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "./ui/tabs.tsx";

type SourceFile = { path: string; category: string; license?: string; main: boolean; readable: boolean; lines?: number; changed?: boolean };
type Doc = { notice?: string; details?: string; params?: Record<string, string>; returns?: Record<string, string> };
type Docs = { title?: string; notice?: string; details?: string; author?: string; methods: Record<string, Doc>; events: Record<string, Doc>; errors: Record<string, Doc> };
type Detail = { id: string; abi: Abi; sources: SourceFile[]; docs: Docs };

export type ContractTab = "source" | "abi" | "storage";

type AbiError = Extract<Abi[number], { type: "error" }>;

/** A NatSpec entry by signature (own keys only: "constructor" must not find Object's). */
const docOf = (m: Record<string, Doc>, key: string): Doc | undefined => (Object.hasOwn(m, key) ? m[key] : undefined);

const details = new Map<string, Promise<Detail>>();
export const loadDetail = (id: string) => {
	let p = details.get(id);
	if (!p) {
		p = api<Detail>(`/api/contract?contract=${encodeURIComponent(id)}`);
		p.catch(() => details.delete(id));
		details.set(id, p);
	}
	return p;
};

/** "Source", "ABI" and "Storage" buttons that open the dialog on that tab. */
export function ContractButtons({ contract }: { contract: ContractInfo }) {
	const [tab, setTab] = useState<ContractTab>();
	return (
		<>
			<Button variant="outline" size="xs" onClick={() => setTab("source")}><FileCode2 /> Source</Button>
			<Button variant="outline" size="xs" onClick={() => setTab("abi")}><Braces /> ABI</Button>
			<Button variant="outline" size="xs" onClick={() => setTab("storage")}><Database /> Storage</Button>
			{tab && <ContractDialog contract={contract} tab={tab} onTab={setTab} onClose={() => setTab(undefined)} />}
		</>
	);
}

export function ContractDialog({ contract, tab, onTab, onClose }: { contract: ContractInfo; tab: ContractTab; onTab(t: ContractTab): void; onClose(): void }) {
	const [detail, setDetail] = useState<Detail>();
	const [error, setError] = useState<string>();
	useEffect(() => {
		loadDetail(contract.id).then(setDetail, (e) => setError((e as Error).message));
	}, [contract.id]);
	const entries = detail ? detail.abi.filter((x) => x.type !== "constructor" || x.inputs.length).length : 0;
	return (
		<Dialog open onOpenChange={(o) => !o && onClose()}>
			<DialogContent className="flex h-[85vh] flex-col gap-3 sm:max-w-6xl">
				<DialogHeader>
					<DialogTitle className="flex items-center gap-2">{contract.name} <span className="font-mono text-xs font-normal text-muted-foreground">{contract.path}</span></DialogTitle>
					<DialogDescription className={cn(!detail?.docs.notice && !detail?.docs.title && "sr-only")}>
						{detail?.docs.title ? <b className="font-medium text-foreground">{detail.docs.title}. </b> : null}
						{detail?.docs.notice ?? `Source, ABI and storage of ${contract.name}`}
					</DialogDescription>
				</DialogHeader>
				{error && <p className="text-sm text-destructive">{error}</p>}
				{!detail && !error && <div className="flex flex-1 items-center justify-center text-muted-foreground"><Loader2 className="animate-spin" /></div>}
				{detail && (
					<Tabs value={tab} onValueChange={(v) => onTab(v as ContractTab)} className="min-h-0 flex-1">
						<TabsList>
							<TabsTrigger value="source"><FileCode2 /> Source <span className="text-muted-foreground">· {detail.sources.length} file{detail.sources.length === 1 ? "" : "s"}</span></TabsTrigger>
							<TabsTrigger value="abi"><Braces /> ABI <span className="text-muted-foreground">· {entries}</span></TabsTrigger>
							<TabsTrigger value="storage"><Database /> Storage</TabsTrigger>
						</TabsList>
						<TabsContent value="source" className="min-h-0"><SourcesView contract={contract} sources={detail.sources} /></TabsContent>
						<TabsContent value="abi" className="min-h-0"><AbiView contract={contract} abi={detail.abi} docs={detail.docs} /></TabsContent>
						<TabsContent value="storage" className="min-h-0"><StorageView contract={contract} /></TabsContent>
					</Tabs>
				)}
			</DialogContent>
		</Dialog>
	);
}

// ── sources ─────────────────────────────────────────────────────────────────

const GROUPS: Record<string, string> = { src: "Project", script: "Scripts", test: "Tests", lib: "Libraries", other: "Other" };

function SourcesView({ contract, sources }: { contract: ContractInfo; sources: SourceFile[] }) {
	const [path, setPath] = useState(() => (sources.find((s) => s.main) ?? sources[0])?.path);
	const [text, setText] = useState<string>();
	const [error, setError] = useState<string>();
	const file = sources.find((s) => s.path === path);
	useEffect(() => {
		setText(undefined);
		setError(undefined);
		if (!file?.readable) return;
		let live = true;
		apiBlob(`/api/source?contract=${encodeURIComponent(contract.id)}&path=${encodeURIComponent(file.path)}`)
			.then((b) => b.text())
			.then((t) => live && setText(t), (e) => live && setError((e as Error).message));
		return () => void (live = false);
	}, [contract.id, path]);

	const groups = new Map<string, SourceFile[]>();
	for (const s of sources) {
		const g = s.main ? "Contract" : (GROUPS[s.category] ?? "Other");
		groups.set(g, [...(groups.get(g) ?? []), s]);
	}
	const changed = sources.filter((s) => s.changed).length;

	return (
		<div className="grid h-full min-h-0 gap-3 md:grid-cols-[17rem_minmax(0,1fr)]">
			<div className="grid min-h-0 content-start gap-3 overflow-auto rounded-lg border p-2 max-md:max-h-40">
				<p className="px-1 text-xs text-muted-foreground">
					{sources.length} file{sources.length === 1 ? "" : "s"} compiled for {contract.name}
					{changed > 0 && <span className="text-warning"> · {changed} edited since</span>}
				</p>
				{[...groups].map(([g, files]) => (
					<div key={g} className="grid gap-0.5">
						<div className="flex items-center gap-1 px-1 text-[11px] font-medium tracking-wide text-muted-foreground uppercase">
							{g === "Libraries" && <Library className="size-3" />} {g}
						</div>
						{files.map((s) => {
							const slash = s.path.lastIndexOf("/");
							return (
								<button
									key={s.path}
									type="button"
									title={s.path}
									disabled={!s.readable}
									onClick={() => setPath(s.path)}
									className={cn(
										"grid w-full rounded-md px-2 py-1 text-left hover:bg-accent disabled:opacity-50",
										s.path === path && "bg-primary/10",
									)}
								>
									<span className="flex items-center gap-1.5 text-sm">
										<span className={cn("truncate", s.main && "font-medium")}>{s.path.slice(slash + 1)}</span>
										{s.changed && <AlertTriangle className="size-3 shrink-0 text-warning" />}
									</span>
									<span className="truncate font-mono text-[10px] text-muted-foreground">{slash > 0 ? s.path.slice(0, slash) : "."}</span>
								</button>
							);
						})}
					</div>
				))}
			</div>
			<div className="flex min-h-0 flex-col overflow-hidden rounded-lg border">
				{file && (
					<div className="flex flex-wrap items-center gap-2 border-b bg-muted/40 px-3 py-1.5 text-xs">
						<span className="font-mono">{file.path}</span>
						{file.license && <Badge variant="outline" className="h-5 px-1.5 text-[10px]">{file.license}</Badge>}
						{file.lines !== undefined && <span className="text-muted-foreground">{file.lines.toLocaleString("en-US")} lines</span>}
						{file.changed && <span className="flex items-center gap-1 text-warning"><AlertTriangle className="size-3" /> edited since it was compiled; rebuild to deploy this version</span>}
						<span className="ml-auto flex items-center gap-1">
							{file.readable && <ShowFile path={file.path} />}
							{text !== undefined && <CopyButton text={text} />}
						</span>
					</div>
				)}
				<div className="min-h-0 flex-1 overflow-auto">
					{!file?.readable ? (
						<p className="p-4 text-sm text-muted-foreground">This file isn't in the project folder, so quench can't show it.</p>
					) : error ? (
						<p className="p-4 text-sm text-destructive">{error}</p>
					) : text === undefined ? (
						<div className="flex justify-center p-8 text-muted-foreground"><Loader2 className="animate-spin" /></div>
					) : (
						<Code text={text} />
					)}
				</div>
			</div>
		</div>
	);
}

const SOL = new RegExp(
	[
		/(\/\/[^\n]*|\/\*[\s\S]*?\*\/)/.source, // 1 comment
		/("(?:\\.|[^"\\\n])*"|'(?:\\.|[^'\\\n])*')/.source, // 2 string
		/\b(pragma|import|from|as|contract|interface|library|abstract|function|modifier|event|error|struct|enum|mapping|returns?|public|private|internal|external|view|pure|payable|constant|immutable|override|virtual|memory|storage|calldata|transient|if|else|for|while|do|break|continue|emit|revert|require|assert|new|delete|using|is|constructor|receive|fallback|unchecked|assembly|try|catch|indexed|anonymous|type|this|super|true|false)\b/.source, // 3 keyword
		/\b(address|bool|string|bytes\d*|u?int\d*|u?fixed[\dx]*)\b/.source, // 4 type
		/\b(0x[0-9a-fA-F_]+|\d[\d_]*(?:\.\d+)?(?:e\d+)?)\b/.source, // 5 number
	].join("|"),
	"g",
);
const TOKEN_CLASS = ["", "text-muted-foreground italic", "text-success", "text-primary", "text-version", "text-warning"];

/** Solidity, lightly highlighted, with line numbers. */
function Code({ text }: { text: string }) {
	const nodes = useMemo(() => {
		const out: React.ReactNode[] = [];
		let last = 0;
		for (const m of text.matchAll(SOL)) {
			if (m.index > last) out.push(text.slice(last, m.index));
			const group = m.findIndex((g, i) => i > 0 && g !== undefined);
			out.push(<span key={m.index} className={TOKEN_CLASS[group]}>{m[0]}</span>);
			last = m.index + m[0].length;
		}
		out.push(text.slice(last));
		return out;
	}, [text]);
	const lines = text.split("\n").length;
	return (
		<div className="flex min-w-max font-mono text-xs leading-5">
			<pre className="sticky left-0 border-r bg-muted/40 px-2 py-2 text-right text-muted-foreground/70 select-none">
				{Array.from({ length: lines }, (_, i) => i + 1).join("\n")}
			</pre>
			<pre className="px-3 py-2">{nodes}</pre>
		</div>
	);
}

// ── ABI ─────────────────────────────────────────────────────────────────────

/** "IERC20 asset_", "Payee[] payees_", "uint256": the Solidity type when the ABI type hides it. */
function paramText(p: AbiParameter) {
	const it = (p as { internalType?: string }).internalType;
	const named = it && /^(contract|struct|enum) /.test(it) ? it.replace(/^(contract|struct|enum) /, "").split(".").at(-1)! : p.type;
	return p.name ? `${named} ${p.name}` : named;
}

function signature(x: AbiFunction | AbiEvent | AbiError) {
	const params = x.inputs.map((p) => (x.type === "event" && (p as { indexed?: boolean }).indexed ? paramText(p).replace(/^(\S+)/, "$1 indexed") : paramText(p)));
	return `${x.name}(${params.join(", ")})`;
}

/** viem's parseAbi format: "function transfer(address to, uint256 amount) returns (bool)". */
function humanReadable(abi: Abi) {
	const params = (ps: readonly AbiParameter[]) => ps.map((p) => (p.name ? `${p.type} ${p.name}` : p.type)).join(", ");
	return abi.map((x) => {
		switch (x.type) {
			case "function": {
				const mut = x.stateMutability === "nonpayable" ? "" : ` ${x.stateMutability}`;
				return `function ${x.name}(${params(x.inputs)}) external${mut}${x.outputs.length ? ` returns (${params(x.outputs)})` : ""}`;
			}
			case "event":
				return `event ${x.name}(${x.inputs.map((p: AbiParameter & { indexed?: boolean }) => `${p.type}${p.indexed ? " indexed" : ""}${p.name ? ` ${p.name}` : ""}`).join(", ")})`;
			case "error":
				return `error ${x.name}(${params(x.inputs)})`;
			case "constructor":
				return `constructor(${params(x.inputs)})${x.stateMutability === "payable" ? " payable" : ""}`;
			default:
				return `${x.type}() external${(x as { stateMutability?: string }).stateMutability === "payable" ? " payable" : ""}`;
		}
	});
}

function AbiView({ contract, abi, docs }: { contract: ContractInfo; abi: Abi; docs: Docs }) {
	const fns = abi.filter((x): x is AbiFunction => x.type === "function").sort((a, b) => a.name.localeCompare(b.name));
	const reads = fns.filter((f) => f.stateMutability === "view" || f.stateMutability === "pure");
	const writes = fns.filter((f) => !reads.includes(f));
	const events = abi.filter((x): x is AbiEvent => x.type === "event").sort((a, b) => a.name.localeCompare(b.name));
	const errors = abi.filter((x): x is AbiError => x.type === "error").sort((a, b) => a.name.localeCompare(b.name));
	const ctor = abi.find((x) => x.type === "constructor");
	const special = abi.filter((x) => x.type === "receive" || x.type === "fallback");
	const json = JSON.stringify(abi, null, 2);

	return (
		<div className="flex h-full min-h-0 flex-col gap-3">
			<div className="flex flex-wrap items-center gap-2">
				<CopyText text={json}>Copy JSON</CopyText>
				<CopyText text={JSON.stringify(humanReadable(abi), null, 2)} title="viem / ethers human-readable format">Copy human-readable</CopyText>
				<Button variant="outline" size="xs" onClick={() => saveFile(json + "\n", `${contract.name}.abi.json`)}><Download /> Download</Button>
				{docs.details && <span className="text-xs text-muted-foreground">{docs.details}</span>}
			</div>
			<div className="grid min-h-0 flex-1 content-start gap-5 overflow-auto pr-1">
				{(ctor || special.length > 0) && (
					<AbiGroup title="Deploy & receive">
						{ctor && <AbiRow kind="constructor" text={`constructor(${ctor.inputs.map(paramText).join(", ")})`} badge={ctor.stateMutability === "payable" ? "payable" : undefined} doc={docOf(docs.methods, "constructor")} />}
						{special.map((x) => <AbiRow key={x.type} kind={x.type} text={`${x.type}()`} badge={(x as { stateMutability?: string }).stateMutability === "payable" ? "payable" : undefined} />)}
					</AbiGroup>
				)}
				{writes.length > 0 && (
					<AbiGroup title={`Write · ${writes.length}`}>
						{writes.map((f) => <FnRow key={toFunctionSignature(f)} f={f} doc={docOf(docs.methods, toFunctionSignature(f))} />)}
					</AbiGroup>
				)}
				{reads.length > 0 && (
					<AbiGroup title={`Read · ${reads.length}`}>
						{reads.map((f) => <FnRow key={toFunctionSignature(f)} f={f} doc={docOf(docs.methods, toFunctionSignature(f))} />)}
					</AbiGroup>
				)}
				{events.length > 0 && (
					<AbiGroup title={`Events · ${events.length}`}>
						{events.map((e) => {
							const sig = toFunctionSignature({ ...e, type: "function", outputs: [], stateMutability: "view" } as AbiFunction);
							return <AbiRow key={sig} kind="event" text={signature(e)} selector={toEventSelector(sig)} doc={docOf(docs.events, sig)} badge={e.anonymous ? "anonymous" : undefined} />;
						})}
					</AbiGroup>
				)}
				{errors.length > 0 && (
					<AbiGroup title={`Errors · ${errors.length}`}>
						{errors.map((e) => {
							const sig = toFunctionSignature({ ...e, type: "function", outputs: [], stateMutability: "view" } as AbiFunction);
							return <AbiRow key={sig} kind="error" text={signature(e)} selector={toFunctionSelector(sig)} doc={docOf(docs.errors, sig)} />;
						})}
					</AbiGroup>
				)}
				{!abi.length && <p className="text-sm text-muted-foreground">The ABI is empty.</p>}
			</div>
		</div>
	);
}

function CopyText({ text, title, children }: { text: string; title?: string; children: React.ReactNode }) {
	const [done, setDone] = useState(false);
	return (
		<Button
			variant="outline"
			size="xs"
			title={title}
			onClick={async () => {
				if (!(await copyText(text))) return;
				setDone(true);
				setTimeout(() => setDone(false), 1200);
			}}
		>
			{done ? <Check className="text-success" /> : <Copy />} {children}
		</Button>
	);
}

function AbiGroup({ title, children }: { title: string; children: React.ReactNode }) {
	return (
		<section className="grid gap-1">
			<h3 className="text-[11px] font-medium tracking-wide text-muted-foreground uppercase">{title}</h3>
			<div className="grid divide-y rounded-lg border">{children}</div>
		</section>
	);
}

function FnRow({ f, doc }: { f: AbiFunction; doc?: Doc }) {
	const out = f.outputs.length ? ` → ${f.outputs.length === 1 ? paramText(f.outputs[0]!) : `(${f.outputs.map(paramText).join(", ")})`}` : "";
	const badge = f.stateMutability === "payable" ? "payable" : f.stateMutability === "pure" ? "pure" : undefined;
	return <AbiRow kind="function" text={`${signature(f)}${out}`} selector={toFunctionSelector(f)} badge={badge} doc={doc} />;
}

function AbiRow({ kind, text, selector, badge, doc }: { kind: string; text: string; selector?: string; badge?: string; doc?: Doc }) {
	const notes = [doc?.notice, doc?.details].filter(Boolean);
	const params = Object.entries(doc?.params ?? {});
	return (
		<div className="grid gap-0.5 px-3 py-2">
			<div className="flex flex-wrap items-baseline gap-x-2 gap-y-1">
				<span className="min-w-0 font-mono text-xs break-all">
					{(kind === "event" || kind === "error") && <span className="text-muted-foreground">{kind} </span>}
					{text}
				</span>
				{badge && <Badge variant="outline" className={cn("h-5 px-1.5 text-[10px]", badge === "payable" && "border-warning text-warning")}>{badge}</Badge>}
				{selector && (
					<span className="ml-auto flex items-center font-mono text-[11px] text-muted-foreground" title={kind === "event" ? "topic 0" : "selector"}>
						{kind === "event" ? `${selector.slice(0, 10)}…` : selector}
						<CopyButton text={selector} />
					</span>
				)}
			</div>
			{notes.map((n, i) => <p key={i} className="text-xs"><Natspec text={n!} /></p>)}
			{params.length > 0 && (
				<ul className="text-xs">
					{params.map(([k, v]) => <li key={k}><span className="font-mono text-muted-foreground">{k}</span>: <Natspec text={v} /></li>)}
				</ul>
			)}
		</div>
	);
}

// ── storage ─────────────────────────────────────────────────────────────────

const layouts = new Map<string, Promise<StorageLayout>>();
const loadLayout = (id: string) => {
	let p = layouts.get(id);
	if (!p) {
		p = api<StorageLayout>(`/api/storage?contract=${encodeURIComponent(id)}`);
		p.catch(() => layouts.delete(id));
		layouts.set(id, p);
	}
	return p;
};

/** After a rebuild: what was loaded describes the build before it. */
export const forgetDetails = () => {
	details.clear();
	layouts.clear();
};

const declaredIn = (fqn: string) => fqn.slice(fqn.lastIndexOf(":") + 1);

function StorageView({ contract }: { contract: ContractInfo }) {
	const [layout, setLayout] = useState<StorageLayout>();
	const [error, setError] = useState<string>();
	useEffect(() => {
		loadLayout(contract.id).then(setLayout, (e) => setError((e as Error).message));
	}, [contract.id]);
	if (error) return <p className="text-sm text-destructive">{error}</p>;
	if (!layout) return <div className="flex h-full items-center justify-center text-muted-foreground"><Loader2 className="animate-spin" /></div>;

	// packed variables share a slot: one group per slot, in order
	const slots = new Map<string, StorageLayout["variables"]>();
	for (const v of layout.variables) slots.set(v.slot, [...(slots.get(v.slot) ?? []), v]);
	return (
		<div className="grid h-full min-h-0 content-start gap-3 overflow-auto">
			{layout.edited && (
				<p className="flex gap-2 rounded-md bg-warning/10 px-3 py-2 text-xs text-warning">
					<AlertTriangle className="mt-0.5 size-3.5 shrink-0" />
					<span>Sources were edited since the build: this is the layout of the code as it is now, not of the build quench loaded.</span>
				</p>
			)}
			{layout.variables.length === 0 ? (
				<p className="text-sm text-muted-foreground">{contract.name} has no storage variables.</p>
			) : (
				<>
				{/* phones: a list, since a table's type column would wrap a few characters per line */}
				<div className="grid rounded-lg border sm:hidden">
					{[...slots].map(([slot, vars]) => (
						<div key={slot} className="grid gap-2 border-t px-3 py-2 first:border-t-0">
							<div className="font-mono text-xs text-muted-foreground">slot {slot}</div>
							{vars.map((v) => (
								<div key={v.name + v.offset} className="grid gap-0.5">
									<div className="flex flex-wrap items-baseline gap-x-1.5">
										<span className="text-sm font-medium">{v.name}</span>
										{v.contract !== contract.fqn && <span className="text-xs text-muted-foreground" title={v.contract}>from {declaredIn(v.contract)}</span>}
									</div>
									<div className="font-mono text-xs break-words text-value">{v.type}</div>
									<div className="flex items-center gap-2 font-mono text-xs text-muted-foreground">
										<SlotBar vars={vars} mine={v} />
										{v.bytes} byte{v.bytes === 1 ? "" : "s"} at offset {v.offset}
									</div>
								</div>
							))}
						</div>
					))}
				</div>
				<div className="hidden overflow-x-auto rounded-lg border sm:block">
					<table className="w-full text-sm">
						<thead className="bg-muted/50 text-left text-xs text-muted-foreground">
							<tr>
								<th className="px-3 py-2 font-medium">Slot</th>
								<th className="px-3 py-2 font-medium">Name</th>
								<th className="px-3 py-2 font-medium">Type</th>
								<th className="px-3 py-2 text-right font-medium" title="bytes into the slot, from the right">Offset</th>
								<th className="px-3 py-2 text-right font-medium">Bytes</th>
								<th className="px-3 py-2 font-medium"><span className="sr-only">Place in the slot</span></th>
							</tr>
						</thead>
						{[...slots].map(([slot, vars]) => (
							<tbody key={slot} className="border-t">
								{vars.map((v, i) => (
									<tr key={v.name + v.offset}>
										<td className="px-3 py-1.5 align-top font-mono text-xs text-muted-foreground">{i === 0 ? slot : ""}</td>
										<td className="px-3 py-1.5 align-top whitespace-nowrap">
											<span className="font-medium">{v.name}</span>
											{v.contract !== contract.fqn && <span className="ml-1.5 text-xs text-muted-foreground" title={v.contract}>from {declaredIn(v.contract)}</span>}
										</td>
										<td className="px-3 py-1.5 align-top font-mono text-xs break-all text-value">{v.type}</td>
										<td className="px-3 py-1.5 text-right align-top font-mono text-xs tabular-nums">{v.offset}</td>
										<td className="px-3 py-1.5 text-right align-top font-mono text-xs tabular-nums">{v.bytes}</td>
										<td className="px-3 py-1.5 align-middle"><SlotBar vars={vars} mine={v} /></td>
									</tr>
								))}
							</tbody>
						))}
					</table>
				</div>
				</>
			)}
		</div>
	);
}

/** The slot's 32 bytes, low bytes on the right as the EVM stores them: this variable strong, the others it shares the slot with faint. */
function SlotBar({ vars, mine }: { vars: StorageLayout["variables"]; mine: StorageLayout["variables"][number] }) {
	const pct = (n: number) => `${(Math.min(n, 32) / 32) * 100}%`;
	return (
		<div className="relative h-2 w-24 rounded-sm bg-muted" title={`bytes ${mine.offset}–${mine.offset + mine.bytes - 1} of 32`}>
			{vars.map((v) => (
				<div key={v.name + v.offset} className={cn("absolute inset-y-0 rounded-sm border-x border-background", v === mine ? "bg-primary" : "bg-primary/25")} style={{ right: pct(v.offset), width: pct(v.bytes) }} />
			))}
		</div>
	);
}
