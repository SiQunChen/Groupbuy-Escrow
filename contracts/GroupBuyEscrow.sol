// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {IERC20Permit} from "@openzeppelin/contracts/token/ERC20/extensions/IERC20Permit.sol";
import {SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import {ReentrancyGuard} from "@openzeppelin/contracts/utils/ReentrancyGuard.sol";

/**
 * @title GroupBuyEscrow
 * @notice Trust-minimized conditional escrow for cross-border community group buys.
 * @dev Key architectural properties:
 *      1. Strict O(1) complexity: zero loops over participant arrays. Orders use mappings;
 *         refunds and tail settlements are strictly pull-based.
 *      2. Dual-asset support: ERC-20 stablecoins (e.g., USDC / MockUSDC, including EIP-2612 permit)
 *         when paymentToken != address(0), and native ETH (msg.value) when paymentToken == address(0).
 *      3. Zero-dust accounting: each order splits deposit/tail at join time and updates exact
 *         campaign pools so sum(escrowBalance) + sum(claimableBalances) == contract balance.
 *      4. Deadlock freedom: pre-agreed arbitrator with bounded arbitrationPeriod plus an
 *         immutable fallbackBuyerBps settlement callable by anyone after timeout.
 */
contract GroupBuyEscrow is ReentrancyGuard {
    using SafeERC20 for IERC20;

    uint16 public constant BPS_DENOMINATOR = 10_000;
    uint16 public constant MAX_DEPOSIT_BPS = 5_000; // Max 50% procurement deposit; >=50% tail stays locked
    uint48 public constant MAX_PERIOD = 365 days; // Upper bound prevents uint48 timestamp wrap-around

    enum CampaignStatus {
        FUNDING,
        ACTIVE,
        FAILED
    }

    enum OrderStatus {
        NONE,
        LOCKED,
        REFUNDED,
        RELEASED,
        DISPUTED,
        RESOLVED
    }

    struct CampaignParams {
        address paymentToken;     // address(0) = native ETH, else standard ERC-20 (non-fee-on-transfer)
        address arbitrator;       // immutable pre-agreed arbitrator (!= 0, != organizer)
        bytes32 contentHash;      // off-chain product specification & terms hash (zero PII on-chain)
        uint256 unitPrice;        // unit price in wei or ERC-20 base units
        uint64 minQuantity;       // MOQ threshold required to succeed
        uint64 maxQuantity;       // optional cap (0 = unlimited)
        uint16 depositBps;        // 0..5000 bps released to organizer upon campaign confirmation
        uint16 fallbackBuyerBps;  // 0..10000 bps of tail refunded to buyer if arbitrator times out
        uint48 fundingDeadline;   // timestamp when fundraising window closes
        uint48 confirmDeadline;   // timestamp by which organizer must confirm after meeting MOQ
        uint48 deliveryDeadline;  // expected delivery deadline for organizer fulfillment
        uint48 inspectionPeriod;  // seconds buyer has to inspect after markOrderShipped
        uint48 arbitrationPeriod; // seconds arbitrator has to resolve after openDispute
    }

    struct Campaign {
        // Slot 1 (26 bytes)
        address organizer;
        uint16 depositBps;
        uint16 fallbackBuyerBps;
        CampaignStatus status;
        bool depositWithdrawn;
        // Slot 2 (32 bytes)
        address arbitrator;
        uint48 fundingDeadline;
        uint48 confirmDeadline;
        // Slot 3 (32 bytes)
        address paymentToken;
        uint48 deliveryDeadline;
        uint48 arbitrationPeriod;
        // Slot 4
        bytes32 contentHash;
        // Slot 5
        uint256 unitPrice;
        // Slot 6 (30 bytes)
        uint64 minQuantity;
        uint64 maxQuantity;
        uint64 totalQuantity;
        uint48 inspectionPeriod;
        // Slots 7-9
        uint256 totalDepositPool;
        uint256 totalTailPool;
        uint256 escrowBalance;
    }

    struct Order {
        uint256 paidAmount;     // Slot 1: total deposited (depositShare + tailShare)
        uint256 tailAmount;     // Slot 2: remaining tail locked per order
        uint64 quantity;        // Slot 3 (21 bytes)
        uint48 shippedAt;
        uint48 disputeDeadline;
        OrderStatus status;
    }

    uint256 public nextCampaignId = 1;
    mapping(uint256 => Campaign) private _campaigns;
    mapping(uint256 => mapping(address => Order)) private _orders;
    // Pull-payment ledger: claimableBalances[paymentToken][recipient]
    mapping(address => mapping(address => uint256)) public claimableBalances;

    // -------------------------------------------------------------------------
    // Events
    // -------------------------------------------------------------------------

    event CampaignCreated(
        uint256 indexed campaignId,
        address indexed organizer,
        address indexed arbitrator,
        address paymentToken,
        bytes32 contentHash,
        uint256 unitPrice,
        uint64 minQuantity,
        uint64 maxQuantity,
        uint16 depositBps,
        uint16 fallbackBuyerBps,
        uint48 fundingDeadline,
        uint48 confirmDeadline,
        uint48 deliveryDeadline,
        uint48 inspectionPeriod,
        uint48 arbitrationPeriod
    );

    event OrderJoined(
        uint256 indexed campaignId,
        address indexed buyer,
        uint64 quantity,
        uint256 paidAmount,
        uint256 depositShare,
        uint256 tailShare
    );

    event CampaignConfirmed(
        uint256 indexed campaignId,
        uint64 totalQuantity,
        uint256 totalDepositPool,
        uint256 totalTailPool
    );

    event CampaignFailed(uint256 indexed campaignId, uint64 totalQuantity);

    event DepositWithdrawn(uint256 indexed campaignId, address indexed organizer, uint256 amount);

    event RefundClaimed(uint256 indexed campaignId, address indexed buyer, uint256 amount);

    event OrderShipped(
        uint256 indexed campaignId,
        address indexed buyer,
        uint48 shippedAt,
        bytes32 shipmentHash
    );

    event ReceiptConfirmed(uint256 indexed campaignId, address indexed buyer, uint256 tailAmount);

    event TimeoutSettled(uint256 indexed campaignId, address indexed buyer, uint256 tailAmount);

    event DisputeOpened(
        uint256 indexed campaignId,
        address indexed buyer,
        uint48 disputeDeadline,
        bytes32 evidenceHash
    );

    event DisputeResolved(
        uint256 indexed campaignId,
        address indexed buyer,
        uint16 buyerShareBps,
        uint256 buyerAmount,
        uint256 organizerAmount,
        bool isFallback
    );

    event BalanceWithdrawn(address indexed token, address indexed recipient, uint256 amount);

    // -------------------------------------------------------------------------
    // Errors
    // -------------------------------------------------------------------------

    error CampaignNotFound();
    error InvalidParams();
    error InvalidStatus();
    error Unauthorized();
    error AlreadyJoined();
    error ZeroQuantity();
    error MaxQuantityExceeded();
    error IncorrectPaymentValue();
    error FundingClosed();
    error FundingStillOpen();
    error ConfirmationExpired();
    error ThresholdNotMet();
    error CampaignNotFailed();
    error DepositAlreadyWithdrawn();
    error OrderNotLocked();
    error OrderNotDisputed();
    error DeliveryDeadlinePassed();
    error AlreadyShipped();
    error NotShipped();
    error TimeoutNotReached();
    error DisputeNotAvailable();
    error DisputeExpired();
    error DisputeStillActive();
    error NothingToWithdraw();
    error NativeTransferFailed();
    error PermitNotSupportedForETH();
    error InvalidBps();

    // -------------------------------------------------------------------------
    // Campaign Creation & Participation (O(1))
    // -------------------------------------------------------------------------

    /**
     * @notice Create a new immutable conditional escrow group-buy campaign.
     */
    function createCampaign(CampaignParams calldata p) external returns (uint256 campaignId) {
        if (
            p.arbitrator == address(0) ||
            p.arbitrator == msg.sender ||
            (p.paymentToken != address(0) && p.paymentToken.code.length == 0) ||
            p.unitPrice == 0 ||
            p.minQuantity == 0 ||
            (p.maxQuantity != 0 && p.maxQuantity < p.minQuantity) ||
            p.depositBps > MAX_DEPOSIT_BPS ||
            p.fallbackBuyerBps > BPS_DENOMINATOR ||
            p.fundingDeadline <= block.timestamp ||
            p.confirmDeadline <= p.fundingDeadline ||
            p.deliveryDeadline <= p.confirmDeadline ||
            p.deliveryDeadline > type(uint48).max - MAX_PERIOD ||
            p.inspectionPeriod == 0 ||
            p.inspectionPeriod > MAX_PERIOD ||
            p.arbitrationPeriod == 0 ||
            p.arbitrationPeriod > MAX_PERIOD
        ) {
            revert InvalidParams();
        }

        campaignId = nextCampaignId++;
        Campaign storage c = _campaigns[campaignId];
        c.organizer = msg.sender;
        c.depositBps = p.depositBps;
        c.fallbackBuyerBps = p.fallbackBuyerBps;
        c.status = CampaignStatus.FUNDING;
        c.arbitrator = p.arbitrator;
        c.fundingDeadline = p.fundingDeadline;
        c.confirmDeadline = p.confirmDeadline;
        c.paymentToken = p.paymentToken;
        c.deliveryDeadline = p.deliveryDeadline;
        c.arbitrationPeriod = p.arbitrationPeriod;
        c.contentHash = p.contentHash;
        c.unitPrice = p.unitPrice;
        c.minQuantity = p.minQuantity;
        c.maxQuantity = p.maxQuantity;
        c.inspectionPeriod = p.inspectionPeriod;

        emit CampaignCreated(
            campaignId,
            msg.sender,
            p.arbitrator,
            p.paymentToken,
            p.contentHash,
            p.unitPrice,
            p.minQuantity,
            p.maxQuantity,
            p.depositBps,
            p.fallbackBuyerBps,
            p.fundingDeadline,
            p.confirmDeadline,
            p.deliveryDeadline,
            p.inspectionPeriod,
            p.arbitrationPeriod
        );
    }

    /**
     * @notice Join a campaign during the funding window (supports ERC-20 and native ETH).
     */
    function joinCampaign(uint256 campaignId, uint64 quantity) external payable nonReentrant {
        Campaign storage c = _getCampaign(campaignId);
        uint256 paid = _validateAndRecordJoin(campaignId, c, quantity);

        if (c.paymentToken == address(0)) {
            if (msg.value != paid) revert IncorrectPaymentValue();
        } else {
            if (msg.value != 0) revert IncorrectPaymentValue();
            IERC20(c.paymentToken).safeTransferFrom(msg.sender, address(this), paid);
        }
    }

    /**
     * @notice Join an ERC-20 campaign in a single transaction via EIP-2612 permit signature.
     */
    function joinCampaignWithPermit(
        uint256 campaignId,
        uint64 quantity,
        uint256 permitDeadline,
        uint8 v,
        bytes32 r,
        bytes32 s
    ) external nonReentrant {
        Campaign storage c = _getCampaign(campaignId);
        if (c.paymentToken == address(0)) revert PermitNotSupportedForETH();

        uint256 paid = _validateAndRecordJoin(campaignId, c, quantity);

        // Try-catch guards against mempool permit front-running DoS; safeTransferFrom enforces allowance.
        try
            IERC20Permit(c.paymentToken).permit(
                msg.sender,
                address(this),
                paid,
                permitDeadline,
                v,
                r,
                s
            )
        {} catch {}

        IERC20(c.paymentToken).safeTransferFrom(msg.sender, address(this), paid);
    }

    // -------------------------------------------------------------------------
    // Campaign Confirmation, Deposit Release & Failure Refund (O(1))
    // -------------------------------------------------------------------------

    /**
     * @notice Organizer confirms the campaign once MOQ is met (after funding closes or sold out).
     */
    function confirmCampaign(uint256 campaignId) external {
        Campaign storage c = _getCampaign(campaignId);
        if (msg.sender != c.organizer) revert Unauthorized();
        if (c.status != CampaignStatus.FUNDING) revert InvalidStatus();
        if (block.timestamp > c.confirmDeadline) revert ConfirmationExpired();
        if (c.totalQuantity < c.minQuantity) revert ThresholdNotMet();

        bool soldOut = c.maxQuantity != 0 && c.totalQuantity == c.maxQuantity;
        if (block.timestamp <= c.fundingDeadline && !soldOut) revert FundingStillOpen();

        c.status = CampaignStatus.ACTIVE;

        emit CampaignConfirmed(campaignId, c.totalQuantity, c.totalDepositPool, c.totalTailPool);
    }

    /**
     * @notice Organizer withdraws the pre-agreed procurement deposit once after campaign confirmation.
     */
    function withdrawDeposit(uint256 campaignId) external nonReentrant {
        Campaign storage c = _getCampaign(campaignId);
        if (msg.sender != c.organizer) revert Unauthorized();
        if (c.status != CampaignStatus.ACTIVE) revert InvalidStatus();
        if (c.depositWithdrawn) revert DepositAlreadyWithdrawn();

        uint256 amount = c.totalDepositPool;
        if (amount == 0) revert NothingToWithdraw();

        c.depositWithdrawn = true;
        c.escrowBalance -= amount;

        emit DepositWithdrawn(campaignId, msg.sender, amount);
        _transferOut(c.paymentToken, msg.sender, amount);
    }

    /**
     * @notice Pull-based 100% principal refund when campaign fails MOQ or organizer misses confirmation.
     */
    function claimRefund(uint256 campaignId) external nonReentrant {
        Campaign storage c = _getCampaign(campaignId);
        if (!_isCampaignFailed(c)) revert CampaignNotFailed();

        Order storage o = _orders[campaignId][msg.sender];
        if (o.status != OrderStatus.LOCKED) revert OrderNotLocked();

        if (c.status == CampaignStatus.FUNDING) {
            c.status = CampaignStatus.FAILED;
            emit CampaignFailed(campaignId, c.totalQuantity);
        }

        uint256 refundAmount = o.paidAmount;
        o.status = OrderStatus.REFUNDED;
        c.escrowBalance -= refundAmount;

        emit RefundClaimed(campaignId, msg.sender, refundAmount);
        _transferOut(c.paymentToken, msg.sender, refundAmount);
    }

    // -------------------------------------------------------------------------
    // Per-Order Delivery, Disputes & Deadlock-Free Fallback (O(1))
    // -------------------------------------------------------------------------

    /**
     * @notice Organizer records off-chain shipment proof hash before deliveryDeadline to start buyer inspection.
     */
    function markOrderShipped(
        uint256 campaignId,
        address buyer,
        bytes32 shipmentHash
    ) external {
        Campaign storage c = _getCampaign(campaignId);
        if (msg.sender != c.organizer) revert Unauthorized();
        if (c.status != CampaignStatus.ACTIVE) revert InvalidStatus();
        if (block.timestamp > c.deliveryDeadline) revert DeliveryDeadlinePassed();

        Order storage o = _orders[campaignId][buyer];
        if (o.status != OrderStatus.LOCKED) revert OrderNotLocked();
        if (o.shippedAt != 0) revert AlreadyShipped();

        uint48 shippedAt = uint48(block.timestamp);
        o.shippedAt = shippedAt;

        emit OrderShipped(campaignId, buyer, shippedAt, shipmentHash);
    }

    /**
     * @notice Buyer confirms receipt for their own order, releasing only that order's tail to organizer credit.
     */
    function confirmReceipt(uint256 campaignId) external {
        Campaign storage c = _getCampaign(campaignId);
        if (c.status != CampaignStatus.ACTIVE) revert InvalidStatus();

        Order storage o = _orders[campaignId][msg.sender];
        if (o.status != OrderStatus.LOCKED) revert OrderNotLocked();

        uint256 tail = o.tailAmount;
        o.status = OrderStatus.RELEASED;
        c.escrowBalance -= tail;
        claimableBalances[c.paymentToken][c.organizer] += tail;

        emit ReceiptConfirmed(campaignId, msg.sender, tail);
    }

    /**
     * @notice Organizer settles tail if shipped before deadline and buyer never responded within inspection window.
     */
    function claimTimeoutSettlement(uint256 campaignId, address buyer) external {
        Campaign storage c = _getCampaign(campaignId);
        if (msg.sender != c.organizer) revert Unauthorized();
        if (c.status != CampaignStatus.ACTIVE) revert InvalidStatus();

        Order storage o = _orders[campaignId][buyer];
        if (o.status != OrderStatus.LOCKED) revert OrderNotLocked();
        if (o.shippedAt == 0) revert NotShipped();

        uint256 inspectionEnd = uint256(o.shippedAt) + uint256(c.inspectionPeriod);
        uint256 unlockAt = inspectionEnd > c.deliveryDeadline ? inspectionEnd : c.deliveryDeadline;
        if (block.timestamp <= unlockAt) revert TimeoutNotReached();

        uint256 tail = o.tailAmount;
        o.status = OrderStatus.RELEASED;
        c.escrowBalance -= tail;
        claimableBalances[c.paymentToken][c.organizer] += tail;

        emit TimeoutSettled(campaignId, buyer, tail);
    }

    /**
     * @notice Buyer freezes their own order tail and opens an arbitration dispute.
     *         Available once marked shipped OR once deliveryDeadline has elapsed.
     */
    function openDispute(uint256 campaignId, bytes32 evidenceHash) external {
        Campaign storage c = _getCampaign(campaignId);
        if (c.status != CampaignStatus.ACTIVE) revert InvalidStatus();

        Order storage o = _orders[campaignId][msg.sender];
        if (o.status != OrderStatus.LOCKED) revert OrderNotLocked();
        if (o.shippedAt == 0 && block.timestamp <= c.deliveryDeadline) {
            revert DisputeNotAvailable();
        }

        uint256 deadline256 = block.timestamp + uint256(c.arbitrationPeriod);
        if (deadline256 > type(uint48).max) revert InvalidParams();
        uint48 deadline = uint48(deadline256);
        o.status = OrderStatus.DISPUTED;
        o.disputeDeadline = deadline;

        emit DisputeOpened(campaignId, msg.sender, deadline, evidenceHash);
    }

    /**
     * @notice Pre-agreed arbitrator splits disputed tail between buyer and organizer before disputeDeadline.
     */
    function resolveDispute(
        uint256 campaignId,
        address buyer,
        uint16 buyerShareBps
    ) external {
        Campaign storage c = _getCampaign(campaignId);
        if (msg.sender != c.arbitrator) revert Unauthorized();
        if (buyerShareBps > BPS_DENOMINATOR) revert InvalidBps();

        Order storage o = _orders[campaignId][buyer];
        if (o.status != OrderStatus.DISPUTED) revert OrderNotDisputed();
        if (block.timestamp > o.disputeDeadline) revert DisputeExpired();

        _settleSplit(campaignId, c, buyer, o, buyerShareBps, false);
    }

    /**
     * @notice Deadlock-free fallback callable by anyone if arbitrator fails to rule before disputeDeadline.
     */
    function executeArbitrationFallback(uint256 campaignId, address buyer) external {
        Campaign storage c = _getCampaign(campaignId);
        Order storage o = _orders[campaignId][buyer];
        if (o.status != OrderStatus.DISPUTED) revert OrderNotDisputed();
        if (block.timestamp <= o.disputeDeadline) revert DisputeStillActive();

        _settleSplit(campaignId, c, buyer, o, c.fallbackBuyerBps, true);
    }

    /**
     * @notice Pull-based withdrawal of all accumulated tail releases and dispute settlements for a token.
     */
    function withdraw(address token) external nonReentrant {
        uint256 amount = claimableBalances[token][msg.sender];
        if (amount == 0) revert NothingToWithdraw();

        claimableBalances[token][msg.sender] = 0;

        emit BalanceWithdrawn(token, msg.sender, amount);
        _transferOut(token, msg.sender, amount);
    }

    // -------------------------------------------------------------------------
    // Views
    // -------------------------------------------------------------------------

    function getCampaign(uint256 campaignId) external view returns (Campaign memory) {
        return _getCampaign(campaignId);
    }

    function getOrder(uint256 campaignId, address buyer) external view returns (Order memory) {
        _getCampaign(campaignId);
        return _orders[campaignId][buyer];
    }

    function getEffectiveStatus(uint256 campaignId) external view returns (CampaignStatus) {
        Campaign storage c = _getCampaign(campaignId);
        if (_isCampaignFailed(c)) return CampaignStatus.FAILED;
        return c.status;
    }

    function getTimeoutUnlockAt(uint256 campaignId, address buyer) external view returns (uint256) {
        Campaign storage c = _getCampaign(campaignId);
        Order storage o = _orders[campaignId][buyer];
        if (o.shippedAt == 0) return 0;
        uint256 inspectionEnd = uint256(o.shippedAt) + uint256(c.inspectionPeriod);
        return inspectionEnd > c.deliveryDeadline ? inspectionEnd : c.deliveryDeadline;
    }

    // -------------------------------------------------------------------------
    // Internal Helpers
    // -------------------------------------------------------------------------

    function _getCampaign(uint256 campaignId) internal view returns (Campaign storage c) {
        c = _campaigns[campaignId];
        if (c.organizer == address(0)) revert CampaignNotFound();
    }

    function _isCampaignFailed(Campaign storage c) internal view returns (bool) {
        if (c.status == CampaignStatus.FAILED) return true;
        if (c.status != CampaignStatus.FUNDING) return false;
        bool missedMoq = block.timestamp > c.fundingDeadline && c.totalQuantity < c.minQuantity;
        bool missedConfirm = block.timestamp > c.confirmDeadline;
        return missedMoq || missedConfirm;
    }

    function _validateAndRecordJoin(
        uint256 campaignId,
        Campaign storage c,
        uint64 quantity
    ) internal returns (uint256 paid) {
        if (c.status != CampaignStatus.FUNDING) revert InvalidStatus();
        if (block.timestamp > c.fundingDeadline) revert FundingClosed();
        if (msg.sender == c.organizer || msg.sender == c.arbitrator) revert Unauthorized();
        if (quantity == 0) revert ZeroQuantity();

        Order storage o = _orders[campaignId][msg.sender];
        if (o.status != OrderStatus.NONE) revert AlreadyJoined();

        uint64 newTotal = c.totalQuantity + quantity;
        if (c.maxQuantity != 0 && newTotal > c.maxQuantity) revert MaxQuantityExceeded();

        paid = c.unitPrice * uint256(quantity);
        uint256 depositShare = (paid * c.depositBps) / BPS_DENOMINATOR;
        uint256 tailShare = paid - depositShare;

        o.paidAmount = paid;
        o.tailAmount = tailShare;
        o.quantity = quantity;
        o.status = OrderStatus.LOCKED;

        c.totalQuantity = newTotal;
        c.totalDepositPool += depositShare;
        c.totalTailPool += tailShare;
        c.escrowBalance += paid;

        emit OrderJoined(campaignId, msg.sender, quantity, paid, depositShare, tailShare);
    }

    function _settleSplit(
        uint256 campaignId,
        Campaign storage c,
        address buyer,
        Order storage o,
        uint16 buyerShareBps,
        bool isFallback
    ) internal {
        uint256 tail = o.tailAmount;
        uint256 buyerAmount = (tail * buyerShareBps) / BPS_DENOMINATOR;
        uint256 organizerAmount = tail - buyerAmount;

        o.status = OrderStatus.RESOLVED;
        c.escrowBalance -= tail;

        if (buyerAmount > 0) {
            claimableBalances[c.paymentToken][buyer] += buyerAmount;
        }
        if (organizerAmount > 0) {
            claimableBalances[c.paymentToken][c.organizer] += organizerAmount;
        }

        emit DisputeResolved(
            campaignId,
            buyer,
            buyerShareBps,
            buyerAmount,
            organizerAmount,
            isFallback
        );
    }

    function _transferOut(address token, address to, uint256 amount) internal {
        if (token == address(0)) {
            (bool ok, ) = payable(to).call{value: amount}("");
            if (!ok) revert NativeTransferFailed();
        } else {
            IERC20(token).safeTransfer(to, amount);
        }
    }
}
