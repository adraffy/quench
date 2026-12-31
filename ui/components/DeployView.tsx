import {
	AlertTriangle, Binary, BookCheck, Braces, Check, CheckCircle2, ChevronDown, ExternalLink, Eye, FileText, Fingerprint, Hammer, Tag, Download, Loader2, MapPin, Parentheses, Rocket, SendHorizontal, ShieldCheck, X,
} from "lucide-react";
import { useEffect, useMemo, useRef, useState } from "react";
import type { Address, Hex as HexT } from "viem";
import { toFunctionSignature } from "viem";
import type { ContractInfo, Deployment, PendingDeploy, PrepareInput, PrepareResult, UpgradeInfo, Verifier } from "../api.ts";
import { api, ApiError, apiBlob } from "../api.ts";
import { useApp } from "../context.ts";
import { useStayPut } from "../hooks/useStayPut.ts";
import { compilerLabel, fmtFee, fmtGwei, fmtNative, fmtUnits, fmtUsd, nameableText, nameableVia, orList, shortAddr } from "../lib/format.ts";
import { saveFile } from "../lib/format.ts";
import { byteLength, CODE_LIMIT, INITCODE_LIMIT, NEAR_LIMIT } from "../../src/codesize.ts";
import { hexcavatorUrl } from "../lib/hexcavator.ts";
import { extraGas, fmtExtraGas } from "../lib/methodgas.ts";
import { reportMarkdown } from "../lib/report.ts";
import type { Refill } from "../lib/reuse.ts";
import { storage } from "../lib/storage.ts";
import { cn } from "../lib/utils.ts";
import { isUserRejection, sendTransaction, switchChain, useWallet } from "../wallet.ts";
import type { SelectorEntry } from "../../src/selectors.ts";
import { selectorsOf } from "../../src/selectors.ts";
import { solarProblem } from "../../src/solar.ts";
import { withEnums } from "../../src/values.ts";
import type { FormCtx, Param } from "./AbiForm.tsx";
import { AbiForm, cleanValues, collectErrors, defaultValues } from "./AbiForm.tsx";
import { ContractIcon, CopyButton, Hex, Natspec, Revealable, Row, SaltShaker, ShowFile, Ver } from "./common.tsx";
import { ContractButtons, loadDetail, loadLayout } from "./ContractDialog.tsx";
import { LabelVersions } from "./LabelHistory.tsx";
import type { LibraryPick } from "./Libraries.tsx";
import { chosenLibraries, LibrariesSection } from "./Libraries.tsx";
import type { ProxyDraft } from "./ProxySection.tsx";
import { CallSection, chosenInitializer, defaultKind, OWNER_PARAM, ProxyKindChoice, ProxyMode, ProxyStep, upgradable, useImplementation, useWrites } from "./ProxySection.tsx";
import { Checkbox } from "./ui/checkbox.tsx";
import { NoWalletAlert, WalletMenu } from "./Header.tsx";
import { Button } from "./ui/button.tsx";
import { Section, SectionDivider } from "./Section.tsx";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuLabel, DropdownMenuSeparator, DropdownMenuTrigger } from "./ui/dropdown-menu.tsx";
import { Input } from "./ui/input.tsx";
import { Label } from "./ui/label.tsx";
import { VerifyChoices, VerifyStatus } from "./Verify.tsx";

// Used to preview before a wallet is connected (CREATE2 only: the sender doesn't affect the address).
const PREVIEW_SENDER: Address = "0x0000000000000000000000000000000000000001";

const NAMING_DOCS = "https://docs.ens.domains/ensv2/reverse-resolution/#contract-account-adapters";

type Draft = { args: unknown[]; label: string; version: string; value: string; salt: string; /** CREATE3's: a salt for one isn't for the other */ salt3?: string; method: "create2" | "create3" | "create"; libs?: Record<string, LibraryPick>; proxy?: ProxyDraft };

type Phase =
	| { kind: "idle" }
	| { kind: "signing" }
	| { kind: "pending"; hash: HexT; id: string }
	| { kind: "done"; record: Deployment; id?: string }
	| { kind: "error"; message: string; id?: string };

const draftKeyOf = (chainId: number, contract: string) => `draft:${chainId}:${contract}`;

