import {
	AlertTriangle, Braces, CheckCircle2, ChevronRight, Download, FileCode2, FileJson, Fuel, Hash, Loader2, MapPin, Rocket, Settings2,
} from "lucide-react";
import { useEffect, useMemo, useRef, useState } from "react";
import type { Address, Hex as HexT } from "viem";
import type { ContractInfo, Deployment, PrepareInput, PrepareResult, Verifier } from "../api.ts";
import { api, ApiError, apiBlob } from "../api.ts";
import { useApp } from "../context.ts";
import { compilerLabel, fmtGwei, fmtNative, fmtUsd, isSolarVersion, shortAddr, SOLAR_VERIFY_HINT } from "../lib/format.ts";
import { saveFile } from "../lib/format.ts";
import { storage } from "../lib/storage.ts";
import { cn } from "../lib/utils.ts";
import { isUserRejection, sendTransaction, switchChain, useWallet } from "../wallet.ts";
import type { FormCtx, Param } from "./AbiForm.tsx";
import { AbiForm, cleanValues, collectErrors, defaultValues } from "./AbiForm.tsx";
import { CopyButton, Hex, Hint, Row } from "./common.tsx";
import { WalletMenu } from "./Header.tsx";
import { Badge } from "./ui/badge.tsx";
import { Button } from "./ui/button.tsx";
import { Card, CardContent, CardHeader, CardTitle } from "./ui/card.tsx";
import { Checkbox } from "./ui/checkbox.tsx";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuLabel, DropdownMenuSeparator, DropdownMenuTrigger } from "./ui/dropdown-menu.tsx";
import { Input } from "./ui/input.tsx";
import { Label } from "./ui/label.tsx";
import { VERIFIER_NAMES, VerifyStatus } from "./Verify.tsx";

// Used to preview before a wallet is connected (CREATE2 only: the sender doesn't affect the address).
const PREVIEW_SENDER: Address = "0x0000000000000000000000000000000000000001";

type Draft = { args: unknown[]; label: string; version: string; value: string; salt: string; method: "create2" | "create" };

type Phase =
	| { kind: "idle" }
	| { kind: "signing" }
	| { kind: "pending"; hash: HexT }
	| { kind: "done"; record: Deployment }
	| { kind: "error"; message: string };

function loadDraft(key: string, params: readonly Param[]): Draft {
	const d = storage.get<Partial<Draft>>(key);
	const fresh: Draft = { args: defaultValues(params), label: "", version: "", value: "", salt: "", method: "create2" };
	if (!d) return fresh;
	const args = Array.isArray(d.args) && d.args.length === params.length ? d.args : fresh.args;
	return { ...fresh, ...d, args };
}

