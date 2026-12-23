// Script mode: the plan (simulated), its prompts as a form, and a live run signed in the browser.

import {
	AlertTriangle, ArrowLeft, BookCheck, CheckCircle2, CircleDashed, CircleStop, Download, FormInput, ListChecks, Loader2, Network, Play, RefreshCw, Vault, Wallet, XCircle, Zap,
} from "lucide-react";
import { Fragment, useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { Address } from "viem";
import type { Deployment, Param as ArgParam, Plan, PlanState, PlanStep, PlanUnit, RunState, SignRequest, Verifier } from "../api.ts";
import { api, ApiError, apiBlob } from "../api.ts";
import { useApp } from "../context.ts";
import { fmtFee, fmtNative, fmtUnits, fmtUsd, saveFile, shortAddr } from "../lib/format.ts";
import { storage } from "../lib/storage.ts";
import { cn } from "../lib/utils.ts";
import { batchSupport, callsStatus, isUserRejection, sendCalls, sendTransaction, switchChain, useWallet } from "../wallet.ts";
import { memberOf } from "../../src/values.ts";
import type { FormCtx, Param } from "./AbiForm.tsx";
import { oversizedBatch } from "../../src/script/batch.ts";
import { AbiForm, cleanValues, collectErrors, defaultValue } from "./AbiForm.tsx";
import { ContractIcon, CopyButton, HelpLink, Hex, Row, Ver } from "./common.tsx";
import { NoWalletAlert, WalletMenu } from "./Header.tsx";
import type { NodeInfo } from "./PlanGraph.tsx";
import { PlanGraph } from "./PlanGraph.tsx";
import { Section, SectionDivider } from "./Section.tsx";
import { Badge } from "./ui/badge.tsx";
import { Button } from "./ui/button.tsx";
import { Checkbox } from "./ui/checkbox.tsx";
import { VerifyChoices } from "./Verify.tsx";

const SENDER_NOTE: Record<Plan["senderSource"], string> = {
	flag: "--from",
	env: "QUENCH_FROM_<chainId>",
	records: "last deployer on record",
	placeholder: "placeholder",
};

const txCount = (p: Plan) => p.units.reduce((n, u) => n + u.steps.length, 0);
/** what a batch would send: every unsent transaction, none a CREATE (wallet_sendCalls needs a `to`) */
const batchable = (p: Plan) => {
	const unsent = p.units.flatMap((u) => u.steps.filter((s) => !s.replayed));
	return unsent.length >= 2 && unsent.every((s) => s.tx.to) && !p.error;
};
const replayedCount = (p: Plan) => p.units.reduce((n, u) => n + u.steps.filter((s) => s.replayed).length, 0);
/** what a step sent before this run is called: by an earlier run, or by the Safe */
const earlier = (steps: PlanStep[]) => (steps.length && steps.every((s) => s.safe) ? "executed by the Safe" : "sent earlier");
/** nothing to send, but something to record: deployments already on chain, or sent before */
const toRecord = (p: Plan) => !!p.resumed || p.units.some((u) => u.status === "adopted");

function fmtGas(g: string | undefined) {
	if (!g || g === "0") return "";
	const n = Number(g);
	return n >= 1e6 ? `${(n / 1e6).toFixed(2)}M` : n >= 1e3 ? `${Math.round(n / 1e3)}k` : String(n);
}

function fmtValue(v: unknown) {
	if (v === undefined || v === null) return "";
	return typeof v === "string" ? v : JSON.stringify(v);
}

const isAddr = (a: unknown): a is string => typeof a === "string" && /^0x[0-9a-fA-F]{40}$/.test(a);

/** "(a, b, c)": values in the value color, addresses shortened. */
function Args({ args }: { args: readonly unknown[] }) {
	return (
		<>
			<span className="text-muted-foreground">(</span>
			<span className="text-value">{args.map((a) => (isAddr(a) ? shortAddr(a) : fmtValue(a))).join(", ")}</span>
			<span className="text-muted-foreground">)</span>
		</>
	);
}

/** "(3)" after a section's title */
const Count = ({ n }: { n: number }) => <span className="font-normal text-muted-foreground">({n})</span>;

/** Long values keep their start and end: "0x1234…cdef". */
const middle = (s: string, max = 48) => (s.length > max ? `${s.slice(0, max - 16)}…${s.slice(-12)}` : s);

/** A call's or constructor's arguments: name, type, value (shortened; full on hover and copy). */
/** Deployments by address (lowercase): this plan's units, then the chain's records. */
type Known = Map<string, { label: string; version?: number; /** the plan unit that deploys or names it */ unit?: string }>;

function knownAddresses(plan: Plan, records: readonly Deployment[]): Known {
	const known: Known = new Map();
	for (const r of records) known.set(r.address.toLowerCase(), { label: r.label, version: r.version });
	for (const u of plan.units) {
		if (!u.address) continue;
		// a deploy or use() is its record; an at() is known by the unit's name
		if (u.implementation) known.set(u.implementation.address.toLowerCase(), { label: u.implementation.label, version: u.implementation.version, unit: u.key });
		if ((u.kind === "deploy" || u.kind === "use" || u.kind === "upgrade") && u.label) known.set(u.address.toLowerCase(), { label: u.label, version: u.version, unit: u.key });
		else if (u.kind === "at") known.set(u.address.toLowerCase(), { label: u.key, unit: u.key });
	}
	return known;
}

const knownName = (k: { label: string; version?: number }) => (k.version !== undefined ? `${k.label} v${k.version}` : k.label);

/** One value, short: addresses and long hex keep their ends (known deployments by name), long text is cut, lists show a few items. */
function shortValue(v: unknown, known?: Known): string {
	if (isAddr(v)) {
		const k = known?.get(v.toLowerCase());
		return k ? knownName(k) : shortAddr(v);
	}
	if (typeof v === "string") return /^0x[0-9a-fA-F]{20,}$/.test(v) ? `${v.slice(0, 10)}…${v.slice(-6)}` : v.length > 32 ? `${v.slice(0, 28)}…` : v;
	if (Array.isArray(v)) return `[${v.slice(0, 3).map((x) => shortValue(x, known)).join(", ")}${v.length > 3 ? `, …` : ""}]`;
	if (v && typeof v === "object") return `{${Object.entries(v).map(([k, x]) => `${k}: ${shortValue(x, known)}`).join(", ")}}`;
	return fmtValue(v);
}

/** What the copy button copies: the value as written (text, address, number), or JSON for lists and structs. */
const copyText = (v: unknown) => (typeof v === "string" ? v : JSON.stringify(v));

/** How many items of a list to show, one per line; the rest are in the copy and the tooltip. */
const LIST_SHOWN = 8;

/** The deployment an address is: a chip that goes to its unit in this plan, else to the explorer. */
function KnownChip({ address, record, onPick }: { address: string; record: { label: string; version?: number; unit?: string }; onPick?(key: string): void }) {
	const { explorer } = useApp();
	const name = (
		<>
			{record.label}
			{record.version !== undefined && <Ver n={record.version} />}
		</>
	);
	const cls = "ml-1 inline-flex shrink-0 items-center gap-1 rounded-md border bg-card px-1.5 align-[1px] font-sans text-[11px] leading-[18px] text-foreground";
	if (record.unit && onPick) {
		return <button type="button" className={cn(cls, "hover:bg-muted")} title={`go to ${record.unit}`} onClick={() => onPick(record.unit!)}>{name}</button>;
	}
	const href = explorer("address", address);
	if (href) return <a href={href} target="_blank" rel="noreferrer" className={cn(cls, "hover:bg-muted")} title="open in the explorer">{name}</a>;
	return <span className={cls}>{name}</span>;
}

/** One value in full where it fits: an address whole (with its deployment's name), a struct as `field: value`, long hex shortened. */
function ArgValue({ value, param, known, onPick }: { value: unknown; param?: ArgParam; known?: Known; onPick?(key: string): void }) {
	if (isAddr(value)) {
		const record = known?.get(value.toLowerCase());
		return (
			<>
				<FullAddress value={value} />
				{record && <KnownChip address={value} record={record} onPick={onPick} />}
			</>
		);
	}
	const fields = param?.components;
	if (fields && value && typeof value === "object") {
		const at = (i: number, f: ArgParam) => (Array.isArray(value) ? value[i] : (value as Record<string, unknown>)[f.name || String(i)]);
		return (
			<span className="text-muted-foreground">
				{fields.map((f, i) => (
					<Fragment key={i}>
						{i > 0 && ", "}
						{f.name || i}: <ArgValue value={at(i, f)} param={f} known={known} onPick={onPick} />
					</Fragment>
				))}
			</span>
		);
	}
	if (Array.isArray(value) || (value && typeof value === "object")) return <span className="text-value">{shortValue(value, known)}</span>;
	const member = memberOf(value, param?.members);
	if (member !== undefined) return <span className="text-value">{member} <span className="text-muted-foreground">({String(value)})</span></span>;
	return <span className="text-value">{middle(fmtValue(value))}</span>;
}

/** Events shown per step before "N more". */
const EVENTS_SHOWN = 5;

/** What a step changed: each event it emitted, by name, with the contract that emitted it and its arguments. */
function Events({ step, known, onPick }: { step: PlanStep; known?: Known; onPick?(key: string): void }) {
	const [all, setAll] = useState(false);
	const events = step.events ?? [];
	if (!events.length) return null;
	const shown = all ? events : events.slice(0, EVENTS_SHOWN);
	const hidden = events.length - shown.length;
	return (
		// a rule down the side: what the transaction did, apart from what it sends
		<div className="grid min-w-0 gap-1 border-l-2 border-primary/30 pl-2">
			{shown.map((e, i) => {
				const record = known?.get(e.address.toLowerCase());
				return (
					<div key={i} className="grid min-w-0 gap-0.5">
						<div className="flex min-w-0 flex-wrap items-center gap-x-1.5 text-muted-foreground">
							<Zap className="size-3 shrink-0 text-primary" />
							{e.name ? <span className="font-mono text-foreground" title={e.signature}>{e.name}</span> : <span title={e.topic}>{e.topic ? "an event quench has no ABI for" : "an anonymous event"}</span>}
							<span>from</span>
							{record ? <KnownChip address={e.address} record={record} onPick={onPick} /> : (
								<>
									{e.contract && <span className="text-foreground">{e.contract}</span>}
									<Hex value={e.address} short />
								</>
							)}
						</div>
						{e.args && e.args.length > 0 && <div className="pl-4.5"><ArgsTable params={e.params} args={e.args} known={known} onPick={onPick} /></div>}
					</div>
				);
			})}
			{(hidden > 0 || step.moreEvents) && (
				<div className="pl-4.5 text-muted-foreground">
					{hidden > 0 ? (
						<button type="button" className="text-primary underline-offset-2 hover:underline" onClick={() => setAll(true)}>
							{hidden} more event{hidden === 1 ? "" : "s"}
						</button>
					) : (
						`… ${step.moreEvents} more event${step.moreEvents === 1 ? "" : "s"} not shown`
					)}
				</div>
			)}
		</div>
	);
}

/** An address in full, or shortened on a phone, where it would wrap a few characters a line (the copy button copies it whole). */
function FullAddress({ value, className }: { value: string; className?: string }) {
	return (
		<>
			<span className="whitespace-nowrap text-value sm:hidden" title={value}>{shortAddr(value)}</span>
			<span className={cn("hidden text-value sm:inline", className)}>{value}</span>
		</>
	);
}

/** A value with its copy button: an address is "0x… [copy] [Name v1]", anything else "value [copy]". */
function ArgCell({ value, param, known, onPick }: { value: unknown; param?: ArgParam; known?: Known; onPick?(key: string): void }) {
	if (isAddr(value)) {
		const record = known?.get(value.toLowerCase());
		return (
			<>
				<FullAddress value={value} className="min-w-0 break-all" />
				<CopyButton text={value} className="shrink-0" />
				{record && <KnownChip address={value} record={record} onPick={onPick} />}
			</>
		);
	}
	return (
		<>
			<span className="min-w-0 break-all" title={typeof value === "string" ? undefined : JSON.stringify(value, null, 1)}>
				<ArgValue value={value} param={param} known={known} onPick={onPick} />
			</span>
			<CopyButton text={copyText(value)} className="shrink-0" />
		</>
	);
}

/** A call's or constructor's arguments: name, type, value; a list gets a line per item. Full values on hover and copy. */
function ArgsTable({ params, args, known, onPick }: { params?: ArgParam[]; args: readonly unknown[]; known?: Known; onPick?(key: string): void }) {
	if (!args.length) return null;
	if (!params || params.length !== args.length) return <span className="min-w-0 truncate font-mono"><Args args={args} /></span>;
	return (
		<div className="grid min-w-0 grid-cols-[auto_auto_minmax(0,1fr)] items-center gap-x-3 gap-y-0.5 font-mono">
			{params.map((p, i) => {
				const v = args[i];
				const item = Array.isArray(v) && /\[\d*\]$/.test(p.type) ? { ...p, type: p.type.replace(/\[\d*\]$/, "") } : undefined;
				return (
					<Fragment key={i}>
						<span className="text-foreground/80">{p.name || `arg${i}`}</span>
						<span className="text-muted-foreground">{p.type}</span>
						<span className="flex min-w-0 flex-wrap items-center gap-1">
							{item ? (
								<span className="text-muted-foreground">{(v as unknown[]).length} item{(v as unknown[]).length === 1 ? "" : "s"}</span>
							) : (
								<ArgCell value={v} param={p} known={known} onPick={onPick} />
							)}
							{item && <CopyButton text={copyText(v)} className="shrink-0" />}
						</span>
						{item &&
							(v as unknown[]).slice(0, LIST_SHOWN).map((x, j) => (
								<Fragment key={j}>
									<span className="text-right text-muted-foreground">[{j}]</span>
									<span className="col-span-2 flex min-w-0 flex-wrap items-center gap-1">
										<ArgCell value={x} param={item} known={known} onPick={onPick} />
									</span>
								</Fragment>
							))}
						{item && (v as unknown[]).length > LIST_SHOWN && (
							<>
								<span />
								<span className="col-span-2 text-muted-foreground" title={JSON.stringify(v, null, 1)}>… {(v as unknown[]).length - LIST_SHOWN} more (copy the list for all of them)</span>
							</>
						)}
					</Fragment>
				);
			})}
		</div>
	);
}

export function PlanView() {
	const app = useApp();
	const { session } = app;
	const w = useWallet();
	const [state, setState] = useState<PlanState>();
	const [run, setRunState] = useState<RunState | null>(null);
	// polls and replies can arrive out of order: keep the newest state of a run
	const setRun = (next: RunState | null) =>
		setRunState((prev) => (next && prev && next.startedAt === prev.startedAt && next.rev < prev.rev ? prev : next));
	/** the finished run stays on screen until dismissed */
	const [showRun, setShowRun] = useState(false);
	const [values, setValues] = useState<Record<string, unknown>>({});
	const [simulating, setSimulating] = useState(false);
	const [problem, setProblem] = useState<string>();
	const [verify, setVerify] = useState<Verifier[]>(() => storage.get<Verifier[]>("verifyAfter") ?? []);
	/** the wallet takes wallet_sendCalls (EIP-5792); atomic: as one transaction */
	const [batching, setBatching] = useState<{ atomic: boolean } | null>(null);
	const [batchPref, setBatchPref] = useState(() => storage.get<boolean>("batch") ?? true);
	/** this page started the run: ask the wallet as soon as a transaction is ready */
	const autoSign = useRef(false);
	const handled = useRef(new Set<string>());
	const [signing, setSigning] = useState<string>();
	const seq = useRef(0);
	/** the unit under the pointer, in the graph or the list */
	const [hovered, setHovered] = useState<string>();
	/** the unit picked in the graph, briefly highlighted in the list */
	const [picked, setPicked] = useState<string>();
	const [showGraph, setShowGraph] = useState(() => storage.get<boolean>("planGraph") ?? true);
	/** go to a unit: scroll to its row and briefly highlight it (from the graph, or a deployment chip) */
	const pick = (key: string) => {
		document.getElementById(`unit-${key}`)?.scrollIntoView({ behavior: "smooth", block: "center" });
		setPicked(key);
		setTimeout(() => setPicked((k) => (k === key ? undefined : k)), 1500);
	};

	const plan = state?.plan ?? null;
	const known = useMemo(() => (plan ? knownAddresses(plan, app.deployments) : undefined), [plan, app.deployments]);
	const running = run?.status === "running";
	const prompts = plan?.prompts ?? [];
	const params = useMemo(() => prompts.map((p) => ({ name: p.key, type: p.type }) as Param), [JSON.stringify(prompts.map((p) => [p.key, p.type]))]);

	const initValues = (s: PlanState) => {
		const p = s.plan;
		if (!p) return;
		setValues(Object.fromEntries(p.prompts.map((x) => [x.key, s.values[x.key] ?? x.value ?? x.default ?? defaultValue({ name: x.key, type: x.type } as Param)])));
	};

	// boot: the plan as simulated at startup, and a run in progress (e.g. after a reload)
	useEffect(() => {
		void (async () => {
			try {
				const [s, r] = await Promise.all([api<PlanState>("/api/plan"), api<RunState | null>("/api/run")]);
				setState(s);
				initValues(s);
				setRun(r);
				setShowRun(!!r);
			} catch (err) {
				setProblem((err as Error).message);
			}
		})();
	}, []);

	const simulate = useCallback(async (opts: { from?: Address; values?: Record<string, unknown>; versions?: Record<string, number> } = {}) => {
		const id = ++seq.current;
		setSimulating(true);
		try {
			const s = await api<PlanState>("/api/plan/simulate", opts);
			if (id !== seq.current) return;
			setState(s);
			setProblem(undefined);
		} catch (err) {
			if (id === seq.current) setProblem((err as Error).message);
		} finally {
			if (id === seq.current) setSimulating(false);
		}
	}, []);

	// a Safe stays the sender (it's exported for, not signed as); otherwise the connected wallet
	const fromFor = () => (plan?.safe ? plan.sender : (w.account ?? (plan?.senderSource === "flag" ? plan.sender : undefined)));
	/** a deploy's version set in the page (undefined: back to the plan file's) */
	const setVersion = (key: string, version: number | undefined) => {
		const versions = { ...state?.versions };
		if (version === undefined) delete versions[key];
		else versions[key] = version;
		void simulate({ from: fromFor(), values: promptValues(), versions });
	};
	// values left at the prompt's default aren't sent, so the plan says "default"
	const promptValues = () =>
		Object.fromEntries(
			cleanValues(params, prompts.map((p) => values[p.key]))
				.map((v, i) => [prompts[i]!.key, v, prompts[i]!.default] as const)
				.filter(([, v, d]) => d === undefined || JSON.stringify(v) !== JSON.stringify(d))
				.map(([k, v]) => [k, v]),
		);

	useEffect(() => {
		setBatching(null);
		if (w.account && w.chainId === session.chain.id) void batchSupport(session.chain.id).then(setBatching);
	}, [w.account, w.chainId, w.current]);

	// the contracts were rebuilt (now, or before this page loaded): the simulation used the old
	// bytecode, and /api/run refuses it
	const builtRev = useRef(app.out?.rev);
	useEffect(() => {
		if (app.out === undefined) return;
		const changed = builtRev.current !== undefined && builtRev.current !== app.out.rev;
		builtRev.current = app.out.rev;
		if ((changed || state?.stale) && !running && !simulating) void simulate({ from: fromFor(), values: promptValues() });
	}, [app.out?.rev, state?.stale]);

	// simulate as the connected wallet
	useEffect(() => {
		if (!plan || plan.safe || running || showRun || !w.account || w.account === plan.sender) return;
		void simulate({ from: w.account, values: promptValues() });
	}, [w.account, plan?.sender, running, showRun]);

	// prompt edits re-simulate
	const localErrors = useMemo(() => collectErrors(params, prompts.map((p) => values[p.key])), [params, values]);
	const edited = useRef(false);
	useEffect(() => {
		if (!edited.current || running || localErrors.length) return;
		const t = setTimeout(() => void simulate({ from: fromFor(), values: promptValues() }), 500);
		return () => clearTimeout(t);
	}, [JSON.stringify(values)]);

	// follow a run
	useEffect(() => {
		if (!running) return;
		const t = setInterval(async () => {
			const next = await api<RunState | null>("/api/run").catch(() => undefined);
			if (next !== undefined) setRun(next);
		}, session.anvil ? 250 : 1000); // anvil mines at once
		return () => clearInterval(t);
	}, [running]);

	// records appear as deployments confirm; a finished run may have started verifications
	const recorded = run?.plan.units.filter((u) => u.status === "deployed").length ?? 0;
	useEffect(() => {
		if (recorded) void app.refreshDeployments();
	}, [recorded]);
	useEffect(() => {
		if (run && !running) {
			void app.refreshDeployments();
			app.refreshJobs();
		}
	}, [run?.status]);

	const sign = async (req: SignRequest) => {
		if (handled.current.has(req.id)) return; // never ask the wallet twice for the same transaction
		handled.current.add(req.id);
		setSigning(req.id);
		try {
			let hash;
			try {
				hash = await sendTransaction({ to: req.tx.to, data: req.tx.data, value: BigInt(req.tx.value), gas: req.tx.gas ? BigInt(req.tx.gas) : undefined });
			} catch (err) {
				const error = isUserRejection(err) ? "rejected in the wallet" : ((err as Error).message ?? String(err)).split("\n")[0];
				setRun(await api<RunState>("/api/run/signed", { id: req.id, error }));
				return;
			}
			setRun(await api<RunState>("/api/run/signed", { id: req.id, hash }));
		} catch (err) {
			setProblem((err as Error).message);
		} finally {
			setSigning(undefined);
		}
	};

	const req = run?.request;
	const walletReady = !!w.account && w.account === run?.sender && w.chainId === session.chain.id;
	useEffect(() => {
		if (req && autoSign.current && walletReady && !handled.current.has(req.id)) void sign(req);
	}, [req?.id, walletReady]);

	// a batch: send it when the run asks, then follow it in the wallet until it's final
	const batch = run?.batch;
	const sendBatch = async () => {
		if (!batch || handled.current.has(batch.id)) return;
		handled.current.add(batch.id);
		setSigning(batch.id);
		try {
			let reply: Record<string, unknown>;
			try {
				reply = { callsId: await sendCalls(session.chain.id, batch.calls.map((c) => c.tx)) };
			} catch (err) {
				reply = { error: isUserRejection(err) ? "rejected in the wallet" : ((err as Error).message ?? String(err)).split("\n")[0] };
			}
			setRun(await api<RunState>("/api/run/batch", { id: batch.id, ...reply }));
		} catch (err) {
			setProblem((err as Error).message);
		} finally {
			setSigning(undefined);
		}
	};
	useEffect(() => {
		if (batch?.status === "awaiting" && autoSign.current && walletReady) void sendBatch();
	}, [batch?.id, batch?.status, walletReady]);
	useEffect(() => {
		const callsId = batch?.status === "pending" ? batch.callsId : undefined;
		if (!callsId || !w.account) return;
		let posted = false;
		const t = setInterval(async () => {
			const result = await callsStatus(callsId).catch(() => undefined);
			if (!result || posted) return;
			posted = true;
			clearInterval(t);
			setRun(await api<RunState>("/api/run/batch", { id: batch!.id, result }).catch((err) => (setProblem((err as Error).message), null)));
		}, 1500);
		return () => clearInterval(t);
	}, [batch?.callsId, batch?.status, w.account]);

	/** an atomic batch has to fit in one transaction */
	const tooBig = plan && batching?.atomic ? oversizedBatch(plan) : undefined;
	const useBatch = !!plan && !!batching && batchPref && batchable(plan) && !tooBig;
	const execute = async () => {
		if (!plan) return;
		autoSign.current = true;
		try {
			const r = await api<RunState>("/api/run", { planId: plan.id, verify: session.anvil ? [] : verify.filter((v) => !session.verifiers[v]), batch: useBatch, atomic: batching?.atomic });
			setRun(r);
			setShowRun(true);
			setProblem(undefined);
		} catch (err) {
			setProblem(err instanceof ApiError ? err.message : (err as Error).message);
		}
	};

	/** The plan as a Safe Transaction Builder batch; the server journals it as proposed. */
	const exportForSafe = async () => {
		if (!plan) return;
		try {
			const blob = await apiBlob("/api/plan/safe", { planId: plan.id });
			saveFile(blob, `${state?.script.split("/").at(-1)?.replace(/\.[^.]+$/, "")}.safe.${session.chain.id}.json`);
			setProblem(undefined);
			void simulate({ from: plan.sender, values: promptValues() });
		} catch (err) {
			setProblem((err as Error).message);
		}
	};

	const backToPlan = () => {
		setShowRun(false);
		autoSign.current = false;
		void simulate({ from: fromFor(), values: promptValues() });
	};

	if (!state) {
		return problem ? <p className="py-24 text-center text-destructive">{problem}</p> : <div className="flex justify-center py-24 text-muted-foreground"><Loader2 className="animate-spin" /></div>;
	}

	const live = showRun && run ? run : null;
	const serverErrors = new Map<string, string>();
	if (plan?.error && prompts.some((p) => p.key === plan.error!.unit)) serverErrors.set(plan.error.unit, plan.error.message);
	const formCtx: FormCtx = { candidates: app.candidates, me: w.account, serverErrors, showAll: true, refreshKey: app.refreshKey };

	return (
		<div className="grid grid-cols-1 gap-4">
			<div className="flex flex-wrap items-start gap-3">
				<div className="grid gap-1">
					<h1 className="flex items-center gap-2 text-xl font-semibold"><ListChecks className="size-5 text-muted-foreground" /> <span className="font-mono">{state.script}</span></h1>
					<div className="text-xs text-muted-foreground">
						{plan ? `${plan.units.length} unit${plan.units.length === 1 ? "" : "s"} · ` : ""}
						{live ? `run started ${new Date(live.startedAt).toLocaleTimeString()}` : `simulated on a fork of ${session.chain.name}`}
					</div>
				</div>
				{!live && (
					<Button variant="outline" size="sm" className="ml-auto" disabled={simulating || running} onClick={() => void simulate({ from: fromFor(), values: promptValues() })} title="Load the plan file again and simulate it">
						<RefreshCw className={cn(simulating && "animate-spin")} /> {simulating ? "Simulating…" : "Simulate again"}
					</Button>
				)}
			</div>

			{(state.loadError || problem) && (
				<p className="flex gap-2 rounded-md bg-destructive/10 px-3 py-2 text-sm whitespace-pre-wrap text-destructive">
					<AlertTriangle className="mt-0.5 size-4 shrink-0" /> {state.loadError ?? problem}
				</p>
			)}

			<div className="grid grid-cols-1 gap-4 xl:grid-cols-[minmax(0,1fr)_380px] xl:items-start">
				<div className="grid min-w-0 gap-4">
					{prompts.length > 0 && (
						<Section title={<>Inputs <Count n={prompts.length} /></>} icon={<FormInput />}>
							<div className={cn("grid gap-4", (live || running) && "pointer-events-none opacity-60")}>
								{prompts.map((p, i) => (
									<Fragment key={p.key}>
										{i > 0 && <SectionDivider />}
										<div className="grid gap-1.5">
											{p.label !== p.key && <div className="text-sm font-medium">{p.label}</div>}
											<AbiForm
												params={[params[i]!]}
												values={[values[p.key]]}
												onChange={([v]) => {
													edited.current = true;
													setValues((x) => ({ ...x, [p.key]: v }));
												}}
												ctx={formCtx}
											/>
											{p.description && <p className="text-xs text-muted-foreground">{p.description}</p>}
										</div>
									</Fragment>
								))}
							</div>
						</Section>
					)}

					{plan && (
						<Section title={<>Plan <Count n={plan.units.length} /></>} icon={<ListChecks />} className="relative">
							{plan.units.length > 1 && (
								// centered on the card's top border, like the title (a fieldset positions from below its legend, hence -top-2.5), so it never covers a row
								<div className="absolute -top-2.5 right-4 -translate-y-1/2">
									<Button
										variant="outline"
										size="xs"
										className="bg-card text-primary shadow-none hover:bg-card hover:text-primary dark:border-border dark:bg-card dark:hover:bg-card"
										onClick={() => {
											setShowGraph(!showGraph);
											storage.set("planGraph", !showGraph);
										}}
									>
										<Network /> {showGraph ? "Hide Graph" : "Show Graph"}
									</Button>
								</div>
							)}
							{showGraph && plan.units.length > 1 && (
								<div className={cn("-mx-5 border-b px-5 pb-4 transition-opacity", simulating && !live && "opacity-60")}>
									<PlanGraph
										units={plan.units}
										info={(u) => nodeInfo(u, live?.plan.units[u.n - 1], live, plan)}
										hovered={hovered}
										onHover={setHovered}
										onSelect={pick}
									/>
								</div>
							)}
							<div className={cn("-mx-5 -mb-5 grid grid-cols-1 transition-opacity", simulating && !live && "opacity-60")}>
								{plan.units.map((u) => (
									<UnitRow
										key={u.key}
										u={u}
										live={live?.plan.units[u.n - 1]}
										run={live}
										plan={plan}
										highlight={picked === u.key ? "picked" : showGraph && hovered === u.key ? "hovered" : undefined}
										onHover={showGraph ? setHovered : undefined}
										onVersion={live || running || simulating ? undefined : setVersion}
										known={known}
										onPick={pick}
									/>
								))}
							</div>
						</Section>
					)}
				</div>

				<Section title={live ? "Run" : "Summary"} icon={live ? <Play /> : <ListChecks />} className="xl:sticky xl:top-20">
					{plan ? (
						<div className="grid gap-3">
							{!plan.safe && <NoWalletAlert />}
							<Summary plan={plan} run={live} />
							{!live && plan.safe && <SafeNote plan={plan} />}
							{!live && !plan.safe && batching && batchable(plan) && (
								<div className="grid gap-1">
									<label className={cn("flex items-center gap-2 text-sm", tooBig && "opacity-50")} title="EIP-5792 wallet_sendCalls: your wallet gets the whole plan as one request">
										<Checkbox
											disabled={!!tooBig}
											checked={batchPref && !tooBig}
											onCheckedChange={(c) => {
												setBatchPref(!!c);
												storage.set("batch", !!c);
											}}
										/>
										Send as one batch <span className="text-muted-foreground">· one wallet request</span>
									</label>
									{tooBig && <p className="pl-6 text-xs text-muted-foreground">Too big to batch: your wallet sends a batch as a single transaction, which would need {tooBig}. The transactions are sent one by one.</p>}
								</div>
							)}
							{!live && plan.units.some((u) => u.warnings?.length) && (
							<p className="flex gap-2 rounded-md bg-warning/10 px-3 py-2 text-xs text-warning">
								<AlertTriangle className="mt-0.5 size-3.5 shrink-0" />
								<span>
									Check the warning{plan.units.filter((u) => u.warnings?.length).length === 1 ? "" : "s"} on{" "}
									{plan.units.filter((u) => u.warnings?.length).map((u, i) => (
										<Fragment key={u.key}>
											{i > 0 && ", "}
											<button type="button" className="font-mono underline underline-offset-2" onClick={() => document.getElementById(`unit-${u.key}`)?.scrollIntoView({ behavior: "smooth", block: "center" })}>{u.key}</button>
										</Fragment>
									))}{" "}
									before executing.
								</span>
							</p>
						)}
						{!live && plan.funds && (
							<p className="flex gap-2 rounded-md bg-warning/10 px-3 py-2 text-xs text-warning">
								<AlertTriangle className="mt-0.5 size-3.5 shrink-0" />
								<span>
									The sender has <span className="text-mint">{fmtNative(plan.funds.balance, session.chain.nativeCurrency.symbol)}</span>; this plan needs about{" "}
									<span className="text-mint">{fmtNative(plan.funds.needed, session.chain.nativeCurrency.symbol)}</span>
									{plan.safe ? " (the value it sends)" : ""}.
								</span>
							</p>
						)}
						{!live && plan.resumed && !plan.error && !plan.safe?.proposed?.executed && (
								<p className="rounded-md bg-primary/10 px-3 py-2 text-xs text-primary">
									A run started {new Date(plan.resumed.startedAt).toLocaleString()} didn't finish. The {plan.resumed.steps} transaction{plan.resumed.steps === 1 ? " it" : "s it"} sent {plan.resumed.steps === 1 ? "isn't" : "aren't"} sent again.
								</p>
							)}
							{!live && !session.anvil && txCount(plan) > 0 && (
								<VerifyChoices title="Verification" value={verify} onChange={setVerify} />
							)}
							<SectionDivider />
							{/* mt-2: with the grid's gap, as much room above the button as the card's padding below it */}
							<div className="mt-2">
								{live ? (
									<RunAction
										run={live}
										walletReady={walletReady}
										signing={(!!req && (signing === req.id || handled.current.has(req.id))) || (!!batch && (signing === batch.id || handled.current.has(batch.id)))}
										onSign={() => (live.batch?.status === "awaiting" ? void sendBatch() : req && void sign(req))}
										onBack={backToPlan}
									/>
								) : (
									<PlanAction plan={plan} simulating={simulating} running={running} onExecute={execute} onExportSafe={exportForSafe} onShowRun={() => setShowRun(true)} />
								)}
							</div>
						</div>
					) : (
						<p className="text-sm text-muted-foreground">{simulating ? "Simulating…" : "Fix the plan file, then simulate again."}</p>
					)}
				</Section>
			</div>
		</div>
	);
}

/** Where a Safe plan stands: export it, waiting for the Safe, or executed (record it). */
function SafeNote({ plan }: { plan: Plan }) {
	const p = plan.safe?.proposed;
	if (p?.executed) {
		return (
			<div className="flex gap-2 rounded-md bg-success/10 px-3 py-2 text-xs text-success">
				<CheckCircle2 className="mt-0.5 size-3.5 shrink-0" />
				<div className="grid gap-1">
					<span>The Safe executed the batch. Record it to write the deployments.</span>
					<span className="flex items-center gap-1 text-muted-foreground">tx <Hex value={p.executed} kind="tx" short /></span>
				</div>
			</div>
		);
	}
	if (p) {
		return (
			<p className="flex gap-2 rounded-md bg-primary/10 px-3 py-2 text-xs text-primary">
				<Vault className="mt-0.5 size-3.5 shrink-0" />
				<span>
					Exported {new Date(p.at).toLocaleString()} ({p.transactions} transaction{p.transactions === 1 ? "" : "s"}, Safe nonce {p.nonce}), not executed yet. Once the Safe executes it,
					simulate again: quench finds the transaction and records the deployments.
				</span>
			</p>
		);
	}
	return (
		<p className="flex gap-2 rounded-md bg-muted px-3 py-2 text-xs text-muted-foreground">
			<Vault className="mt-0.5 size-3.5 shrink-0" />
			<span>The sender is a Safe. Export the plan as one batch, load it in the Safe app's Transaction Builder, and have the owners sign and execute it. Then simulate again to record it. <HelpLink topic="safe">How it works</HelpLink></span>
		</p>
	);
}

function Summary({ plan, run }: { plan: Plan; run: RunState | null }) {
	const { session, price } = useApp();
	const w = useWallet();
	const sym = session.chain.nativeCurrency.symbol;
	const usd = price && "usd" in price ? price.usd : undefined;
	const txs = txCount(plan);
	const replayed = replayedCount(plan);
	const mine = w.account && w.account === plan.sender;
	return (
		<div className="grid gap-1.5">
			<Row label="Sender">
				<Hex value={plan.sender} short className="max-w-full" />
				{plan.senderName && <span className="text-xs">{plan.senderName}</span>}
				{plan.safe ? (
					<span className="text-xs text-muted-foreground" title={`Safe ${plan.safe.version} · owners: ${plan.safe.owners.join(", ")}`}>
						Safe · {plan.safe.threshold} of {plan.safe.owners.length}
					</span>
				) : !mine && <span className="text-xs text-muted-foreground">{plan.senderSource === "env" ? `QUENCH_FROM_${plan.chain.id}` : SENDER_NOTE[plan.senderSource]}</span>}
			</Row>
			<Row label="Sends">
				{txs ? `${txs} transaction${txs === 1 ? "" : "s"}` : "nothing"}
				{replayed > 0 && <span className="text-muted-foreground"> ({replayed} {earlier(plan.units.flatMap((u) => u.steps.filter((s) => s.replayed)))})</span>}
			</Row>
			{!run && txs > 0 && (
				<>
					<Row label="Gas"><span className="text-gas">{BigInt(plan.gas).toLocaleString("en-US")}</span></Row>
					{plan.l1Fee && plan.l1Fee !== "0" && (
						<Row label="L1 data"><span className="text-mint" title="The rollup's fee for posting the transactions' data to Ethereum; included below">{fmtFee(plan.l1Fee, sym)}</span></Row>
					)}
					{plan.cost && <Row label={sym === "ETH" ? "Ether" : sym}><span className="font-semibold text-mint">{fmtUnits(BigInt(plan.cost), 18)}</span></Row>}
					{plan.cost && usd !== undefined && <Row label="USD"><span className="font-semibold text-usd">{fmtUsd(plan.cost, usd)}</span></Row>}
				</>
			)}
		</div>
	);
}

function PlanAction({ plan, simulating, running, onExecute, onExportSafe, onShowRun }: { plan: Plan; simulating: boolean; running: boolean; onExecute(): void; onExportSafe(): void; onShowRun(): void }) {
	const { session } = useApp();
	const w = useWallet();
	const realMainnet = session.chain.id === 1 && !session.anvil;
	const txs = txCount(plan) - replayedCount(plan);
	if (running) return <Button size="lg" className="w-full" onClick={onShowRun}><Loader2 className="animate-spin" /> A run is in progress</Button>;
	if (plan.error) {
		return <p className="rounded-md bg-destructive/10 px-3 py-2 text-sm text-destructive">The plan fails at <b>{plan.error.unit}</b> (#{plan.error.n}). Fix it, then simulate again.</p>;
	}
	if (plan.safe) {
		// the Safe's owners sign it in the Safe app; recording needs no wallet
		if (simulating) return <Button size="lg" className="w-full" disabled><Loader2 className="animate-spin" /> Simulating…</Button>;
		if (txs) {
			return (
				<Button size="lg" className="w-full" onClick={onExportSafe}>
					<Download /> {plan.safe.proposed && !plan.safe.proposed.executed ? "Export again" : "Export for Safe"} · {txs} transaction{txs === 1 ? "" : "s"}
				</Button>
			);
		}
		if (toRecord(plan)) return <Button size="lg" className="w-full" onClick={onExecute}><BookCheck /> Record</Button>;
		return <Button size="lg" className="w-full" disabled><CheckCircle2 /> Nothing to send</Button>;
	}
	if (!w.account) return w.wallets.length ? <WalletMenu big /> : <Button size="lg" className="w-full" disabled><Play /> Execute</Button>;
	if (w.chainId !== session.chain.id) {
		return <Button size="lg" className="w-full" onClick={() => switchChain(session.chain).catch((e) => alert(e.message))}>Switch wallet to {session.chain.name}</Button>;
	}
	if (plan.sender !== w.account || simulating) return <Button size="lg" className="w-full" disabled><Loader2 className="animate-spin" /> Simulating as your wallet…</Button>;
	if (!txs && !toRecord(plan)) return <Button size="lg" className="w-full" disabled><CheckCircle2 /> Nothing to send</Button>;
	if (!txs && !plan.resumed) return <Button size="lg" className="w-full" onClick={onExecute}><BookCheck /> Record</Button>;
	return (
		<Button size="lg" variant={realMainnet ? "destructive" : "default"} className="w-full" onClick={onExecute}>
			<Play /> {plan.resumed ? "Resume" : "Execute"}{txs ? ` · ${txs} transaction${txs === 1 ? "" : "s"}` : ""}{realMainnet ? " on mainnet" : ""}
		</Button>
	);
}

function RunAction({ run, walletReady, signing, onSign, onBack }: { run: RunState; walletReady: boolean; signing: boolean; onSign(): void; onBack(): void }) {
	const { session, explorer } = useApp();
	const w = useWallet();
	const cur = run.plan.current;
	const sent = run.plan.units.reduce((n, u) => n + u.steps.filter((s) => !s.replayed).length, 0);

	if (run.status === "running") {
		let main: React.ReactNode;
		const batch = run.batch;
		if (batch?.status === "awaiting") {
			const n = batch.calls.length;
			main = !walletReady ? (
				<p className="flex gap-2 rounded-md bg-warning/10 px-3 py-2 text-sm text-warning">
					<Wallet className="mt-0.5 size-4 shrink-0" />
					{w.account !== run.sender ? <span>Switch your wallet to <span className="font-mono">{shortAddr(run.sender)}</span>, the account this run was simulated with.</span> : <span>Switch your wallet to {session.chain.name}.</span>}
				</p>
			) : signing ? (
				<Button size="lg" className="w-full" disabled><Loader2 className="animate-spin" /> Confirm the batch in your wallet…</Button>
			) : (
				<Button size="lg" className="w-full" onClick={onSign}><Wallet /> Sign {n} transactions as one batch</Button>
			);
		} else if (batch?.status === "pending") {
			main = (
				<div className="grid justify-items-center gap-1 rounded-lg bg-primary/10 px-3 py-3 text-sm">
					<span className="flex items-center gap-2 font-medium text-primary"><Loader2 className="size-4 animate-spin" /> Waiting for the batch…</span>
					<span className="text-xs text-muted-foreground">{batch.calls.length} transactions, sent with wallet_sendCalls</span>
				</div>
			);
		} else if (run.request) {
			const what = describeStep(run.request.step);
			main = !walletReady ? (
				<p className="flex gap-2 rounded-md bg-warning/10 px-3 py-2 text-sm text-warning">
					<Wallet className="mt-0.5 size-4 shrink-0" />
					{w.account !== run.sender ? <span>Switch your wallet to <span className="font-mono">{shortAddr(run.sender)}</span>, the account this run was simulated with.</span> : <span>Switch your wallet to {session.chain.name}.</span>}
				</p>
			) : signing ? (
				<Button size="lg" className="w-full" disabled><Loader2 className="animate-spin" /> Confirm in your wallet…</Button>
			) : (
				<Button size="lg" className="w-full" onClick={onSign}><Wallet /> Sign {what}</Button>
			);
			main = <div className="grid gap-2"><div className="text-sm"><span className="text-muted-foreground">#{run.request.n} {run.request.unit}:</span> {what}</div>{main}</div>;
		} else if (cur?.phase === "confirming" && cur.hash) {
			const href = explorer("tx", cur.hash);
			main = (
				<div className="grid justify-items-center gap-1 rounded-lg bg-primary/10 px-3 py-3 text-sm">
					<span className="flex items-center gap-2 font-medium text-primary"><Loader2 className="size-4 animate-spin" /> Waiting for confirmation…</span>
					<span className="grid h-6 w-full grid-cols-[1fr_auto_1fr] items-center gap-1 text-xs leading-none text-muted-foreground">
						<span className="justify-self-end">tx</span>
						{href ? <a className="font-mono underline-offset-2 hover:underline" href={href} target="_blank" rel="noreferrer">{shortAddr(cur.hash)}</a> : <span className="font-mono">{shortAddr(cur.hash)}</span>}
						<CopyButton text={cur.hash} className="justify-self-start" />
					</span>
				</div>
			);
		} else {
			main = <Button size="lg" className="w-full" disabled><Loader2 className="animate-spin" /> Running {cur ? cur.key : ""}…</Button>;
		}
		return (
			<div className="grid gap-2">
				{main}
				<Button variant="ghost" size="sm" className="text-muted-foreground" onClick={() => void api("/api/run/stop", {}).catch(() => {})}>
					<CircleStop /> Stop after this step
				</Button>
			</div>
		);
	}

	const failed = run.plan.error;
	return (
		<div className="grid gap-2">
			{failed ? (
				<div className="grid gap-1 rounded-md bg-destructive/10 px-3 py-2 text-sm text-destructive">
					<span className="font-medium">{run.status === "stopped" ? "Stopped" : "Failed"} at {failed.unit} (#{failed.n})</span>
					<span className="whitespace-pre-wrap">{failed.message}</span>
					{sent > 0 && <span className="text-xs">{sent} transaction{sent === 1 ? " was" : "s were"} sent; resuming won't send {sent === 1 ? "it" : "them"} again.</span>}
				</div>
			) : (
				<p className="flex items-center gap-2 rounded-md bg-success/10 px-3 py-2 text-sm text-success">
					<CheckCircle2 className="size-4" /> Done · {sent ? `${sent} transaction${sent === 1 ? "" : "s"} sent${run.batch?.status === "done" ? " in one batch" : ""}` : "recorded"}
				</p>
			)}
			<Button size="lg" variant="outline" className="w-full" onClick={onBack}><ArrowLeft /> Back to the plan</Button>
		</div>
	);
}

function describeStep(s: Omit<PlanStep, "gas" | "hash" | "replayed">) {
	return s.kind === "deploy" ? `deploy ${s.label}` : `${s.label ?? s.contract}.${s.fn?.split("(")[0]}`;
}

type Tone = "muted" | "primary" | "success" | "warning" | "destructive";
const TONES: Record<Tone, string> = {
	muted: "text-muted-foreground",
	primary: "text-primary",
	success: "text-success",
	warning: "text-warning",
	destructive: "text-destructive",
};

/** What a unit will do (simulation) or did (live run). */
function unitStatus(u: PlanUnit, live: PlanUnit | undefined, run: RunState | null): { text: string; tone: Tone; icon?: React.ReactNode } {
	if (run && live) {
		const cur = run.plan.current;
		if (live.status === "not run") {
			if (cur?.n === u.n) {
				if (cur.phase === "signing") return { text: "sign in wallet", tone: "warning", icon: <Wallet /> };
				return { text: cur.phase === "confirming" ? "confirming" : "running", tone: "primary", icon: <Loader2 className="animate-spin" /> };
			}
			return run.status === "running" ? { text: "queued", tone: "muted", icon: <CircleDashed /> } : { text: "not run", tone: "muted" };
		}
		if (live.status === "failed") return { text: run.status === "stopped" ? "stopped" : "failed", tone: "destructive", icon: <XCircle /> };
		if (live.status === "deployed") return { text: !live.steps.every((s) => s.replayed) ? "deployed" : live.steps.every((s) => s.safe) ? "recorded (executed by the Safe)" : "deployed earlier", tone: "success", icon: <CheckCircle2 /> };
		if (live.status === "reused") return { text: live.kind === "upgrade" ? "already upgraded" : "reused", tone: "muted", icon: <CheckCircle2 /> };
		if (live.kind === "upgrade" && live.steps.length && live.steps.every((s) => s.replayed)) return { text: earlier(live.steps), tone: "success", icon: <CheckCircle2 /> };
		if (live.kind === "upgrade") return { text: "upgraded", tone: "success", icon: <CheckCircle2 /> };
		if (live.status === "adopted") return { text: "recorded (already on chain)", tone: "success", icon: <CheckCircle2 /> };
		if (live.status === "skipped") return { text: "skipped", tone: "muted" };
		return { text: "done", tone: "success", icon: <CheckCircle2 /> };
	}
	switch (u.status) {
		case "failed":
			return { text: "fails", tone: "destructive", icon: <XCircle /> };
		case "not run":
			return { text: "not reached", tone: "muted" };
		case "skipped":
			return { text: "skipped", tone: "muted" };
		case "adopted":
			return { text: "already on chain · will be recorded", tone: "primary" };
		case "reused":
			return { text: u.kind === "upgrade" ? "already points there" : "reuse", tone: "muted" };
		case "deployed":
			if (!u.steps.every((s) => s.replayed)) return { text: `deploy · ${u.method?.toUpperCase()}`, tone: "primary" };
			return u.steps.every((s) => s.safe) ? { text: "executed by the Safe · will be recorded", tone: "primary" } : { text: "sent earlier", tone: "muted" };
	}
	if (u.kind === "call") {
		const n = u.steps.filter((s) => !s.replayed).length;
		return n ? { text: `${n} transaction${n === 1 ? "" : "s"}`, tone: "primary" } : { text: u.steps.length ? earlier(u.steps) : "no transactions", tone: "muted" };
	}
	if (u.kind === "prompt") return { text: u.source === "set" ? "input" : "default", tone: "muted" };
	if (u.kind === "upgrade" && u.steps.length && u.steps.every((s) => s.replayed)) return { text: earlier(u.steps), tone: "muted" };
	if (u.kind === "upgrade") return { text: "upgrade", tone: "primary" };
	return { text: u.kind, tone: "muted" };
}

/** A unit's node in the graph: what it is and its status, as in its row. */
function nodeInfo(u: PlanUnit, live: PlanUnit | undefined, run: RunState | null, plan: Plan): NodeInfo {
	const shown = run && live && live.status !== "not run" ? live : u;
	const st = unitStatus(u, live, run);
	const calls = shown.steps.map((s) => s.fn?.split("(")[0]).filter(Boolean);
	const value = fmtValue(shown.value);
	const what =
		shown.kind === "deploy" || shown.kind === "use" ? (shown.label ? <>{shown.label} <Ver n={shown.version ?? "?"} /></> : null)
		: shown.kind === "upgrade" ? (shown.label ? <>{shown.label} <Ver n={shown.version ?? "?"} /> → {shown.contract}</> : null)
		: shown.kind === "at" ? shown.contract
		: shown.kind === "call" ? (calls.length ? calls.join(", ") : <span className="text-muted-foreground">no transactions</span>)
		: value ? <span className="font-mono text-value">{value}</span> : null;
	const failed = (run ? run.plan.error : plan.error)?.n === u.n;
	const reads = u.deps.length ? `reads ${u.deps.join(", ")}` : "reads nothing";
	return {
		what,
		title: `${u.n}. ${u.key} (${u.kind}) · ${st.text}\n${reads}${value ? `\n= ${value}` : ""}`,
		status: { text: st.text, className: TONES[st.tone], icon: st.icon },
		failed,
		current: run?.plan.current?.n === u.n,
	};
}

function UnitRow({ u, live, run, plan, highlight, onHover, onVersion, known, onPick }: {
	u: PlanUnit;
	live?: PlanUnit;
	run: RunState | null;
	plan: Plan;
	highlight?: "hovered" | "picked";
	onHover?(key: string | undefined): void;
	/** set (or with undefined, reset) a deploy's version from the page; absent during a run */
	onVersion?(key: string, version: number | undefined): void;
	/** deployments by address, to name addresses in arguments */
	known?: Known;
	/** go to a unit (scroll to its row and flash it) */
	onPick?(key: string): void;
}) {
	const { session, price } = useApp();
	const shown = run && live && live.status !== "not run" ? live : u;
	const st = unitStatus(u, live, run);
	const failed = (run ? run.plan.error : plan.error)?.n === u.n ? (run ? run.plan.error : plan.error) : undefined;
	const price1 = plan.gasPrice ? BigInt(plan.gasPrice) : undefined;
	const sym = session.chain.nativeCurrency.symbol;
	/** gas × price, plus the L1 data fee on rollups */
	const weiOf = (s: PlanStep) => (s.gas && s.gas !== "0" && price1 ? BigInt(s.gas) * price1 + BigInt(s.l1Fee ?? 0) : undefined);
	const usd = price && "usd" in price ? price.usd : undefined;
	// a deploy's transaction (behind a proxy: the proxy's, after the implementation's)
	const single = shown.kind === "deploy" && (shown.steps.length === 1 || shown.implementation) ? shown.steps.at(-1) : undefined;
	const implStep = shown.kind === "upgrade" ? shown.steps.find((s) => s.kind === "deploy") : shown.implementation && shown.steps.length > 1 ? shown.steps[0] : undefined;
	/** an upgrade's transaction: the proxy's upgradeToAndCall */
	const upStep = shown.kind === "upgrade" ? shown.steps.find((s) => s.kind === "call") : undefined;

	let what: React.ReactNode = null;
	if (shown.kind === "deploy" || shown.kind === "use") {
		what = shown.label ? (
			<span>
				<span className="font-medium">{shown.label}</span> <Ver n={shown.version ?? "?"} />
				{shown.contract && shown.contract !== shown.label && <span className="text-muted-foreground"> · {shown.contract}</span>}
				{u.versionSet && (
					<span className="text-xs text-muted-foreground">
						{" · "}version set here
						{onVersion && <> · <button type="button" className="underline underline-offset-2 hover:text-foreground" onClick={() => onVersion(u.key, undefined)}>use the plan's</button></>}
					</span>
				)}
			</span>
		) : null;
	} else if (shown.kind === "upgrade") {
		what = shown.label ? (
			<span>
				<span className="font-medium">{shown.label}</span> <Ver n={shown.version ?? "?"} />
				<span className="text-muted-foreground"> → </span>
				{shown.contract}
			</span>
		) : null;
	} else if (shown.kind === "at") {
		what = <span className="font-medium">{shown.contract}</span>;
	} else if (shown.kind === "prompt" || shown.kind === "compute") {
		const v = fmtValue(shown.value);
		what = v ? <span className="block truncate font-mono text-xs text-value" title={v}>{v}</span> : null;
	}
	// the status that isn't said elsewhere: a planned deploy's method shows by its address, a call's
	// count by its kind, and "compute" / "use" / "at" would only repeat the kind; a live run always shows
	const settled = !["failed", "not run", "skipped"].includes(u.status);
	const countsTxs = u.kind === "call" && settled;
	const plannedDeploy = u.kind === "deploy" && u.status === "deployed" && !u.steps.every((s) => s.replayed);
	const showStatus = !!run || !(plannedDeploy || countsTxs || (settled && (u.kind === "compute" || u.kind === "use" || u.kind === "at")));
	const implStatus = (i: NonNullable<PlanUnit["implementation"]>) => (i.status === "reused" ? "reused" : i.status === "adopted" ? "already on chain" : implStep?.replayed ? earlier([implStep]) : "deployed first");
	// gas, ether, USD: separate items, spaced by the line's gap like the rest of it (no bullets)
	const spend = (s: PlanStep) => {
		const wei = run ? undefined : weiOf(s);
		const l1 = s.l1Fee && s.l1Fee !== "0" ? `includes ${fmtFee(s.l1Fee, sym)} for L1 data` : undefined;
		return (
			<>
				<span className="text-gas">{fmtGas(s.gas)} gas</span>
				{wei !== undefined && <span className="text-mint" title={l1}>{fmtNative(wei, sym)}</span>}
				{wei !== undefined && usd !== undefined && <span className="text-usd">{fmtUsd(wei, usd)}</span>}
			</>
		);
	};

	return (
		<div
			id={`unit-${u.key}`}
			className={cn(
				"grid min-w-0 scroll-mt-24 grid-cols-1 gap-1.5 border-t px-5 py-3 transition-colors first:border-t-0 last:rounded-b-xl",
				failed && "bg-destructive/5",
				run?.plan.current?.n === u.n && "bg-primary/5",
				highlight === "hovered" && "bg-muted/60",
				highlight === "picked" && "bg-primary/10",
			)}
			onMouseEnter={onHover && (() => onHover(u.key))}
			onMouseLeave={onHover && (() => onHover(undefined))}
		>
			<div className="grid grid-cols-[1rem_minmax(0,1fr)_auto] items-baseline gap-x-2">
				<span className="text-right font-mono text-xs text-muted-foreground">{u.n}</span>
				<div className="flex min-w-0 flex-wrap items-baseline gap-x-2 gap-y-1">
					<span className="font-mono text-sm font-semibold text-unit">{u.key}</span>
					<Badge variant="outline" className="h-5 px-1.5 text-[11px] font-normal text-muted-foreground">{u.kind}</Badge>
					{/* a call's transaction count reads with its kind */}
					{u.kind === "call" && !run && countsTxs && <span className={cn("text-xs", TONES[st.tone])}>{st.text}</span>}
					<span className="min-w-0 text-sm">{what}</span>
					{showStatus && <span className={cn("flex items-center gap-1 text-xs whitespace-nowrap [&_svg]:size-3.5", TONES[st.tone])}>{st.icon}{st.text}</span>}
				</div>
				{/* what the whole unit's function read: earlier units, and the wallet or chain */}
				<span className="text-right text-xs text-muted-foreground" title="This unit's function reads these: earlier units' values, and the wallet or chain">
					{u.deps.length > 0 && (
						<>
							depends on{" "}
							{u.deps.map((d, i) => (
								<Fragment key={d}>
									{i > 0 && ", "}
									<span className={cn("font-mono", plan.units.some((x) => x.key === d) ? "text-unit" : "text-foreground/80")}>{d}</span>
								</Fragment>
							))}
						</>
					)}
				</span>
			</div>
			<div className="grid min-w-0 grid-cols-1 gap-1 pl-6 text-xs">
				{shown.address && (shown.kind === "deploy" || shown.kind === "use" || shown.kind === "at" || shown.kind === "upgrade") && (
					<div className="flex flex-wrap items-center gap-x-3 text-muted-foreground">
						{/* the deployment's address: the same colour as the picker's predicted address */}
						<Hex value={shown.address} short className="text-warning sm:hidden" />
						<Hex value={shown.address} nowrap className="hidden text-warning sm:inline-flex" />
						{shown.method && (shown.kind === "deploy" || shown.kind === "use") && <span>{shown.method.toUpperCase()}</span>}
						{single?.batched && <span>in the batch</span>}
						{single && !single.replayed && !single.batched && spend(single)}
						{single?.hash && run && !single.replayed && <span className="inline-flex items-center gap-1">tx <Hex value={single.hash} kind="tx" short /></span>}
					</div>
				)}
				{shown.kind === "upgrade" && shown.implementation && (
					<div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-muted-foreground">
						<span className="inline-flex items-center gap-1.5">
							implementation <span className="text-foreground">{shown.implementation.label}</span> <Ver n={shown.implementation.version} />
							<Hex value={shown.implementation.address} short />
						</span>
						<span>{implStatus(shown.implementation)}</span>
						{implStep && !implStep.replayed && !implStep.batched && spend(implStep)}
					</div>
				)}
				{upStep && (
					<div className="grid min-w-0 gap-0.5">
						<div className="flex flex-wrap items-center gap-x-3 text-muted-foreground">
							<span className="min-w-0 truncate font-mono text-foreground">↳ {upStep.label}.{upStep.fn?.split("(")[0]}</span>
							{shown.upgrade && (
								<span className="inline-flex items-center gap-1.5">
									from <Hex value={shown.upgrade.from} short />
									{known?.get(shown.upgrade.from.toLowerCase()) && <KnownChip address={shown.upgrade.from} record={known.get(shown.upgrade.from.toLowerCase())!} onPick={onPick} />}
								</span>
							)}
							{upStep.replayed ? <span>{earlier([upStep])}</span> : upStep.batched ? <span>in the batch</span> : spend(upStep)}
							{upStep.hash && run && !upStep.replayed && <span className="inline-flex items-center gap-1">tx <Hex value={upStep.hash} kind="tx" short /></span>}
						</div>
						{shown.upgrade?.call && (
							<div className="pl-4 text-muted-foreground">
								then calls <span className="font-mono text-foreground">{shown.upgrade.call.split("(")[0]}</span>
								{shown.args && shown.args.length > 0 && <ArgsTable params={shown.params} args={shown.args} known={known} onPick={onPick} />}
							</div>
						)}
						{upStep.events && upStep.events.length > 0 && <div className="pl-4"><Events step={upStep} known={known} onPick={onPick} /></div>}
					</div>
				)}
				{shown.kind === "deploy" && shown.implementation && (
					<div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-muted-foreground">
						<span>
							{shown.proxy?.kind === "ownable" && shown.proxy.owner ? <span className="inline-flex items-center gap-1.5">behind an ownable proxy, owner <Hex value={shown.proxy.owner} short /></span> : "behind an ERC-1967 proxy"}
							{shown.proxy?.initializer && <>, calling <span className="font-mono text-foreground">{shown.proxy.initializer.split("(")[0]}</span></>}
						</span>
						<span className="inline-flex items-center gap-1.5">
							implementation <span className="text-foreground">{shown.implementation.label}</span> <Ver n={shown.implementation.version} />
							<Hex value={shown.implementation.address} short />
						</span>
						<span>{implStatus(shown.implementation)}</span>
						{implStep && !implStep.replayed && !implStep.batched && spend(implStep)}
					</div>
				)}
				{shown.kind === "deploy" && shown.args && shown.args.length > 0 && <ArgsTable params={shown.params} args={shown.args} known={known} onPick={onPick} />}
				{shown.kind === "deploy" && shown.libraries && (
					<div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-muted-foreground">
						links
						{Object.entries(shown.libraries).map(([name, a]) => (
							<span key={name} className="inline-flex items-center gap-1.5">
								<ContractIcon library className="size-3.5" />
								<span className="text-foreground">{name}</span>
								<Hex value={a} short />
							</span>
						))}
					</div>
				)}
				{shown.kind === "deploy" && single && <Events step={single} known={known} onPick={onPick} />}
				{onVersion && !run && u.status === "reused" && u.nextVersion && (
					<div className="text-muted-foreground">
						Recorded with the same code and arguments, so it's reused.{" "}
						<button type="button" className="text-primary underline-offset-2 hover:underline" onClick={() => onVersion(u.key, u.nextVersion)}>Deploy v{u.nextVersion} instead</button>
					</div>
				)}
				{shown.kind === "call" && shown.steps.map((s, i) => (
					<div key={i} className="grid min-w-0 gap-0.5">
						<div className="flex flex-wrap items-center gap-x-3 text-muted-foreground">
							<span className="min-w-0 truncate font-mono text-foreground">↳ {s.label ?? s.contract}.{s.fn?.split("(")[0]}</span>
							{s.replayed ? <span>{earlier([s])}</span> : s.batched ? <span>in the batch</span> : spend(s)}
							{s.value && s.value !== "0" && <span>value <span className="text-mint">{fmtNative(s.value, session.chain.nativeCurrency.symbol)}</span></span>}
							{s.hash && run && !s.replayed && <span className="inline-flex items-center gap-1">tx <Hex value={s.hash} kind="tx" short /></span>}
						</div>
						{s.args && s.args.length > 0 && <div className="pl-4"><ArgsTable params={s.params} args={s.args} known={known} onPick={onPick} /></div>}
						{s.events && s.events.length > 0 && <div className="pl-4"><Events step={s} known={known} onPick={onPick} /></div>}
					</div>
				))}
				{shown.logs.map((l, i) => <div key={i} className="font-mono"><span className="text-version">›</span> {l}</div>)}
				{!run && u.warnings?.map((w, i) => (
					<div key={i} className="mt-1 flex gap-2 rounded-md bg-warning/10 px-3 py-2 text-sm text-warning"><AlertTriangle className="mt-0.5 size-4 shrink-0" /> {w}</div>
				))}
				{failed && (
					<div className="mt-1 rounded-md bg-destructive/10 px-3 py-2 text-sm whitespace-pre-wrap text-destructive">
						{failed.message}
						{failed.at && <div className="mt-1 font-mono text-xs opacity-80">at {failed.at}</div>}
						{onVersion && !run && u.conflict && u.nextVersion && (
							<div className="mt-2 flex flex-wrap items-center gap-x-3 gap-y-1 whitespace-normal">
								<Button size="xs" variant="outline" className="text-foreground" onClick={() => onVersion(u.key, u.nextVersion)}>Deploy as v{u.nextVersion}</Button>
								<span className="text-xs text-muted-foreground">for this review, or set the version in the plan file to keep it</span>
							</div>
						)}
					</div>
				)}
			</div>
		</div>
	);
}
