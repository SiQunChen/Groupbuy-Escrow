# 真實 L2 測試網端到端部署與交易佐證（baseSepolia）

- **執行時間**：2026-12-19T16:01:17.013Z
- **Chain ID**：`84532`
- **GroupBuyEscrow**：[`0xd36a15280ee62Ea90E75de1a2Eb1975F1E00C7E0`](https://sepolia.basescan.org/address/0xd36a15280ee62Ea90E75de1a2Eb1975F1E00C7E0)
- **MockUSDC**：[`0x9582B62fC60F917dA2004006F4bAA3235ef02B3b`](https://sepolia.basescan.org/address/0x9582B62fC60F917dA2004006F4bAA3235ef02B3b)
- **測試角色地址**：主揪 `0xa645A05c6d62369a8bf36f08e9efbfb210A416C7`｜買家 `0xbF1D9D136368a92290709c9d2c3Bc3AF79da29b6`｜仲裁者 `0xF214607A1C03EA455b2266e8d2bb16ab814df305`
- **驗證團購編號**：正常履約 `#1`｜爭議仲裁 `#2`｜流團自力退款 `#3`

| 情境 | 步驟 | Tx Hash | `gasUsed` | Effective Gas Price | L1 Blob Fee (`l1Fee`) | 實付總費 (ETH) |
| :--- | :--- | :--- | ---: | ---: | ---: | ---: |
| 前置準備 | MockUSDC.faucet (+300 mUSDC) | [`0xe333c307c0...`](https://sepolia.basescan.org/tx/0xe333c307c07304c1cb800953ff12c471a5d89478f5ec58bc51cc73ecde599769) | 69,574 | 0.00600 gwei | 97 wei | 0.000000417 ETH |
| 情境一：正常履約 | createCampaign (USDC) | [`0x9b8880045a...`](https://sepolia.basescan.org/tx/0x9b8880045a420829e72d2c86712c9213c35febdb4a45b67a192b592d77bed976) | 174,940 | 0.00600 gwei | 192 wei | 0.000001050 ETH |
| 情境一：正常履約 | MockUSDC.approve | [`0x19f61df3e5...`](https://sepolia.basescan.org/tx/0x19f61df3e5051fadfb9d421cceb1dad4874bb91874c705c3efda535036763a01) | 45,959 | 0.00600 gwei | 97 wei | 0.000000276 ETH |
| 情境一：正常履約 | joinCampaign (USDC) | [`0x29dcc511fa...`](https://sepolia.basescan.org/tx/0x29dcc511fa33090527ea1a285d88633c250b5c2cceef2bdaa62a91ff15285349) | 207,270 | 0.00600 gwei | 97 wei | 0.000001244 ETH |
| 情境一：正常履約 | confirmCampaign | [`0x606213cf7f...`](https://sepolia.basescan.org/tx/0x606213cf7f78273e7e3a058d7054ceae01d04b0afdd8fbe14bfc7087d7486936) | 37,346 | 0.00600 gwei | 97 wei | 0.000000224 ETH |
| 情境一：正常履約 | withdrawDeposit (30%) | [`0xe158a1a72b...`](https://sepolia.basescan.org/tx/0xe158a1a72bea1a5a0c1f69b444cba324969497588e943fb05c27937be0b3cb07) | 72,843 | 0.00600 gwei | 97 wei | 0.000000437 ETH |
| 情境一：正常履約 | confirmReceipt (70% tail) | [`0x4f39488129...`](https://sepolia.basescan.org/tx/0x4f394881292277de71836cdf6335bec18466a854241bbf4517fef6de1fc9e8de) | 57,889 | 0.00600 gwei | 97 wei | 0.000000347 ETH |
| 情境一：正常履約 | withdraw (organizer pull) | [`0x1b097aa8e3...`](https://sepolia.basescan.org/tx/0x1b097aa8e3405ce05eede00a37b5a7b29d21b4d5bc1b8876613192650b67406c) | 39,556 | 0.00600 gwei | 97 wei | 0.000000237 ETH |
| 情境三：爭議仲裁 | createCampaign (USDC) | [`0x4595a9a311...`](https://sepolia.basescan.org/tx/0x4595a9a31183ade8065abb9e07c26c1e549e1dbedddee10588da9ffb6bdb4f6f) | 174,940 | 0.00600 gwei | 321 wei | 0.000001050 ETH |
| 情境三：爭議仲裁 | MockUSDC.approve | [`0x11609c6d62...`](https://sepolia.basescan.org/tx/0x11609c6d62ae68994f7f61c3992c285c26fd3ea785ea7ecbc8c2521b2e811aa9) | 45,959 | 0.00600 gwei | 163 wei | 0.000000276 ETH |
| 情境三：爭議仲裁 | joinCampaign (USDC) | [`0xf0c4da11e0...`](https://sepolia.basescan.org/tx/0xf0c4da11e03e9558f96c4df6bc2f94da243fdefd7b7c7bdeaee91549132a8e19) | 207,270 | 0.00600 gwei | 163 wei | 0.000001244 ETH |
| 情境三：爭議仲裁 | confirmCampaign | [`0x89ea087e1f...`](https://sepolia.basescan.org/tx/0x89ea087e1f574df643dfce56eb2fc9a00ea6be4a0c5c6c411ebcab9c07896952) | 37,346 | 0.00600 gwei | 163 wei | 0.000000224 ETH |
| 情境三：爭議仲裁 | withdrawDeposit (30%) | [`0x5972c9540c...`](https://sepolia.basescan.org/tx/0x5972c9540ca8004e0770a642c7383ddc7bfa1375ce6d30530b8a6c9003869f54) | 55,743 | 0.00600 gwei | 163 wei | 0.000000334 ETH |
| 情境三：爭議仲裁 | markOrderShipped | [`0x160222295a...`](https://sepolia.basescan.org/tx/0x160222295a6acbcc3e1e66f2ac16f66a1636a3d8db157381dd625187fb410447) | 34,638 | 0.00633 gwei | 179 wei | 0.000000219 ETH |
| 情境三：爭議仲裁 | openDispute (freeze 70% tail) | [`0x9ab86814e4...`](https://sepolia.basescan.org/tx/0x9ab86814e4c5bf4a99cfcf50602288d1597af7d4299f104bc16598a096147390) | 34,312 | 0.00600 gwei | 163 wei | 0.000000206 ETH |
| 情境三：爭議仲裁 | resolveDispute (100% tail to buyer) | [`0x887c61a5d9...`](https://sepolia.basescan.org/tx/0x887c61a5d92eef28853e9b578b1867422430cadd20ca8241a14a3b19a25a0f3d) | 61,721 | 0.00600 gwei | 163 wei | 0.000000370 ETH |
| 情境三：爭議仲裁 | withdraw (buyer pull 70%) | [`0x2bff02b7c7...`](https://sepolia.basescan.org/tx/0x2bff02b7c7e0c9d739d92e17898d34df79d2105f658d9908ccd3eec4643bf124) | 39,556 | 0.00600 gwei | 163 wei | 0.000000237 ETH |
| 情境二：流團自力退款 | createCampaign (MOQ=2, 20s window) | [`0xb3b8b8e959...`](https://sepolia.basescan.org/tx/0xb3b8b8e95920103e5e18e5bac182061637a33ff415bbd2f49c71e41ca6b19a7f) | 174,916 | 0.00600 gwei | 323 wei | 0.000001049 ETH |
| 情境二：流團自力退款 | MockUSDC.approve | [`0xfed6c7e3d3...`](https://sepolia.basescan.org/tx/0xfed6c7e3d3135fcc7fbed0299145ea416c0c7e7e484f593ab1d2d03c8a6e9aae) | 45,959 | 0.00600 gwei | 163 wei | 0.000000276 ETH |
| 情境二：流團自力退款 | joinCampaign (qty=1 < MOQ) | [`0x163bb6e16a...`](https://sepolia.basescan.org/tx/0x163bb6e16a568163e501e6e585bd01a5191a8c6ed6c6307abdba5c47679c9da6) | 207,270 | 0.00600 gwei | 163 wei | 0.000001244 ETH |
| 情境二：流團自力退款 | claimRefund (100% principal pull) | [`0xca40fc79ce...`](https://sepolia.basescan.org/tx/0xca40fc79ce8beae3068c95d6e16df8f4baea7f7a4bde4eae55d0056678a67e43) | 57,594 | 0.00600 gwei | 163 wei | 0.000000346 ETH |