export function DeployView({ contract }: { contract: ContractInfo }) {
	const app = useApp();
	const { session, price } = app;
	const w = useWallet();
	const params = (contract.ctor?.inputs ?? []) as readonly Param[];
	const payable = contract.ctor?.stateMutability === "payable";
	const draftKey = `draft:${session.chain.id}:${contract.id}`;

	const [draft, setDraftState] = useState<Draft>(() => loadDraft(draftKey, params));
	const [preview, setPreview] = useState<PrepareResult>();
	const [previewSender, setPreviewSender] = useState<Address>();
	const [previewing, setPreviewing] = useState(false);
	const [phase, setPhase] = useState<Phase>({ kind: "idle" });
	const [showAll, setShowAll] = useState(false);
	const [verifyAfter, setVerifyAfter] = useState<Verifier[]>(() => storage.get<Verifier[]>("verifyAfter") ?? []);
	const seq = useRef(0);

	useEffect(() => {
		setDraftState(loadDraft(draftKey, params));
		setPreview(undefined);
		setPhase({ kind: "idle" });
		setShowAll(false);
	}, [draftKey]);

	const setDraft = (patch: Partial<Draft>) => {
		setDraftState((d) => {
			const next = { ...d, ...patch };
			storage.set(draftKey, next);
			return next;
		});
		if (phase.kind === "error" || phase.kind === "done") setPhase({ kind: "idle" });
	};

	const localErrors = useMemo(() => collectErrors(params, draft.args), [params, draft.args]);
	const method = session.create2 ? draft.method : "create";
	const canCreate = !w.smartAccount;

	const input = (from: Address): PrepareInput => ({
		contract: contract.id,
		args: cleanValues(params, draft.args),
		value: draft.value.trim() || undefined,
		label: draft.label.trim() || undefined,
		version: draft.version.trim() ? Number(draft.version) : undefined,
		method,
		salt: method === "create2" ? draft.salt.trim() || undefined : undefined,
		from,
	});

	// live preview
	useEffect(() => {
		if (phase.kind === "signing" || phase.kind === "pending") return;
		const id = ++seq.current;
		if (localErrors.length) {
			setPreview(undefined);
			setPreviewing(false);
			return;
		}
		const from = w.account ?? (method === "create2" ? PREVIEW_SENDER : undefined);
		if (!from) {
			setPreview(undefined);
			return;
		}
		setPreviewing(true);
		const t = setTimeout(async () => {
			try {
				const r = await api<PrepareResult>("/api/prepare", input(from));
				if (id !== seq.current) return;
				setPreview(r);
				setPreviewSender(from);
			} catch (err) {
				if (id !== seq.current) return;
				setPreview({ ok: false, warnings: [], errors: [{ message: (err as Error).message }] });
			}
			setPreviewing(false);
		}, 300);
		return () => clearTimeout(t);
	}, [JSON.stringify(draft), w.account, contract.id, app.refreshKey, localErrors.length]);

	const serverErrors = useMemo(() => new Map((preview?.errors ?? []).filter((e) => e.path).map((e) => [e.path!, e.message])), [preview]);

	const formCtx: FormCtx = { candidates: app.candidates, me: w.account, serverErrors, showAll, refreshKey: app.refreshKey };

	async function deploy() {
		if (!w.account) return;
		const from = w.account;
		setPhase({ kind: "signing" });
		try {
			// fresh prepare right before signing, so fees, nonce and version are current
			const p = await api<PrepareResult>("/api/prepare", input(from));
			setPreview(p);
			setPreviewSender(from);
			if (!p.ok || !p.tx || !p.prepareId) {
				setPhase({ kind: "idle" });
				return;
			}
			const hash = await sendTransaction({ to: p.tx.to, data: p.tx.data, value: BigInt(p.tx.value) });
			setPhase({ kind: "pending", hash });
			const { record } = await api<{ record: Deployment }>("/api/submitted", { prepareId: p.prepareId, txHash: hash });
			setPhase({ kind: "done", record });
			setDraft({ version: "" });
			await app.refreshDeployments();
			if (!isSolarVersion(contract.compiler)) {
				for (const v of verifyAfter) if (!session.verifiers[v] && !session.anvil) app.verify(record, v);
			}
		} catch (err) {
			setPhase(isUserRejection(err) ? { kind: "idle" } : { kind: "error", message: err instanceof ApiError ? err.message : (err as Error).message.split("\n")[0]! });
		}
	}

	const label = draft.label.trim() || preview?.label || contract.name;
	const version = draft.version.trim() || (preview?.version ? String(preview.version) : "N");

	return (
		<div className="grid gap-4 xl:grid-cols-[minmax(0,1fr)_380px] xl:items-start">
			<div className="grid min-w-0 gap-4">
				<div className="grid gap-1">
					<h1 className="flex items-center gap-2 text-xl font-semibold"><FileCode2 className="size-5 text-muted-foreground" /> {contract.name}</h1>
					<div className="font-mono text-xs text-muted-foreground">
						{contract.path} · <span title={`compiled with ${contract.compiler}`}>{compilerLabel(contract.compiler)}</span>
						{" · "}{contract.optimizer.enabled ? `optimizer ${contract.optimizer.runs.toLocaleString("en-US")} runs` : "optimizer off"}
						{contract.viaIR && " · via-IR"}
						{contract.evmVersion && ` · ${contract.evmVersion}`}
					</div>
					{contract.blocked && <div className="mt-1 rounded-md bg-destructive/10 px-3 py-2 text-sm text-destructive">{contract.blocked}</div>}
				</div>

				<Card>
					<CardHeader><CardTitle>Constructor</CardTitle></CardHeader>
					<CardContent className="grid gap-5">
						{params.length ? (
							<AbiForm params={params} values={draft.args} onChange={(args) => setDraft({ args })} ctx={formCtx} />
						) : (
							<p className="text-sm text-muted-foreground">No constructor arguments.</p>
						)}
						{payable && (
							<div className="grid gap-1.5">
								<Label>Value ({session.chain.nativeCurrency.symbol})</Label>
								<Input className="font-mono text-xs" placeholder="0, 1.5 ether, 1e18 (wei)" value={draft.value} onChange={(e) => setDraft({ value: e.target.value })} />
							</div>
						)}
					</CardContent>
				</Card>

				<Card>
					<CardHeader><CardTitle>Record as</CardTitle></CardHeader>
					<CardContent className="grid gap-4">
						<div className="grid grid-cols-[1fr_6rem] gap-3">
							<div className="grid gap-1.5">
								<Label>Label</Label>
								<Input placeholder={contract.name} value={draft.label} onChange={(e) => setDraft({ label: e.target.value })} />
							</div>
							<div className="grid gap-1.5">
								<Label>Version</Label>
								<Input inputMode="numeric" placeholder={preview?.version ? String(preview.version) : ""} value={draft.version} onChange={(e) => setDraft({ version: e.target.value })} />
							</div>
						</div>
						<p className="text-xs text-muted-foreground">
							{session.anvil
								? "On anvil, records are kept in a temp folder until quench exits (not saved to deployments/)."
								: <>Saved to <span className="font-mono">deployments/{session.chain.id}/{label}/v{version}.json</span></>}
						</p>
						{!session.anvil && isSolarVersion(contract.compiler) && (
							<p className="flex gap-2 rounded-md bg-warning/10 px-3 py-2 text-xs text-warning">
								<AlertTriangle className="mt-0.5 size-3.5 shrink-0" />
								<span>{SOLAR_VERIFY_HINT}</span>
							</p>
						)}
						{!session.anvil && !isSolarVersion(contract.compiler) && (
							<div className="flex flex-wrap items-center gap-4 text-sm">
								<span className="text-muted-foreground">Verify after deploy:</span>
								{(Object.keys(session.verifiers) as Verifier[]).map((v) => (
									<label key={v} className={cn("flex items-center gap-2", session.verifiers[v] && "opacity-50")} title={session.verifiers[v] ?? ""}>
										<Checkbox
											disabled={!!session.verifiers[v]}
											checked={verifyAfter.includes(v) && !session.verifiers[v]}
											onCheckedChange={(c) => {
												const next = c ? [...new Set([...verifyAfter, v])] : verifyAfter.filter((x) => x !== v);
												setVerifyAfter(next);
												storage.set("verifyAfter", next);
											}}
										/>
										{VERIFIER_NAMES[v]}
									</label>
								))}
								{session.verifiers.etherscan && (
									<Button variant="link" size="xs" className="h-auto p-0" onClick={app.openSettings}>add an Etherscan key</Button>
								)}
							</div>
						)}
						<details className="group" open={draft.method === "create" || !!draft.salt}>
							<summary className="flex cursor-pointer list-none items-center gap-1 text-sm text-muted-foreground">
								<ChevronRight className="size-4 transition-transform group-open:rotate-90" /><Settings2 className="size-4" /> Advanced
							</summary>
							<div className="mt-3 grid gap-3 pl-5">
								<div className="grid gap-2 text-sm">
									<label className={cn("flex items-center gap-2", !session.create2 && "opacity-50")}>
										<input type="radio" name="method" disabled={!session.create2} checked={method === "create2"} onChange={() => setDraft({ method: "create2" })} />
										CREATE2 <span className="text-muted-foreground">via the deterministic deployer; address known before signing</span>
									</label>
									<label className={cn("flex items-center gap-2", !canCreate && "opacity-50")}>
										<input type="radio" name="method" disabled={!canCreate} checked={method === "create"} onChange={() => setDraft({ method: "create" })} />
										CREATE <span className="text-muted-foreground">EOA only; address depends on your nonce</span>
									</label>
								</div>
								{method === "create2" && (
									<div className="grid gap-1.5">
										<Label>Salt</Label>
										<Input className="font-mono text-xs" placeholder="default: keccak256(abi.encode(label, version))" value={draft.salt} onChange={(e) => setDraft({ salt: e.target.value })} />
									</div>
								)}
							</div>
						</details>
					</CardContent>
				</Card>
			</div>

			<Card className="xl:sticky xl:top-20">
				<CardHeader><CardTitle>Preview</CardTitle></CardHeader>
				<CardContent className="grid gap-3">
					<PreviewBody
						contract={contract}
						preview={preview}
						previewing={previewing}
						localErrors={localErrors}
						noWallet={!w.account}
						simulatedWithoutWallet={previewSender === PREVIEW_SENDER}
						phase={phase}
						price={price}
					/>
					<Action
						phase={phase}
						ready={!!preview?.ok && !previewing && previewSender === w.account && !!w.account}
						label={preview?.label ? `${preview.label} v${preview.version}` : undefined}
						onDeploy={deploy}
						onAgain={() => {
							setPhase({ kind: "idle" });
							setDraft({ version: "" });
						}}
						onShowErrors={() => setShowAll(true)}
						hasLocalErrors={localErrors.length > 0}
					/>
				</CardContent>
			</Card>
		</div>
	);
}

