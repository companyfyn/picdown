/* =========================================
   PicDown — Backend Server
   Express + Proxy Image Download + ZIP Generation
   
   Endpoints:
     GET  /                   → Frontend (static)
     POST /api/create-zip     → Start ZIP job
     GET  /api/zip-progress/:id → SSE progress stream
     GET  /api/zip-download/:id → Download completed ZIP
   ========================================= */

const express    = require('express');
const path       = require('path');
const fs         = require('fs');
const https      = require('https');
const http       = require('http');
const archiver   = require('archiver');
const { randomUUID } = require('crypto');
const os         = require('os');

const app  = express();
const PORT = parseInt(process.env.PORT || '3456', 10);

// ── Middleware ─────────────────────────────
app.use(express.json({ limit: '100mb' }));
app.use(express.static(path.join(__dirname, 'public')));

// ── Job Store ─────────────────────────────
const jobs = new Map();

// Cleanup old jobs every 10 minutes
setInterval(() => {
    const now = Date.now();
    for (const [id, job] of jobs) {
        if (now - job.createdAt > 30 * 60 * 1000) { // 30 min
            cleanupJob(job);
            jobs.delete(id);
        }
    }
}, 10 * 60 * 1000);

// ══════════════════════════════════════════
//  API: Create ZIP Job
// ══════════════════════════════════════════

app.post('/api/create-zip', (req, res) => {
    const { files } = req.body;
    if (!files || !Array.isArray(files) || files.length === 0) {
        return res.status(400).json({ error: 'No files provided' });
    }

    // Validate structure
    for (const f of files) {
        if (!f.url || !f.name) {
            return res.status(400).json({ error: 'Each file must have url and name' });
        }
    }

    const jobId = randomUUID();
    const tmpDir = path.join(__dirname, 'tmp', jobId);
    fs.mkdirSync(tmpDir, { recursive: true });

    const job = {
        id: jobId,
        files,
        tmpDir,
        status: 'downloading',     // downloading | retrying | zipping | ready | failed | cancelled
        total: files.length,
        downloaded: 0,
        failed: 0,
        currentFile: '',
        errors: [],
        zipPath: null,
        sseClients: new Set(),
        createdAt: Date.now(),
    };

    jobs.set(jobId, job);
    console.log(`\n📦 Job ${jobId.slice(0,8)} created: ${files.length} images`);

    // Start downloading in background
    processJob(job).catch(err => {
        console.error(`Job ${jobId.slice(0,8)} error:`, err);
        job.status = 'failed';
        broadcast(job, { status: 'failed', errors: [err.message] });
    });

    res.json({ jobId });
});

// ══════════════════════════════════════════
//  API: SSE Progress Stream
// ══════════════════════════════════════════

app.get('/api/zip-progress/:jobId', (req, res) => {
    const job = jobs.get(req.params.jobId);
    if (!job) return res.status(404).json({ error: 'Job not found' });

    // SSE headers
    res.setHeader('Content-Type', 'text/event-stream');
    res.setHeader('Cache-Control', 'no-cache');
    res.setHeader('Connection', 'keep-alive');
    res.setHeader('X-Accel-Buffering', 'no');
    res.flushHeaders();

    job.sseClients.add(res);

    // Send current state immediately
    sendSSE(res, {
        status: job.status,
        downloaded: job.downloaded,
        failed: job.failed,
        total: job.total,
        currentFile: job.currentFile,
    });

    // If job is already done, send final status
    if (job.status === 'ready' || job.status === 'failed') {
        sendSSE(res, {
            status: job.status,
            downloaded: job.downloaded,
            failed: job.failed,
            total: job.total,
            errors: job.errors,
        });
    }

    req.on('close', () => {
        job.sseClients.delete(res);
    });
});

// ══════════════════════════════════════════
//  API: Download completed ZIP
// ══════════════════════════════════════════

app.get('/api/zip-download/:jobId', (req, res) => {
    const job = jobs.get(req.params.jobId);
    if (!job) return res.status(404).json({ error: 'Job not found' });
    if (job.status !== 'ready' || !job.zipPath) {
        return res.status(400).json({ error: 'ZIP not ready' });
    }

    const stat = fs.statSync(job.zipPath);
    const filename = `PicDown_${job.total}imgs_${dateStamp()}.zip`;

    res.setHeader('Content-Type', 'application/zip');
    res.setHeader('Content-Length', stat.size);
    res.setHeader('Content-Disposition', `attachment; filename="${filename}"`);

    const stream = fs.createReadStream(job.zipPath);
    stream.pipe(res);
    stream.on('end', () => {
        console.log(`  ✅ ZIP served: ${filename} (${(stat.size / 1048576).toFixed(1)} MB)`);
        // Schedule cleanup
        setTimeout(() => {
            cleanupJob(job);
            jobs.delete(job.id);
        }, 60000); // cleanup 1 min after download
    });
});

