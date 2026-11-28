import type { Address, Hex } from "viem";
import { formatEther, formatGwei } from "viem";
import type { Candidates, ContractInfo, Deployment, PrepareInput, PrepareResult, Session, Verifier, VerifyJob } from "./api.ts";
import { api, ApiError, hasToken } from "./api.ts";
import { debounce, h, replace, shortAddr, store } from "./dom.ts";
import type { FormCtx } from "./form.ts";
import { buildForm } from "./form.ts";
import { addDevWallet, connect, disconnect, discover, isUserRejection, onWallet, sendTransaction, setCodeCheck, switchChain, wallet } from "./wallet.ts";

// Used to preview before a wallet is connected (CREATE2 only; the sender doesn't affect the address).
const PREVIEW_SENDER: Address = "0x0000000000000000000000000000000000000001";

type Category = ContractInfo["category"];
type Phase =
	| { kind: "idle" }
	| { kind: "signing" }
	| { kind: "pending"; hash: Hex }
	| { kind: "done"; record: Deployment }
	| { kind: "error"; message: string };

const state = {
	session: undefined as Session | undefined,
	contracts: [] as ContractInfo[],
	deployments: [] as Deployment[],
	tab: "deploy" as "deploy" | "deployments",
	query: store.get<string>("query") ?? "",
	categories: new Set<Category>(store.get<Category[]>("categories") ?? ["src"]),
	selected: undefined as string | undefined,
	preview: undefined as PrepareResult | undefined,
	previewSender: undefined as Address | undefined,
	previewing: false,
	phase: { kind: "idle" } as Phase,
	jobs: [] as VerifyJob[],
};

const VERIFIER_NAMES: Record<Verifier, string> = { etherscan: "Etherscan", sourcify: "Sourcify" };
const verifyAfter: Partial<Record<Verifier, HTMLInputElement>> = {};

let form: ReturnType<typeof buildForm> | undefined;
let refreshers: (() => void)[] = [];
const candidateCache = new Map<string, Promise<Candidates>>();

const opts = {
	label: h("input", { type: "text", class: "input", spellcheck: "false", autocomplete: "off" }),
	version: h("input", { type: "text", class: "input narrow", inputmode: "numeric", autocomplete: "off" }),
	value: h("input", { type: "text", class: "input mono", placeholder: "0, 1.5 ether, 1e18 (wei)", autocomplete: "off" }),
	salt: h("input", { type: "text", class: "input mono", placeholder: "default: keccak256(abi.encode(label, version))", autocomplete: "off" }),
	create2: h("input", { type: "radio", name: "method", checked: true }),
	create: h("input", { type: "radio", name: "method" }),
};

// ---------- elements ----------

const root = document.getElementById("app")!;
const headerEl = h("header", { class: "top" });
const bannerEl = h("div", { class: "banner", hidden: true });
const listEl = h("div", { class: "contract-list" });
const mainEl = h("main", { class: "detail" });
const deploymentsEl = h("section", { class: "deployments" });
const searchEl = h("input", { type: "search", class: "input", placeholder: "Search contracts", value: state.query });
const catsEl = h("div", { class: "cats" });
const previewEl = h("div", { class: "preview" });
const actionEl = h("div", { class: "actions" });
const sidebar = h("aside", { class: "sidebar" }, searchEl, catsEl, listEl);
const deployView = h("div", { class: "deploy-view" }, sidebar, mainEl);

// ---------- helpers ----------

const chain = () => state.session!.chain;
const symbol = () => chain().nativeCurrency.symbol;
const explorerLink = (kind: "address" | "tx", v: string, text = v) =>
	chain().explorer ? h("a", { href: `${chain().explorer}/${kind}/${v}`, target: "_blank", rel: "noreferrer", class: "mono" }, text) : h("span", { class: "mono" }, text);
const fmtEth = (wei: string | bigint) => {
	const n = BigInt(wei);
	if (n === 0n) return `0 ${symbol()}`;
	if (n < 10n ** 12n) return `${formatGwei(n)} gwei`; // below 0.000001: 6 decimals would show 0
	const [w, f = ""] = formatEther(n).split(".");
	const frac = f.slice(0, 6).replace(/0+$/, "");
	return `${w}${frac ? "." + frac : ""} ${symbol()}`;
};
const selectedContract = () => state.contracts.find((c) => c.id === state.selected);
const wrongChain = () => wallet.account !== undefined && wallet.chainId !== chain().id;
const copyBtn = (text: string) =>
	h("button", { type: "button", class: "icon-btn", title: "copy", onClick: (e: Event) => {
		void navigator.clipboard?.writeText(text);
		(e.currentTarget as HTMLElement).textContent = "✓";
	} }, "⧉");

