import { ethers, network } from "hardhat";
import * as fs from "fs";
import * as path from "path";

/**
 * Executes 3 real end-to-end scenarios on a live L2 testnet (Base Sepolia / Arbitrum Sepolia):
 *   A. Happy Path: create -> faucet -> approve -> join -> confirm -> withdrawDeposit -> confirmReceipt -> withdraw
 *   B. Dispute & Arbitrator Resolution: create -> approve -> join -> confirm -> withdrawDeposit -> markOrderShipped -> openDispute -> resolveDispute -> withdraw
 *   C. Failed MOQ Pull Refund: create (20s funding window, MOQ=2) -> approve -> join(1) -> wait past fundingDeadline -> claimRefund (100%)
 *
 * Captures real on-chain Tx Hashes, gasUsed, effectiveGasPrice, and OP-Stack EIP-4844 l1Fee into reports/testnet_tx_evidence.md.
 */
async function main() {
  const depPath = path.join(__dirname, "..", "deployments", `${network.name}.json`);
  if (!fs.existsSync(depPath)) {
    throw new Error(`Deployment file not found: ${depPath}. Run deploy script first.`);
  }
  const dep = JSON.parse(fs.readFileSync(depPath, "utf8"));
  if (
    !process.env.DEPLOYER_PRIVATE_KEY?.trim() ||
    !process.env.BUYER_PRIVATE_KEY?.trim() ||
    !process.env.ARBITRATOR_PRIVATE_KEY?.trim()
  ) {
    throw new Error(
      "Need 3 testnet signer keys (DEPLOYER_PRIVATE_KEY, BUYER_PRIVATE_KEY, ARBITRATOR_PRIVATE_KEY) in .env to execute distinct-role E2E test."
    );
  }
  const signers = await ethers.getSigners();
  if (signers.length < 3) {
    throw new Error(
      "Need 3 testnet signer keys (DEPLOYER_PRIVATE_KEY, BUYER_PRIVATE_KEY, ARBITRATOR_PRIVATE_KEY) in .env to execute distinct-role E2E test."
    );
  }
  const [organizer, buyer, arbitrator] = signers;

  const explorerBase =
    network.name === "baseSepolia"
      ? "https://sepolia.basescan.org"
      : network.name === "arbitrumSepolia"
      ? "https://sepolia.arbiscan.io"
      : "https://sepolia.etherscan.io";

  const usdc = await ethers.getContractAt("MockUSDC", dep.mockUSDC.address);
  const escrow = await ethers.getContractAt("GroupBuyEscrow", dep.groupBuyEscrow.address);

  const txRecords: Array<{
    scenario: string;
    step: string;
    hash: string;
    gasUsed: string;
    effectiveGasPrice: string;
    l1Fee: string;
    totalFeeEth: string;
    explorer: string;
  }> = [];

  async function record(scenario: string, step: string, promise: Promise<any>) {
    const tx = await promise;
    const rcpt = await tx.wait();
    const rawRcpt = await ethers.provider.send("eth_getTransactionReceipt", [tx.hash]);
    const gasUsed = BigInt(rcpt.gasUsed);
    const gasPrice = BigInt(rcpt.gasPrice ?? rcpt.effectiveGasPrice ?? 0n);
    const l1Fee = rawRcpt?.l1Fee ? BigInt(rawRcpt.l1Fee) : 0n;
    const totalFeeWei = gasUsed * gasPrice + l1Fee;

    txRecords.push({
      scenario,
      step,
      hash: tx.hash,
      gasUsed: gasUsed.toString(),
      effectiveGasPrice: Number(ethers.formatUnits(gasPrice, "gwei")).toFixed(5) + " gwei",
      l1Fee: l1Fee > 0n ? `${l1Fee.toString()} wei` : "included/N/A",
      totalFeeEth: Number(ethers.formatEther(totalFeeWei)).toFixed(9) + " ETH",
      explorer: `${explorerBase}/tx/${tx.hash}`,
    });
    console.log(`[${scenario} | ${step}] ${tx.hash} | gas=${gasUsed.toString()} | l1Fee=${l1Fee.toString()}`);
    return rcpt;
  }

  const unitPrice = ethers.parseUnits("100", 6);
  const now = (await ethers.provider.getBlock("latest"))!.timestamp;

  // Faucet 300 mUSDC for buyer across 3 campaigns
  await record("前置準備", "MockUSDC.faucet (+300 mUSDC)", usdc.connect(buyer).faucet(buyer.address, unitPrice * 3n));

  // -------------------------------------------------------------------------
  // Scenario A: Happy Path (sold-out maxQuantity=1 allows immediate confirm)
  // -------------------------------------------------------------------------
  const happyId = await escrow.nextCampaignId();
  await record(
    "情境一：正常履約",
    "createCampaign (USDC)",
    escrow.connect(organizer).createCampaign({
      paymentToken: dep.mockUSDC.address,
      arbitrator: arbitrator.address,
      contentHash: ethers.keccak256(ethers.toUtf8Bytes(`E2E-HAPPY-${network.name}-${now}`)),
      unitPrice,
      minQuantity: 1n,
      maxQuantity: 1n,
      depositBps: 3000,
      fallbackBuyerBps: 10000,
      fundingDeadline: BigInt(now + 600),
      confirmDeadline: BigInt(now + 1200),
      deliveryDeadline: BigInt(now + 3600),
      inspectionPeriod: 300n,
      arbitrationPeriod: 300n,
    })
  );
  await record("情境一：正常履約", "MockUSDC.approve", usdc.connect(buyer).approve(dep.groupBuyEscrow.address, unitPrice));
  await record("情境一：正常履約", "joinCampaign (USDC)", escrow.connect(buyer).joinCampaign(happyId, 1n));
  await record("情境一：正常履約", "confirmCampaign", escrow.connect(organizer).confirmCampaign(happyId));
  await record("情境一：正常履約", "withdrawDeposit (30%)", escrow.connect(organizer).withdrawDeposit(happyId));
  await record("情境一：正常履約", "confirmReceipt (70% tail)", escrow.connect(buyer).confirmReceipt(happyId));
  await record("情境一：正常履約", "withdraw (organizer pull)", escrow.connect(organizer).withdraw(dep.mockUSDC.address));

  // -------------------------------------------------------------------------
  // Scenario B: Dispute & Arbitrator Resolution (shipped -> dispute -> resolve 100% buyer refund)
  // -------------------------------------------------------------------------
  const nowB = (await ethers.provider.getBlock("latest"))!.timestamp;
  const disputeId = await escrow.nextCampaignId();
  await record(
    "情境三：爭議仲裁",
    "createCampaign (USDC)",
    escrow.connect(organizer).createCampaign({
      paymentToken: dep.mockUSDC.address,
      arbitrator: arbitrator.address,
      contentHash: ethers.keccak256(ethers.toUtf8Bytes(`E2E-DISPUTE-${network.name}-${nowB}`)),
      unitPrice,
      minQuantity: 1n,
      maxQuantity: 1n,
      depositBps: 3000,
      fallbackBuyerBps: 10000,
      fundingDeadline: BigInt(nowB + 600),
      confirmDeadline: BigInt(nowB + 1200),
      deliveryDeadline: BigInt(nowB + 3600),
      inspectionPeriod: 300n,
      arbitrationPeriod: 600n,
    })
  );
  await record("情境三：爭議仲裁", "MockUSDC.approve", usdc.connect(buyer).approve(dep.groupBuyEscrow.address, unitPrice));
  await record("情境三：爭議仲裁", "joinCampaign (USDC)", escrow.connect(buyer).joinCampaign(disputeId, 1n));
  await record("情境三：爭議仲裁", "confirmCampaign", escrow.connect(organizer).confirmCampaign(disputeId));
  await record("情境三：爭議仲裁", "withdrawDeposit (30%)", escrow.connect(organizer).withdrawDeposit(disputeId));
  await record(
    "情境三：爭議仲裁",
    "markOrderShipped",
    escrow
      .connect(organizer)
      .markOrderShipped(disputeId, buyer.address, ethers.keccak256(ethers.toUtf8Bytes("DHL-TESTNET-PROOF")))
  );
  await record(
    "情境三：爭議仲裁",
    "openDispute (freeze 70% tail)",
    escrow
      .connect(buyer)
      .openDispute(disputeId, ethers.keccak256(ethers.toUtf8Bytes("DEFECT-EVIDENCE-SHA256")))
  );
  await record(
    "情境三：爭議仲裁",
    "resolveDispute (100% tail to buyer)",
    escrow.connect(arbitrator).resolveDispute(disputeId, buyer.address, 10000)
  );
  await record("情境三：爭議仲裁", "withdraw (buyer pull 70%)", escrow.connect(buyer).withdraw(dep.mockUSDC.address));

  // -------------------------------------------------------------------------
  // Scenario C: Failed MOQ Pull Self-Refund (20s funding window)
  // -------------------------------------------------------------------------
  const nowC = (await ethers.provider.getBlock("latest"))!.timestamp;
  const failDeadline = BigInt(nowC + 20);
  const failId = await escrow.nextCampaignId();
  await record(
    "情境二：流團自力退款",
    "createCampaign (MOQ=2, 20s window)",
    escrow.connect(organizer).createCampaign({
      paymentToken: dep.mockUSDC.address,
      arbitrator: arbitrator.address,
      contentHash: ethers.keccak256(ethers.toUtf8Bytes(`E2E-FAIL-${network.name}-${nowC}`)),
      unitPrice,
      minQuantity: 2n,
      maxQuantity: 5n,
      depositBps: 3000,
      fallbackBuyerBps: 10000,
      fundingDeadline: failDeadline,
      confirmDeadline: BigInt(nowC + 60),
      deliveryDeadline: BigInt(nowC + 300),
      inspectionPeriod: 60n,
      arbitrationPeriod: 60n,
    })
  );
  await record("情境二：流團自力退款", "MockUSDC.approve", usdc.connect(buyer).approve(dep.groupBuyEscrow.address, unitPrice));
  await record("情境二：流團自力退款", "joinCampaign (qty=1 < MOQ)", escrow.connect(buyer).joinCampaign(failId, 1n));

  console.log(`Waiting until block.timestamp > ${failDeadline.toString()} for MOQ failure refund...`);
  while (true) {
    const blk = await ethers.provider.getBlock("latest");
    if (blk && BigInt(blk.timestamp) > failDeadline) break;
    await new Promise((r) => setTimeout(r, 3000));
  }
  await record("情境二：流團自力退款", "claimRefund (100% principal pull)", escrow.connect(buyer).claimRefund(failId));

  // Save public role addresses & campaign IDs back into deployment manifest for frontend convenience
  dep.roles = {
    organizer: organizer.address,
    buyer: buyer.address,
    arbitrator: arbitrator.address,
  };
  dep.e2eCampaignIds = {
    happy: Number(happyId),
    dispute: Number(disputeId),
    failedRefund: Number(failId),
  };
  fs.writeFileSync(depPath, JSON.stringify(dep, null, 2), "utf8");

  const lines: string[] = [];
  lines.push(`# 真實 L2 測試網端到端部署與交易佐證（${network.name}）`);
  lines.push("");
  lines.push(`- **執行時間**：${new Date().toISOString()}`);
  lines.push(`- **Chain ID**：\`${network.config.chainId}\``);
  lines.push(`- **GroupBuyEscrow**：[\`${dep.groupBuyEscrow.address}\`](${explorerBase}/address/${dep.groupBuyEscrow.address})`);
  lines.push(`- **MockUSDC**：[\`${dep.mockUSDC.address}\`](${explorerBase}/address/${dep.mockUSDC.address})`);
  lines.push(`- **測試角色地址**：主揪 \`${organizer.address}\`｜買家 \`${buyer.address}\`｜仲裁者 \`${arbitrator.address}\``);
  lines.push(`- **驗證團購編號**：正常履約 \`#${happyId}\`｜爭議仲裁 \`#${disputeId}\`｜流團自力退款 \`#${failId}\``);
  lines.push("");
  lines.push("| 情境 | 步驟 | Tx Hash | `gasUsed` | Effective Gas Price | L1 Blob Fee (`l1Fee`) | 實付總費 (ETH) |");
  lines.push("| :--- | :--- | :--- | ---: | ---: | ---: | ---: |");
  for (const r of txRecords) {
    lines.push(
      `| ${r.scenario} | ${r.step} | [\`${r.hash.slice(0, 12)}...\`](${r.explorer}) | ${Number(r.gasUsed).toLocaleString()} | ${r.effectiveGasPrice} | ${r.l1Fee} | ${r.totalFeeEth} |`
    );
  }
  lines.push("");

  const outDir = path.join(__dirname, "..", "reports");
  fs.mkdirSync(outDir, { recursive: true });
  const mdPath = path.join(outDir, "testnet_tx_evidence.md");
  fs.writeFileSync(mdPath, lines.join("\n"), "utf8");
  console.log(`\nSaved 3-scenario testnet evidence (${txRecords.length} txs) to ${mdPath}`);
}

main().catch((err) => {
  console.error(err);
  process.exitCode = 1;
});