// ── Cancel endpoint ───────────────────────
app.post('/api/cancel-zip/:jobId', (req, res) => {
    const job = jobs.get(req.params.jobId);
    if (!job) return res.status(404).json({ error: 'Job not found' });
    job.status = 'cancelled';
    broadcast(job, { status: 'cancelled' });
    res.json({ ok: true });
});

// ══════════════════════════════════════════
//  Core: Download all images → ZIP
// ══════════════════════════════════════════

async function processJob(job) {
    const { files, tmpDir } = job;

    // ── Phase 1: Download all images ──
    const failedIndices = [];

    for (let i = 0; i < files.length; i++) {
        if (job.status === 'cancelled') return;

        const file = files[i];
        const safeName = sanitizeFilename(file.name);
        const filePath = path.join(tmpDir, safeName);

        job.currentFile = file.name;

        let success = false;
        for (let attempt = 0; attempt < 5 && !success; attempt++) {
            try {
                await downloadImage(file.url, filePath);
                // Verify: file exists and has reasonable size
                const stat = fs.statSync(filePath);
                if (stat.size > 500) {
                    success = true;
                } else {
                    console.log(`  ⚠ Small file (${stat.size}B): ${file.name} — retrying`);
                    fs.unlinkSync(filePath);
                }
            } catch (e) {
                console.log(`  ↻ Attempt ${attempt + 1}/5 failed for ${file.name}: ${e.message}`);
                if (attempt < 4) {
                    await sleep(2000 * Math.pow(2, attempt));
                }
            }
        }

        if (success) {
            job.downloaded++;
        } else {
            failedIndices.push(i);
            job.failed++;
        }

        broadcast(job, {
            status: 'downloading',
            downloaded: job.downloaded,
            failed: job.failed,
            total: job.total,
            currentFile: file.name,
            phase: 1,
        });
    }

    // ── Phase 2: Retry failed images ──
    if (failedIndices.length > 0 && job.status !== 'cancelled') {
        job.status = 'retrying';
        console.log(`  ↻ Retrying ${failedIndices.length} failed images...`);
        await sleep(5000); // cooldown

        for (let round = 1; round <= 3 && failedIndices.length > 0 && job.status !== 'cancelled'; round++) {
            const retrying = [...failedIndices];
            failedIndices.length = 0;
            job.failed = 0;

            broadcast(job, {
                status: 'retrying',
                downloaded: job.downloaded,
                failed: 0,
                total: job.total,
                retryRound: round,
                retryCount: retrying.length,
            });

            for (const idx of retrying) {
                if (job.status === 'cancelled') break;

                const file = files[idx];
                const safeName = sanitizeFilename(file.name);
                const filePath = path.join(tmpDir, safeName);
                job.currentFile = file.name;

                let success = false;
                for (let attempt = 0; attempt < 5 && !success; attempt++) {
                    try {
                        await downloadImage(file.url, filePath);
                        const stat = fs.statSync(filePath);
                        if (stat.size > 500) {
                            success = true;
                        } else {
                            fs.unlinkSync(filePath);
                        }
                    } catch (e) {
                        if (attempt < 4) await sleep(3000 * Math.pow(2, attempt));
                    }
                }

                if (success) {
                    job.downloaded++;
                } else {
                    failedIndices.push(idx);
                    job.failed++;
                    job.errors.push(file.name);
                }

                broadcast(job, {
                    status: 'retrying',
                    downloaded: job.downloaded,
                    failed: job.failed,
                    total: job.total,
                    currentFile: file.name,
                    retryRound: round,
                });
            }

            if (failedIndices.length > 0 && round < 3) {
                await sleep(5000 * round);
            }
        }
    }

    if (job.status === 'cancelled') return;

    // ═══════════════════════════════════════
    //  GATE: 100% or NO ZIP
    // ═══════════════════════════════════════
    if (failedIndices.length > 0) {
        job.status = 'failed';
        console.log(`  ❌ ${failedIndices.length} images failed — NO ZIP generated`);
        broadcast(job, {
            status: 'failed',
            downloaded: job.downloaded,
            failed: failedIndices.length,
            total: job.total,
            errors: failedIndices.map(i => files[i].name),
        });
        cleanupJob(job);
        return;
    }

    // ── Phase 3: Generate ZIP ──
    job.status = 'zipping';
    broadcast(job, { status: 'zipping', downloaded: job.downloaded, total: job.total });
    console.log(`  📦 Creating ZIP with ${job.downloaded} images...`);

    const zipPath = path.join(tmpDir, 'output.zip');
    try {
        await createZip(tmpDir, zipPath, files);
        job.zipPath = zipPath;
        job.status = 'ready';
        const stat = fs.statSync(zipPath);
        console.log(`  ✅ ZIP ready: ${(stat.size / 1048576).toFixed(1)} MB`);
        broadcast(job, {
            status: 'ready',
            downloaded: job.downloaded,
            total: job.total,
            zipSize: stat.size,
        });
    } catch (e) {
        job.status = 'failed';
        console.error('  ❌ ZIP creation error:', e.message);
        broadcast(job, { status: 'failed', errors: [`ZIP error: ${e.message}`] });
        cleanupJob(job);
    }
}