function candidates(internalType: string) {
	let p = candidateCache.get(internalType);
	if (!p) {
		p = api<Candidates>(`/api/candidates?type=${encodeURIComponent(internalType)}`);
		candidateCache.set(internalType, p);
	}
	return p;
}

async function refreshDeployments() {
	state.deployments = await api<Deployment[]>("/api/deployments");
	state.contracts = await api<ContractInfo[]>("/api/contracts");
	candidateCache.clear();
	refreshers.forEach((fn) => fn());
	renderList();
	renderDeployments();
	renderHeader();
}

// ---------- header ----------

function renderHeader() {
	const s = state.session!;
	const c = s.chain;
	const dev = wallet.current?.dev;
	const walletEl = wallet.account && dev
		? h("div", { class: "wallet" },
				h("span", { class: "tag" }, "anvil account"),
				h("select", { class: "input mono account-select", title: "anvil's unlocked test accounts", onChange: (e: Event) => dev.select((e.target as HTMLSelectElement).value as Address) },
					dev.accounts.map((a, i) => h("option", { value: a, selected: a === wallet.account }, `#${i} ${shortAddr(a)}`))))
		: wallet.account
		? h("div", { class: "wallet" },
				wallet.current?.info.icon && h("img", { src: wallet.current.info.icon, alt: "", class: "wallet-icon" }),
				h("span", { class: "mono", title: wallet.account }, shortAddr(wallet.account)),
				wallet.smartAccount && h("span", { class: "tag" }, "smart account"),
				h("button", { type: "button", class: "btn small ghost", onClick: () => disconnect() }, "Disconnect"))
		: walletPicker();
	replace(headerEl,
		h("div", { class: "brand" }, "quench"),
		h("div", { class: `chain${s.anvil ? " anvil" : c.id === 1 ? " mainnet" : c.testnet ? " testnet" : ""}`, title: s.anvil ? `anvil at ${s.rpc.url}${s.anvil.fork ? `, forked at block ${s.anvil.forkBlock}` : ""}` : `RPC: ${s.rpc.url} (${s.rpc.source})` },
			h("span", { class: "dot" }), c.name, h("span", { class: "dim" }, ` · ${c.id}`)),
		h("nav", { class: "tabs" },
			tabBtn("deploy", "Deploy"),
			tabBtn("deployments", `Deployments${state.deployments.length ? ` (${state.deployments.length})` : ""}`)),
		h("div", { class: "spacer" }),
		walletEl,
	);
	if (wrongChain()) {
		bannerEl.hidden = false;
		replace(bannerEl,
			`Your wallet is on chain ${wallet.chainId}; quench is deploying to ${c.name} (${c.id}). `,
			h("button", { type: "button", class: "btn small", onClick: () => switchChain(c).catch((e) => alert(e.message)) }, `Switch to ${c.name}`));
	} else bannerEl.hidden = true;
}

function tabBtn(tab: typeof state.tab, text: string) {
	return h("button", { type: "button", class: `tab${state.tab === tab ? " active" : ""}`, onClick: () => {
		state.tab = tab;
		renderTab();
	} }, text);
}

function walletPicker() {
	if (!wallet.wallets.length) return h("span", { class: "dim small" }, "No browser wallet found");
	const menu = h("div", { class: "menu", hidden: true },
		wallet.wallets.map((w) => h("button", { type: "button", class: "menu-item", onClick: () => {
			menu.hidden = true;
			connect(w).catch((e) => !isUserRejection(e) && alert(e.message));
		} }, w.info.icon && h("img", { src: w.info.icon, alt: "", class: "wallet-icon" }), w.info.name)));
	return h("div", { class: "wallet-picker" },
		h("button", { type: "button", class: "btn primary small", onClick: () => {
			if (wallet.wallets.length === 1) connect(wallet.wallets[0]!).catch((e) => !isUserRejection(e) && alert(e.message));
			else menu.hidden = !menu.hidden;
		} }, "Connect wallet"),
		menu);
}

