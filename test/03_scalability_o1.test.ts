import { expect } from "chai";
import { ethers } from "hardhat";
import { time } from "@nomicfoundation/hardhat-network-helpers";
import { ZERO_ADDRESS, buildCampaignParams, deployFixture } from "./helpers";

describe("GroupBuyEscrow - O(1) Complexity Scalability Proof (10 vs 50 vs 100 participants)", function () {
  async function measureHappyPathGas(n: number) {
    const { escrow, usdc, organizer, arbitrator, signers } = await deployFixture();
    const token = await usdc.getAddress();
    const escrowAddr = await escrow.getAddress();
    const unitPrice = ethers.parseUnits("100", 6);
    const buyers = signers.slice(2, 2 + n);

    const params = await buildCampaignParams({
      paymentToken: token,
      arbitrator: arbitrator.address,
      unitPrice,
      minQuantity: BigInt(n),
      maxQuantity: BigInt(n),
      depositBps: 3000,
    });
    const createRcpt = await (await escrow.connect(organizer).createCampaign(params)).wait();
    const id = 1n;

    const joinGas: bigint[] = [];
    for (const b of buyers) {
      await usdc.faucet(b.address, unitPrice);
      await usdc.connect(b).approve(escrowAddr, unitPrice);
      const rcpt = await (await escrow.connect(b).joinCampaign(id, 1n)).wait();
      joinGas.push(rcpt!.gasUsed);
    }

    const confirmRcpt = await (await escrow.connect(organizer).confirmCampaign(id)).wait();
    const depositRcpt = await (await escrow.connect(organizer).withdrawDeposit(id)).wait();

    const confirmReceiptGas: bigint[] = [];
    for (const b of buyers) {
      const rcpt = await (await escrow.connect(b).confirmReceipt(id)).wait();
      confirmReceiptGas.push(rcpt!.gasUsed);
    }

    const orgWithdrawRcpt = await (await escrow.connect(organizer).withdraw(token)).wait();

    // Verify full clearance
    expect(await usdc.balanceOf(escrowAddr)).to.equal(0n);

    return {
      n,
      createCampaign: createRcpt!.gasUsed,
      firstJoin: joinGas[0],
      lastJoin: joinGas[n - 1],
      confirmCampaign: confirmRcpt!.gasUsed,
      withdrawDeposit: depositRcpt!.gasUsed,
      firstConfirmReceipt: confirmReceiptGas[0],
      lastConfirmReceipt: confirmReceiptGas[n - 1],
      organizerWithdrawAllTails: orgWithdrawRcpt!.gasUsed,
    };
  }

  async function measureFailedRefundAndPushBaseline(n: number) {
    const { escrow, usdc, organizer, arbitrator, signers } = await deployFixture();
    const token = await usdc.getAddress();
    const escrowAddr = await escrow.getAddress();
    const unitPrice = ethers.parseUnits("100", 6);
    const buyers = signers.slice(2, 2 + n);

    const params = await buildCampaignParams({
      paymentToken: token,
      arbitrator: arbitrator.address,
      unitPrice,
      minQuantity: BigInt(n + 5), // Guarantee MOQ failure
      maxQuantity: 0n,
    });
    await escrow.connect(organizer).createCampaign(params);

    const PushFactory = await ethers.getContractFactory("NaivePushRefundBaseline");
    const naivePush = await PushFactory.deploy(token);
    await naivePush.waitForDeployment();
    const pushAddr = await naivePush.getAddress();

    for (const b of buyers) {
      await usdc.faucet(b.address, unitPrice * 2n);
      await usdc.connect(b).approve(escrowAddr, unitPrice);
      await escrow.connect(b).joinCampaign(1n, 1n);

      await usdc.connect(b).approve(pushAddr, unitPrice);
      await naivePush.connect(b).join(unitPrice);
    }

    await time.increaseTo(BigInt(params.fundingDeadline) + 1n);

    const firstRefundRcpt = await (await escrow.connect(buyers[0]).claimRefund(1n)).wait();
    const lastRefundRcpt = await (await escrow.connect(buyers[n - 1]).claimRefund(1n)).wait();
    const pushAllRcpt = await (await naivePush.refundAllPush()).wait();

    return {
      n,
      pullFirstRefund: firstRefundRcpt!.gasUsed,
      pullLastRefund: lastRefundRcpt!.gasUsed,
      naivePushAllTxGas: pushAllRcpt!.gasUsed,
    };
  }

  it("Confirms constant O(1) per-call gas across 10, 50, and 100 participants vs O(N) push-loop explosion", async function () {
    const r10 = await measureHappyPathGas(10);
    const r50 = await measureHappyPathGas(50);
    const r100 = await measureHappyPathGas(100);

    console.log("\n    [O(1) Happy Path Gas Comparison — MockUSDC]");
    console.table([
      {
        N: r10.n,
        lastJoin: r10.lastJoin.toString(),
        confirmCampaign: r10.confirmCampaign.toString(),
        withdrawDeposit: r10.withdrawDeposit.toString(),
        lastConfirmReceipt: r10.lastConfirmReceipt.toString(),
        orgWithdrawAllTails: r10.organizerWithdrawAllTails.toString(),
      },
      {
        N: r50.n,
        lastJoin: r50.lastJoin.toString(),
        confirmCampaign: r50.confirmCampaign.toString(),
        withdrawDeposit: r50.withdrawDeposit.toString(),
        lastConfirmReceipt: r50.lastConfirmReceipt.toString(),
        orgWithdrawAllTails: r50.organizerWithdrawAllTails.toString(),
      },
      {
        N: r100.n,
        lastJoin: r100.lastJoin.toString(),
        confirmCampaign: r100.confirmCampaign.toString(),
        withdrawDeposit: r100.withdrawDeposit.toString(),
        lastConfirmReceipt: r100.lastConfirmReceipt.toString(),
        orgWithdrawAllTails: r100.organizerWithdrawAllTails.toString(),
      },
    ]);

    // Every single per-call gas metric must remain strictly constant between N=10 and N=100 (within ±5% noise)
    const maxDriftRatio = (a: bigint, b: bigint) => {
      const diff = a > b ? a - b : b - a;
      return Number(diff) / Number(a);
    };

    expect(maxDriftRatio(r10.lastJoin, r100.lastJoin)).to.be.lessThan(0.05);
    expect(maxDriftRatio(r10.confirmCampaign, r100.confirmCampaign)).to.be.lessThan(0.05);
    expect(maxDriftRatio(r10.withdrawDeposit, r100.withdrawDeposit)).to.be.lessThan(0.05);
    expect(maxDriftRatio(r10.lastConfirmReceipt, r100.lastConfirmReceipt)).to.be.lessThan(0.05);
    expect(
      maxDriftRatio(r10.organizerWithdrawAllTails, r100.organizerWithdrawAllTails)
    ).to.be.lessThan(0.05);

    const ref10 = await measureFailedRefundAndPushBaseline(10);
    const ref50 = await measureFailedRefundAndPushBaseline(50);
    const ref100 = await measureFailedRefundAndPushBaseline(100);

    console.log("    [O(1) Pull Refund vs O(N) Naive Push-Loop Refund]");
    console.table([
      {
        N: ref10.n,
        pullLastRefund: ref10.pullLastRefund.toString(),
        naivePushAllTxGas: ref10.naivePushAllTxGas.toString(),
      },
      {
        N: ref50.n,
        pullLastRefund: ref50.pullLastRefund.toString(),
        naivePushAllTxGas: ref50.naivePushAllTxGas.toString(),
      },
      {
        N: ref100.n,
        pullLastRefund: ref100.pullLastRefund.toString(),
        naivePushAllTxGas: ref100.naivePushAllTxGas.toString(),
      },
    ]);

    // Pull refund stays strictly constant while naive push loop grows ~10x from N=10 to N=100!
    expect(maxDriftRatio(ref10.pullLastRefund, ref100.pullLastRefund)).to.be.lessThan(0.05);
    expect(Number(ref100.naivePushAllTxGas) / Number(ref10.naivePushAllTxGas)).to.be.greaterThan(7.0);
  });

  it("Also confirms O(1) per-call gas for Native ETH mode (10 vs 100 participants)", async function () {
    async function runEth(n: number) {
      const { escrow, organizer, arbitrator, signers } = await deployFixture();
      const unitPrice = ethers.parseEther("0.01");
      const buyers = signers.slice(2, 2 + n);
      const params = await buildCampaignParams({
        paymentToken: ZERO_ADDRESS,
        arbitrator: arbitrator.address,
        unitPrice,
        minQuantity: BigInt(n),
        maxQuantity: BigInt(n),
      });
      await escrow.connect(organizer).createCampaign(params);
      let lastJoin = 0n;
      for (const b of buyers) {
        const rcpt = await (await escrow.connect(b).joinCampaign(1n, 1n, { value: unitPrice })).wait();
        lastJoin = rcpt!.gasUsed;
      }
      await escrow.connect(organizer).confirmCampaign(1n);
      const depositRcpt = await (await escrow.connect(organizer).withdrawDeposit(1n)).wait();
      let lastConfirm = 0n;
      for (const b of buyers) {
        const rcpt = await (await escrow.connect(b).confirmReceipt(1n)).wait();
        lastConfirm = rcpt!.gasUsed;
      }
      const withdrawRcpt = await (await escrow.connect(organizer).withdraw(ZERO_ADDRESS)).wait();
      return {
        lastJoin,
        deposit: depositRcpt!.gasUsed,
        lastConfirm,
        withdraw: withdrawRcpt!.gasUsed,
      };
    }

    const e10 = await runEth(10);
    const e100 = await runEth(100);
    const drift = (a: bigint, b: bigint) => Number(a > b ? a - b : b - a) / Number(a);
    expect(drift(e10.lastJoin, e100.lastJoin)).to.be.lessThan(0.05);
    expect(drift(e10.deposit, e100.deposit)).to.be.lessThan(0.05);
    expect(drift(e10.lastConfirm, e100.lastConfirm)).to.be.lessThan(0.05);
    expect(drift(e10.withdraw, e100.withdraw)).to.be.lessThan(0.05);
  });
});