// ══════════════════════════════════════════
//  Download a single image via HTTPS
// ══════════════════════════════════════════

function downloadImage(imageUrl, destPath) {
    return new Promise((resolve, reject) => {
        const parsedUrl = new URL(imageUrl);
        const options = {
            hostname: parsedUrl.hostname,
            path: parsedUrl.pathname + parsedUrl.search,
            method: 'GET',
            headers: {
                'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Safari/537.36',
                'Accept': 'image/avif,image/webp,image/apng,image/svg+xml,image/*,*/*;q=0.8',
                'Accept-Language': 'en-US,en;q=0.9,es;q=0.8',
                'Accept-Encoding': 'identity',
                'Referer': `https://${parsedUrl.hostname}/`,
                'Sec-Fetch-Dest': 'image',
                'Sec-Fetch-Mode': 'no-cors',
                'Sec-Fetch-Site': 'same-origin',
                'Sec-Ch-Ua': '"Chromium";v="130", "Google Chrome";v="130"',
                'Sec-Ch-Ua-Mobile': '?0',
                'Sec-Ch-Ua-Platform': '"Windows"',
                'Connection': 'keep-alive',
            },
            timeout: 60000,
        };

        const req = https.request(options, (res) => {
            // Follow redirects
            if ([301, 302, 307, 308].includes(res.statusCode) && res.headers.location) {
                res.resume();
                downloadImage(res.headers.location, destPath).then(resolve).catch(reject);
                return;
            }

            if (res.statusCode !== 200) {
                res.resume();
                reject(new Error(`HTTP ${res.statusCode} for ${path.basename(destPath)}`));
                return;
            }

            const fileStream = fs.createWriteStream(destPath);
            res.pipe(fileStream);
            fileStream.on('finish', () => fileStream.close(resolve));
            fileStream.on('error', (e) => {
                fs.unlink(destPath, () => {});
                reject(e);
            });
        });

        req.on('error', reject);
        req.on('timeout', () => {
            req.destroy(new Error('Timeout'));
        });
        req.end();
    });
}

// ══════════════════════════════════════════
//  Create ZIP from downloaded files
// ══════════════════════════════════════════

function createZip(tmpDir, zipPath, files) {
    return new Promise((resolve, reject) => {
        const output = fs.createWriteStream(zipPath);
        const archive = archiver('zip', { store: true }); // STORE = no compression (faster, images are already compressed)

        output.on('close', resolve);
        archive.on('error', reject);
        archive.on('warning', (err) => {
            if (err.code === 'ENOENT') console.warn('  Archive warning:', err.message);
            else reject(err);
        });

        archive.pipe(output);

        for (const file of files) {
            const safeName = sanitizeFilename(file.name);
            const filePath = path.join(tmpDir, safeName);
            if (fs.existsSync(filePath)) {
                archive.file(filePath, { name: file.name });
            }
        }

        archive.finalize();
    });
}

// ══════════════════════════════════════════
//  Helpers
// ══════════════════════════════════════════

function broadcast(job, data) {
    for (const client of job.sseClients) {
        sendSSE(client, data);
    }
}

function sendSSE(res, data) {
    try {
        res.write(`data: ${JSON.stringify(data)}\n\n`);
    } catch (_) {}
}

function cleanupJob(job) {
    try {
        if (job.tmpDir && fs.existsSync(job.tmpDir)) {
            fs.rmSync(job.tmpDir, { recursive: true, force: true });
        }
    } catch (e) {
        console.warn('Cleanup error:', e.message);
    }
}

function sanitizeFilename(name) {
    return name.replace(/[/\\:*?"<>|]/g, '_').replace(/\s+/g, '_');
}

function dateStamp() {
    const d = new Date();
    return `${d.getFullYear()}${String(d.getMonth()+1).padStart(2,'0')}${String(d.getDate()).padStart(2,'0')}`;
}

function sleep(ms) {
    return new Promise(r => setTimeout(r, ms));
}

// ── Start ─────────────────────────────────
app.listen(PORT, () => {
    console.log('');
    console.log('  ╔══════════════════════════════════════════════════╗');
    console.log('  ║   🖼️  PicDown Server v2.0                       ║');
    console.log(`  ║   → http://localhost:${PORT}                       ║`);
    console.log('  ║   Backend: Express + Proxy + ZIP                 ║');
    console.log('  ║   Frontend: public/                              ║');
    console.log('  ╚══════════════════════════════════════════════════╝');
    console.log('');
});