/** Fill a contract's form before it's opened; what `fill` doesn't say (method, salt, libraries) stays. */
export function fillDraft(chainId: number, contract: string, fill: Refill) {
	const key = draftKeyOf(chainId, contract);
	storage.set(key, { ...storage.get<Partial<Draft>>(key), proxy: undefined, ...fill });
}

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
	const params = useMemo(() => withEnums(contract.ctor?.inputs ?? [], contract.enums) as readonly Param[], [contract]);
	const payable = contract.ctor?.stateMutability === "payable";
	const draftKey = draftKeyOf(session.chain.id, contract.id);

	const [draft, setDraftState] = useState<Draft>(() => loadDraft(draftKey, params));
	const [preview, setPreview] = useState<PrepareResult>();
	const [previewSender, setPreviewSender] = useState<Address>();
	const [previewing, setPreviewing] = useState(false);
	const [phase, setPhase] = useState<Phase>({ kind: "idle" });
	const [showAll, setShowAll] = useState(false);
	// upgrade although the storage layout check fails: chosen for this upgrade only, never saved with the draft
	const [skipLayout, setSkipLayout] = useState(false);
	const [verifyAfter, setVerifyAfter] = useState<Verifier[]>(() => storage.get<Verifier[]>("verifyAfter") ?? []);
	const seq = useRef(0);

	useEffect(() => {
		setDraftState(loadDraft(draftKey, params));
		setPreview(undefined);
		setPhase({ kind: "idle" });
		setShowAll(false);
		setSkipLayout(false);
	}, [draftKey]);

	// progress of a sent deployment comes from the server's pending list
	const mine = app.pending.filter((x) => x.contract === contract.id);
	useEffect(() => {
		if (phase.kind === "pending") {
			const e = app.pending.find((x) => x.id === phase.id);
			if (e?.status === "confirmed" && e.record) setPhase({ kind: "done", record: e.record, id: e.id });
			else if (e?.status === "failed") setPhase({ kind: "error", message: e.error ?? "deployment failed", id: e.id });
		} else if (phase.kind === "idle") {
			// came back to this contract: a deployment still confirming, or one that finished meanwhile
			const live = mine.find((x) => x.status === "pending");
			const last = mine.filter((x) => x.status !== "pending" && !app.dismissed.has(x.id)).sort((a, b) => b.updatedAt - a.updatedAt)[0];
			if (live) setPhase({ kind: "pending", hash: live.txHash, id: live.id });
			else if (last?.status === "confirmed" && last.record) setPhase({ kind: "done", record: last.record, id: last.id });
			else if (last?.status === "failed") setPhase({ kind: "error", message: last.error ?? "deployment failed", id: last.id });
		}
	}, [app.pending, app.dismissed, phase.kind, contract.id]);

	const setDraft = (patch: Partial<Draft>) => {
		setDraftState((d) => {
			const next = { ...d, ...patch };
			storage.set(draftKey, next);
			return next;
		});
		if (phase.kind === "error" || phase.kind === "done") {
			if (phase.id) app.dismiss(phase.id);
			setPhase({ kind: "idle" });
		}
	};

	// behind a proxy: the implementation (`<label>Impl`) first, unless one with this code is on chain; then the proxy
	const proxyOn = !!draft.proxy?.on;
	// the proxies on record it could upgrade; with no label typed, one whose name it extends (Box for BoxV2) is the default
	const proxies = useMemo(() => upgradable(app.deployments, contract.name), [app.deployments, contract.name]);
	const kin = proxyOn && !draft.label.trim() && draft.proxy?.mode === undefined ? proxies.find((p) => p.label !== contract.name && contract.name.startsWith(p.label)) : undefined;
	const baseLabel = draft.label.trim() || kin?.label || contract.name;
	const impl = useImplementation(contract, baseLabel, proxyOn);
	const writes = useWrites(contract);
	const stayPut = useStayPut();
	// the label is already a proxy: upgrade it (unless a new proxy was chosen), calling nothing by default
	const target = proxyOn && impl?.existing && draft.proxy?.mode !== "new" ? impl.existing : undefined;
	// the label picks the proxy (known before /api/implementation answers)
	const upgradeChosen = proxyOn && draft.proxy?.mode !== "new" && proxies.some((p) => p.label === baseLabel);
	const initFn = !proxyOn ? undefined : target ? (draft.proxy?.call ? writes?.fns.find((f) => toFunctionSignature(f) === draft.proxy?.call) : undefined) : chosenInitializer(writes?.fns, draft.proxy?.initializer);
	const initParams = (initFn?.inputs ?? []) as readonly Param[];
	const given = target ? draft.proxy?.callArgs : draft.proxy?.args;
	const initArgs = given?.length === initParams.length ? given : defaultValues(initParams);
	/** who upgrades the proxy: the recorded one's kind when upgrading, else the one chosen */
	const kind = target?.kind ?? draft.proxy?.kind ?? defaultKind(writes?.fns);
	const owner = draft.proxy?.owner ?? "";
	const newOwnable = proxyOn && !upgradeChosen && kind === "ownable";
	/** deploying the proxy (or upgrading) now, its implementation on chain, as opposed to the implementation */
	const proxyStep = proxyOn && !!impl?.record;
	/** upgrading, the implementation on chain: the upgrade is what's sent */
	const upgradeStep = !!target && !!impl?.record;
	/** upgrading, before the implementation is deployed: what it would read wrong in the proxy's storage */
	const layoutError = target && !impl?.record ? target.layout.error : undefined;
	/** upgrading, and the proxy already points at this code */
	const upToDate = !!target && !!impl?.record && impl.record.address.toLowerCase() === target.implementation.toLowerCase();
	const setProxy = (patch: Partial<ProxyDraft>) => setDraft({ proxy: { on: proxyOn, args: draft.proxy?.args ?? [], ...draft.proxy, ...patch } });

	const localErrors = useMemo(
		() =>
			proxyStep
				? [...(newOwnable ? collectErrors(OWNER_PARAM, [owner]) : []), ...collectErrors(initParams, initArgs).map((e) => ({ ...e, path: `init.${e.path}` }))]
				: collectErrors(params, draft.args),
		[params, draft.args, proxyStep, newOwnable, owner, initParams, initArgs],
	);
	const factoryLink = session.create2 ? app.explorer("address", session.factory) : undefined;
	// what the previewed transaction deploys (a proxy, say); until there's a preview, the contract without its arguments
	const initcodeSize = preview?.size?.initcode ?? contract.creationSize;
	const method = draft.method === "create" || (draft.method === "create3" ? session.create3 : session.create2) ? draft.method : session.create2 ? "create2" : "create";
	const canCreate = !w.smartAccount;

	const input = (from: Address): PrepareInput => {
		const common = { contract: contract.id, value: draft.value.trim() || undefined, method, salt: (method === "create2" ? draft.salt : method === "create3" ? draft.salt3 : undefined)?.trim() || undefined, from };
		if (target && impl?.record) {
			// the upgrade: the recorded proxy points at the implementation, then calls the chosen function
			return {
				...common,
				args: [],
				upgrade: {
					label: target.label,
					version: target.version,
					implementation: impl.record.address,
					call: initFn ? toFunctionSignature(initFn) : undefined,
					args: cleanValues(initParams, initArgs),
					...(skipLayout ? { unsafeSkipStorageCheck: true } : {}),
				},
			};
		}
		if (proxyOn && impl?.record) {
			// the proxy, pointing at the implementation, calling the initializer
			return {
				...common,
				args: [],
				label: draft.label.trim() || undefined,
				version: draft.version.trim() ? Number(draft.version) : undefined,
				proxy: { implementation: impl.record.address, ...(kind === "ownable" ? { owner: owner.trim() } : {}), initializer: initFn ? toFunctionSignature(initFn) : "", args: cleanValues(initParams, initArgs) },
			};
		}
		return {
			...common,
			args: cleanValues(params, draft.args),
			// the implementation step: recorded as <label>Impl, at its next version. A CREATE3 salt gives one
			// address whatever the code, so the one typed is kept for the proxy
			...(proxyOn && method === "create3" ? { salt: undefined } : {}),
			label: proxyOn ? `${baseLabel}Impl` : draft.label.trim() || undefined,
			version: !proxyOn && draft.version.trim() ? Number(draft.version) : undefined,
			libraries: chosenLibraries(draft.libs),
		};
	};

	// the implementation is deployed: on to the proxy (its preview replaces the implementation's)
	useEffect(() => {
		if (proxyOn && phase.kind === "done" && phase.record.label === `${baseLabel}Impl`) {
			if (phase.id) app.dismiss(phase.id);
			setPhase({ kind: "idle" });
		}
	}, [proxyOn, phase.kind, baseLabel]);

	// live preview
	useEffect(() => {
		if (phase.kind === "signing" || phase.kind === "pending") return;
		const id = ++seq.current;
		if (localErrors.length || upToDate) {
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
	}, [JSON.stringify(draft), w.account, contract.id, app.refreshKey, localErrors.length, proxyOn && impl ? `${impl.record?.address}:${impl.existing?.implementation}` : "", upToDate, skipLayout, JSON.stringify(writes?.fns.length)]);

	const serverErrors = useMemo(() => new Map((preview?.errors ?? []).filter((e) => e.path).map((e) => [e.path!, e.message])), [preview]);

	// behind an ownable proxy, the proxy's owner() answers, whatever the contract has
	const ownableProxy = proxyOn && kind === "ownable";
	const nameable = nameableVia(contract.nameable, ownableProxy);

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
			setPhase({ kind: "pending", hash, id: p.prepareId });
			// the server waits for the receipt and records it (and verifies, if ticked), so this
			// keeps going if you switch tabs or contracts, or reload
			const verify = session.anvil ? [] : verifyAfter.filter((v) => !session.verifiers[v] && !solarProblem(v, contract.compiler));
			const { pending } = await api<{ pending: PendingDeploy }>("/api/submitted", { prepareId: p.prepareId, txHash: hash, background: true, verify });
			app.trackPending(pending);
			setDraft({ version: "" });
			// the choice was for this upgrade; the implementation's deploy is its first step
			if (p.upgrade) setSkipLayout(false);
		} catch (err) {
			setPhase(isUserRejection(err) ? { kind: "idle" } : { kind: "error", message: err instanceof ApiError ? err.message : (err as Error).message.split("\n")[0]! });
		}
	}

	/** Record a deployment that's already at its CREATE2 address (prepare said onChain). */
	async function record() {
		setPhase({ kind: "signing" });
		try {
			// a fresh prepare: the previous one may have expired
			const p = await api<PrepareResult>("/api/prepare", input(previewSender ?? w.account ?? PREVIEW_SENDER));
			if (!p.onChain || !p.prepareId) {
				setPreview(p);
				setPhase({ kind: "idle" });
				return;
			}
			const verify = session.anvil ? [] : verifyAfter.filter((v) => !session.verifiers[v] && !solarProblem(v, contract.compiler));
			const { record: r } = await api<{ record: Deployment }>("/api/adopt", { prepareId: p.prepareId, verify });
			setPhase({ kind: "done", record: r });
			setDraft({ version: "" });
			await app.refreshDeployments();
		} catch (err) {
			setPhase({ kind: "error", message: err instanceof ApiError ? err.message : (err as Error).message.split("\n")[0]! });
		}
	}

	// behind a proxy, the Record section is about the proxy, even while the implementation is previewed
	const label = proxyOn ? baseLabel : draft.label.trim() || preview?.label || contract.name;
	const version = draft.version.trim() || (preview?.version && (!proxyOn || proxyStep) ? String(preview.version) : "N");

	return (
		<div className="grid gap-4 xl:grid-cols-[minmax(0,1fr)_400px] xl:items-start">
			<div className="grid min-w-0 gap-4">
				<div className="grid gap-1">
					<div className="flex flex-wrap items-center gap-x-3 gap-y-2">
						<h1 className="text-xl font-semibold">
							<Revealable path={contract.path} what={contract.path} className="flex items-center gap-2">
								<ContractIcon library={contract.library} className="size-5" /> {contract.name}
							</Revealable>
						</h1>
						<div className="flex gap-1.5"><ContractButtons contract={contract} /></div>
					</div>
					<div className="font-mono text-xs text-muted-foreground">
						{contract.path} · <span title={`compiled with ${contract.compiler}`}>{compilerLabel(contract.compiler)}</span>
						{" · "}{contract.optimizer.enabled ? `optimizer ${contract.optimizer.runs.toLocaleString("en-US")} runs` : "optimizer off"}
						{contract.viaIR && " · via-IR"}
						{contract.evmVersion && ` · ${contract.evmVersion}`}
						{contract.codeSize > 0 && (
							<>
								{" · "}
								<span className={sizeTone(contract.codeSize / CODE_LIMIT)} title={`the code it would have on chain; the limit is ${CODE_LIMIT.toLocaleString("en-US")} bytes (EIP-170)`}>
									{contract.codeSize.toLocaleString("en-US")} bytes
								</span>
							</>
						)}
					</div>
					<Docs doc={contract.natspec} title={contract.natspec?.title} className="mt-1.5" />
				</div>

				<LibrariesSection
					contract={contract}
					picks={draft.libs ?? {}}
					onChange={(fqn, p) => setDraft({ libs: { ...draft.libs, [fqn]: p } })}
					used={preview?.libraries}
					errors={serverErrors}
					verifyAfter={verifyAfter}
				/>

				<Section title="Constructor" icon={<Hammer />}>
					<div className="grid gap-4">
						<Docs doc={contract.natspec?.ctor} />
						{params.length ? (
							<AbiForm params={params} values={draft.args} onChange={(args) => setDraft({ args })} ctx={formCtx} docs={contract.natspec?.ctor?.params} />
						) : (
							<p className="text-sm text-muted-foreground">No constructor arguments.</p>
						)}
						{payable && <SectionDivider />}
						{payable && (
							<div className="grid gap-1.5">
								<Label htmlFor="deploy-value">Value ({session.chain.nativeCurrency.symbol})</Label>
								<Input id="deploy-value" className="font-mono text-xs" placeholder="0, 1.5 ether, 1e18 (wei)" value={draft.value} onChange={(e) => setDraft({ value: e.target.value })} />
							</div>
						)}
					</div>
				</Section>

				{proxyOn && writes && (target ? (
					<CallSection
						title="Call on upgrade"
						blurb={`Optional: a function the proxy calls on the new implementation as it switches to it (a reinitializer, say), with upgradeToAndCall.`}
						fns={writes.fns}
						docs={writes.docs}
						fn={initFn}
						args={initArgs}
						onChange={(call, callArgs) => setProxy({ call: call || undefined, callArgs })}
						ctx={formCtx}
					/>
				) : (
					<CallSection
						title="Initializer"
						blurb="The proxy calls this once, as it's deployed, in place of a constructor."
						fns={writes.fns}
						docs={writes.docs}
						fn={initFn}
						args={initArgs}
						onChange={(initializer, args) => setProxy({ initializer, args })}
						ctx={formCtx}
					/>
				))}

				<Section title="Record" icon={<Tag />}>
					{/* going behind a proxy adds a section above this one */}
					<div className="grid gap-4" onClickCapture={stayPut}>
						<div className="grid grid-cols-[1fr_6rem] gap-3">
							<div className="grid gap-1.5">
								<Label htmlFor="record-label">Label</Label>
								<Input id="record-label" placeholder={kin?.label ?? contract.name} value={draft.label} onChange={(e) => setDraft({ label: e.target.value })} />
							</div>
							<div className="grid gap-1.5">
								<Label htmlFor="record-version">Version</Label>
								<Input
									id="record-version"
									inputMode="numeric"
									disabled={!!target}
									title={target ? `upgrading ${target.label} v${target.version}: it keeps its version` : undefined}
									placeholder={target ? String(target.version) : preview?.version && (!proxyOn || proxyStep) ? String(preview.version) : ""}
									value={target ? "" : draft.version}
									onChange={(e) => setDraft({ version: e.target.value })}
								/>
							</div>
						</div>
						<LabelVersions label={label} />
						<p className="text-xs text-muted-foreground">
							{session.anvil
								? "On anvil, records are kept in a temp folder until quench exits (not saved to deployments/)."
								: <>Saved to <span className="font-mono break-all">deployments/{session.chain.id}/{label}/v{version}.json</span></>}
						</p>
						<SectionDivider title="Proxy" help="proxy" />
						<label className="flex items-start gap-2 text-sm">
							<Checkbox className="mt-0.5" checked={proxyOn} onCheckedChange={(c) => setProxy({ on: c === true })} />
							<span>
								Behind an ERC-1967 proxy
								<span className="block text-xs text-muted-foreground">
									{target
										? `${baseLabel} v${target.version} is ${target.kind === "ownable" ? "an ownable" : "a UUPS"} proxy already; ${baseLabel}Impl is its implementation.`
										: `${proxyOn ? baseLabel : contract.name}Impl is the implementation, and ${proxyOn ? baseLabel : contract.name} is the proxy, which calls an initializer instead of a constructor.`}
								</span>
							</span>
						</label>
						{proxyOn && proxies.length > 0 && (
							<ProxyMode
								proxies={proxies}
								upgrading={upgradeChosen}
								label={baseLabel}
								contract={contract.name}
								onUpgrade={(label) => setDraft({ label, proxy: { on: true, args: [], ...draft.proxy, mode: "upgrade" } })}
								onNew={() => setProxy({ mode: "new" })}
							/>
						)}
						{proxyOn && !upgradeChosen && <ProxyKindChoice kind={kind} owner={owner} contract={contract.name} upgradesItself={defaultKind(writes?.fns) === "erc1967"} hasOwner={contract.nameable?.includes("Ownable") ?? false} className={proxies.length ? "pl-12" : "pl-6"} onChange={setProxy} ctx={formCtx} />}
						<SectionDivider title="Creation Method" help="creation" />
						<div role="radiogroup" aria-label="Creation method" className="@container">
							<div className="grid gap-1.5 @xl:grid-cols-3 @xl:gap-2">
								<MethodCard name="CREATE" checked={method === "create"} onPick={() => setDraft({ method: "create" })} unavailable={canCreate ? undefined : "this account is a smart contract, which can't send a CREATE"} via="EOA only" address="address from your nonce" />
								<MethodCard
									name="CREATE2"
									checked={method === "create2"}
									onPick={() => setDraft({ method: "create2" })}
									unavailable={session.create2 ? undefined : `the deterministic deployer isn't on ${session.chain.name}`}
									cost={<ExtraGas method="create2" initcode={initcodeSize} />}
									via={<>via {factoryLink ? <a href={factoryLink} target="_blank" rel="noreferrer" title={`${session.factory} on ${session.chain.name}`} className="underline underline-offset-2 hover:text-foreground">deterministic deployer</a> : "deterministic deployer"}</>}
									address="address from the code"
								/>
								<MethodCard
									name="CREATE3"
									checked={method === "create3"}
									onPick={() => setDraft({ method: "create3" })}
									unavailable={session.create3 ? undefined : `CreateX isn't deployed on ${session.chain.name}`}
									cost={<ExtraGas method="create3" initcode={initcodeSize} />}
									via={<>via <a href="https://createx.rocks/" target="_blank" rel="noreferrer" title="the factory, and the chains it's on" className="underline underline-offset-2 hover:text-foreground">CreateX</a></>}
									address="address from you, not code"
								/>
							</div>
						</div>
						{method !== "create" && (
							<div className="grid gap-1.5">
								<Label htmlFor="record-salt">Salt</Label>
								{method === "create2" ? (
									<Input id="record-salt" className="font-mono text-xs" placeholder={contract.library ? "default: 0 (same as forge script)" : "default: keccak256(abi.encode(label, version))"} value={draft.salt} onChange={(e) => setDraft({ salt: e.target.value })} />
								) : (
									<Input id="record-salt" className="font-mono text-xs" placeholder="default: address ++ 00 ++ keccak256(abi.encode(label, version))" value={draft.salt3 ?? ""} onChange={(e) => setDraft({ salt3: e.target.value })} />
								)}
								{method === "create3" && proxyOn && !proxyStep && !!draft.salt3?.trim() && <p className="text-xs text-muted-foreground">This salt is for the proxy; its implementation, deployed first, gets the default one.</p>}
								<DigSalt
									url={hexcavatorUrl(method === "create3" ? { method, account: w.account } : { method, factory: session.factory, initcode: preview?.method === "create2" ? preview.initcode : undefined })}
									needs={method === "create3" ? "connect a wallet first: the address depends on your account" : "fill in the form first: the address depends on the code and its arguments"}
								/>
							</div>
						)}
						{!session.anvil && <VerifyChoices title="Verify after Deploy" compiler={contract.compiler} value={verifyAfter} onChange={setVerifyAfter} />}
					</div>
				</Section>
			</div>

			<Section title="Preview" icon={<Eye />} className="xl:sticky xl:top-20">
				<div className="grid gap-3">
					<NoWalletAlert />
					{proxyOn && impl && phase.kind !== "done" && <ProxyStep impl={impl} kind={kind} label={baseLabel} upgrading={!!target} />}
					{layoutError && phase.kind !== "done" && (
						<div className="flex gap-2 rounded-md bg-destructive/10 px-3 py-2 text-sm text-destructive [overflow-wrap:anywhere]"><AlertTriangle className="mt-0.5 size-4 shrink-0" /> {layoutError}</div>
					)}
					<PreviewBody
						contract={contract}
						preview={preview}
						previewing={previewing}
						localErrors={localErrors}
						noWallet={!w.account}
						needsWallet={!w.account && method !== "create2" ? method : undefined}
						simulatedWithoutWallet={previewSender === PREVIEW_SENDER}
						phase={phase}
						price={price}
						ens={nameable && <Nameable via={nameable} proxy={ownableProxy} />}
						onVersion={(v) => setDraft({ version: String(v) })}
					/>
					{target && phase.kind !== "done" && (skipLayout || !!layoutError || preview?.errors.some((e) => e.path === "layout")) && (
						<label className="flex items-start gap-2 rounded-md border border-destructive/40 px-3 py-2 text-sm">
							<Checkbox className="mt-0.5" checked={skipLayout} onCheckedChange={(c) => setSkipLayout(c === true)} />
							<span>
								Upgrade anyway
								<span className="block text-xs text-muted-foreground">Only if the new code is meant to read this storage differently, e.g. the call on upgrade migrates it.</span>
							</span>
						</label>
					)}
					<SectionDivider />
					{/* Download and the action button: the same 16px from the divider and from each other */}
					<div className="mt-1 grid gap-4">
						{preview?.tx && phase.kind !== "done" && (
							<div className="flex justify-end"><Downloads contract={contract} preview={preview} /></div>
						)}
						<Action
							phase={phase}
							ready={!!preview?.ok && !previewing && previewSender === w.account && !!w.account && !(layoutError && !skipLayout)}
							label={preview?.label ? `${preview.label} v${preview.version}${proxyOn && !upgradeStep ? (preview.proxy ? " behind a proxy" : " (implementation)") : ""}` : undefined}
							verb={upgradeStep ? "Upgrade" : "Deploy"}
							onDeploy={deploy}
							onChain={!!preview?.onChain && !previewing}
							onRecord={record}
							onAgain={() => {
								if ((phase.kind === "done" || phase.kind === "error") && phase.id) app.dismiss(phase.id);
								setPhase({ kind: "idle" });
								setDraft({ version: "" });
							}}
							onShowErrors={() => setShowAll(true)}
							hasLocalErrors={localErrors.length > 0}
						/>
					</div>
				</div>
			</Section>
		</div>
	);
}

