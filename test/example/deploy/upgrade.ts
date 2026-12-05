// A plan that deploys Box behind a proxy, then upgrades it to BoxV2. An upgrade usually comes
// later, in a plan of its own: `.upgrade("box", "Box", "BoxV2", …)` finds the proxy in the records.
// From the quench repo:
//   bun run try test/example/deploy/upgrade.ts --anvil --dry
import { plan } from "quench";

export default plan()
	.deploy("box", "Box", [], ({ wallet }) => ({ proxy: { args: [wallet, 42] } }))
	// BoxV2 is deployed as BoxImpl v2, then the proxy's upgradeToAndCall points at it and calls migrate(5)
	.upgrade("boxV2", "Box", "BoxV2", { call: "migrate", args: [5] })
	// boxV2 is the same proxy, with BoxV2's functions
	.call("increment", ({ boxV2 }) => boxV2.increment())
	.compute("value", ({ boxV2 }) => boxV2.value());