function renderTab() {
	deployView.hidden = state.tab !== "deploy";
	deploymentsEl.hidden = state.tab !== "deployments";
	renderHeader();
}

// ---------- contract list ----------

const CATS: Category[] = ["src", "lib", "test", "script", "other"];

function renderList() {
	const q = state.query.toLowerCase();
	const present = new Set(state.contracts.filter((c) => c.deployable).map((c) => c.category));
	replace(catsEl, CATS.filter((c) => present.has(c)).map((c) =>
		h("label", { class: `cat${state.categories.has(c) ? " on" : ""}` },
			h("input", { type: "checkbox", checked: state.categories.has(c), onChange: (e: Event) => {
				if ((e.target as HTMLInputElement).checked) state.categories.add(c);
				else state.categories.delete(c);
				store.set("categories", [...state.categories]);
				renderList();
			} }), c)));
	const list = state.contracts.filter((c) =>
		c.deployable && state.categories.has(c.category) && (!q || c.name.toLowerCase().includes(q) || c.path.toLowerCase().includes(q)));
	const byPath = new Map<string, ContractInfo[]>();
	for (const c of list) byPath.set(c.path, [...(byPath.get(c.path) ?? []), c]);
	replace(listEl,
		list.length ? [...byPath].map(([path, cs]) =>
			h("div", { class: "group" },
				h("div", { class: "group-path", title: path }, path),
				cs.map((c) => h("button", { type: "button", class: `item${c.id === state.selected ? " active" : ""}${c.blocked ? " blocked" : ""}`, title: c.blocked ?? c.id, onClick: () => select(c.id) },
					h("span", null, c.name),
					c.deployments > 0 && h("span", { class: "count", title: `${c.deployments} deployment(s) on this chain` }, String(c.deployments))))))
			: h("div", { class: "empty" }, state.contracts.length ? "No matching contracts" : "No contracts built"));
}

// ---------- detail ----------

function select(id: string) {
	saveDraft();
	state.selected = id;
	state.preview = undefined;
	state.phase = { kind: "idle" };
	store.set("selected", id);
	renderList();
	renderDetail();
	schedulePreview();
}

function draftKey() {
	return `draft:${chain().id}:${state.selected}`;
}

function saveDraft() {
	if (!form || !state.selected) return;
	store.set(draftKey(), {
		args: form.get(),
		label: opts.label.value,
		version: opts.version.value,
		value: opts.value.value,
		salt: opts.salt.value,
		method: opts.create.checked ? "create" : "create2",
	});
}

function renderDetail() {
	const c = selectedContract();
	refreshers = [];
	if (!c) {
		form = undefined;
		replace(mainEl, h("div", { class: "empty big" }, state.contracts.some((c) => c.deployable) ? "Pick a contract to deploy" : "No deployable contracts in this project"));
		return;
	}
	const inputs = c.ctor?.inputs ?? [];
	const ctx: FormCtx = {
		candidates,
		me: () => wallet.account,
		changed: () => {
			saveDraft();
			schedulePreview();
		},
		onRefresh: (fn) => refreshers.push(fn),
	};
	form = buildForm(inputs, ctx);
	const payable = c.ctor?.stateMutability === "payable";
	opts.label.placeholder = c.name;
	const draft = store.get<{ args: unknown[]; label: string; version: string; value: string; salt: string; method: string }>(draftKey());
	opts.label.value = draft?.label ?? "";
	opts.version.value = draft?.version ?? "";
	opts.value.value = draft?.value ?? "";
	opts.salt.value = draft?.salt ?? "";
	opts.create.checked = draft?.method === "create";
	opts.create2.checked = !opts.create.checked;
	if (draft?.args) form.set(draft.args);
	opts.create2.disabled = !state.session!.create2;
	if (!state.session!.create2) opts.create.checked = true;
	opts.create.disabled = !!wallet.smartAccount;

	const advanced = h("details", { class: "advanced", open: !!(draft?.salt || draft?.method === "create") },
		h("summary", null, "Advanced"),
		h("div", { class: "row" },
			h("label", { class: "radio" }, opts.create2, "CREATE2 ", h("span", { class: "dim" }, "via the deterministic deployer")),
			h("label", { class: "radio" }, opts.create, "CREATE ", h("span", { class: "dim" }, "(EOA only; address depends on nonce)"))),
		h("label", { class: "opt", hidden: opts.create.checked }, h("span", null, "Salt"), opts.salt));

	replace(mainEl,
		h("div", { class: "detail-head" },
			h("h1", null, c.name),
			h("div", { class: "dim mono small" }, c.path, " · solc ", c.compiler.split("+")[0]),
			c.blocked && h("div", { class: "notice error" }, c.blocked)),
		h("section", { class: "card" },
			h("h2", null, "Constructor"),
			inputs.length ? form.el : h("div", { class: "dim" }, "No constructor arguments."),
			payable && h("label", { class: "opt" }, h("span", null, `Value (${symbol()})`), opts.value)),
		h("section", { class: "card" },
			h("h2", null, "Record as"),
			h("div", { class: "row" },
				h("label", { class: "opt grow" }, h("span", null, "Label"), opts.label),
				h("label", { class: "opt" }, h("span", null, "Version"), opts.version)),
			state.session!.anvil
				? h("div", { class: "dim small" }, "On anvil, records are kept in a temp folder until quench exits (not saved to deployments/).")
				: h("div", { class: "dim small" }, "Saved to ", h("span", { class: "mono", id: "record-path" }, recordPath())),
			verifyAfterRow(),
			advanced),
		h("section", { class: "card preview-card" }, h("h2", null, "Preview"), previewEl, actionEl),
	);
	renderPreview();
}

