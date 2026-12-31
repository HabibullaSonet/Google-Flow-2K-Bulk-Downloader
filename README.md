# Google Flow 2K Bulk Downloader

[![License: MIT](https://img.shields.io/badge/License-MIT-yellow.svg)](LICENSE)
[![Manifest V3](https://img.shields.io/badge/Chrome%20Extension-Manifest%20V3-blue.svg)](manifest.json)

A lightweight, open-source Chrome extension (Manifest V3) for bulk downloading **2K upscaled** images from Google Flow with real browser download tracking, duplicate skipping, missing-file reporting, and one-click retry (2K or 1K fallback).

## Features

- **Smart Scan & Review** — Click **Scan** before downloading to count all unique images in the gallery and compare them against the latest `History Check Limit` active downloads on disk. If some are already downloaded, **Retry 2K** / **1K Retry** appear immediately for only the missing items.
- **Bulk 2K Downloading** — Automatically scrolls through the Google Flow gallery, opens each card's menu, and triggers the **2K Upscaled** download option.
- **Two Download Modes**
  - **Timer Mode (default):** Triggers downloads with a configurable delay between cards and tracks completed files by matching filenames.
  - **Safe Mode (`Wait for 1 complete before next`):** Waits for each actual Chrome download to reach `complete` before moving to the next card.
- **Skip Already Downloaded Files** — Cross-checks Chrome's active download history (non-deleted files) and locally stored image keys so previously downloaded items are skipped.
- **Missing File Report** — Waits a configurable grace period after the run for in-flight downloads to finish, then lists any failed, skipped, or uncompleted items.
- **Retry Missing (2K & 1K Fallback)**
  - **Retry 2K:** Re-attempts missing items at 2K upscaled resolution.
  - **1K Retry:** Falls back to standard/original/1K resolution and saves those files into a `1K/` subfolder inside your Downloads directory.
- **Stop Anytime** — Immediately halts running or retrying downloads from the popup.

## Installation (Load Unpacked)

1. Download or clone this repository:
   ```bash
   git clone https://github.com/HabibullaSonet/Google-Flow-2K-Bulk-Downloader.git
   ```
2. Open Chrome (or any Chromium-based browser) and go to:
   ```
   chrome://extensions
   ```
3. Enable **Developer mode** (top-right toggle).
4. Click **Load unpacked** and select the cloned project folder.
5. Pin **Flow 2K Downloader** to your toolbar for quick access.

## Usage

1. Open your Google Flow gallery tab.
2. Click the **Flow 2K Downloader** extension icon.
3. Adjust settings if needed (see table below).
4. Click **Start Download** and keep the tab open while it runs.
5. When finished, review the status report. If any items are missing, use **Retry 2K** or **1K Retry**.

## Configuration Options

| Setting | Default | Range | Description |
| --- | --- | --- | --- |
| **Auto detect all images** | `On` | Checkbox | Automatically scrolls the entire gallery and processes all detected unique images (disables the manual Target Images limit). |
| **Target Images** | `50` | `1` – `500` | Maximum number of cards to process when Auto detect is turned off. |
| **Delay After Download (sec)** | `8` | `0` – `60` | Wait time between cards in Timer Mode (`0.5s` steps). Disabled in Safe Mode (uses a built-in `1s` cooldown). |
| **History Check Limit** | `60` | `10` – `1000` | Number of recent completed Chrome downloads checked when skipping duplicates or scanning. |
| **Report Wait After Finish (sec)** | `20` | `0` – `120` | Max wait time in Timer Mode for in-flight downloads before reporting (returns early as soon as all downloads finish; disabled in Safe Mode). |
| **Wait for 1 complete before next (Safe)** | `On` | Checkbox | Enables Safe Mode (tracks each file to completion before continuing). Recommended for 100% accurate tracking. |
| **Skip already downloaded files** | `On` | Checkbox | Skips items that match both Chrome download history and stored keys. |

## Permissions Used

| Permission | Purpose |
| --- | --- |
| `downloads` | Track real download completion, check existing download history, and route `1K Retry` files to the `1K/` folder. |
| `activeTab` | Access the currently active Google Flow tab when you click Start or Retry. |
| `scripting` | Inject `content.js` into the active tab on demand. |
| `storage` | Persist downloaded image keys locally (`chrome.storage.local`) for duplicate detection. |

> **Privacy Note:** This extension runs completely locally in your browser. It does not collect, store, or transmit any data to external servers.

## Project Structure

```text
flow-2k-extension/
├── manifest.json     # Extension manifest (Manifest V3)
├── background.js     # Service worker: download tracking, history checks & messaging
├── content.js        # Gallery DOM automation, scrolling, menu interaction & retry logic
├── popup.html        # Extension popup UI
├── popup.css         # Popup styling
├── popup.js          # Popup state polling & user actions
├── LICENSE           # MIT License
└── README.md         # Documentation
```

## Contributing

Contributions, bug reports, and feature requests are welcome!

1. Fork the repository.
2. Create a feature branch (`git checkout -b feature/my-improvement`).
3. Commit your changes (`git commit -m "Add my improvement"`).
4. Push to your fork and open a Pull Request.

## Disclaimer

This is an unofficial community project and is not affiliated with, endorsed by, or sponsored by Google. Because it interacts with the Google Flow web UI, changes to the site's layout or menus may require selector updates.

## Author

**Habibulla Sonet**

- [![LinkedIn](https://img.shields.io/badge/LinkedIn-0A66C2?style=flat&logo=linkedin&logoColor=white)](https://www.linkedin.com/in/habibullasonet/)
- [![X](https://img.shields.io/badge/X-000000?style=flat&logo=x&logoColor=white)](https://x.com/HabibullaSonet)
- [![GitHub](https://img.shields.io/badge/GitHub-181717?style=flat&logo=github&logoColor=white)](https://github.com/HabibullaSonet)

## License

This project is licensed under the [MIT License](LICENSE).
