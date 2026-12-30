// @ts-ignore
import { ethers, upgrades, network } from "hardhat";

/**
 * Prepares a StakingVault upgrade that seeds availableLiquidity in the same call (initializeLiquidity).
 * Deploys the implementation only; the Safe schedules the printed calldata on the timelock and anyone
 * executes it after the delay. The liquidity limit applies as soon as the upgrade executes.
 *
 * UPDATER is Pulse's NAV signer on that chain: HastraNavEngine.getUpdater().
 *
 * Usage:
 *   PROXY=<vault> TIMELOCK=<timelock> UPDATER=<NAV signer> \
 *   LIQUIDITY=<YLDS amount> | LIQUIDITY_URL=<Pulse liquidity endpoint> \
 *     npx hardhat run scripts/admin/prepare-liquidity-upgrade.ts --network sepolia
 */
async function main() {
  const { PROXY, TIMELOCK, LIQUIDITY, LIQUIDITY_URL, UPDATER } = process.env;
  if (!PROXY || !TIMELOCK || !UPDATER) throw new Error("PROXY, TIMELOCK and UPDATER env vars required");
  if (!LIQUIDITY === !LIQUIDITY_URL) throw new Error("set exactly one of LIQUIDITY or LIQUIDITY_URL");

  let human = LIQUIDITY;
  if (LIQUIDITY_URL) {
    const res = await fetch(LIQUIDITY_URL);
    if (!res.ok) throw new Error(`${LIQUIDITY_URL}: HTTP ${res.status}`);
    human = ((await res.json()) as { available_liquidity: string }).available_liquidity;
  }
  const seed = ethers.parseUnits(human!, 6);

  const Factory = await ethers.getContractFactory("StakingVault");
  try {
    await upgrades.forceImport(PROXY, Factory, { kind: "uups" });
  } catch (e: any) {
    if (!e.message?.includes("already registered") && !e.message?.includes("Found existing")) throw e;
  }
  const impl = (await upgrades.prepareUpgrade(PROXY, Factory, { redeployImplementation: "always" })) as string;

  const init = Factory.interface.encodeFunctionData("initializeLiquidity", [seed, ethers.getAddress(UPDATER)]);
  const upgrade = Factory.interface.encodeFunctionData("upgradeToAndCall", [impl, init]);

  const timelock = await ethers.getContractAt("TimelockController", TIMELOCK);
  const delay = await timelock.getMinDelay();
  const args = [PROXY, 0n, upgrade, ethers.ZeroHash, ethers.id(`liquidity-upgrade:${impl}`)] as const;

  console.log(`Network:        ${network.name}`);
  console.log(`Implementation: ${impl}`);
  console.log(`Seed:           ${human} YLDS (${seed})`);
  console.log(`Updater:        ${UPDATER}`);
  console.log(`Timelock:       ${TIMELOCK} (delay ${delay}s)`);
  console.log(`\n1. SCHEDULE: Safe -> timelock, value 0, data:\n${timelock.interface.encodeFunctionData("schedule", [...args, delay])}`);
  console.log(`\n2. EXECUTE: after the delay, any EOA -> timelock, value 0, data:\n${timelock.interface.encodeFunctionData("execute", [...args])}`);
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