function recordPath() {
	const label = opts.label.value.trim() || selectedContract()?.name || "";
	const v = opts.version.value.trim() || String(state.preview?.version ?? "N");
	return `deployments/${chain().id}/${label}/v${v}.json`;
}

for (const el of [opts.label, opts.version, opts.value, opts.salt]) {
	el.addEventListener("input", () => {
		saveDraft();
		const rp = document.getElementById("record-path");
		if (rp) rp.textContent = recordPath();
		schedulePreview();
	});
}
for (const el of [opts.create, opts.create2]) {
	el.addEventListener("change", () => {
		saveDraft();
		renderDetail();
		schedulePreview();
	});
}

// ---------- verification ----------

function verifyAfterRow() {
	const vs = state.session!.verifiers;
	if (Object.values(vs).every((why) => why)) return null;
	const saved = store.get<Verifier[]>("verifyAfter") ?? [];
	return h("div", { class: "row verify-row" },
		h("span", { class: "dim small" }, "Verify after deploy:"),
		(Object.keys(vs) as Verifier[]).map((v) => {
			const box = (verifyAfter[v] ??= h("input", { type: "checkbox", onChange: () => {
				store.set("verifyAfter", (Object.keys(verifyAfter) as Verifier[]).filter((k) => verifyAfter[k]!.checked));
			} }));
			box.checked = !vs[v] && saved.includes(v);
			box.disabled = !!vs[v];
			return h("label", { class: "radio", title: vs[v] ?? "" }, box, VERIFIER_NAMES[v]);
		}));
}

function upsertJob(job: VerifyJob) {
	const i = state.jobs.findIndex((j) => j.label === job.label && j.version === job.version && j.verifier === job.verifier);
	if (i >= 0) state.jobs[i] = job;
	else state.jobs.push(job);
}

async function verify(d: { label: string; version: number }, verifier: Verifier) {
	try {
		upsertJob(await api<VerifyJob>("/api/verify", { label: d.label, version: d.version, verifier }));
	} catch (err) {
		upsertJob({ label: d.label, version: d.version, verifier, status: "failed", output: (err as Error).message, startedAt: Date.now() });
	}
	renderVerifyViews();
	void pollJobs();
}

let polling = false;
async function pollJobs() {
	if (polling) return;
	polling = true;
	try {
		while (state.jobs.some((j) => j.status === "running")) {
			await new Promise((r) => setTimeout(r, 2000));
			const before = state.jobs.filter((j) => j.status === "verified").length;
			state.jobs = await api<VerifyJob[]>("/api/verify");
			if (state.jobs.filter((j) => j.status === "verified").length !== before) await refreshDeployments();
			renderVerifyViews();
		}
	} finally {
		polling = false;
	}
}

function renderVerifyViews() {
	renderDeployments();
	if (state.phase.kind === "done") renderPreview();
}

