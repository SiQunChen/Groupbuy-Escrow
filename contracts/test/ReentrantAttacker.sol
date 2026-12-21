// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {GroupBuyEscrow} from "../GroupBuyEscrow.sol";

/**
 * @title ReentrantAttacker
 * @notice Security test harness attempting reentrancy against native ETH payouts.
 */
contract ReentrantAttacker {
    enum AttackTarget {
        NONE,
        REFUND,
        DEPOSIT,
        WITHDRAW
    }

    GroupBuyEscrow public immutable escrow;
    AttackTarget public attackTarget;
    uint256 public targetCampaignId;
    uint256 public reenterAttempts;
    bool public reenterSucceeded;

    constructor(address escrowAddress) {
        escrow = GroupBuyEscrow(escrowAddress);
    }

    function joinETH(uint256 campaignId, uint64 quantity) external payable {
        escrow.joinCampaign{value: msg.value}(campaignId, quantity);
    }

    function createAndLaunchCampaign(GroupBuyEscrow.CampaignParams calldata p) external returns (uint256) {
        return escrow.createCampaign(p);
    }

    function confirmCampaign(uint256 campaignId) external {
        escrow.confirmCampaign(campaignId);
    }

    function attackRefund(uint256 campaignId) external {
        attackTarget = AttackTarget.REFUND;
        targetCampaignId = campaignId;
        reenterAttempts = 0;
        reenterSucceeded = false;
        escrow.claimRefund(campaignId);
    }

    function attackDeposit(uint256 campaignId) external {
        attackTarget = AttackTarget.DEPOSIT;
        targetCampaignId = campaignId;
        reenterAttempts = 0;
        reenterSucceeded = false;
        escrow.withdrawDeposit(campaignId);
    }

    function attackWithdraw() external {
        attackTarget = AttackTarget.WITHDRAW;
        reenterAttempts = 0;
        reenterSucceeded = false;
        escrow.withdraw(address(0));
    }

    receive() external payable {
        if (reenterAttempts < 1 && attackTarget != AttackTarget.NONE) {
            reenterAttempts++;
            if (attackTarget == AttackTarget.REFUND) {
                try escrow.claimRefund(targetCampaignId) {
                    reenterSucceeded = true;
                } catch {}
            } else if (attackTarget == AttackTarget.DEPOSIT) {
                try escrow.withdrawDeposit(targetCampaignId) {
                    reenterSucceeded = true;
                } catch {}
            } else if (attackTarget == AttackTarget.WITHDRAW) {
                try escrow.withdraw(address(0)) {
                    reenterSucceeded = true;
                } catch {}
            }
        }
    }
}
