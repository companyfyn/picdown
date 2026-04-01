# PicDown 🖼️

**Bulk image downloader for picdrop.com** — download hundreds or thousands of images in your selected resolution, packaged into a single ZIP file.

## Features

- 📦 **Batch ZIP download** — download all images at once, server-side
- 🔢 **Multiple resolutions** — choose from all available thumbnail sizes
- ♻️ **Multi-batch support** — paste multiple JSON payloads to accumulate 4000+ images
- ✅ **All-or-nothing guarantee** — ZIP is only generated if 100% of images download successfully
- 🔁 **Automatic retries** — exponential backoff with up to 3 retry rounds
- 📡 **Real-time progress** — live SSE progress stream while downloading
- 🖼️ **Gallery & lightbox** — browse images with infinite scroll and fullscreen view

## Architecture

```
Frontend (public/)          Backend (server.js)
─────────────────           ──────────────────────────────
Gallery UI            →     POST /api/create-zip
SSE progress stream   ←     GET  /api/zip-progress/:id
Trigger download      →     GET  /api/zip-download/:id
```

The backend downloads images directly from picdrop's CDN using browser-like headers, then packages them into a ZIP using `archiver` — completely bypassing CORS restrictions.

## Quick Start

```bash
# Install dependencies
npm install

# Start the server
node server.js

# Open in browser
http://localhost:3456
```

## How to Use

1. Go to picdrop and open the network tab in DevTools
2. Find the API response containing your gallery's `files` array
3. Copy the JSON body and paste it into PicDown
4. Click **Ver Galería** to see your images
5. Select the desired resolution from the dropdown
6. Click **Descargar ZIP** — the server downloads all images and delivers a ZIP

> ⚠️ **Important**: picdrop image tokens expire. Paste the JSON and download immediately.

## Tech Stack

- **Backend**: Node.js, Express 4, archiver
- **Frontend**: Vanilla HTML/CSS/JS, Server-Sent Events (SSE)
- **No external CDN dependencies** at runtime

## License

MIT
