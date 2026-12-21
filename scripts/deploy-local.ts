import { ethers } from "hardhat";
import * as fs from "fs";
import * as path from "path";

async function main() {
  const [organizer, arbitrator, buyer1, buyer2, buyer3] = await ethers.getSigners();

  const MockUSDCFactory = await ethers.getContractFactory("MockUSDC");
  const usdc = await MockUSDCFactory.deploy();
  await usdc.waitForDeployment();

  const EscrowFactory = await ethers.getContractFactory("GroupBuyEscrow");
  const escrow = await EscrowFactory.deploy();
  await escrow.waitForDeployment();

  const usdcAddr = await usdc.getAddress();
  const escrowAddr = await escrow.getAddress();

  // Seed test USDC for Demo buyer accounts
  for (const b of [buyer1, buyer2, buyer3]) {
    await (await usdc.faucet(b.address, ethers.parseUnits("2000", 6))).wait();
  }

  // Create a ready-to-demo campaign #1 (custom mechanical keyboard group buy, 100 mUSDC, MOQ=2, deposit=30%)
  const latestBlock = await ethers.provider.getBlock("latest");
  const now = latestBlock!.timestamp;
  const ONE_DAY = 86400;
  const contentHash = ethers.keccak256(
    ethers.toUtf8Bytes("DEMO-KB-GB-2026: Custom 65% Aluminum Mechanical Keyboard Kit")
  );
  await (
    await escrow.connect(organizer).createCampaign({
      paymentToken: usdcAddr,
      arbitrator: arbitrator.address,
      contentHash,
      unitPrice: ethers.parseUnits("100", 6),
      minQuantity: 2n,
      maxQuantity: 10n,
      depositBps: 3000,
      fallbackBuyerBps: 10000,
      fundingDeadline: BigInt(now + 14 * ONE_DAY),
      confirmDeadline: BigInt(now + 21 * ONE_DAY),
      deliveryDeadline: BigInt(now + 120 * ONE_DAY),
      inspectionPeriod: BigInt(14 * ONE_DAY),
      arbitrationPeriod: BigInt(14 * ONE_DAY),
    })
  ).wait();

  const deploymentInfo = {
    network: "localhost",
    chainId: 31337,
    deployedAt: new Date().toISOString(),
    mockUSDC: usdcAddr,
    groupBuyEscrow: escrowAddr,
    demoAccounts: {
      organizer: organizer.address,
      arbitrator: arbitrator.address,
      buyer1: buyer1.address,
      buyer2: buyer2.address,
      buyer3: buyer3.address,
    },
    seedCampaignId: 1,
  };

  const outDir = path.join(__dirname, "..", "deployments");
  fs.mkdirSync(outDir, { recursive: true });
  fs.writeFileSync(
    path.join(outDir, "localhost.json"),
    JSON.stringify(deploymentInfo, null, 2),
    "utf8"
  );

  console.log("Local Demo deployed:", deploymentInfo);
}

main().catch((err) => {
  console.error(err);
  process.exitCode = 1;
});
