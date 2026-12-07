# CoinDCX 24/7 Regime-Switching Paper Bot

Automated 24/7 paper-trading engine and live dashboard for CoinDCX top 5 liquid futures pairs (`BTC`, `ETH`, `SOL`, `XRP`, `DOGE`) running on GitHub Actions + GitHub Pages.

## Quick Setup
1. Upload all files (including the hidden `.github` folder) to a new GitHub repository (e.g., `coindcx-paper-bot`).
2. Go to **Settings → Actions → General → Workflow permissions**, select **Read and write permissions**, and click **Save**.
3. Go to **Settings → Pages → Source**, select **Deploy from a branch (`main`)**, and click **Save**.
4. Open the **Actions** tab and click **Run workflow** once to trigger the first run immediately (it will run every 5 minutes automatically after that).