function PreviewBody({ contract, preview: p, previewing, localErrors, noWallet, needsWallet, simulatedWithoutWallet, phase, price, ens, onVersion }: {
	contract: ContractInfo;
	preview?: PrepareResult;
	previewing: boolean;
	localErrors: { path: string; message: string }[];
	noWallet: boolean;
	/** a CREATE address depends on the sender, so there's no preview without one */
	/** the method, when it can't be previewed without one: the address depends on the account */
	needsWallet?: "create" | "create3";
	simulatedWithoutWallet: boolean;
	phase: Phase;
	price: ReturnType<typeof useApp>["price"];
	/** whether it can get an ENS name: under the address (and salt) */
	ens?: React.ReactNode;
	/** fills in the Version box */
	onVersion(version: number): void;
}) {
	const { session } = useApp();
	const sym = session.chain.nativeCurrency.symbol;
	const argErrorPaths = (contract.ctor?.inputs ?? []).map((x, i) => x.name || `arg${i}`);
	const usd = price && "usd" in price ? price.usd : undefined;

	if (phase.kind === "done") {
		const r = phase.record;
		// a fresh deployment has no upgrades: this was one
		const up = r.upgrades?.at(-1);
		return (
			<div className="grid gap-2.5">
				<div className="flex items-center gap-2 rounded-md bg-success/10 px-3 py-2 text-sm text-success">
					<CheckCircle2 className="size-4" /> <b>{r.label}</b> <Ver n={r.version} /> {up ? "upgraded" : r.adopted ? "recorded" : "deployed"}
				</div>
				<Block icon={<MapPin />} label={up ? "Proxy address" : "Deployed address"}><Hex value={r.address} nowrap="sm" className="text-success" /></Block>
				{ens}
				{up && <Row wide label="Upgrade"><Implementation u={up} /></Row>}
				{up ? (
					<Row wide label="Transaction"><Hex value={up.transactionHash} kind="tx" short /></Row>
				) : r.transactionHash ? (
					<Row wide label="Transaction"><Hex value={r.transactionHash} kind="tx" short /></Row>
				) : (
					r.adopted && <Row wide label="Transaction"><span className="text-xs text-muted-foreground">not found (no archive state, or sent from a contract)</span></Row>
				)}
				<Row wide label="Record">
					{r.ephemeral ? (
						<span className="text-muted-foreground" title={r.file}>temp (anvil)</span>
					) : (
						<span className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1"><span className="font-mono text-xs break-all">{r.file}</span><ShowFile path={r.file} /></span>
					)}
				</Row>
				{!session.anvil && <Row wide label="Verify"><VerifyStatus d={r} /></Row>}
			</div>
		);
	}

	const missing = localErrors.filter((e) => e.message === "required").map((e) => e.path);
	const invalid = localErrors.filter((e) => e.message !== "required");
	if (localErrors.length) {
		return (
			<div className="grid gap-2 text-sm">
				{missing.length > 0 && (
					<p className="text-destructive">
						Needs {missing.map((m, i) => <span key={m}>{i > 0 && ", "}<code className="font-mono text-[0.92em]">{m.replace(/^init\./, "")}</code></span>)}
					</p>
				)}
				{invalid.slice(0, 4).map((e) => <p key={e.path} className="rounded-md bg-destructive/10 px-3 py-2 text-destructive [overflow-wrap:anywhere]">{e.path}: {e.message}</p>)}
				{ens}
			</div>
		);
	}
	if (!p) {
		return (
			<div className="grid gap-2 text-sm">
				<p className="text-muted-foreground">{needsWallet ? `Connect a wallet to preview a ${needsWallet.toUpperCase()} deployment.` : previewing ? "Simulating…" : "—"}</p>
				{ens}
			</div>
		);
	}

	// errors on constructor fields show under the field; others (salt, method, version, value) can be
	// out of sight (e.g. in the collapsed Advanced section), so show their messages here
	const argPaths = new Set([...argErrorPaths, "libraries", "init"]);
	const unplaced = p.errors.filter((e) => !e.path || !argPaths.has(e.path.split(/[.[]/)[0]!));
	const placed = p.errors.filter((e) => e.path && argPaths.has(e.path.split(/[.[]/)[0]!));
	const f = p.fees;
	if (p.onChain && p.predictedAddress) {
		return (
			<div className="grid gap-2.5">
				<div className="flex gap-2 rounded-md bg-primary/10 px-3 py-2 text-sm text-primary">
					<CheckCircle2 className="mt-0.5 size-4 shrink-0" />
					<span>
						<b>{p.label}</b> <Ver n={p.version!} /> is already deployed, with this code and these arguments (its CREATE2 address proves it), but there's no record of it. Record it instead of deploying again.
					</span>
				</div>
				<Block icon={<MapPin />} label="Deployed address"><Hex value={p.predictedAddress} nowrap="sm" className="text-warning" /></Block>
				{ens}
			</div>
		);
	}
	return (
		<div className="grid gap-2.5">
			{p.upgrade && p.predictedAddress && (
				<>
					<Block icon={<MapPin />} label="Proxy address"><Hex value={p.predictedAddress} nowrap="sm" /></Block>
					{ens}
					<Row label="Upgrade"><Implementation u={p.upgrade} /></Row>
					{p.upgrade.call && <Row label="Then calls"><span className="font-mono text-xs">{p.upgrade.call}</span></Row>}
					<SectionDivider />
				</>
			)}
			{p.predictedAddress && !p.upgrade && (
				<>
					<Block icon={<MapPin />} label="Predicted address">
						<Hex value={p.predictedAddress} nowrap="sm" className="text-warning" />
					</Block>
					{p.salt && (
						<div className="-mt-1.5 flex items-start gap-1.5 text-xs text-muted-foreground" title="the salt">
							<SaltShaker className="-mx-px size-4 shrink-0" />
							<span className="min-w-0 font-mono break-all">
								<span className="sr-only">Salt </span>{p.salt} <CopyButton text={p.salt} className="-my-1 align-middle" />
							</span>
						</div>
					)}
					{ens}
					<SectionDivider />
				</>
			)}
			{unplaced.map((e, i) => (
				<div key={i} className="flex gap-2 rounded-md bg-destructive/10 px-3 py-2 text-sm text-destructive">
					<AlertTriangle className="mt-0.5 size-4 shrink-0" />
					<div className="grid min-w-0 flex-1 gap-0.5 [overflow-wrap:anywhere]">
						{e.title && <b className="font-semibold">{e.title}</b>}
						<span>{e.message}</span>
						{p.nextVersion !== undefined && i === 0 && (
							<Button variant="outline" size="xs" className="mt-1.5 justify-self-start text-foreground" title="set the version to this one" onClick={() => onVersion(p.nextVersion!)}>Use <Ver n={p.nextVersion} /></Button>
						)}
					</div>
				</div>
			))}
			{placed.length > 0 && <p className="text-sm text-destructive">Fix the highlighted field{placed.length === 1 ? "" : "s"}.</p>}
			{p.label && p.version !== undefined && <Row label="Record">{p.label} <Ver n={p.version} /></Row>}
			{p.proxy?.owner && <Row label="Owner"><Hex value={p.proxy.owner} short /></Row>}
			{Object.entries(p.libraries ?? {}).map(([fqn, a]) => (
				<Row key={fqn} label="Links">
					<span className="flex min-w-0 items-center gap-1.5" title={fqn}>{fqn.split(":").at(-1)} <Hex value={a} short /></span>
				</Row>
			))}
			{p.gas && <Row label="Gas"><span className="text-gas">{BigInt(p.gas).toLocaleString("en-US")}</span></Row>}
			{f && (
				<Row label="Fee">
					<WithMax value={f.baseFeePerGas ? fmtGwei(BigInt(f.baseFeePerGas) + BigInt(f.maxPriorityFeePerGas ?? 0)) : fmtGwei(f.maxFeePerGas)} max={fmtGwei(f.maxFeePerGas)} unit=" gwei" />
				</Row>
			)}
			{p.l1Fee && BigInt(p.l1Fee.wei) > 0n && (
				<Row label="L1 data">
					<span className="text-mint" title="The rollup's fee for posting this transaction's data to Ethereum">{fmtFee(p.l1Fee.wei, sym)}</span>
					<span className="text-xs text-muted-foreground"> · {p.l1Fee.inGas ? "in the gas above" : "in the cost below"}</span>
				</Row>
			)}
			{p.cost && (
				<Row label={sym === "ETH" ? "Ether" : sym}>
					<WithMax value={fmtUnits(BigInt(p.cost.likely), 18)} max={fmtUnits(BigInt(p.cost.max), 18)} className="font-semibold text-mint" />
				</Row>
			)}
			{p.cost && usd !== undefined && (
				<Row label="USD">
					<WithMax value={fmtUsd(p.cost.likely, usd)} max={fmtUsd(p.cost.max, usd)} className="font-semibold text-usd" />
				</Row>
			)}
			{p.tx && BigInt(p.tx.value) > 0n && (
				<Row label="Value"><span className="text-mint">{fmtNative(p.tx.value, sym)}</span>{usd !== undefined && <span className="text-muted-foreground"> · <span className="text-usd">{fmtUsd(p.tx.value, usd)}</span></span>}</Row>
			)}
			{p.tx && (
				<Row label="Calldata">{byteLength(p.tx.data).toLocaleString("en-US")} bytes</Row>
			)}
			{p.size && <Row label="Code size"><CodeSize size={p.size} /></Row>}
			{!p.predictedAddress && ens}
			{p.warnings.map((x, i) => (
				<div key={i} className="flex gap-2 rounded-md bg-warning/10 px-3 py-2 text-sm text-warning"><AlertTriangle className="mt-0.5 size-4 shrink-0" /> {x}</div>
			))}
			{simulatedWithoutWallet && p.ok && !noWallet && <p className="text-xs text-muted-foreground">Simulated without a wallet; connect one to deploy.</p>}
			{previewing && <p className="flex items-center gap-1.5 text-xs text-muted-foreground"><Loader2 className="size-3 animate-spin" /> Updating…</p>}
		</div>
	);
}

/** "0x1234…abcd → BoxImpl v2": an upgrade's implementations (the new one by its record, when there is one). */
function Implementation({ u }: { u: UpgradeInfo }) {
	const { deployments } = useApp();
	const was = deployments.find((d) => d.address.toLowerCase() === u.from.toLowerCase() && !d.proxy);
	return (
		<span className="flex min-w-0 flex-wrap items-center gap-x-1.5">
			{was ? <span title={u.from}>{was.label} <Ver n={was.version} /></span> : <Hex value={u.from} short />}
			<span className="text-muted-foreground">→</span>
			{u.implementationLabel && u.implementationVersion !== undefined ? <span>{u.implementationLabel} <Ver n={u.implementationVersion} /></span> : <Hex value={u.to} short />}
		</span>
	);
}

/** One way to create the contract: a radio button as a card, the whole of it to click. Where the three don't fit side by side, a slim row. */
function MethodCard({ name, checked, onPick, unavailable, cost, via, address }: { name: string; checked: boolean; onPick(): void; /** why it can't be picked here */ unavailable?: string; cost?: React.ReactNode; via: React.ReactNode; address: string }) {
	return (
		<label
			title={unavailable}
			className={cn(
				"relative grid content-start gap-x-2 gap-y-1 rounded-lg border px-3 py-2 text-sm transition-colors has-focus-visible:ring-[3px] has-focus-visible:ring-ring/50 @min-[29.5rem]:grid-cols-[9.75rem_1fr] @min-[29.5rem]:items-center @xl:grid-cols-1 @xl:py-2.5",
				checked ? "border-primary bg-primary/10" : unavailable ? "opacity-50" : "cursor-pointer hover:bg-muted/50",
			)}
		>
			<input type="radio" name="method" className="sr-only" disabled={!!unavailable} checked={checked} onChange={onPick} />
			<span className="flex flex-wrap items-center gap-x-2 gap-y-1">
				<span className="font-medium">{name}</span> {!unavailable && cost}
			</span>
			<span className="text-xs text-muted-foreground">
				<span className="inline-block @xl:block">{via}<span className="@xl:hidden">,</span></span> <span className="inline-block @xl:block">{address}</span>
			</span>
		</label>
	);
}

/** What deploying this way costs over CREATE, about. */
function ExtraGas({ method, initcode }: { method: "create2" | "create3"; initcode: number }) {
	const { session } = useApp();
	const gas = extraGas(method, initcode, session.stateGas);
	const why = method === "create2" ? "the call through the deployer, and hashing the code" : "mostly the one-off proxy that CreateX creates to deploy it";
	return (
		<span className="cursor-help rounded bg-gas/10 px-1 py-0.5 text-xs whitespace-nowrap text-gas" title={`about ${gas.toLocaleString("en-US")} more gas than CREATE, once: ${why}`}>
			{fmtExtraGas(gas)}
		</span>
	);
}

/**
 * Where to get a nicer address: Hexcavator digs for a salt, filled in with what this deployment's address
 * depends on. Tacit sells addresses, as tokens that deploy through its own contract rather than salts for here.
 */
function DigSalt({ url, needs }: { url?: string; needs: string }) {
	return (
		<p className="text-xs text-muted-foreground">
			For a nicer address, dig for a salt with{" "}
			{url ? (
				<a href={url} target="_blank" rel="noreferrer" title="finds a salt in your browser; the link fills in what this address depends on" className="inline-flex items-center gap-1 text-primary underline-offset-2 hover:underline">
					Hexcavator <ExternalLink className="size-3 opacity-60" />
				</a>
			) : (
				<span className="cursor-help underline decoration-dotted" title={needs}>Hexcavator</span>
			)}
			, or buy an address on{" "}
			<a href="https://tacit.finance/shop/#addresses" target="_blank" rel="noreferrer" title="sold as a token that deploys one contract to that address, on Ethereum, through Tacit; it isn't a salt to use here" className="inline-flex items-center gap-1 text-primary underline-offset-2 hover:underline">
				Tacit <ExternalLink className="size-3 opacity-60" />
			</a>
			.
		</p>
	);
}

/** Whether anyone could give the contract an ENS name once it's deployed (src/nameable.ts). */
function Nameable({ via, proxy = false }: { via: string[]; /** behind an ownable proxy, whose owner() answers */ proxy?: boolean }) {
	const ok = via.length > 0;
	const Icon = ok ? Check : X;
	return (
		<div className="flex items-baseline gap-1.5 text-sm">
			<Icon className={cn("size-3.5 shrink-0 self-center", ok ? "text-success" : "text-warning")} />
			{ok ? (
				<span className="text-success" title="how ENS checks who can set its primary name (ENSv2 reverse resolution)">Nameable via {nameableText(via, proxy)}</span>
			) : (
				<a href={NAMING_DOCS} target="_blank" rel="noreferrer" title="it has no owner(), isContractNamer() or hasRole(), so ENS would let no one but the contract itself set its primary name" className="text-warning underline underline-offset-2 hover:text-foreground">
					Contract is not nameable
				</a>
			)}
		</div>
	);
}

/**
 * A NatSpec @notice (and @title) in the comment color, then @dev a size smaller, set off by a left
 * border like a quote block; nothing when there's neither.
 */
function Docs({ doc, title, className }: { doc?: { notice?: string; details?: string }; title?: string; className?: string }) {
	if (!title && !doc?.notice && !doc?.details) return null;
	return (
		<div className={cn("grid gap-1 border-l-2 border-comment/50 py-0.5 pl-3", className)}>
			{(title || doc?.notice) && (
				<p className="text-sm">
					{title && <span className="font-medium text-comment">{title}{doc?.notice ? ". " : ""}</span>}
					{doc?.notice && <Natspec text={doc.notice} />}
				</p>
			)}
			{doc?.details && <p className="text-xs"><Natspec text={doc.details} /></p>}
		</div>
	);
}

/** amber near a size limit, red over it */
const sizeTone = (share: number) => (share > 1 ? "text-destructive" : share >= NEAR_LIMIT ? "text-warning" : undefined);

/** "4,321 bytes of 24,576", and the init code when it's near its own limit. */
function CodeSize({ size }: { size: { code: number; initcode: number } }) {
	const n = (x: number) => x.toLocaleString("en-US");
	const initShare = size.initcode / INITCODE_LIMIT;
	return (
		<span title={`code on chain: ${n(size.code)} of ${n(CODE_LIMIT)} bytes (EIP-170)\ninit code: ${n(size.initcode)} of ${n(INITCODE_LIMIT)} bytes (EIP-3860)`}>
			<span className={sizeTone(size.code / CODE_LIMIT)}>{n(size.code)} bytes</span>
			<span className="text-muted-foreground"> of {n(CODE_LIMIT)}</span>
			{initShare >= NEAR_LIMIT && <span className={sizeTone(initShare)}> · init {n(size.initcode)} of {n(INITCODE_LIMIT)}</span>}
		</span>
	);
}

function Downloads({ contract, preview: p }: { contract: ContractInfo; preview: PrepareResult }) {
	const { session, price, explorer } = useApp();
	const [busy, setBusy] = useState<string>();
	const name = p.label ? `${p.label}-v${p.version}` : contract.name;
	const fetchFile = (path: string, file: string) => save(file, async () => saveFile(await apiBlob(`${path}?contract=${encodeURIComponent(contract.id)}`), file));
	const hex = (data: string | undefined, file: string) => data && saveFile(data + "\n", file, "text/plain");
	const save = async (file: string, make: () => Promise<void>) => {
		setBusy(file);
		try {
			await make();
		} catch (err) {
			alert((err as Error).message);
		} finally {
			setBusy(undefined);
		}
	};
	const loadSelectors = async () => selectorsOf(await api<SelectorEntry[]>("/api/selectors"), contract.id);
	const saveSelectors = async () => saveFile(`${JSON.stringify(await loadSelectors(), null, 2)}\n`, `${contract.name}.selectors.json`);
	const saveReport = async () => {
		const [{ abi, docs }, selectors, storage] = await Promise.all([
			loadDetail(contract.id),
			loadSelectors(),
			loadLayout(contract.id).catch((err) => ({ error: (err as Error).message })),
		]);
		const usd = price && "usd" in price ? price.usd : undefined;
		saveFile(reportMarkdown({ contract, preview: p, abi, docs, selectors, storage, chain: session.chain, usd, explorer, date: new Date() }), `${name}.md`, "text/markdown");
	};
	return (
		<DropdownMenu>
			<DropdownMenuTrigger asChild>
				<Button variant="outline" size="sm">{busy ? <Loader2 className="animate-spin" /> : <Download />} Download <ChevronDown className="opacity-60" /></Button>
			</DropdownMenuTrigger>
			<DropdownMenuContent align="end" className="w-72">
				<DropdownMenuLabel className="text-xs text-muted-foreground">This deployment</DropdownMenuLabel>
				<DropdownMenuItem onClick={() => save("report", saveReport)}><FileText /> Report <span className="ml-auto text-xs text-muted-foreground">Markdown, all of it</span></DropdownMenuItem>
				<DropdownMenuItem onClick={() => hex(p.tx?.data, `${name}.${p.upgrade ? "upgrade" : "calldata"}.txt`)}>
					<SendHorizontal /> Transaction data <span className="ml-auto text-xs text-muted-foreground">{p.upgrade ? "upgradeToAndCall" : p.method === "create2" ? "salt + init" : p.method === "create3" ? "deployCreate3" : "init"}</span>
				</DropdownMenuItem>
				{!p.upgrade && (
					<>
						<DropdownMenuItem onClick={() => hex(p.initcode, `${name}.initcode.txt`)}><Binary /> Init code <span className="ml-auto text-xs text-muted-foreground">bytecode + args</span></DropdownMenuItem>
						<DropdownMenuItem disabled={!p.argsEncoded || p.argsEncoded === "0x"} onClick={() => hex(p.argsEncoded, `${name}.constructor-args.txt`)}>
							<Parentheses /> Constructor args <span className="ml-auto text-xs text-muted-foreground">ABI-encoded</span>
						</DropdownMenuItem>
					</>
				)}
				<DropdownMenuSeparator />
				<DropdownMenuLabel className="text-xs text-muted-foreground">{contract.name}</DropdownMenuLabel>
				<DropdownMenuItem onClick={() => fetchFile("/api/abi", `${contract.name}.abi.json`)}><Braces /> ABI <span className="ml-auto text-xs text-muted-foreground">JSON</span></DropdownMenuItem>
				<DropdownMenuItem onClick={() => save("selectors", saveSelectors)}><Fingerprint /> Selectors <span className="ml-auto text-xs text-muted-foreground">JSON</span></DropdownMenuItem>
				<DropdownMenuItem onClick={() => fetchFile("/api/artifact", `${contract.name}.json`)}><Hammer /> Forge artifact <span className="ml-auto text-xs text-muted-foreground">ABI, bytecode</span></DropdownMenuItem>
				<DropdownMenuItem onClick={() => fetchFile("/api/standard-json", `${contract.name}.standard-input.json`)}>
					<ShieldCheck /> Standard JSON input <span className="ml-auto text-xs text-muted-foreground">for verifying</span>
				</DropdownMenuItem>
			</DropdownMenuContent>
		</DropdownMenu>
	);
}

function Action({ phase, ready, label, verb = "Deploy", onDeploy, onAgain, onShowErrors, hasLocalErrors, onChain, onRecord }: {
	phase: Phase;
	ready: boolean;
	label?: string;
	verb?: "Deploy" | "Upgrade";
	/** already deployed at its CREATE2 address with no record: record it (no wallet needed) */
	onChain?: boolean;
	onRecord(): void;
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
			<div className="grid justify-items-center gap-1 rounded-lg bg-primary/10 px-3 py-3 text-sm">
				<span className="flex items-center gap-2 font-medium text-primary">
					<Loader2 className="size-4 animate-spin" /> Waiting for confirmation…
				</span>
				{/* hash centered under the title; "tx" and the copy button hang on either side */}
				<span className="grid h-6 w-full grid-cols-[1fr_auto_1fr] items-center gap-1 text-xs leading-none text-muted-foreground">
					<span className="justify-self-end">tx</span>
					{href ? (
						<a className="font-mono underline-offset-2 hover:underline" href={href} target="_blank" rel="noreferrer">{shortAddr(phase.hash)}</a>
					) : (
						<span className="font-mono">{shortAddr(phase.hash)}</span>
					)}
					<CopyButton text={phase.hash} className="justify-self-start" />
				</span>
			</div>
		);
	} else if (phase.kind === "done") {
		main = <Button size="lg" variant="outline" className="w-full" onClick={onAgain}><Rocket /> Deploy another</Button>;
	} else if (onChain) {
		main = <Button size="lg" className="w-full" onClick={onRecord}><BookCheck /> Record {label}</Button>;
	} else if (!w.account) {
		// no wallet installed: the alert at the top of the preview says so
		main = w.wallets.length ? <WalletMenu big /> : <Button size="lg" className="w-full" disabled><Rocket /> Deploy</Button>;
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
				<Rocket /> {realMainnet ? (verb === "Upgrade" ? "Upgrade on mainnet" : "Deploy to mainnet") : label ? `${verb} ${label}` : verb}
			</Button>
		);
	}
	return (
		<div className="grid gap-2">
			{main}
			{phase.kind === "error" && <p className="rounded-md bg-destructive/10 px-3 py-2 text-sm text-destructive">{phase.message}</p>}
		</div>
	);
}

/** A full-width preview row for long values like addresses: the label on top, or beside it when the panel is wide (below the form). */
function Block({ icon, label, note, action, children }: { icon?: React.ReactNode; label: React.ReactNode; note?: React.ReactNode; action?: React.ReactNode; children: React.ReactNode }) {
	return (
		<div className="@container text-sm">
			<div className="grid gap-1 @xl:grid-cols-[auto_1fr] @xl:items-center @xl:gap-3">
				<div className="flex items-center gap-1.5 [&_svg]:size-3.5">
					{icon}
					<span>{label}</span>
					{note && <span className="text-xs text-muted-foreground">· {note}</span>}
					{action && <span className="ml-auto">{action}</span>}
				</div>
				<div className="min-w-0">{children}</div>
			</div>
		</div>
	);
}

/** "0.0009 (max 0.0010)"; the max is left out when it's no different, or the value is tiny ("<…"). */
function WithMax({ value, max, unit = "", className }: { value: string; max: string; unit?: string; className?: string }) {
	const showMax = max !== value && !value.startsWith("<");
	return (
		<span>
			<span className={className}>{value}{unit}</span>
			{showMax && <span className="text-muted-foreground"> (max {max}{unit})</span>}
		</span>
	);
}
