import { expect } from "chai";
import { ethers, upgrades } from "hardhat";
import { loadFixture, time } from "@nomicfoundation/hardhat-network-helpers";
import type { MockUSDC, YieldVault, StakingVault, MockFeedVerifier } from "../../typechain-types";

const FEED_ID = ethers.encodeBytes32String("TEST_FEED");
const usd = (n: string) => ethers.parseUnits(n, 6);

describe("StakingVault liquidity check", function () {
  // user1 and user2 each hold 1,000 wYLDS worth of shares at NAV 1.0; nothing has been published.
  async function deployFixture() {
    const [owner, updater, user1, user2] = await ethers.getSigners();

    const MockUSDC = await ethers.getContractFactory("MockUSDC");
    const usdc = await MockUSDC.deploy() as unknown as MockUSDC;

    const YieldVault = await ethers.getContractFactory("YieldVault");
    const yieldVault = await upgrades.deployProxy(YieldVault, [
      await usdc.getAddress(), "Wrapped YLDS", "wYLDS", owner.address, owner.address, ethers.ZeroAddress,
    ], { kind: "uups" }) as unknown as YieldVault;

    const StakingVault = await ethers.getContractFactory("StakingVault");
    const vault = await upgrades.deployProxy(StakingVault, [
      await yieldVault.getAddress(), "Prime Staked YLDS", "PRIME", owner.address, await yieldVault.getAddress(),
    ], { kind: "uups" }) as unknown as StakingVault;

    const MockFeedVerifier = await ethers.getContractFactory("MockFeedVerifier");
    const oracle = await MockFeedVerifier.deploy() as unknown as MockFeedVerifier;
    await oracle.setPrice(FEED_ID, ethers.parseEther("1"), await time.latest());
    await vault.grantRole(await vault.NAV_ORACLE_UPDATER_ROLE(), owner.address);
    await vault.setNavOracle(await oracle.getAddress(), FEED_ID);
    await vault.grantRole(await vault.LIQUIDITY_UPDATER_ROLE(), updater.address);

    for (const user of [user1, user2]) {
      await usdc.mint(user.address, usd("5000"));
      await usdc.connect(user).approve(await yieldVault.getAddress(), ethers.MaxUint256);
      await yieldVault.connect(user).deposit(usd("5000"), user.address);
      await yieldVault.connect(user).approve(await vault.getAddress(), ethers.MaxUint256);
      await vault.connect(user).deposit(usd("1000"), user.address);
    }

    return { vault, yieldVault, oracle, owner, updater, user1, user2 };
  }

  // Same, with 600 wYLDS published.
  async function publishedFixture() {
    const f = await deployFixture();
    await f.vault.connect(f.updater).updateAvailableLiquidity(usd("600"));
    return f;
  }

  it("starts at 0 and credits stakes before anything is published", async function () {
    const { vault, user1 } = await loadFixture(deployFixture);
    expect(await vault.availableLiquidity()).to.equal(usd("2000"));
    await vault.connect(user1).redeem(usd("1000"), user1.address, user1.address);
    expect(await vault.availableLiquidity()).to.equal(usd("1000"));
  });

  it("only lets LIQUIDITY_UPDATER_ROLE publish", async function () {
    const { vault, owner, updater } = await loadFixture(deployFixture);
    await expect(vault.connect(updater).updateAvailableLiquidity(usd("600")))
      .to.emit(vault, "AvailableLiquidityUpdated").withArgs(usd("2000"), usd("600"));
    await expect(vault.connect(owner).updateAvailableLiquidity(1))
      .to.be.revertedWithCustomError(vault, "AccessControlUnauthorizedAccount")
      .withArgs(owner.address, await vault.LIQUIDITY_UPDATER_ROLE());
  });

  it("records when liquidity was last published, and only then", async function () {
    const { vault, updater, user1 } = await loadFixture(deployFixture);
    expect(await vault.liquidityUpdatedAt()).to.equal(0);

    await vault.connect(updater).updateAvailableLiquidity(usd("600"));
    const first = await time.latest();
    expect(await vault.liquidityUpdatedAt()).to.equal(first);

    await time.increase(600);
    await vault.connect(user1).deposit(usd("100"), user1.address);
    await vault.connect(user1).redeem(usd("100"), user1.address, user1.address);
    expect(await vault.liquidityUpdatedAt()).to.equal(first);

    // Republishing the same value still marks it as fresh.
    await vault.connect(updater).updateAvailableLiquidity(usd("600"));
    expect(await vault.liquidityUpdatedAt()).to.equal(await time.latest());
    expect(await vault.liquidityUpdatedAt()).to.be.greaterThan(first);
  });

  for (const method of ["redeem", "withdraw"] as const) {
    it(`${method}: reverts one unit above the limit and succeeds at the limit`, async function () {
      const { vault, yieldVault, user1 } = await loadFixture(publishedFixture);
      await expect(vault.connect(user1)[method](usd("600") + 1n, user1.address, user1.address))
        .to.be.revertedWithCustomError(vault, "InsufficientLiquidity")
        .withArgs(usd("600") + 1n, usd("600"));
      expect(await vault.balanceOf(user1.address)).to.equal(usd("1000"));
      expect(await vault.availableLiquidity()).to.equal(usd("600"));

      await expect(vault.connect(user1)[method](usd("600"), user1.address, user1.address))
        .to.changeTokenBalance(yieldVault, user1, usd("600"));
      expect(await vault.availableLiquidity()).to.equal(0);
    });
  }

  it("shares one limit across holders between updates", async function () {
    const { vault, updater, user1, user2 } = await loadFixture(publishedFixture);
    await vault.connect(user1).redeem(usd("400"), user1.address, user1.address);
    await expect(vault.connect(user2).redeem(usd("400"), user2.address, user2.address))
      .to.be.revertedWithCustomError(vault, "InsufficientLiquidity").withArgs(usd("400"), usd("200"));

    await vault.connect(updater).updateAvailableLiquidity(usd("400"));
    await vault.connect(user2).redeem(usd("400"), user2.address, user2.address);
  });

  it("does not let a stake/unstake loop use up the limit", async function () {
    const { vault, user1 } = await loadFixture(publishedFixture);
    for (let i = 0; i < 3; i++) {
      await vault.connect(user1).deposit(usd("600"), user1.address);
      expect(await vault.availableLiquidity()).to.equal(usd("1200"));
      await vault.connect(user1).redeem(usd("600"), user1.address, user1.address);
      expect(await vault.availableLiquidity()).to.equal(usd("600"));
    }
  });

  it("limits wYLDS paid out, not shares, when NAV is above 1", async function () {
    const { vault, oracle, user1 } = await loadFixture(publishedFixture);
    await oracle.setPrice(FEED_ID, ethers.parseEther("1.25"), await time.latest());
    // 600 wYLDS / 1.25 = 480 shares
    expect(await vault.maxRedeem(user1.address)).to.equal(usd("480"));
    expect(await vault.maxWithdraw(user1.address)).to.equal(usd("600"));
    await expect(vault.connect(user1).redeem(usd("500"), user1.address, user1.address))
      .to.be.revertedWithCustomError(vault, "InsufficientLiquidity").withArgs(usd("625"), usd("600"));
  });

  it("maxRedeem is always redeemable when NAV does not divide evenly", async function () {
    const { vault, oracle, user1 } = await loadFixture(publishedFixture);
    await oracle.setPrice(FEED_ID, 1755175756913737033n, await time.latest());
    const max = await vault.maxRedeem(user1.address);
    expect(max).to.be.lessThan(usd("1000"));
    await vault.connect(user1).redeem(max, user1.address, user1.address);
    expect(await vault.availableLiquidity()).to.be.lessThanOrEqual(2n);
  });

  it("a redeem paying exactly the limit succeeds when NAV does not divide evenly", async function () {
    const { vault, yieldVault, oracle, user1 } = await loadFixture(publishedFixture);
    await oracle.setPrice(FEED_ID, ethers.parseEther("1.1"), await time.latest());

    const shares = 545_454_546n; // pays exactly 600
    expect(await vault.maxRedeem(user1.address)).to.equal(shares);
    await expect(vault.connect(user1).redeem(shares, user1.address, user1.address))
      .to.changeTokenBalance(yieldVault, user1, usd("600"));
  });

  it("maxRedeem is the largest redeem that fits the limit", async function () {
    const { vault, oracle, updater, user1 } = await loadFixture(publishedFixture);
    const navs = [ethers.parseEther("0.5"), ethers.parseEther("0.99"), ethers.parseEther("1"),
      ethers.parseEther("1.1"), 1755175756913737033n, ethers.parseEther("3")];
    for (const nav of navs) {
      await oracle.setPrice(FEED_ID, nav, await time.latest());
      for (const limit of [1n, 2n, 7n, usd("0.999999"), usd("333.333333"), usd("499.999999")]) {
        await vault.connect(updater).updateAvailableLiquidity(limit);
        const max = await vault.maxRedeem(user1.address);
        expect(await vault.previewRedeem(max)).to.be.lessThanOrEqual(limit);
        // One more share is over the limit, or more than the holder has.
        if (max < usd("1000")) expect(await vault.previewRedeem(max + 1n)).to.be.greaterThan(limit);
        else expect(max).to.equal(usd("1000"));
      }
    }
  });

  it("max views return the holder's balance when liquidity exceeds it", async function () {
    const { vault, updater, user1 } = await loadFixture(publishedFixture);
    await vault.connect(updater).updateAvailableLiquidity(usd("5000"));
    expect(await vault.maxRedeem(user1.address)).to.equal(usd("1000"));
    expect(await vault.maxWithdraw(user1.address)).to.equal(usd("1000"));
    await expect(vault.connect(user1).redeem(usd("1001"), user1.address, user1.address))
      .to.be.revertedWithCustomError(vault, "ERC4626ExceededMaxRedeem");
  });

  it("zero liquidity blocks unstaking until the updater publishes again", async function () {
    const { vault, updater, user1 } = await loadFixture(publishedFixture);
    await vault.connect(updater).updateAvailableLiquidity(0);
    expect(await vault.maxRedeem(user1.address)).to.equal(0);
    expect(await vault.maxWithdraw(user1.address)).to.equal(0);
    await expect(vault.connect(user1).redeem(1, user1.address, user1.address))
      .to.be.revertedWithCustomError(vault, "InsufficientLiquidity").withArgs(1, 0);

    await vault.connect(updater).updateAvailableLiquidity(usd("1000"));
    await vault.connect(user1).redeem(usd("1000"), user1.address, user1.address);
  });

  for (const nav of ["0.99", "1", "1.1"]) {
    it(`a maximum published value lifts the limit without breaking anything at NAV ${nav}`, async function () {
      const { vault, oracle, updater, user1 } = await loadFixture(publishedFixture);
      await oracle.setPrice(FEED_ID, ethers.parseEther(nav), await time.latest());
      await vault.connect(updater).updateAvailableLiquidity(ethers.MaxUint256);

      await vault.connect(user1).deposit(usd("100"), user1.address);
      expect(await vault.availableLiquidity()).to.equal(ethers.MaxUint256);
      expect(await vault.maxRedeem(user1.address)).to.equal(await vault.balanceOf(user1.address));
      await vault.connect(user1).withdraw(usd("1"), user1.address, user1.address);
      await vault.connect(user1).redeem(await vault.balanceOf(user1.address), user1.address, user1.address);
      expect(await vault.balanceOf(user1.address)).to.equal(0);
    });
  }

  it("seeds liquidity and grants the updater once, admin only", async function () {
    const { vault, owner, user1, user2 } = await loadFixture(deployFixture);
    await expect(vault.connect(user1).initializeLiquidity(usd("600"), user1.address))
      .to.be.revertedWithCustomError(vault, "AccessControlUnauthorizedAccount");
    await expect(vault.connect(owner).initializeLiquidity(usd("600"), ethers.ZeroAddress))
      .to.be.revertedWithCustomError(vault, "InvalidAddress");

    await expect(vault.connect(owner).initializeLiquidity(usd("600"), user2.address))
      .to.emit(vault, "AvailableLiquidityUpdated").withArgs(usd("2000"), usd("600"));
    expect(await vault.availableLiquidity()).to.equal(usd("600"));
    expect(await vault.liquidityUpdatedAt()).to.equal(await time.latest());
    await expect(vault.connect(user1).redeem(usd("601"), user1.address, user1.address))
      .to.be.revertedWithCustomError(vault, "InsufficientLiquidity");
    await vault.connect(user2).updateAvailableLiquidity(usd("500"));

    await expect(vault.connect(owner).initializeLiquidity(usd("700"), user2.address))
      .to.be.revertedWithCustomError(vault, "InvalidInitialization");
  });

  it("seeds in the same call as the upgrade", async function () {
    const { vault, owner, user2 } = await loadFixture(deployFixture);
    const impl = await (await ethers.getContractFactory("StakingVault")).deploy();
    const data = vault.interface.encodeFunctionData("initializeLiquidity", [usd("600"), user2.address]);
    await vault.connect(owner).upgradeToAndCall(await impl.getAddress(), data);
    expect(await vault.availableLiquidity()).to.equal(usd("600"));
    expect(await vault.hasRole(await vault.LIQUIDITY_UPDATER_ROLE(), user2.address)).to.equal(true);
  });
});