function PreviewBody({ contract, preview: p, previewing, localErrors, noWallet, simulatedWithoutWallet, phase, price }: {
	contract: ContractInfo;
	preview?: PrepareResult;
	previewing: boolean;
	localErrors: { path: string; message: string }[];
	noWallet: boolean;
	simulatedWithoutWallet: boolean;
	phase: Phase;
	price: ReturnType<typeof useApp>["price"];
}) {
	const { session } = useApp();
	const sym = session.chain.nativeCurrency.symbol;
	const usd = price && "usd" in price ? price.usd : undefined;
	const usdNote = session.chain.testnet || (session.anvil && !session.anvil.fork) ? "at mainnet ETH price" : undefined;

	if (phase.kind === "done") {
		const r = phase.record;
		return (
			<div className="grid gap-2.5">
				<div className="flex items-center gap-2 rounded-md bg-success/10 px-3 py-2 text-sm text-success">
					<CheckCircle2 className="size-4" /> <b>{r.label} v{r.version}</b> deployed
				</div>
				<Block icon={<MapPin />} label="Address"><Hex value={r.address} nowrap /></Block>
				<Row label="Transaction"><Hex value={r.transactionHash} kind="tx" short /></Row>
				<Row label="Record">{r.ephemeral ? <span className="text-muted-foreground" title={r.file}>temp (anvil)</span> : <span className="font-mono text-xs">{r.file}</span>}</Row>
				{!session.anvil && <Row label="Verify"><VerifyStatus d={r} /></Row>}
			</div>
		);
	}

	const missing = localErrors.filter((e) => e.message === "required").map((e) => e.path);
	const invalid = localErrors.filter((e) => e.message !== "required");
	if (localErrors.length) {
		return (
			<div className="grid gap-2 text-sm">
				{missing.length > 0 && <p className="text-muted-foreground">Needs {missing.join(", ")}</p>}
				{invalid.slice(0, 4).map((e) => <p key={e.path} className="rounded-md bg-destructive/10 px-3 py-2 text-destructive">{e.path}: {e.message}</p>)}
			</div>
		);
	}
	if (!p) {
		return <p className="text-sm text-muted-foreground">{noWallet ? "Connect a wallet to preview a CREATE deployment." : previewing ? "Simulating…" : "—"}</p>;
	}

	const unplaced = p.errors.filter((e) => !e.path);
	const placed = p.errors.filter((e) => e.path);
	const f = p.fees;
	return (
		<div className="grid gap-2.5">
			{unplaced.map((e, i) => (
				<div key={i} className="flex gap-2 rounded-md bg-destructive/10 px-3 py-2 text-sm text-destructive"><AlertTriangle className="mt-0.5 size-4 shrink-0" /> {e.message}</div>
			))}
			{placed.length > 0 && <p className="text-sm text-destructive">Fix the highlighted field{placed.length === 1 ? "" : "s"}.</p>}
			{p.predictedAddress && (
				<Block
					icon={<MapPin />}
					label={p.method === "create2" ? "Predicted address" : "Address"}
					note={p.method === "create2" ? (
						<Hint tip="CREATE2: the address is fixed by the deployer, the salt and the init code (bytecode + constructor args), so it's known before you sign, and it's the same on every chain.">
							CREATE2 · known before signing
						</Hint>
					) : (
						<Hint tip="CREATE: the address depends on your account's nonce. Sending any other transaction first changes it.">CREATE · depends on your nonce</Hint>
					)}
				>
					<Hex value={p.predictedAddress} nowrap />
				</Block>
			)}
			{p.salt && (
				<Row label={<span className="flex items-center gap-1"><Hash className="size-3.5" /> Salt</span>}>
					<span className="inline-flex items-center"><span className="font-mono text-xs" title={p.salt}>{shortAddr(p.salt)}</span><CopyButton text={p.salt} /></span>
				</Row>
			)}
			{p.label && <Row label="Record">{p.label} <span className="text-muted-foreground">v{p.version}</span></Row>}
			{p.gas && <Row label={<span className="flex items-center gap-1"><Fuel className="size-3.5" /> Gas</span>}>{BigInt(p.gas).toLocaleString("en-US")}</Row>}
			{f && (
				<Row label="Fee">
					{f.baseFeePerGas ? fmtGwei(BigInt(f.baseFeePerGas) + BigInt(f.maxPriorityFeePerGas ?? 0)) : fmtGwei(f.maxFeePerGas)} gwei{" "}
					<span className="text-muted-foreground">(max {fmtGwei(f.maxFeePerGas)})</span>
				</Row>
			)}
			{p.cost && (
				<Row label="Cost">
					<span className="font-semibold text-mint">~{fmtNative(p.cost.likely, sym)}</span>
					{usd !== undefined && <span className="font-semibold text-mint"> · {fmtUsd(p.cost.likely, usd)}</span>}
					<span className="block text-xs text-muted-foreground">
						max {fmtNative(p.cost.max, sym)}{usd !== undefined && ` · ${fmtUsd(p.cost.max, usd)}`}
						{usd !== undefined && usdNote && ` · ${usdNote}`}
					</span>
				</Row>
			)}
			{p.tx && BigInt(p.tx.value) > 0n && (
				<Row label="Value">{fmtNative(p.tx.value, sym)}{usd !== undefined && <span className="text-muted-foreground"> · {fmtUsd(p.tx.value, usd)}</span>}</Row>
			)}
			{p.tx && (
				<Row label="Calldata">
					<span className="inline-flex items-center gap-2">
						{(p.tx.data.length - 2) / 2} bytes <Downloads contract={contract} preview={p} />
					</span>
				</Row>
			)}
			{p.argsEncoded !== undefined && <ConstructorData hex={p.argsEncoded} />}
			{p.warnings.map((x, i) => (
				<div key={i} className="flex gap-2 rounded-md bg-warning/10 px-3 py-2 text-sm text-warning"><AlertTriangle className="mt-0.5 size-4 shrink-0" /> {x}</div>
			))}
			{simulatedWithoutWallet && p.ok && <p className="text-xs text-muted-foreground">Simulated without a wallet; connect one to deploy.</p>}
			{previewing && <p className="flex items-center gap-1.5 text-xs text-muted-foreground"><Loader2 className="size-3 animate-spin" /> Updating…</p>}
		</div>
	);
}

