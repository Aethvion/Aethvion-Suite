/**
 * Aethvion Suite — 3D Workspace Mode
 * 
 * Logic for generation, previewing, and managing 3D assets.
 * Integrates with ThreeDViewer engine for high-fidelity rendering.
 */

import { ThreeDViewer } from './3d-viewer.js';
import {
    escHtml,
    getMeshInfo,
    variantRoleLabel,
    groupMeshAssets,
    renderMeshBadgesHtml,
    getThumbUrl,
    uploadAssetThumbnail,
} from './threed-asset-utils.js';

(function () {
    'use strict';

    const Mode3DGen = {
        state: {
            currentMode: 'i23d', // 'i23d' or 't23d'
            generating: false,
            uploadedImage: null,
            uploadedImageName: null,
            currentAsset: null,
            historyAssets: [],
            historyQuery: '',
            historyFilter: 'all',
            historyGrouped: true,
            expandedHistoryGroups: new Set(),
            historyTimer: null,
            gameProfiles: [],
            initialized: false,
            viewer: null
        },

        init() {
            if (this.state.initialized) {
                console.log('[Mode3DGen] Already initialized.');
                return;
            }
            console.log('[Mode3DGen] Initializing Workspace (Three.js Engine)...');
            
            // Initialize Three.js Viewer
            this.state.viewer = new ThreeDViewer('tg-three-container');

            this.bindEvents();
            this.initDropzone();
            this.loadGameProfiles();
            this.loadHistory();
            this.state.initialized = true;

            // Handle listener for loading states
            const container = document.getElementById('tg-three-container');
            const overlay = document.getElementById('tg-loading');

            if (container) {
                container.addEventListener('viewer-loading', () => {
                    if (overlay) overlay.style.display = 'flex';
                });
                container.addEventListener('viewer-loaded', (e) => {
                    if (overlay) overlay.style.display = 'none';
                    this.updateModelInfo(this.state.viewer);
                    const cur = this.state.currentAsset;
                    const assetId = cur && (cur.asset_id || cur.assetId || (String(cur.id || '').startsWith('ast_') ? cur.id : null));
                    if (assetId && cur?.meta?.thumb_source !== 'webgl') {
                        setTimeout(() => {
                            if (this.state.currentAsset === cur) {
                                this.captureCurrentThumbnail(false);
                            }
                        }, 450);
                    }
                });
                container.addEventListener('viewer-error', (e) => {
                    if (overlay) overlay.style.display = 'none';
                    window.showToast('Model render error', 'error');
                });
            }
        },

        bindEvents() {
            // Tab Switching
            document.querySelectorAll('.tg-tab-btn').forEach(btn => {
                btn.addEventListener('click', () => {
                    const type = btn.dataset.type;
                    this.switchMode(type);
                });
            });

            // Generate Button
            const genBtn = document.getElementById('tg-generate-btn');
            if (genBtn) {
                genBtn.addEventListener('click', () => this.handleGenerate());
            }

            // Lighting Presets (New Three.js v14.2)
            document.querySelectorAll('[data-preset]').forEach(btn => {
                btn.addEventListener('click', (e) => {
                    const preset = e.target.dataset.preset;
                    this.state.viewer.setLightingPreset(preset);
                    
                    document.querySelectorAll('[data-preset]').forEach(b => b.classList.remove('active'));
                    e.target.classList.add('active');
                });
            });

            // Lighting Intensity
            const intensitySlider = document.getElementById('ctrl-light-intensity');
            if (intensitySlider) {
                intensitySlider.addEventListener('input', (e) => {
                    if (this.state.viewer) {
                        this.state.viewer.setLightIntensity(e.target.value);
                    }
                });
            }

            // View Mode Shading (Normal/Wireframe)
            document.querySelectorAll('.tg-mode-chip[data-mode]').forEach(chip => {
                chip.addEventListener('click', (e) => {
                    const mode = e.target.dataset.mode;
                    if (!this.state.viewer || !this.state.viewer.model) return;

                    this.applyShadingMode(mode);

                    document.querySelectorAll('.tg-mode-chip[data-mode]').forEach(c => c.classList.remove('active'));
                    e.target.classList.add('active');
                });
            });

            // Utility Controls
            const btnFloor = document.getElementById('ctrl-floor');
            if (btnFloor) {
                btnFloor.addEventListener('click', () => {
                    const nextState = !btnFloor.classList.contains('active');
                    this.state.viewer.toggleFloor(nextState);
                    btnFloor.classList.toggle('active', nextState);
                });
            }

            const btnResetCam = document.getElementById('ctrl-reset-cam');
            if (btnResetCam) {
                btnResetCam.addEventListener('click', () => {
                    this.state.viewer.resetCamera();
                });
            }

            const btnSnapThumb = document.getElementById('ctrl-snap-thumb');
            if (btnSnapThumb) {
                btnSnapThumb.addEventListener('click', () => {
                    this.captureCurrentThumbnail(true);
                });
            }

            const historySearch = document.getElementById('tg-history-search');
            if (historySearch) {
                historySearch.addEventListener('input', (e) => {
                    this.state.historyQuery = e.target.value || '';
                    clearTimeout(this.state.historyTimer);
                    this.state.historyTimer = setTimeout(() => this.loadHistory(), 180);
                });
            }

            const historyFilters = document.getElementById('tg-history-filters');
            if (historyFilters) {
                historyFilters.addEventListener('click', (e) => {
                    if (e.target.closest('#tg-toggle-grouped')) {
                        this.state.historyGrouped = !this.state.historyGrouped;
                        document.getElementById('tg-toggle-grouped')?.classList.toggle('active', this.state.historyGrouped);
                        this.renderHistoryList();
                        return;
                    }
                    const chip = e.target.closest('[data-filter]');
                    if (!chip) return;
                    this.state.historyFilter = chip.dataset.filter || 'all';
                    historyFilters.querySelectorAll('[data-filter]').forEach((b) => {
                        b.classList.toggle('active', b === chip);
                    });
                    this.loadHistory();
                });
            }

            // Model-specific settings visibility & enablement
            ['tg-model-select', 'tg-textured', 'tg-hy-remesh'].forEach(id => {
                const el = document.getElementById(id);
                if (el) el.addEventListener('change', () => this.syncModelSettings());
            });
            document.getElementById('tg-game-profile')?.addEventListener('change', (e) => {
                this.applyGameProfileDefaults(e.target.value);
            });
            document.getElementById('tg-apply-profile-btn')?.addEventListener('click', () => {
                this.applySelectedProfileToCurrent();
            });
            document.getElementById('tg-open-rigging-btn')?.addEventListener('click', () => {
                this.openCurrentInRigging();
            });
            this.syncModelSettings();
        },

        async loadGameProfiles() {
            const sel = document.getElementById('tg-game-profile');
            if (!sel) return;
            try {
                const res = await fetch('/api/rigging/profiles');
                if (!res.ok) return;
                const data = await res.json();
                this.state.gameProfiles = data.profiles || [];
                sel.innerHTML = '<option value="">Custom (Manual Settings)</option>';
                this.state.gameProfiles.forEach(p => {
                    const opt = document.createElement('option');
                    opt.value = p.id;
                    opt.textContent = p.name;
                    sel.appendChild(opt);
                });
            } catch (e) {
                console.warn('[Mode3DGen] Game profiles load failed:', e);
            }
        },

        applyGameProfileDefaults(profileId) {
            const hint = document.getElementById('tg-profile-hint');
            const applyBtn = document.getElementById('tg-apply-profile-btn');
            const prof = this.state.gameProfiles.find(p => p.id === profileId);
            if (!prof) {
                if (hint) hint.style.display = 'none';
                if (applyBtn) applyBtn.disabled = !this.state.currentAsset;
                return;
            }
            const gen = prof.generation_defaults || {};
            const setVal = (id, v) => {
                const el = document.getElementById(id);
                if (el && v !== undefined && v !== null) el.value = String(v);
            };
            if (gen.model_3d) setVal('tg-model-select', gen.model_3d);
            if (gen.resolution) setVal('tg-quality', gen.resolution);
            if (gen.texture_size) setVal('tg-hy-tex-size', gen.texture_size);
            if (gen.decimation_target) setVal('tg-hy-faces', gen.decimation_target);
            if (gen.steps) setVal('tg-hy-steps', gen.steps);
            const texChk = document.getElementById('tg-textured');
            if (texChk) texChk.checked = true;
            const pbrChk = document.getElementById('tg-pbr');
            if (pbrChk) pbrChk.checked = true;
            this.syncModelSettings();
            if (hint) {
                hint.textContent = `Target: ≤${Number(prof.max_triangles).toLocaleString()} tris · ${prof.texture_size}px · ${prof.pbr_packing}`;
                hint.style.display = 'block';
            }
        },

        async applySelectedProfileToCurrent() {
            const asset = this.state.currentAsset;
            if (!asset?.url) return;
            const profileId = document.getElementById('tg-game-profile')?.value || 'unity_urp_character';
            const customName = document.getElementById('tg-output-name')?.value?.trim() || null;
            const libAssetId = asset.asset_id || asset.assetId || (typeof asset.id === 'string' && asset.id.startsWith('ast_') ? asset.id : null);
            this.updateGenUI(true);
            try {
                let b64 = null;
                if (!libAssetId) {
                    const fetchRes = await fetch(asset.url);
                    if (!fetchRes.ok) throw new Error(`HTTP ${fetchRes.status}`);
                    const blob = await fetchRes.blob();
                    b64 = await new Promise((resolve) => {
                        const fr = new FileReader();
                        fr.onload = () => resolve(fr.result);
                        fr.readAsDataURL(blob);
                    });
                }
                const res = await fetch('/api/rigging/apply-profile', {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify({
                        asset_id: libAssetId,
                        mesh_base64: libAssetId ? null : b64,
                        name: asset.name || 'asset',
                        output_name: customName,
                        profile_id: profileId,
                        pack_textures: true,
                    }),
                });
                const data = await res.json();
                if (!res.ok) throw new Error(data.detail || 'Apply profile failed');
                window.showToast?.(`Applied profile '${profileId}' (${data.report?.triangles?.toLocaleString()} tris)!`, 'success');
                if (data.asset) {
                    this.showResult({
                        ...data.asset,
                        asset_id: data.asset.id,
                        assetId: data.asset.id,
                    });
                }
            } catch (e) {
                window.showToast?.(`Apply profile failed: ${e.message}`, 'error');
            } finally {
                this.updateGenUI(false);
            }
        },

        openCurrentInRigging() {
            const asset = this.state.currentAsset;
            if (!asset?.url) return;
            const isLibraryId = typeof asset.id === 'string' && asset.id.startsWith('ast_');
            const desc = {
                assetId: asset.asset_id || asset.assetId || (isLibraryId ? asset.id : null),
                url: asset.url,
                name: asset.name || 'character',
                asset,
            };
            window._pendingRiggingMesh = desc;
            if (typeof window.switchMainTab === 'function') {
                window.switchMainTab('rigging').then(() => {
                    if (window.ModeRigging) {
                        window._pendingRiggingMesh = null;
                        window.ModeRigging.loadMeshFromDescriptor(desc);
                    }
                });
            }
        },

        syncModelSettings() {
            const model = document.getElementById('tg-model-select')?.value;
            const hyGroup = document.getElementById('tg-hunyuan-settings');
            const paintFields = document.getElementById('tg-hy-paint-fields');
            const textured = Boolean(document.getElementById('tg-textured')?.checked);
            const remesh = Boolean(document.getElementById('tg-hy-remesh')?.checked);
            const facesInput = document.getElementById('tg-hy-faces');

            if (hyGroup) {
                hyGroup.style.display = model === 'hunyuan3d' ? 'flex' : 'none';
            }
            if (paintFields) {
                paintFields.style.opacity = textured ? '1' : '0.45';
                paintFields.querySelectorAll('input, select').forEach(ctrl => {
                    ctrl.disabled = !textured;
                });
            }
            if (facesInput) {
                facesInput.disabled = !textured || !remesh;
            }
        },

        applyShadingMode(mode) {
            if (this.state.viewer) {
                this.state.viewer.setShadingMode(mode);
            }
        },

        updateModelInfo(viewerEngine) {
            const infoBox = document.getElementById('tg-model-stats');
            const customLoader = document.querySelector('.tg-loader-sphere');
            
            if (customLoader) {
                customLoader.style.visibility = 'hidden';
                customLoader.style.display = 'none';
            }

            if (!infoBox || !viewerEngine.model) {
                if (infoBox) infoBox.style.display = 'none';
                return;
            }

            infoBox.style.display = 'flex';

            // Calculate real triangle and vertex counts from Three.js
            let totalTris = 0;
            let totalVerts = 0;

            viewerEngine.model.traverse(obj => {
                if (obj.isMesh && obj.geometry) {
                    const geo = obj.geometry;
                    if (geo.index) {
                        totalTris += geo.index.count / 3;
                    } else if (geo.attributes.position) {
                        totalTris += geo.attributes.position.count / 3;
                    }
                    if (geo.attributes.position) {
                        totalVerts += geo.attributes.position.count;
                    }
                }
            });

            try {
                const modelPath = viewerEngine.model.name || 'Generated Mesh';
                
                infoBox.innerHTML = `
                    <div class="tg-stat-item"><span style="color:var(--primary); font-weight:700;">SPECIFICATIONS</span></div>
                    <div class="tg-stat-item"><span>Format</span> <span class="tg-stat-val">GLB/2.0</span></div>
                    <div class="tg-stat-item"><span>Complexity</span> <span class="tg-stat-val">${Math.round(totalTris).toLocaleString()} tris</span></div>
                    <div class="tg-stat-item"><span>Topology</span> <span class="tg-stat-val">${Math.round(totalVerts).toLocaleString()} verts</span></div>
                `;
            } catch (e) {
                console.warn('[Mode3DGen] Stat calculation failed:', e);
            }
        },

        switchMode(mode) {
            this.state.currentMode = mode;
            
            document.querySelectorAll('.tg-tab-btn').forEach(btn => {
                btn.classList.toggle('active', btn.dataset.type === mode);
            });

            const i23dGroup = document.getElementById('tg-group-i23d');
            const t23dGroup = document.getElementById('tg-group-t23d');

            if (mode === 'i23d') {
                i23dGroup.style.display = 'flex';
                t23dGroup.style.display = 'none';
            } else {
                i23dGroup.style.display = 'none';
                t23dGroup.style.display = 'flex';
            }
        },

        initDropzone() {
            const dropzone = document.getElementById('tg-dropzone');
            const fileInput = document.getElementById('tg-file-input');
            const preview = document.getElementById('tg-preview');

            if (!dropzone || !fileInput) return;

            dropzone.addEventListener('click', () => fileInput.click());

            fileInput.addEventListener('change', (e) => {
                const file = e.target.files[0];
                if (file) this.handleImage(file);
            });

            dropzone.addEventListener('dragover', (e) => { e.preventDefault(); dropzone.style.borderColor = 'var(--primary)'; });
            dropzone.addEventListener('dragleave', () => { dropzone.style.borderColor = 'var(--border)'; });

            dropzone.addEventListener('drop', (e) => {
                e.preventDefault();
                const file = e.dataTransfer.files[0];
                if (file) this.handleImage(file);
            });
        },

        handleImage(file) {
            if (!file.type.startsWith('image/')) {
                window.showToast('Please upload a valid image file.', 'error');
                return;
            }

            this.state.uploadedImageName = file.name || null;
            const nameLbl = document.getElementById('tg-input-filename');
            if (nameLbl) {
                nameLbl.textContent = file.name ? `Source: ${file.name}` : '';
                nameLbl.style.display = file.name ? 'block' : 'none';
            }
            const outInput = document.getElementById('tg-output-name');
            if (outInput && !outInput.value.trim() && file.name) {
                outInput.placeholder = `${file.name.replace(/\.[^/.]+$/, '')}_3d`;
            }

            const reader = new FileReader();
            const preview = document.getElementById('tg-preview');
            
            reader.onload = (e) => {
                preview.src = e.target.result;
                preview.style.display = 'block';
                this.state.uploadedImage = e.target.result;
            };
            reader.readAsDataURL(file);
        },

        async handleGenerate() {
            if (this.state.generating) return;

            const model = document.getElementById('tg-model-select').value;
            const prompt = document.getElementById('tg-prompt').value;
            const quality = document.getElementById('tg-quality').value;
            const textured = document.getElementById('tg-textured').checked;
            const pbr = Boolean(document.getElementById('tg-pbr')?.checked);
            const seed = document.getElementById('tg-seed').value;
            const outputName = document.getElementById('tg-output-name')?.value?.trim() || null;

            if (this.state.currentMode === 'i23d' && !this.state.uploadedImage) {
                window.showToast('Please upload a reference image.', 'warn');
                return;
            }
            if (this.state.currentMode === 't23d' && !prompt.trim()) {
                window.showToast('Please enter a description.', 'warn');
                return;
            }

            this.state.generating = true;
            this.updateGenUI(true);

            try {
                const body = {
                    action: this.state.currentMode,
                    prompt: prompt,
                    input_image: this.state.uploadedImage,
                    input_image_name: this.state.uploadedImageName || null,
                    output_name: outputName,
                    model: model,
                    quality: quality,
                    textured: textured,
                    pbr: pbr,
                    seed: seed ? parseInt(seed, 10) : null
                };
                if (model === 'hunyuan3d') {
                    const steps = parseInt(document.getElementById('tg-hy-steps')?.value || '50', 10);
                    const views = parseInt(document.getElementById('tg-hy-views')?.value || '6', 10);
                    const viewRes = parseInt(document.getElementById('tg-hy-view-res')?.value || '512', 10);
                    const texSize = parseInt(document.getElementById('tg-hy-tex-size')?.value || '2048', 10);
                    const remesh = Boolean(document.getElementById('tg-hy-remesh')?.checked);
                    const faces = parseInt(document.getElementById('tg-hy-faces')?.value || '40000', 10);
                    body.steps = Number.isFinite(steps) ? steps : 50;
                    body.max_num_view = Number.isFinite(views) ? views : 6;
                    body.texture_resolution = Number.isFinite(viewRes) ? viewRes : 512;
                    body.texture_size = Number.isFinite(texSize) ? texSize : 2048;
                    body.remesh = remesh;
                    body.decimation_target = Number.isFinite(faces) ? faces : 40000;
                }

                const response = await fetch('/api/3d/generate', {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify(body)
                });

                if (response.status === 503) {
                    const labelMap = { triposr: 'TripoSR', hunyuan3d: 'Hunyuan3D 2.1' };
                    const modelLabel = labelMap[model] || 'TRELLIS.2';
                    window.showToast(`${modelLabel} is launching...`, 'info');
                    return;
                }

                const data = await response.json();
                if (!data.success) throw new Error(data.error || 'Generation failed');
                
                window.showToast('Mesh generated successfully!', 'success');
                if (data.note) {
                    window.showToast(data.note, 'warn');
                }
                this.showResult(data.asset);
            } catch (e) {
                console.error('[Mode3DGen] Generation error:', e);
                window.showToast('Generation failed: ' + e.message, 'error');
            } finally {
                this.state.generating = false;
                this.updateGenUI(false);
            }
        },

        updateGenUI(isGenerating) {
            const btn = document.getElementById('tg-generate-btn');
            const overlay = document.getElementById('tg-loading');
            
            if (isGenerating) {
                btn.disabled = true;
                btn.innerHTML = '<i class="fas fa-spinner fa-spin"></i> GENERATING...';
                overlay.style.display = 'flex';
            } else {
                btn.disabled = false;
                btn.innerHTML = '<i class="fas fa-wand-magic-sparkles"></i> GENERATE 3D ASSET';
                overlay.style.display = 'none';
            }
        },

        showResult(asset) {
            const placeholder = document.getElementById('tg-placeholder');
            const canvasRoot = document.getElementById('tg-canvas-root');
            
            if (!asset || !asset.url) return;
            this.state.currentAsset = asset;
            const applyBtn = document.getElementById('tg-apply-profile-btn');
            const rigBtn = document.getElementById('tg-open-rigging-btn');
            if (applyBtn) applyBtn.disabled = false;
            if (rigBtn) rigBtn.disabled = false;

            const activeKey = asset.asset_id || asset.assetId || asset.id || '';
            document.querySelectorAll('#tg-history-list .tg-asset-card').forEach((card) => {
                card.classList.toggle('active', Boolean(activeKey && card.dataset.assetId === String(activeKey)));
            });
            
            if (placeholder) placeholder.style.display = 'none';
            if (canvasRoot) canvasRoot.style.display = 'block';
            
            if (this.state.viewer) {
                this.state.viewer.onResize();
                this.state.viewer.loadModel(asset.url);
            }

            this.loadHistory();
        },

        async captureCurrentThumbnail(manual = false) {
            const cur = this.state.currentAsset;
            const assetId = cur && (cur.asset_id || cur.assetId || (String(cur.id || '').startsWith('ast_') ? cur.id : null));
            if (!assetId || !this.state.viewer) {
                if (manual) window.showToast('Load a saved 3D Asset Library model to capture an icon.', 'warn');
                return;
            }
            const dataUrl = this.state.viewer.captureSnapshot(256);
            if (!dataUrl) {
                if (manual) window.showToast('Viewport snapshot failed.', 'error');
                return;
            }
            const out = await uploadAssetThumbnail(assetId, dataUrl, 'webgl');
            if (out) {
                cur.meta = {
                    ...(cur.meta || {}),
                    thumb_source: 'webgl',
                    thumb_version: out.asset?.meta?.thumb_version ?? ((cur.meta?.thumb_version || 0) + 1),
                };
                if (out.thumbnail_url) cur.thumbnail_url = out.thumbnail_url;
                await this.loadHistory();
                if (manual) window.showToast('Updated cached 3D model icon!', 'success');
            }
        },

        async loadHistory() {
            const list = document.getElementById('tg-history-list');
            if (!list) return;

            try {
                const params = new URLSearchParams({ page: '1', limit: '60' });
                const q = (this.state.historyQuery || '').trim();
                if (q) params.set('q', q);
                const flt = this.state.historyFilter;
                if (flt === 'textured') params.set('textured', 'true');
                else if (flt === 'rigged') params.set('rigged', 'true');
                else if (flt === 'animated') params.set('animated', 'true');
                else if (flt === 'game_ready') params.set('game_ready', 'true');

                const response = await fetch(`/api/3d/history?${params.toString()}`);
                const data = await response.json();
                this.state.historyAssets = data.assets || [];
                this.renderHistoryList();
            } catch (e) {
                console.error('[Mode3DGen] History load failed:', e);
            }
        },

        renderHistoryList() {
            const list = document.getElementById('tg-history-list');
            if (!list) return;
            const assets = this.state.historyAssets || [];
            const activeKey = String(
                this.state.currentAsset?.asset_id ||
                this.state.currentAsset?.assetId ||
                this.state.currentAsset?.id || ''
            );

            list.innerHTML = '';
            if (!assets.length) {
                list.innerHTML = '<div style="text-align:center; padding:2rem; color:var(--text-tertiary); font-size:0.8rem;">No matching 3D models</div>';
                return;
            }

            const bindThumbFallback = (el) => {
                const imgEl = el.querySelector('.tg-asset-thumbnail');
                if (imgEl) {
                    imgEl.addEventListener('error', () => {
                        imgEl.replaceWith(Object.assign(document.createElement('div'), {
                            className: 'tg-asset-placeholder',
                            innerHTML: '<i class="fas fa-cube"></i>',
                        }));
                    });
                }
            };

            const renderFlatCard = (asset) => {
                const cardKey = String(asset.asset_id || asset.id || '');
                const card = document.createElement('div');
                card.className = `tg-asset-card${activeKey && cardKey === activeKey ? ' active' : ''}`;
                card.dataset.assetId = cardKey;
                card.onclick = () => this.showResult(asset);

                const info = getMeshInfo(asset);
                const sizeMB = asset.size_bytes ? `${(asset.size_bytes / (1024 * 1024)).toFixed(1)} MB` : '';
                const date = asset.created_at ? new Date(asset.created_at).toLocaleDateString() : '';
                const thumbSrc = getThumbUrl(asset);
                const thumbHtml = thumbSrc
                    ? `<img src="${escHtml(thumbSrc)}" alt="Preview" class="tg-asset-thumbnail" loading="lazy">`
                    : `<div class="tg-asset-placeholder"><i class="fas fa-cube"></i></div>`;
                const sourceHtml = info.inputImageName
                    ? `<span class="tg-asset-source" title="Input image: ${escHtml(info.inputImageName)}">from ${escHtml(info.inputImageName)}</span>`
                    : '';
                const badgesHtml = renderMeshBadgesHtml(asset, {
                    badgeClass: 'tg-mbadge',
                    maxBadges: 4,
                    showUntextured: true,
                });

                card.innerHTML = `
                    <div class="tg-asset-thumb">${thumbHtml}</div>
                    <div class="tg-asset-info">
                        <span class="tg-asset-name" title="${escHtml(asset.name || 'Generated Mesh')}">${escHtml(asset.name || 'Generated Mesh')}</span>
                        ${sourceHtml}
                        <div class="tg-asset-badges">${badgesHtml}</div>
                        <span class="tg-asset-meta">${escHtml([date, sizeMB].filter(Boolean).join(' • '))}</span>
                    </div>
                `;
                bindThumbFallback(card);
                return card;
            };

            if (!this.state.historyGrouped) {
                assets.forEach((asset) => list.appendChild(renderFlatCard(asset)));
                return;
            }

            const groups = groupMeshAssets(assets);
            groups.forEach((g) => {
                if (g.variants.length === 1) {
                    list.appendChild(renderFlatCard(g.primary));
                    return;
                }
                const hasActive = g.variants.some((v) => String(v.asset_id || v.id || '') === activeKey);
                const isExpanded = this.state.expandedHistoryGroups.has(g.key);
                const wrap = document.createElement('div');
                wrap.className = `tg-group-wrap${isExpanded ? ' expanded' : ''}${hasActive ? ' has-active' : ''}`;

                const thumbHtml = g.thumbUrl
                    ? `<img src="${escHtml(g.thumbUrl)}" alt="Preview" class="tg-asset-thumbnail" loading="lazy">`
                    : `<div class="tg-asset-placeholder"><i class="fas fa-cube"></i></div>`;
                const sourceHtml = g.inputImageName
                    ? `<span class="tg-asset-source" title="Input image: ${escHtml(g.inputImageName)}">from ${escHtml(g.inputImageName)}</span>`
                    : '';
                const badgesHtml = renderMeshBadgesHtml(g.combinedAsset, {
                    badgeClass: 'tg-mbadge',
                    maxBadges: 4,
                    showUntextured: true,
                });

                const hdr = document.createElement('button');
                hdr.type = 'button';
                hdr.className = 'tg-group-hdr';
                hdr.innerHTML = `
                    <div class="tg-asset-thumb">${thumbHtml}</div>
                    <div class="tg-asset-info">
                        <div class="tg-group-top">
                            <span class="tg-asset-name" title="${escHtml(g.title)}">${escHtml(g.title)}</span>
                            <span class="tg-group-count">${g.variants.length}</span>
                            <i class="fas fa-chevron-right tg-group-chev"></i>
                        </div>
                        ${sourceHtml}
                        <div class="tg-asset-badges">${badgesHtml}</div>
                    </div>
                `;
                bindThumbFallback(hdr);
                hdr.onclick = () => {
                    if (this.state.expandedHistoryGroups.has(g.key)) {
                        this.state.expandedHistoryGroups.delete(g.key);
                    } else {
                        this.state.expandedHistoryGroups.add(g.key);
                    }
                    this.renderHistoryList();
                };
                wrap.appendChild(hdr);

                if (isExpanded) {
                    const kids = document.createElement('div');
                    kids.className = 'tg-group-children';
                    g.variants.forEach((v) => {
                        const vk = String(v.asset_id || v.id || '');
                        const row = document.createElement('div');
                        row.className = `tg-variant-row${activeKey && vk === activeKey ? ' active' : ''}`;
                        row.innerHTML = `
                            <div class="tg-var-info">
                                <span class="tg-var-role">${escHtml(variantRoleLabel(v))}</span>
                                <span class="tg-var-name" title="${escHtml(v.name || vk)}">${escHtml(v.name || vk)}</span>
                            </div>
                            <div class="tg-asset-badges">${renderMeshBadgesHtml(v, { badgeClass: 'tg-mbadge', maxBadges: 2, showUntextured: false })}</div>
                        `;
                        row.onclick = () => this.showResult(v);
                        kids.appendChild(row);
                    });
                    wrap.appendChild(kids);
                }

                list.appendChild(wrap);
            });
        }
    };

    // Register with tab system
    if (typeof registerTabInit === 'function') {
        registerTabInit('3d-gen', () => Mode3DGen.init());
    }

    // Panel loading hook
    document.addEventListener('panelLoaded', (e) => {
        if (e.detail.tabName === '3d-gen') {
            Mode3DGen.init();
        }
    });

    window.Mode3DGen = Mode3DGen;
})();