function verifyCell(d: Deployment) {
	const vs = state.session!.verifiers;
	const cur = state.deployments.find((x) => x.label === d.label && x.version === d.version) ?? d;
	const items = (Object.keys(vs) as Verifier[]).flatMap((v) => {
		const job = state.jobs.find((j) => j.label === d.label && j.version === d.version && j.verifier === v);
		if (cur.verified[v]) return [h("span", { class: "vstat ok", title: job?.output ?? "" }, "✓ ", VERIFIER_NAMES[v])];
		if (job?.status === "running") return [h("span", { class: "vstat" }, h("span", { class: "spinner" }), VERIFIER_NAMES[v])];
		const failed = job?.status === "failed";
		if (vs[v] || cur.readonly || cur.ephemeral) return failed ? [h("span", { class: "vstat err", title: job!.output }, "✗ ", VERIFIER_NAMES[v])] : [];
		return [h("button", { type: "button", class: `btn small${failed ? " retry" : ""}`, title: failed ? job!.output : `forge verify-contract --verifier ${v}`, onClick: () => verify(d, v) },
			failed ? `✗ retry ${VERIFIER_NAMES[v]}` : `Verify on ${VERIFIER_NAMES[v]}`)];
	});
	return items.length ? h("span", { class: "vcell" }, items) : h("span", { class: "dim" }, "—");
}

// ---------- preview ----------

let previewSeq = 0;

function prepareInput(from: Address): PrepareInput {
	const v = opts.version.value.trim();
	return {
		contract: state.selected!,
		args: form?.get() ?? [],
		value: opts.value.value.trim() || undefined,
		label: opts.label.value.trim() || undefined,
		version: v ? Number(v) : undefined,
		method: opts.create.checked ? "create" : "create2",
		salt: opts.create.checked ? undefined : opts.salt.value.trim() || undefined,
		from,
	};
}

const schedulePreview = debounce(() => void runPreview(), 300);

async function runPreview() {
	const c = selectedContract();
	if (!c || !form) return;
	if (state.phase.kind === "signing" || state.phase.kind === "pending") return;
	if (state.phase.kind !== "idle") state.phase = { kind: "idle" };
	const seq = ++previewSeq;
	const localErrors = form.errors();
	if (localErrors.length) {
		state.preview = undefined;
		state.previewing = false;
		renderPreview(localErrors);
		return;
	}
	const from = wallet.account ?? (opts.create.checked ? undefined : PREVIEW_SENDER);
	if (!from) {
		state.preview = undefined;
		renderPreview([], "Connect a wallet to preview a CREATE deployment.");
		return;
	}
	state.previewing = true;
	renderPreview();
	try {
		const result = await api<PrepareResult>("/api/prepare", prepareInput(from));
		if (seq !== previewSeq) return;
		state.preview = result;
		state.previewSender = from;
		form.clearErrors();
		for (const e of result.errors) if (e.path) form.showError(e.path, e.message);
	} catch (err) {
		if (seq !== previewSeq) return;
		state.preview = { ok: false, warnings: [], errors: [{ message: (err as Error).message }] };
	}
	state.previewing = false;
	const rp = document.getElementById("record-path");
	if (rp) rp.textContent = recordPath();
	renderPreview();
}