function Downloads({ contract, preview: p }: { contract: ContractInfo; preview: PrepareResult }) {
	const [busy, setBusy] = useState<string>();
	const name = p.label ? `${p.label}-v${p.version}` : contract.name;
	const fetchFile = async (path: string, file: string) => {
		setBusy(file);
		try {
			saveFile(await apiBlob(`${path}?contract=${encodeURIComponent(contract.id)}`), file);
		} catch (err) {
			alert((err as Error).message);
		} finally {
			setBusy(undefined);
		}
	};
	const hex = (data: string | undefined, file: string) => data && saveFile(data + "\n", file, "text/plain");
	return (
		<DropdownMenu>
			<DropdownMenuTrigger asChild>
				<Button variant="outline" size="xs">{busy ? <Loader2 className="animate-spin" /> : <Download />} Download</Button>
			</DropdownMenuTrigger>
			<DropdownMenuContent align="end" className="w-64">
				<DropdownMenuLabel className="text-xs text-muted-foreground">This deployment</DropdownMenuLabel>
				<DropdownMenuItem onClick={() => hex(p.tx?.data, `${name}.calldata.txt`)}>
					<FileCode2 /> Transaction data <span className="ml-auto text-xs text-muted-foreground">{p.method === "create2" ? "salt + init" : "init"}</span>
				</DropdownMenuItem>
				<DropdownMenuItem onClick={() => hex(p.initcode, `${name}.initcode.txt`)}><FileCode2 /> Init code <span className="ml-auto text-xs text-muted-foreground">bytecode + args</span></DropdownMenuItem>
				<DropdownMenuItem disabled={!p.argsEncoded || p.argsEncoded === "0x"} onClick={() => hex(p.argsEncoded, `${name}.constructor-args.txt`)}>
					<FileCode2 /> Constructor args <span className="ml-auto text-xs text-muted-foreground">ABI-encoded</span>
				</DropdownMenuItem>
				<DropdownMenuSeparator />
				<DropdownMenuLabel className="text-xs text-muted-foreground">{contract.name}</DropdownMenuLabel>
				<DropdownMenuItem onClick={() => fetchFile("/api/artifact", `${contract.name}.json`)}><FileJson /> Forge artifact <span className="ml-auto text-xs text-muted-foreground">ABI, bytecode</span></DropdownMenuItem>
				<DropdownMenuItem onClick={() => fetchFile("/api/standard-json", `${contract.name}.standard-input.json`)}>
					<FileJson /> Standard JSON input <span className="ml-auto text-xs text-muted-foreground">for verifying</span>
				</DropdownMenuItem>
			</DropdownMenuContent>
		</DropdownMenu>
	);
}

