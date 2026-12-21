import { expect } from "chai";
import { ethers } from "hardhat";
import { time } from "@nomicfoundation/hardhat-network-helpers";
import {
  AssetMode,
  ONE_DAY,
  SAMPLE_EVIDENCE_HASH,
  SAMPLE_SHIPMENT_HASH,
  ZERO_ADDRESS,
  assertBalanceConservation,
  buildCampaignParams,
  deployFixture,
  signPermitForJoin,
} from "./helpers";

const MODES: AssetMode[] = ["USDC", "ETH"];

for (const mode of MODES) {
  describe(`GroupBuyEscrow - 5 End-to-End Scenarios [${mode}]`, function () {
    async function setupCampaign(
      overrides?: Partial<{
        unitPrice: bigint;
        minQuantity: bigint;
        maxQuantity: bigint;
        depositBps: number;
        fallbackBuyerBps: number;
      }>
    ) {
      const ctx = await deployFixture();
      const token = mode === "USDC" ? await ctx.usdc.getAddress() : ZERO_ADDRESS;
      const unitPrice =
        overrides?.unitPrice ??
        (mode === "USDC" ? ethers.parseUnits("100", 6) : ethers.parseEther("0.04"));

      const params = await buildCampaignParams({
        paymentToken: token,
        arbitrator: ctx.arbitrator.address,
        unitPrice,
        minQuantity: overrides?.minQuantity ?? 3n,
        maxQuantity: overrides?.maxQuantity ?? 10n,
        depositBps: overrides?.depositBps ?? 3000,
        fallbackBuyerBps: overrides?.fallbackBuyerBps ?? 10000,
      });

      const tx = await ctx.escrow.connect(ctx.organizer).createCampaign(params);
      await tx.wait();
      const campaignId = 1n;

      const escrowAddr = await ctx.escrow.getAddress();
      const buyers = [ctx.buyer1, ctx.buyer2, ctx.buyer3];
      const allAccounts = [
        ctx.organizer.address,
        ctx.arbitrator.address,
        ctx.buyer1.address,
        ctx.buyer2.address,
        ctx.buyer3.address,
        ctx.outsider.address,
      ];

      async function balanceOf(addr: string) {
        return mode === "USDC"
          ? ctx.usdc.balanceOf(addr)
          : ethers.provider.getBalance(addr);
      }

      async function fundAndJoin(buyer: (typeof buyers)[number], qty: bigint) {
        const paid = unitPrice * qty;
        if (mode === "USDC") {
          await ctx.usdc.faucet(buyer.address, paid);
          await ctx.usdc.connect(buyer).approve(escrowAddr, paid);
          await ctx.escrow.connect(buyer).joinCampaign(campaignId, qty);
        } else {
          await ctx.escrow.connect(buyer).joinCampaign(campaignId, qty, { value: paid });
        }
        return paid;
      }

      async function netTokenDelta(fn: () => Promise<any>, addr: string) {
        const before = await balanceOf(addr);
        const txResp = await fn();
        const receipt = await txResp.wait();
        const after = await balanceOf(addr);
        if (mode === "USDC") {
          return after - before;
        }
        // Compensate gas fee for ETH caller check
        const gasPaid: bigint = BigInt(receipt.gasUsed) * BigInt(receipt.gasPrice);
        return after - before + (txResp.from.toLowerCase() === addr.toLowerCase() ? gasPaid : 0n);
      }

      return {
        ...ctx,
        token,
        unitPrice,
        params,
        campaignId,
        escrowAddr,
        buyers,
        allAccounts,
        balanceOf,
        fundAndJoin,
        netTokenDelta,
      };
    }

    it("Scenario 1: Happy path (create -> meet MOQ -> confirm -> withdraw deposit -> per-order receipt -> withdraw tail)", async function () {
      const s = await setupCampaign();
      const depositPerOrder = (s.unitPrice * 3000n) / 10000n;
      const tailPerOrder = s.unitPrice - depositPerOrder;

      for (const b of s.buyers) {
        await s.fundAndJoin(b, 1n);
        await assertBalanceConservation(s.escrow, s.usdc, s.token, [s.campaignId], s.allAccounts);
      }

      // Move past fundingDeadline
      await time.increaseTo(BigInt(s.params.fundingDeadline) + 1n);

      await expect(s.escrow.connect(s.organizer).confirmCampaign(s.campaignId))
        .to.emit(s.escrow, "CampaignConfirmed")
        .withArgs(s.campaignId, 3n, depositPerOrder * 3n, tailPerOrder * 3n);

      // Organizer withdraws 30% deposit
      const depositDelta = await s.netTokenDelta(
        () => s.escrow.connect(s.organizer).withdrawDeposit(s.campaignId),
        s.organizer.address
      );
      expect(depositDelta).to.equal(depositPerOrder * 3n);
      await assertBalanceConservation(s.escrow, s.usdc, s.token, [s.campaignId], s.allAccounts);

      // Buyer 1 confirms receipt -> ONLY Buyer 1's tail moves to organizer claimable balance
      await s.escrow.connect(s.buyer1).confirmReceipt(s.campaignId);
      expect(await s.escrow.claimableBalances(s.token, s.organizer.address)).to.equal(tailPerOrder);
      expect((await s.escrow.getCampaign(s.campaignId)).escrowBalance).to.equal(tailPerOrder * 2n);
      expect((await s.escrow.getOrder(s.campaignId, s.buyer2.address)).status).to.equal(1n); // LOCKED

      // Buyers 2 & 3 confirm receipt
      await s.escrow.connect(s.buyer2).confirmReceipt(s.campaignId);
      await s.escrow.connect(s.buyer3).confirmReceipt(s.campaignId);
      expect(await s.escrow.claimableBalances(s.token, s.organizer.address)).to.equal(
        tailPerOrder * 3n
      );
      expect((await s.escrow.getCampaign(s.campaignId)).escrowBalance).to.equal(0n);

      // Organizer pulls all tails in a single O(1) withdraw call
      const tailDelta = await s.netTokenDelta(
        () => s.escrow.connect(s.organizer).withdraw(s.token),
        s.organizer.address
      );
      expect(tailDelta).to.equal(tailPerOrder * 3n);
      await assertBalanceConservation(s.escrow, s.usdc, s.token, [s.campaignId], s.allAccounts);
      expect(
        mode === "USDC"
          ? await s.usdc.balanceOf(s.escrowAddr)
          : await ethers.provider.getBalance(s.escrowAddr)
      ).to.equal(0n);
    });

    it("Scenario 2a: Failed campaign (MOQ not met) -> pull-based 100% self-refund", async function () {
      const s = await setupCampaign();
      await s.fundAndJoin(s.buyer1, 1n);
      await s.fundAndJoin(s.buyer2, 1n);

      await time.increaseTo(BigInt(s.params.fundingDeadline) + 1n);
      expect(await s.escrow.getEffectiveStatus(s.campaignId)).to.equal(2n); // FAILED

      const b1Delta = await s.netTokenDelta(
        () => s.escrow.connect(s.buyer1).claimRefund(s.campaignId),
        s.buyer1.address
      );
      expect(b1Delta).to.equal(s.unitPrice);

      const b2Delta = await s.netTokenDelta(
        () => s.escrow.connect(s.buyer2).claimRefund(s.campaignId),
        s.buyer2.address
      );
      expect(b2Delta).to.equal(s.unitPrice);

      expect((await s.escrow.getCampaign(s.campaignId)).escrowBalance).to.equal(0n);
      await assertBalanceConservation(s.escrow, s.usdc, s.token, [s.campaignId], s.allAccounts);
    });

    it("Scenario 2b: Failed campaign (MOQ met, organizer missed confirmDeadline) -> 100% self-refund", async function () {
      const s = await setupCampaign();
      for (const b of s.buyers) {
        await s.fundAndJoin(b, 1n);
      }

      await time.increaseTo(BigInt(s.params.confirmDeadline) + 1n);
      expect(await s.escrow.getEffectiveStatus(s.campaignId)).to.equal(2n); // FAILED
      await expect(s.escrow.connect(s.organizer).confirmCampaign(s.campaignId)).to.be.revertedWithCustomError(
        s.escrow,
        "ConfirmationExpired"
      );

      for (const b of s.buyers) {
        const delta = await s.netTokenDelta(
          () => s.escrow.connect(b).claimRefund(s.campaignId),
          b.address
        );
        expect(delta).to.equal(s.unitPrice);
      }
      await assertBalanceConservation(s.escrow, s.usdc, s.token, [s.campaignId], s.allAccounts);
    });

    it("Scenario 3: Organizer default/non-delivery -> freeze tail & arbitrator refunds buyer (100% & 50/50 split)", async function () {
      const s = await setupCampaign();
      const depositPerOrder = (s.unitPrice * 3000n) / 10000n;
      const tailPerOrder = s.unitPrice - depositPerOrder;

      for (const b of s.buyers) {
        await s.fundAndJoin(b, 1n);
      }
      await time.increaseTo(BigInt(s.params.fundingDeadline) + 1n);
      await s.escrow.connect(s.organizer).confirmCampaign(s.campaignId);
      await s.escrow.connect(s.organizer).withdrawDeposit(s.campaignId);

      // Delivery deadline passes with no shipment recorded
      await time.increaseTo(BigInt(s.params.deliveryDeadline) + 1n);

      // Buyer 1 opens dispute (100% tail refund ruling)
      await expect(s.escrow.connect(s.buyer1).openDispute(s.campaignId, SAMPLE_EVIDENCE_HASH))
        .to.emit(s.escrow, "DisputeOpened");

      // Buyer 2 opens dispute (50/50 split ruling)
      await s.escrow.connect(s.buyer2).openDispute(s.campaignId, SAMPLE_EVIDENCE_HASH);

      // Buyer 3 is NOT blocked by buyers 1 & 2 disputes and can still confirm receipt!
      await s.escrow.connect(s.buyer3).confirmReceipt(s.campaignId);

      // Arbitrator resolves Buyer 1: 100% of tail to buyer
      await s.escrow.connect(s.arbitrator).resolveDispute(s.campaignId, s.buyer1.address, 10000);
      const b1Delta = await s.netTokenDelta(
        () => s.escrow.connect(s.buyer1).withdraw(s.token),
        s.buyer1.address
      );
      expect(b1Delta).to.equal(tailPerOrder);

      // Arbitrator resolves Buyer 2: 50/50 split of tail
      const halfBuyer = (tailPerOrder * 5000n) / 10000n;
      const halfOrg = tailPerOrder - halfBuyer;
      await s.escrow.connect(s.arbitrator).resolveDispute(s.campaignId, s.buyer2.address, 5000);
      const b2Delta = await s.netTokenDelta(
        () => s.escrow.connect(s.buyer2).withdraw(s.token),
        s.buyer2.address
      );
      expect(b2Delta).to.equal(halfBuyer);

      // Organizer collects Buyer 3's full tail + Buyer 2's 50% share
      const orgDelta = await s.netTokenDelta(
        () => s.escrow.connect(s.organizer).withdraw(s.token),
        s.organizer.address
      );
      expect(orgDelta).to.equal(tailPerOrder + halfOrg);

      await assertBalanceConservation(s.escrow, s.usdc, s.token, [s.campaignId], s.allAccounts);
    });

    it("Scenario 4: Unresponsive buyer -> shipped before deadline + inspection timeout releases tail to organizer", async function () {
      const s = await setupCampaign();
      const depositPerOrder = (s.unitPrice * 3000n) / 10000n;
      const tailPerOrder = s.unitPrice - depositPerOrder;

      for (const b of s.buyers) {
        await s.fundAndJoin(b, 1n);
      }
      await time.increaseTo(BigInt(s.params.fundingDeadline) + 1n);
      await s.escrow.connect(s.organizer).confirmCampaign(s.campaignId);
      await s.escrow.connect(s.organizer).withdrawDeposit(s.campaignId);

      // Shipped 2 days before deliveryDeadline so inspectionPeriod extends beyond deliveryDeadline
      const shipTime = BigInt(s.params.deliveryDeadline) - BigInt(2 * ONE_DAY);
      await time.increaseTo(shipTime);
      await expect(
        s.escrow
          .connect(s.organizer)
          .markOrderShipped(s.campaignId, s.buyer1.address, SAMPLE_SHIPMENT_HASH)
      ).to.emit(s.escrow, "OrderShipped");

      const unlockAt = await s.escrow.getTimeoutUnlockAt(s.campaignId, s.buyer1.address);
      expect(unlockAt).to.be.greaterThan(BigInt(s.params.deliveryDeadline));

      // Cannot settle before inspection window finishes
      await expect(
        s.escrow.connect(s.organizer).claimTimeoutSettlement(s.campaignId, s.buyer1.address)
      ).to.be.revertedWithCustomError(s.escrow, "TimeoutNotReached");

      // Cannot settle unshipped order (Buyer 2) even after deadline
      await time.increaseTo(unlockAt + 1n);
      await expect(
        s.escrow.connect(s.organizer).claimTimeoutSettlement(s.campaignId, s.buyer2.address)
      ).to.be.revertedWithCustomError(s.escrow, "NotShipped");

      // Now Buyer 1's timeout settlement succeeds
      await expect(
        s.escrow.connect(s.organizer).claimTimeoutSettlement(s.campaignId, s.buyer1.address)
      )
        .to.emit(s.escrow, "TimeoutSettled")
        .withArgs(s.campaignId, s.buyer1.address, tailPerOrder);

      const orgDelta = await s.netTokenDelta(
        () => s.escrow.connect(s.organizer).withdraw(s.token),
        s.organizer.address
      );
      expect(orgDelta).to.equal(tailPerOrder);
      await assertBalanceConservation(s.escrow, s.usdc, s.token, [s.campaignId], s.allAccounts);
    });

    it("Scenario 5: Unresponsive arbitrator -> fallback auto-settlement guarantees zero deadlock (10000 & 5000 bps)", async function () {
      for (const fallbackBps of [10000, 5000]) {
        const s = await setupCampaign({ fallbackBuyerBps: fallbackBps });
        const depositPerOrder = (s.unitPrice * 3000n) / 10000n;
        const tailPerOrder = s.unitPrice - depositPerOrder;

        for (const b of s.buyers) {
          await s.fundAndJoin(b, 1n);
        }
        await time.increaseTo(BigInt(s.params.fundingDeadline) + 1n);
        await s.escrow.connect(s.organizer).confirmCampaign(s.campaignId);
        await s.escrow.connect(s.organizer).withdrawDeposit(s.campaignId);

        await time.increaseTo(BigInt(s.params.deliveryDeadline) + 1n);
        await s.escrow.connect(s.buyer1).openDispute(s.campaignId, SAMPLE_EVIDENCE_HASH);

        const order = await s.escrow.getOrder(s.campaignId, s.buyer1.address);

        // Fallback cannot execute before disputeDeadline
        await expect(
          s.escrow.connect(s.outsider).executeArbitrationFallback(s.campaignId, s.buyer1.address)
        ).to.be.revertedWithCustomError(s.escrow, "DisputeStillActive");

        // Advance past disputeDeadline
        await time.increaseTo(BigInt(order.disputeDeadline) + 1n);

        // Late arbitrator ruling is now rejected
        await expect(
          s.escrow.connect(s.arbitrator).resolveDispute(s.campaignId, s.buyer1.address, 0)
        ).to.be.revertedWithCustomError(s.escrow, "DisputeExpired");

        const expectedBuyer = (tailPerOrder * BigInt(fallbackBps)) / 10000n;
        const expectedOrg = tailPerOrder - expectedBuyer;

        // Anyone (even outsider) can trigger the deterministic fallback rule
        await expect(
          s.escrow.connect(s.outsider).executeArbitrationFallback(s.campaignId, s.buyer1.address)
        )
          .to.emit(s.escrow, "DisputeResolved")
          .withArgs(s.campaignId, s.buyer1.address, fallbackBps, expectedBuyer, expectedOrg, true);

        if (expectedBuyer > 0n) {
          const bDelta = await s.netTokenDelta(
            () => s.escrow.connect(s.buyer1).withdraw(s.token),
            s.buyer1.address
          );
          expect(bDelta).to.equal(expectedBuyer);
        }
        if (expectedOrg > 0n) {
          const oDelta = await s.netTokenDelta(
            () => s.escrow.connect(s.organizer).withdraw(s.token),
            s.organizer.address
          );
          expect(oDelta).to.equal(expectedOrg);
        }

        await assertBalanceConservation(s.escrow, s.usdc, s.token, [s.campaignId], s.allAccounts);
      }
    });

    if (mode === "USDC") {
      it("Bonus: EIP-2612 joinCampaignWithPermit completes authorization + join in 1 transaction", async function () {
        const s = await setupCampaign();
        const paid = s.unitPrice * 2n;
        await s.usdc.faucet(s.buyer1.address, paid);
        const deadline = BigInt((await time.latest()) + ONE_DAY);
        const sig = await signPermitForJoin(s.usdc, s.buyer1, s.escrowAddr, paid, deadline);

        await expect(
          s.escrow
            .connect(s.buyer1)
            .joinCampaignWithPermit(s.campaignId, 2n, deadline, sig.v, sig.r, sig.s)
        )
          .to.emit(s.escrow, "OrderJoined");

        expect((await s.escrow.getOrder(s.campaignId, s.buyer1.address)).paidAmount).to.equal(paid);
        await assertBalanceConservation(s.escrow, s.usdc, s.token, [s.campaignId], s.allAccounts);
      });

      it("Bonus: joinCampaignWithPermit rejects invalid signature with zero prior allowance", async function () {
        const s = await setupCampaign();
        const paid = s.unitPrice;
        await s.usdc.faucet(s.buyer1.address, paid);
        const deadline = BigInt((await time.latest()) + ONE_DAY);
        const badSig = await signPermitForJoin(s.usdc, s.buyer2, s.escrowAddr, paid, deadline);

        await expect(
          s.escrow
            .connect(s.buyer1)
            .joinCampaignWithPermit(s.campaignId, 1n, deadline, badSig.v, badSig.r, badSig.s)
        ).to.be.reverted;
      });
    }
  });
}
