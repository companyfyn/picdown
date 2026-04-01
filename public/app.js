/* =========================================
   PicDown — Frontend Application Logic
   Gallery · Lightbox · ZIP via Backend API
   ========================================= */

(function () {
    'use strict';

    const BATCH_SIZE = 60;

    // ── State ─────────────────────────────
    let filesData    = [];
    let batchCount   = 0;
    let renderedCount = 0;
    let isDownloading = false;
    let currentJobId  = null;
    let sseSource     = null;
    let intersectionObserver = null;
    let lightboxIndex = 0;

    // ── DOM ───────────────────────────────
    const $ = id => document.getElementById(id);

    const jsonInput        = $('json-input');
    const btnLoad          = $('btn-load');
    const btnClear         = $('btn-clear');
    const btnAddBatch      = $('btn-add-batch');
    const btnBack          = $('btn-back');
    const btnDownloadAll   = $('btn-download-all');
    const btnAddMore       = $('btn-add-more');
    const btnResetAll      = $('btn-reset-all');
    const btnCancelDl      = $('btn-cancel-download');
    const errorMsg         = $('error-msg');
    const inputSection     = $('input-section');
    const controlsSection  = $('controls-section');
    const gallerySection   = $('gallery-section');
    const gallery          = $('gallery');
    const resolutionSelect = $('resolution-select');
    const imagesCount      = $('images-count');
    const progressOverlay  = $('progress-overlay');
    const progressBar      = $('progress-bar');
    const progressText     = $('progress-text');
    const progressTitle    = $('progress-title');
    const progressHint     = $('progress-hint');
    const toast            = $('toast');
    const accumulatedBar   = $('accumulated-bar');
    const accumulatedCount = $('accumulated-count');
    const batchCountEl     = $('batch-count');
    const sentinel         = $('load-more-sentinel');
    const galleryFooter    = $('gallery-footer');
    const shownCount       = $('shown-count');
    const totalCount       = $('total-count');

    const addMoreModal     = $('add-more-modal');
    const modalJsonInput   = $('modal-json-input');
    const modalErrorMsg    = $('modal-error-msg');
    const btnModalClose    = $('btn-modal-close');
    const btnModalCancel   = $('btn-modal-cancel');
    const btnModalAdd      = $('btn-modal-add');

    const lightbox         = $('lightbox');
    const lightboxImg      = $('lightbox-img');
    const lightboxSpinner  = $('lightbox-spinner');
    const lightboxClose    = $('lightbox-close');
    const lightboxPrev     = $('lightbox-prev');
    const lightboxNext     = $('lightbox-next');
    const lightboxName     = $('lightbox-name');
    const lightboxRes      = $('lightbox-res');
    const lightboxCounter  = $('lightbox-counter');

    // ── Events ────────────────────────────
    btnLoad.addEventListener('click', handleLoadAndShow);
    btnClear.addEventListener('click', () => { jsonInput.value = ''; hideErr(errorMsg); jsonInput.focus(); });
    btnAddBatch.addEventListener('click', handleAddBatch);
    btnBack.addEventListener('click', handleBack);
    btnDownloadAll.addEventListener('click', handleDownloadZip);
    btnAddMore.addEventListener('click', openModal);
    btnResetAll.addEventListener('click', handleResetAll);
    btnCancelDl.addEventListener('click', cancelZipJob);
    resolutionSelect.addEventListener('change', handleResolutionChange);

    btnModalClose.addEventListener('click', closeModal);
    btnModalCancel.addEventListener('click', closeModal);
    btnModalAdd.addEventListener('click', handleModalAdd);
    addMoreModal.addEventListener('click', e => { if (e.target === addMoreModal) closeModal(); });

    lightboxClose.addEventListener('click', closeLightbox);
    lightboxPrev.addEventListener('click', () => moveLightbox(-1));
    lightboxNext.addEventListener('click', () => moveLightbox(1));
    lightbox.addEventListener('click', e => { if (e.target === lightbox) closeLightbox(); });
    document.addEventListener('keydown', e => {
        if (!lightbox.classList.contains('hidden')) {
            if (e.key === 'ArrowLeft')  moveLightbox(-1);
            if (e.key === 'ArrowRight') moveLightbox(1);
            if (e.key === 'Escape')     closeLightbox();
        }
        if ((e.ctrlKey || e.metaKey) && e.key === 'Enter') {
            if (!addMoreModal.classList.contains('hidden')) handleModalAdd();
            else handleLoadAndShow();
        }
    });
    modalJsonInput.addEventListener('keydown', e => {
        if ((e.ctrlKey || e.metaKey) && e.key === 'Enter') handleModalAdd();
    });

    // ══════════════════════════════════════
    //  JSON Accumulation
    // ══════════════════════════════════════

    function parseAndAccumulate(raw, errEl) {
        if (!raw.trim()) { showErr(errEl, 'Por favor, pega el JSON primero.'); return false; }
        let parsed;
        try { parsed = JSON.parse(raw.trim()); }
        catch (e) { showErr(errEl, `JSON inválido: ${e.message}`); return false; }
        if (!parsed.files || !Array.isArray(parsed.files)) {
            showErr(errEl, 'El JSON no tiene un array "files" válido.'); return false;
        }
        const imgs = parsed.files.filter(f => f.type === 'image' && f.thumbnails?.length > 0);
        if (!imgs.length) { showErr(errEl, 'No hay imágenes con thumbnails en este JSON.'); return false; }

        const existing = new Set(filesData.map(f => f.key));
        let added = 0;
        for (const f of imgs) {
            if (!existing.has(f.key)) { filesData.push(f); existing.add(f.key); added++; }
        }
        batchCount++;
        hideErr(errEl);
        updateAccBar();
        return { total: imgs.length, added, duplicates: imgs.length - added };
    }

    function handleAddBatch() {
        const r = parseAndAccumulate(jsonInput.value, errorMsg);
        if (!r) return;
        jsonInput.value = '';
        let msg = `✅ +${r.added} imágenes agregadas`;
        if (r.duplicates > 0) msg += ` (${r.duplicates} duplicadas omitidas)`;
        showToast(msg, 'success');
        jsonInput.focus();
    }

    function handleLoadAndShow() {
        const raw = jsonInput.value.trim();
        if (raw) {
            const r = parseAndAccumulate(raw, errorMsg);
            if (!r) return;
            jsonInput.value = '';
        }
        if (!filesData.length) {
            showErr(errorMsg, 'No hay imágenes acumuladas.');
            return;
        }
        hideErr(errorMsg);
        buildResolutions();
        showGallery();
    }

    function handleResetAll() {
        filesData = []; batchCount = 0; renderedCount = 0;
        updateAccBar();
        showToast('🗑️ Todas las imágenes eliminadas', 'success');
    }

    function handleBack() {
        controlsSection.classList.add('hidden');
        gallerySection.classList.add('hidden');
        inputSection.classList.remove('hidden');
        gallery.innerHTML = ''; renderedCount = 0;
        destroyObserver(); updateAccBar();
    }

    function handleResolutionChange() {
        gallery.innerHTML = ''; renderedCount = 0;
        setupObserver(); renderNextBatch(); updateFooter();
    }

    function openModal() {
        addMoreModal.classList.remove('hidden');
        modalJsonInput.value = ''; hideErr(modalErrorMsg);
        setTimeout(() => modalJsonInput.focus(), 80);
    }
    function closeModal() {
        addMoreModal.classList.add('hidden');
        modalJsonInput.value = ''; hideErr(modalErrorMsg);
    }
    function handleModalAdd() {
        const r = parseAndAccumulate(modalJsonInput.value, modalErrorMsg);
        if (!r) return;
        closeModal();
        gallery.innerHTML = ''; renderedCount = 0;
        buildResolutions(); renderNextBatch(); updateFooter();
        imagesCount.textContent = `${filesData.length.toLocaleString()} imágenes · ${batchCount} lotes`;
        let msg = `✅ +${r.added} imágenes agregadas`;
        if (r.duplicates > 0) msg += ` (${r.duplicates} duplicadas omitidas)`;
        showToast(msg, 'success');
    }

    // ══════════════════════════════════════
    //  Gallery
    // ══════════════════════════════════════

    function buildResolutions() {
        const map = new Map();
        for (const f of filesData) {
            f.thumbnails.forEach((t, i) => { if (!map.has(i)) map.set(i, `${t.width} × ${t.height}`); });
        }
        const cur = resolutionSelect.value;
        resolutionSelect.innerHTML = '';
        map.forEach((label, idx) => {
            const o = document.createElement('option');
            o.value = idx; o.textContent = label;
            if (String(idx) === cur) o.selected = true;
            else if (!cur && idx === 2) o.selected = true;
            resolutionSelect.appendChild(o);
        });
    }

    function showGallery() {
        inputSection.classList.add('hidden');
        controlsSection.classList.remove('hidden');
        gallerySection.classList.remove('hidden');
        galleryFooter.classList.remove('hidden');
        imagesCount.textContent = `${filesData.length.toLocaleString()} imágenes · ${batchCount} lotes`;
        gallery.innerHTML = ''; renderedCount = 0;
        renderNextBatch(); updateFooter(); setupObserver();
    }

    function renderNextBatch() {
        const resIdx = parseInt(resolutionSelect.value);
        const end = Math.min(renderedCount + BATCH_SIZE, filesData.length);
        const frag = document.createDocumentFragment();
        for (let i = renderedCount; i < end; i++) {
            frag.appendChild(createCard(filesData[i], i, resIdx));
        }
        gallery.appendChild(frag);
        renderedCount = end;
        updateFooter();
        if (renderedCount >= filesData.length) destroyObserver();
    }

    function createCard(file, index, resIdx) {
        const preview = file.thumbnails.find(t => t.width === 800 || t.height === 800)
            || file.thumbnails[Math.min(4, file.thumbnails.length - 1)];
        const selected = file.thumbnails[resIdx];
        const res = selected ? `${selected.width}×${selected.height}` : '—';

        const card = document.createElement('div');
        card.className = 'image-card';
        card.style.animationDelay = `${(index - Math.max(0, renderedCount - BATCH_SIZE)) * 18}ms`;

        card.innerHTML = `
            <div class="thumb-wrapper">
                <img src="${preview.url}" alt="${escHtml(file.name)}" loading="lazy">
                <div class="expand-hint">
                    <div class="expand-hint-icon">
                        <svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="#fff" stroke-width="2">
                            <path d="M15 3h6v6M9 21H3v-6M21 3l-7 7M3 21l7-7"/>
                        </svg>
                    </div>
                </div>
                ${file.selfLiked ? `<div class="liked-badge" title="Liked"><svg viewBox="0 0 24 24" fill="#fff" stroke="none"><path d="M20.84 4.61a5.5 5.5 0 00-7.78 0L12 5.67l-1.06-1.06a5.5 5.5 0 00-7.78 7.78l1.06 1.06L12 21.23l7.78-7.78 1.06-1.06a5.5 5.5 0 000-7.78z"/></svg></div>` : ''}
            </div>
            <div class="card-info">
                <span class="card-name" title="${escHtml(file.name)}">${escHtml(file.name)}</span>
                <span class="card-res">${res}</span>
            </div>`;

        card.addEventListener('click', () => openLightbox(index));
        return card;
    }

    // ── Infinite scroll ───────────────────
    function setupObserver() {
        destroyObserver();
        intersectionObserver = new IntersectionObserver(entries => {
            entries.forEach(e => {
                if (e.isIntersecting && renderedCount < filesData.length) renderNextBatch();
            });
        }, { rootMargin: '600px' });
        intersectionObserver.observe(sentinel);
    }
    function destroyObserver() {
        if (intersectionObserver) { intersectionObserver.disconnect(); intersectionObserver = null; }
    }

    // ══════════════════════════════════════
    //  Lightbox
    // ══════════════════════════════════════

    function openLightbox(index) {
        lightboxIndex = index;
        lightbox.classList.remove('hidden');
        document.body.style.overflow = 'hidden';
        loadLightboxImage(index);
    }
    function closeLightbox() {
        lightbox.classList.add('hidden');
        document.body.style.overflow = '';
        lightboxImg.src = '';
    }
    function moveLightbox(delta) {
        const next = lightboxIndex + delta;
        if (next < 0 || next >= filesData.length) return;
        lightboxIndex = next;
        loadLightboxImage(lightboxIndex);
    }
    function loadLightboxImage(index) {
        const file = filesData[index];
        const bigThumb = file.thumbnails[0];
        const res = bigThumb ? `${bigThumb.width} × ${bigThumb.height}` : '';

        lightboxImg.classList.add('loading');
        lightboxSpinner.classList.remove('hidden');
        lightboxName.textContent = file.name;
        lightboxRes.textContent  = res;
        lightboxCounter.textContent = `${index + 1} / ${filesData.length}`;

        lightboxPrev.disabled = index === 0;
        lightboxNext.disabled = index === filesData.length - 1;

        const src = bigThumb ? bigThumb.url : '';
        lightboxImg.onload  = () => { lightboxImg.classList.remove('loading'); lightboxSpinner.classList.add('hidden'); };
        lightboxImg.onerror = () => { lightboxSpinner.classList.add('hidden'); };
        lightboxImg.src = src;
        lightboxImg.alt = file.name;
    }

    // ══════════════════════════════════════
    //  ZIP Download (via Backend API)
    //
    //  1. POST /api/create-zip → { jobId }
    //  2. SSE /api/zip-progress/:id → progress events
    //  3. GET /api/zip-download/:id → file download
    //
    //  ZIP is ONLY generated when 100% of images
    //  are downloaded. Backend guarantees this.
    // ══════════════════════════════════════

    async function handleDownloadZip() {
        if (isDownloading) return;
        if (!filesData.length) { showToast('No hay imágenes cargadas', 'error'); return; }

        isDownloading = true;
        btnDownloadAll.disabled = true;
        currentJobId = null;

        const resIdx = parseInt(resolutionSelect.value);
        const total  = filesData.length;

        // Build file list for the selected resolution
        const files = filesData.map(f => {
            const thumb = f.thumbnails[resIdx];
            return thumb ? { url: thumb.url, name: f.name } : null;
        }).filter(Boolean);

        if (files.length === 0) {
            showToast('No hay imágenes para la resolución seleccionada', 'error');
            isDownloading = false; btnDownloadAll.disabled = false;
            return;
        }

        // Show progress
        progressTitle.textContent = 'Enviando solicitud al servidor…';
        setProgress(0, total, `0 / ${total}`, 'El servidor descargará las imágenes…');
        progressOverlay.classList.remove('hidden');

        try {
            // Step 1: Create job
            const resp = await fetch('/api/create-zip', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ files }),
            });

            if (!resp.ok) {
                const err = await resp.json().catch(() => ({ error: `HTTP ${resp.status}` }));
                throw new Error(err.error || 'Error al crear el job');
            }

            const { jobId } = await resp.json();
            currentJobId = jobId;

            // Step 2: Connect to SSE progress stream
            connectSSE(jobId, total);

        } catch (e) {
            progressOverlay.classList.add('hidden');
            isDownloading = false; btnDownloadAll.disabled = false;
            showToast(`❌ Error: ${e.message}`, 'error');
        }
    }

    function connectSSE(jobId, total) {
        if (sseSource) sseSource.close();

        sseSource = new EventSource(`/api/zip-progress/${jobId}`);

        sseSource.onmessage = (event) => {
            const data = JSON.parse(event.data);

            switch (data.status) {
                case 'downloading':
                    progressTitle.textContent = data.phase === 1
                        ? 'Fase 1 — Descargando imágenes…'
                        : 'Descargando imágenes…';
                    setProgress(data.downloaded + data.failed, data.total,
                        `${data.downloaded + data.failed} / ${data.total}  ✓ ${data.downloaded}` +
                        (data.failed > 0 ? `  ⚠ ${data.failed}` : ''),
                        data.currentFile ? `📥 ${data.currentFile}` : ''
                    );
                    break;

                case 'retrying':
                    progressTitle.textContent = `Reintentando (ronda ${data.retryRound || '?'})…`;
                    setProgress(data.downloaded, data.total,
                        `✓ ${data.downloaded} / ${data.total}  ✗ ${data.failed}`,
                        data.currentFile ? `🔄 ${data.currentFile}` : 'Esperando…'
                    );
                    break;

                case 'zipping':
                    progressTitle.textContent = 'Comprimiendo ZIP…';
                    setProgress(95, 100, 'Generando archivo…', `${data.downloaded} imágenes confirmadas.`);
                    break;

                case 'ready':
                    sseSource.close(); sseSource = null;
                    progressTitle.textContent = '¡Listo!';
                    setProgress(100, 100, 'Descargando ZIP…', '');
                    // Trigger download
                    triggerZipDownload(jobId);
                    break;

                case 'failed':
                    sseSource.close(); sseSource = null;
                    progressOverlay.classList.add('hidden');
                    isDownloading = false; btnDownloadAll.disabled = false;
                    const errNames = (data.errors || []).slice(0, 5).join(', ');
                    const extra = (data.errors || []).length > 5
                        ? ` y ${data.errors.length - 5} más` : '';
                    showToast(
                        `❌ ${data.errors?.length || '?'} imagen(es) fallaron: ${errNames}${extra}. ZIP NO generado.`,
                        'error'
                    );
                    break;

                case 'cancelled':
                    sseSource.close(); sseSource = null;
                    progressOverlay.classList.add('hidden');
                    isDownloading = false; btnDownloadAll.disabled = false;
                    showToast('Descarga cancelada', 'error');
                    break;
            }
        };

        sseSource.onerror = () => {
            sseSource.close(); sseSource = null;
            if (isDownloading) {
                progressOverlay.classList.add('hidden');
                isDownloading = false; btnDownloadAll.disabled = false;
                showToast('❌ Conexión perdida con el servidor', 'error');
            }
        };
    }

    function triggerZipDownload(jobId) {
        const a = document.createElement('a');
        a.href = `/api/zip-download/${jobId}`;
        a.download = 'PicDown.zip';
        a.style.display = 'none';
        document.body.appendChild(a);
        a.click();
        setTimeout(() => {
            document.body.removeChild(a);
            progressOverlay.classList.add('hidden');
            isDownloading = false; btnDownloadAll.disabled = false;
            showToast('✅ ZIP completo descargado', 'success');
        }, 1000);
    }

    async function cancelZipJob() {
        if (currentJobId) {
            try {
                await fetch(`/api/cancel-zip/${currentJobId}`, { method: 'POST' });
            } catch (_) {}
        }
        if (sseSource) { sseSource.close(); sseSource = null; }
        progressOverlay.classList.add('hidden');
        isDownloading = false; btnDownloadAll.disabled = false;
        currentJobId = null;
        showToast('Descarga cancelada', 'error');
    }

    // ══════════════════════════════════════
    //  UI Helpers
    // ══════════════════════════════════════

    function updateAccBar() {
        if (filesData.length > 0) {
            accumulatedBar.classList.remove('hidden');
            accumulatedCount.textContent = filesData.length.toLocaleString();
            batchCountEl.textContent     = batchCount;
            btnLoad.innerHTML = `<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M5 3l14 9-14 9V3z"/></svg>Ver Galería (${filesData.length.toLocaleString()})`;
        } else {
            accumulatedBar.classList.add('hidden');
            btnLoad.innerHTML = `<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M5 3l14 9-14 9V3z"/></svg>Ver Galería`;
        }
    }

    function updateFooter() {
        shownCount.textContent = renderedCount.toLocaleString();
        totalCount.textContent = filesData.length.toLocaleString();
    }

    function setProgress(curr, total, label, hint) {
        const pct = total > 0 ? Math.round((curr / total) * 100) : 0;
        progressBar.style.width  = `${pct}%`;
        progressText.textContent = label;
        progressHint.textContent = hint || '';
    }

    function showErr(el, msg) {
        el.textContent = msg; el.classList.add('visible'); el.style.display = 'block';
    }
    function hideErr(el) {
        el.classList.remove('visible'); el.style.display = 'none';
    }
    function showToast(msg, type = 'success') {
        toast.textContent = msg;
        toast.className = `toast visible ${type}`;
        clearTimeout(toast._t);
        toast._t = setTimeout(() => toast.classList.remove('visible'), 6000);
    }
    function escHtml(s) { return s.replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/>/g,'&gt;').replace(/"/g,'&quot;'); }
})();