function Action({ phase, ready, label, onDeploy, onAgain, onShowErrors, hasLocalErrors }: {
	phase: Phase;
	ready: boolean;
	label?: string;
	onDeploy(): void;
	onAgain(): void;
	onShowErrors(): void;
	hasLocalErrors: boolean;
}) {
	const { session, explorer } = useApp();
	const w = useWallet();
	const realMainnet = session.chain.id === 1 && !session.anvil;

	let main: React.ReactNode;
	if (phase.kind === "signing") {
		main = <Button size="lg" className="w-full" disabled><Loader2 className="animate-spin" /> Confirm in your wallet…</Button>;
	} else if (phase.kind === "pending") {
		const href = explorer("tx", phase.hash);
		main = (
			<div className="flex items-center justify-center gap-2 py-2 text-sm">
				<Loader2 className="size-4 animate-spin" /> Waiting for confirmation…
				{href ? <a className="font-mono text-xs text-primary" href={href} target="_blank" rel="noreferrer">{shortAddr(phase.hash)}</a> : <span className="font-mono text-xs">{shortAddr(phase.hash)}</span>}
			</div>
		);
	} else if (phase.kind === "done") {
		main = <Button size="lg" variant="outline" className="w-full" onClick={onAgain}><Rocket /> Deploy another</Button>;
	} else if (!w.account) {
		main = <WalletMenu big />;
	} else if (w.chainId !== session.chain.id) {
		main = <Button size="lg" className="w-full" onClick={() => switchChain(session.chain).catch((e) => alert(e.message))}>Switch wallet to {session.chain.name}</Button>;
	} else {
		main = (
			<Button
				size="lg"
				variant={realMainnet ? "destructive" : "default"}
				className="w-full"
				disabled={!ready}
				onClick={() => (hasLocalErrors ? onShowErrors() : onDeploy())}
			>
				<Rocket /> {label ? `Deploy ${label}${realMainnet ? " to mainnet" : ""}` : "Deploy"}
			</Button>
		);
	}
	return (
		<div className="grid gap-2 pt-1">
			{main}
			{phase.kind === "error" && <p className="rounded-md bg-destructive/10 px-3 py-2 text-sm text-destructive">{phase.message}</p>}
		</div>
	);
}