function renderPreview(localErrors: string[] = [], note?: string) {
	const p = state.preview;
	const phase = state.phase;
	const rows: HTMLElement[] = [];
	const kv = (k: string, ...v: (Node | string | false | undefined)[]) => h("div", { class: "kv" }, h("span", { class: "k" }, k), h("span", { class: "v" }, ...v));

	if (phase.kind === "done") {
		const r = phase.record;
		rows.push(h("div", { class: "notice ok" }, h("b", null, `${r.label} v${r.version}`), " deployed"),
			kv("Address", explorerLink("address", r.address), copyBtn(r.address)),
			kv("Transaction", explorerLink("tx", r.transactionHash, shortAddr(r.transactionHash))),
			kv("Record", r.ephemeral ? h("span", { class: "dim", title: r.file }, "temp (anvil)") : h("span", { class: "mono" }, r.file)));
		if (!state.session!.anvil) rows.push(kv("Verify", verifyCell(r)));
	} else if (localErrors.length) {
		const missing = localErrors.filter((e) => e.endsWith(": required"));
		const invalid = localErrors.filter((e) => !e.endsWith(": required"));
		if (missing.length) {
			rows.push(h("div", { class: "dim" }, `Needs ${missing.map((e) => e.slice(0, -": required".length)).join(", ")}`));
		}
		for (const e of invalid.slice(0, 4)) rows.push(h("div", { class: "notice error" }, e));
	} else if (note) {
		rows.push(h("div", { class: "dim" }, note));
	} else if (!p) {
		rows.push(h("div", { class: "dim" }, state.previewing ? "Simulating…" : "—"));
	} else {
		const unplaced = p.errors.filter((e) => !e.path || !form?.showError(e.path, e.message));
		for (const e of unplaced) rows.push(h("div", { class: "notice error" }, e.message));
		if (p.predictedAddress) rows.push(kv("Address", h("span", { class: "mono" }, p.predictedAddress), copyBtn(p.predictedAddress)));
		if (p.label) rows.push(kv("Record", `${p.label} v${p.version}`));
		if (p.method) rows.push(kv("Method", p.method === "create2" ? "CREATE2" : "CREATE"));
		if (p.gas) rows.push(kv("Gas", BigInt(p.gas).toLocaleString("en-US")));
		if (p.fees) {
			const f = p.fees;
			rows.push(kv("Fee", f.baseFeePerGas ? `${trimGwei(BigInt(f.baseFeePerGas) + BigInt(f.maxPriorityFeePerGas ?? 0))} gwei` : `${trimGwei(f.maxFeePerGas)} gwei`,
				h("span", { class: "dim" }, ` (max ${trimGwei(f.maxFeePerGas)})`)));
		}
		if (p.cost) rows.push(kv("Cost", h("b", null, `~${fmtEth(p.cost.likely)}`), h("span", { class: "dim" }, ` (max ${fmtEth(p.cost.max)})`)));
		if (p.tx && BigInt(p.tx.value) > 0n) rows.push(kv("Value", fmtEth(p.tx.value)));
		if (p.tx) rows.push(kv("Calldata", `${(p.tx.data.length - 2) / 2} bytes`));
		for (const w of p.warnings) rows.push(h("div", { class: "notice warn" }, w));
		if (state.previewSender === PREVIEW_SENDER && p.ok) rows.push(h("div", { class: "dim small" }, "Simulated without a wallet; connect one to deploy."));
		if (state.previewing) rows.push(h("div", { class: "dim small" }, "Updating…"));
	}
	replace(previewEl, rows);
	renderAction();
}

function trimGwei(wei: string | bigint) {
	const g = Number(formatGwei(BigInt(wei)));
	return g >= 100 ? g.toFixed(0) : g >= 1 ? g.toFixed(2) : g.toPrecision(2);
}

function renderAction() {
	const phase = state.phase;
	const p = state.preview;
	const c = selectedContract();
	let button: HTMLElement;
	if (phase.kind === "signing") button = h("button", { type: "button", class: "btn primary big", disabled: true }, "Confirm in your wallet…");
	else if (phase.kind === "pending") {
		button = h("div", { class: "pending" }, h("span", { class: "spinner" }), "Waiting for confirmation… ", explorerLink("tx", phase.hash, shortAddr(phase.hash)));
	} else if (phase.kind === "done") {
		button = h("button", { type: "button", class: "btn big", onClick: () => {
			state.phase = { kind: "idle" };
			opts.version.value = "";
			saveDraft();
			renderDetail();
			schedulePreview();
		} }, "Deploy another");
	} else if (!wallet.account) {
		button = walletPicker();
	} else if (wrongChain()) {
		button = h("button", { type: "button", class: "btn primary big", onClick: () => switchChain(chain()).catch((e) => alert(e.message)) }, `Switch wallet to ${chain().name}`);
	} else {
		const ready = !!p?.ok && !state.previewing && state.previewSender === wallet.account;
		const realMainnet = chain().id === 1 && !state.session!.anvil;
		button = h("button", { type: "button", class: `btn primary big${realMainnet ? " danger" : ""}`, disabled: !ready || !c, onClick: deploy },
			p?.label ? `Deploy ${p.label} v${p.version}${realMainnet ? " to mainnet" : ""}` : "Deploy");
	}
	replace(actionEl, button, phase.kind === "error" && h("div", { class: "notice error" }, phase.message));
}

