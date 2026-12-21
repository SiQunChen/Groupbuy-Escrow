# 跨境社群團購條件式託管智慧合約（GroupBuyEscrow）

本專案實作課程專題「**區塊鏈應用於跨境社群團購與代購之條件式託管機制**」之核心智慧合約、完整安全性與 `O(1)` 擴展性測試、EIP-4844 Layer 2 即時費率實證腳本、L2 測試網部署腳本與雙模式 Demo 網頁。

> **環境說明**：本機已透過 SHA256 驗證安裝免系統管理員權限之 Node.js 22 LTS 至 `%LOCALAPPDATA%\Programs\nodejs-v22`（並已加入使用者 `PATH`；若舊終端機尚未重新整理，請先開啟新 PowerShell 視窗）。

---

## 一、核心檔案導覽

- **智慧合約**
  - [GroupBuyEscrow.sol](contracts/GroupBuyEscrow.sol)：多團購獨立帳本條件式託管主合約（嚴格 `O(1)`、Pull Payment、Zero-Dust 分拆、支援 **ERC-20 穩定幣 / EIP-2612 Permit** 與 **原生 ETH** 雙模式、`MAX_DEPOSIT_BPS = 5000`、事前共識仲裁＋逾時備援防死鎖）。
  - [MockUSDC.sol](contracts/MockUSDC.sol)：6 位小數測試穩定幣（支援標準 `approve`、`EIP-2612 permit` 與 `faucet`）。
  - `contracts/test/`：`ReentrantAttacker.sol`（重入攻擊）、`RevertingReceiver.sol`（惡意拒收 DoS）、`NaivePushRefundBaseline.sol`（`O(N)` 迴圈 Push 退款反面對照）。
- **自動化測試與實證報表**
  - `test/01_scenarios.test.ts`：五大端到端路徑 ×（MockUSDC + ETH）雙資產模式＋EIP-2612 單筆交易測試。
  - `test/02_security.test.ts`：參數校驗、權限控制、非法跨階跳轉、重入防護、惡意拒收 DoS、多團奇數單價零誤差餘額守恆不變量。
  - `test/03_scalability_o1.test.ts`：10 / 50 / 100 人規模 `O(1)` 複雜度實證 vs. `NaivePushRefundBaseline` 線性爆炸對照。
- **文件、報表與展示資產**
  - [proposal_revised.md](proposal_revised.md)：完整專題 Proposal（已補充階段二～三實作、安全稽核、實證數據與混合架構技術分析）。
  - [demo_5min_script.md](demo_5min_script.md)：3.5 分鐘簡報配速、48 秒影片逐段配音講稿與 Q&A 防禦卡。
  - `demo_video.mp4`：48.5 秒 `1280×720` 實機操作展示影片（已嵌入 [Canva 簡報 Slide 4](https://www.canva.com/d/D9mHD9EDufSwE2c)）。
  - [l2_fee_proof_report.md](reports/l2_fee_proof_report.md)：讀取 Base Mainnet（`GasPriceOracle.getL1Fee`）、Arbitrum One（`ArbGasInfo` + Brotli 壓縮）、Ethereum L1 與 Chainlink 即時參數產出之五張實證表。
  - [testnet_tx_evidence.md](reports/testnet_tx_evidence.md)：**Base Sepolia 已部署實證**（`GroupBuyEscrow`: [`0xd36a15280ee62Ea90E75de1a2Eb1975F1E00C7E0`](https://sepolia.basescan.org/address/0xd36a15280ee62Ea90E75de1a2Eb1975F1E00C7E0)、`MockUSDC`: [`0x9582B62fC60F917dA2004006F4bAA3235ef02B3b`](https://sepolia.basescan.org/address/0x9582B62fC60F917dA2004006F4bAA3235ef02B3b)，三大情境共 21 筆公開交易）。
- **精簡 Demo 前端**
  - `frontend/`：Vite + React + TypeScript + Ethers v6 雙模式介面（本機快轉演示 + Base/Arbitrum Sepolia MetaMask）。

---

## 二、常用驗證與重現指令

```powershell
# 1. 編譯合約
npm run compile

# 2. 執行全套 22 項測試（五大情境、安全攻擊、O(1) 擴展性）
npm test

# 3. 重跑 Gas 基準量測與主網即時 EIP-4844 費率實證報表
npm run benchmark
npm run analyze:fees
npm run sync:frontend
```

---

## 三、啟動 5 分鐘現場 Demo 網頁（本機快轉模式）

開兩個 PowerShell 視窗：

**視窗 1（啟動本機區塊鏈節點）**：
```powershell
npm run node
```

**視窗 2（部署示範團購並啟動網頁）**：
```powershell
npm run deploy:local
npm run sync:frontend
Set-Location frontend
npm run dev
```

開啟瀏覽器前往 `http://localhost:5173`，即可透過頂端按鈕切換「主揪／團員 A–C／仲裁者」並使用時間快轉器（`+15 天`、`+105 天` 等）於 2 分鐘內走完 2–6 個月交期之所有路徑。

---

## 四、部署真實 L2 測試網佐證（里程碑 M5：Base Sepolia / Arbitrum Sepolia）

1. 複製 [.env.example](.env.example) 為 `.env`。
2. 準備 **全新專用測試錢包**（**切勿使用含真實資產的錢包**），填入：
   - `DEPLOYER_PRIVATE_KEY`（主揪，領取約 `0.02` Base Sepolia ETH）
   - `BUYER_PRIVATE_KEY`（買家，領取約 `0.005` Base Sepolia ETH）
   - `ARBITRATOR_PRIVATE_KEY`（仲裁者，可為空或少量 ETH；E2E 腳本需要 3 個地址區分角色）
   - （選填）`BASESCAN_API_KEY` 或 `ETHERSCAN_API_KEY`（部署後自動 Verify 原始碼）
3. 執行部署與真實鏈上端到端交易佐證：
```powershell
npm run deploy:base-sepolia
npm run e2e:base-sepolia
npm run sync:frontend
```
執行完成後將自動產出 `reports/testnet_tx_evidence.md`（內含 Basescan 合約與 Tx Hash 連結、實測 `gasUsed` 與原生 EIP-4844 `l1Fee`）。若改用 Arbitrum Sepolia，請將指令換為 `deploy:arb-sepolia` 與 `e2e:arb-sepolia`。