/** A full-width preview row: label line on top, value below (for long values like addresses). */
function Block({ icon, label, note, action, children }: { icon?: React.ReactNode; label: React.ReactNode; note?: React.ReactNode; action?: React.ReactNode; children: React.ReactNode }) {
	return (
		<div className="grid gap-1 text-sm">
			<div className="flex items-center gap-1.5 text-muted-foreground [&_svg]:size-3.5">
				{icon}
				<span>{label}</span>
				{note && <span className="text-xs">· {note}</span>}
				{action && <span className="ml-auto">{action}</span>}
			</div>
			<div className="min-w-0">{children}</div>
		</div>
	);
}

/** The ABI-encoded constructor arguments, one 32-byte word per line. */
function ConstructorData({ hex }: { hex: HexT }) {
	const body = hex.slice(2);
	const words = body.match(/.{1,64}/g) ?? [];
	return (
		<Block
			icon={<Braces />}
			label="Constructor args"
			note={body.length ? `ABI-encoded · ${body.length / 2} bytes` : "none"}
			action={body.length > 0 && <CopyButton text={hex} />}
		>
			{words.length > 0 && (
				<div className="max-h-40 overflow-auto rounded-md border bg-muted/40 font-mono text-[10.5px] leading-relaxed">
					{words.map((w, i) => (
						<div key={i} className="flex gap-2 px-2 odd:bg-muted/40">
							<span className="w-5 shrink-0 text-right text-muted-foreground select-none">{i}</span>
							<span className="break-all">{w}</span>
						</div>
					))}
				</div>
			)}
		</Block>
	);
}
