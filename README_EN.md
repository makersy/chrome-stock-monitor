# Chrome Stock Monitor

**[中文文档](./README.md)**

A lightweight Chrome extension for real-time A-share, HK, and US stock monitoring with custom alerts.

No signup or backend for regular quotes. Connect Longbridge optionally for US extended hours.

## Features

- **Three Markets**: A-Share, HK, and US stocks in separate tabs
- **Real-Time Quotes**: Live price, change, and % change with red/green coloring
- **Smart Search**: Search by code, name, or pinyin — full-market search including BSE and ETFs
- **Auto Refresh**: Runs in the background with configurable 1–30 second intervals
- **Change Alerts**: Set a % threshold — get notified when exceeded
- **Price Alerts**: Set a target price with direction (≥ / ≤) — get notified on hit
- **Badge Alerts**: Triggered stock count shown directly on the extension icon
- **Drag & Drop Reorder**: Hold the stock name area to drag and reorder
- **Pin Stocks**: 📌 button to pin important stocks to the top
- **Bilingual**: HK/US stock names switch to English automatically in English mode

## Install

```bash
git clone https://github.com/makersy/chrome-stock-monitor.git
```

1. Open Chrome and go to `chrome://extensions/`
2. Enable **Developer mode** (top-right toggle)
3. Click **Load unpacked** and select the project folder
4. Pin the extension to the toolbar

## Usage

1. Click the extension icon to open the popup
2. Switch markets using the top tabs (A-Share / HK / US)
3. Search by stock code or name, then click to add
4. Tap 🔔 to set a change threshold or target price
5. Tap ⚙ to open settings and configure auto-refresh and alerts
6. Hold the stock name area to drag and reorder

## Data Sources

Regular quotes and search use public Tencent and Eastmoney interfaces. No account is required.

**US Longbridge quotes (optional):** Select **Connect Longbridge** on the US tab or in Settings, then scan the QR code with your phone or open the official Longbridge page in your browser. A Longbridge account with US OpenAPI quote permissions is required. The extension does not ask for your password or trading permissions. Disconnect at any time in **Settings → Longbridge → Manage**. The US watchlist is limited to 500 stocks, matching Longbridge's maximum quote request size.

After connecting, each stock shows Longbridge's latest quote for the current session and its trade time in ET, covering regular, premarket, after-hours, and overnight sessions. Tencent US quote requests are skipped outside regular hours; A-share and HK quotes continue using their existing sources. Not all stocks trade outside regular hours, and Longbridge quote-row prices do not trigger change or target-price alerts.

Existing US symbols are updated automatically without changing order, pins, or alerts. When connected, the extension verifies new symbols with Longbridge in batches and saves the matches. Select **Refresh** to retry a missing match. **No trade this session** means the symbol matched but no valid trade price was received for the current session.

## Screenshots

![Main](screenshots/main.png)

![Search](screenshots/search.png)

![English Mode](screenshots/search_en.png)

## License

No specific license. Use freely.