async function deploy() {
	if (!wallet.account || !state.selected) return;
	const from = wallet.account;
	state.phase = { kind: "signing" };
	renderAction();
	try {
		// fresh prepare right before signing, so fees, nonce and version are current
		const p = await api<PrepareResult>("/api/prepare", prepareInput(from));
		state.preview = p;
		state.previewSender = from;
		if (!p.ok || !p.tx || !p.prepareId) {
			state.phase = { kind: "idle" };
			renderPreview();
			return;
		}
		const hash = await sendTransaction({ to: p.tx.to, data: p.tx.data, value: BigInt(p.tx.value) });
		state.phase = { kind: "pending", hash };
		renderAction();
		const { record } = await api<{ record: Deployment }>("/api/submitted", { prepareId: p.prepareId, txHash: hash });
		state.phase = { kind: "done", record };
		opts.version.value = "";
		saveDraft();
		renderPreview();
		await refreshDeployments();
		for (const v of Object.keys(verifyAfter) as Verifier[]) {
			if (verifyAfter[v]!.checked && !verifyAfter[v]!.disabled) void verify(record, v);
		}
	} catch (err) {
		state.phase = isUserRejection(err)
			? { kind: "idle" }
			: { kind: "error", message: err instanceof ApiError ? err.message : (err as Error).message.split("\n")[0]! };
		renderPreview();
	}
}

// ---------- deployments tab ----------

function renderDeployments() {
	const rows = [...state.deployments].sort((a, b) => b.block - a.block || a.label.localeCompare(b.label));
	replace(deploymentsEl,
		h("h1", null, `Deployments on ${chain().name}`),
		rows.length
			? h("table", { class: "table" },
					h("thead", null, h("tr", null, ["Label", "Version", "Address", "Contract", "Deployed", "Method", "Verified"].map((t) => h("th", null, t)))),
					h("tbody", null, rows.map((d) => h("tr", null,
						h("td", null, h("b", null, d.label), d.readonly && h("span", { class: "tag", title: "from the real chain's records" }, "real"), d.ephemeral && h("span", { class: "tag" }, "anvil")),
						h("td", null, `v${d.version}`),
						h("td", null, explorerLink("address", d.address, shortAddr(d.address)), copyBtn(d.address)),
						h("td", { class: "mono small", title: d.artifact }, d.artifact.split(":").at(-1)),
						h("td", { title: `block ${d.block}` }, new Date(d.timestamp).toLocaleString()),
						h("td", null, d.method.toUpperCase()),
						h("td", null, verifyCell(d))))))
			: h("div", { class: "empty" }, "Nothing deployed on this chain yet."));
}

// ---------- boot ----------

async function boot() {
	if (!hasToken()) {
		replace(root, h("div", { class: "empty big" }, "Open quench with the full URL printed in your terminal (it includes an access token)."));
		return;
	}
	try {
		state.session = await api<Session>("/api/session");
		[state.contracts, state.deployments] = await Promise.all([api<ContractInfo[]>("/api/contracts"), api<Deployment[]>("/api/deployments")]);
	} catch (err) {
		replace(root, h("div", { class: "empty big" }, `Can't reach quench: ${(err as Error).message}. Is it still running?`));
		return;
	}
	document.title = `quench · ${chain().name}`;
	replace(root, headerEl, bannerEl, deployView, deploymentsEl);
	searchEl.addEventListener("input", () => {
		state.query = searchEl.value;
		store.set("query", state.query);
		renderList();
	});
	setCodeCheck(async (a) => (await api<{ contract: boolean }>(`/api/code?address=${a}`)).contract);
	onWallet(() => {
		renderHeader();
		opts.create.disabled = !!wallet.smartAccount;
		refreshers.forEach((fn) => fn());
		schedulePreview();
		renderAction();
	});
	state.jobs = await api<VerifyJob[]>("/api/verify").catch(() => []);
	void pollJobs();
	const anvil = state.session.anvil;
	discover({ reconnect: !anvil });
	if (anvil) {
		await addDevWallet(anvil.accounts, async (method, params) => {
			const res = await api<{ result?: unknown; error?: { code: number; message: string } }>("/api/dev/rpc", { method, params });
			if (res.error) throw Object.assign(new Error(res.error.message), res.error);
			return res.result;
		}).catch((e) => console.error(e));
	}
	const last = store.get<string>("selected");
	state.selected = state.contracts.some((c) => c.id === last && c.deployable) ? last : undefined;
	renderTab();
	renderList();
	renderDetail();
	renderDeployments();
	schedulePreview();
}

void boot();
