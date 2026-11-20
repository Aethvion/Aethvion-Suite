/**
 * Shared client utilities for 3D asset metadata, badges, search/filter matching,
 * WebGL thumbnail snapshots, and thumbnail upload across Rigging Studio,
 * 3D Workspace, and Asset Library.
 */

export function escHtml(value) {
    return String(value ?? '').replace(/[&<>"']/g, (ch) => ({
        '&': '&amp;',
        '<': '&lt;',
        '>': '&gt;',
        '"': '&quot;',
        "'": '&#39;',
    }[ch]));
}

export function formatTriCount(n) {
    const num = Number(n);
    if (!Number.isFinite(num) || num <= 0) return '';
    if (num >= 1_000_000) return `${(num / 1_000_000).toFixed(1).replace(/\.0$/, '')}M tris`;
    if (num >= 1_000) return `${Math.round(num / 1000)}k tris`;
    return `${Math.round(num)} tris`;
}

export function getMeshInfo(asset) {
    const meta = (asset && typeof asset.meta === 'object' && asset.meta) ? asset.meta : {};
    const mi = (meta.mesh_info && typeof meta.mesh_info === 'object') ? meta.mesh_info : {};
    const tags = Array.isArray(asset?.tags) ? asset.tags.map((t) => String(t).toLowerCase()) : [];

    const textured = Boolean(mi.textured || mi.has_pbr);
    const hasPbr = Boolean(mi.has_pbr);
    const rigged = Boolean(mi.rigged || Number(mi.bone_count || 0) > 0 || tags.includes('rigged'));
    const boneCount = Number(mi.bone_count || 0) || 0;
    const animationCount = Number(mi.animation_count || 0) || 0;
    const animated = Boolean(mi.animated || animationCount > 0 || tags.includes('animated'));
    const weightPainted = Boolean(mi.weight_painted || tags.includes('weight-painted') || tags.includes('weight_painted'));
    const gameReady = Boolean(mi.game_ready || mi.profile_id || tags.includes('game-ready') || tags.includes('game_ready'));
    const normalized = Boolean(mi.normalized || tags.includes('normalized'));
    const profileId = mi.profile_id ? String(mi.profile_id) : '';
    const triangles = Number(mi.triangles || 0) || 0;
    const vertices = Number(mi.vertices || 0) || 0;
    const inputImageName = meta.input_image_name ? String(meta.input_image_name) : '';
    const inputImageId = meta.input_image_id ? String(meta.input_image_id) : '';
    const model = meta.model ? String(meta.model) : '';

    return {
        format: String(mi.format || asset?.ext || 'glb').toUpperCase(),
        textured,
        hasPbr,
        hasUvs: Boolean(mi.has_uvs),
        textureCount: Number(mi.texture_count || 0) || 0,
        rigged,
        boneCount,
        animated,
        animationCount,
        weightPainted,
        gameReady,
        normalized,
        profileId,
        triangles,
        vertices,
        inputImageName,
        inputImageId,
        model,
        thumbSource: meta.thumb_source ? String(meta.thumb_source) : '',
        thumbVersion: Number(meta.thumb_version || 0) || 0,
    };
}

export function variantRoleLabel(asset) {
    const info = getMeshInfo(asset);
    const src = (asset && typeof asset.source === 'object' && asset.source) ? asset.source : {};
    const tags = Array.isArray(asset?.tags) ? asset.tags.map((t) => String(t).toLowerCase()) : [];

    if (info.gameReady) return info.profileId || 'Game-Ready';
    if (tags.includes('mmd') || src.action === 'bake_vmd') return 'MMD Baked';
    if (info.weightPainted || src.action === 'weight_paint') return 'Weight-Painted';
    if (src.action === 'auto_weights') {
        const m = src.method ? String(src.method) : 'auto';
        return `Weights (${m})`;
    }
    if (info.rigged) {
        const eng = src.engine ? ` · ${src.engine}` : '';
        return `Rigged${eng}`;
    }
    if (info.textured) return 'Textured Base';
    return 'Base Mesh';
}

function _stripVariantSuffixes(name) {
    let s = String(name || '').trim();
    const suffixes = ['_painted', '_weighted', '_rigged', '_mmd', '_normalized'];
    let changed = true;
    while (changed && s) {
        changed = false;
        for (const suf of suffixes) {
            if (s.toLowerCase().endsWith(suf) && s.length > suf.length) {
                s = s.slice(0, -suf.length);
                changed = true;
            }
        }
    }
    return s;
}

export function groupMeshAssets(assets) {
    const list = Array.isArray(assets) ? assets : [];
    if (!list.length) return [];

    const byId = new Map();
    list.forEach((a) => {
        const id = a?.asset_id || a?.id;
        if (id) byId.set(id, a);
    });

    const findAncRoot = (asset) => {
        let cur = asset;
        const seen = new Set();
        while (cur) {
            const cid = cur.asset_id || cur.id;
            if (!cid || seen.has(cid)) break;
            seen.add(cid);
            const parents = Array.isArray(cur.parents) ? cur.parents : [];
            const parentMeshId = parents.find((pid) => byId.has(pid));
            if (!parentMeshId) return cid;
            cur = byId.get(parentMeshId);
        }
        return asset.asset_id || asset.id || '';
    };

    const groupsMap = new Map();
    list.forEach((a) => {
        const meta = (a && typeof a.meta === 'object' && a.meta) ? a.meta : {};
        let key = '';
        if (meta.input_image_id) {
            key = `img:${meta.input_image_id}`;
        } else if (meta.input_image_name) {
            key = `iname:${String(meta.input_image_name).toLowerCase()}`;
        } else {
            key = `anc:${findAncRoot(a)}`;
        }
        if (!groupsMap.has(key)) {
            groupsMap.set(key, { key, variants: [] });
        }
        groupsMap.get(key).variants.push(a);
    });

    const out = [];
    groupsMap.forEach((g) => {
        g.variants.sort((x, y) => String(y?.created_at || '').localeCompare(String(x?.created_at || '')));
        const primary = g.variants[0];
        const oldest = g.variants[g.variants.length - 1];
        const primInfo = getMeshInfo(primary);
        const inputImg = primInfo.inputImageName || getMeshInfo(oldest).inputImageName || '';

        let title = '';
        if (g.variants.length === 1) {
            title = primary.name || primary.id || '3D Model';
        } else {
            const baseStem = _stripVariantSuffixes(oldest.name || primary.name || '');
            const isGeneric = !baseStem || /^(character|mesh|model|textured|asset)$/i.test(baseStem);
            if (isGeneric && inputImg) {
                title = inputImg.replace(/\.[^/.]+$/, '');
            } else {
                title = baseStem || (inputImg ? inputImg.replace(/\.[^/.]+$/, '') : (primary.name || '3D Model'));
            }
        }

        const mergedInfo = { ...primInfo };
        const mergedTags = new Set();
        g.variants.forEach((v) => {
            const vi = getMeshInfo(v);
            if (vi.textured) mergedInfo.textured = true;
            if (vi.hasPbr) mergedInfo.hasPbr = true;
            if (vi.hasUvs) mergedInfo.hasUvs = true;
            if (vi.rigged) mergedInfo.rigged = true;
            if (vi.animated) mergedInfo.animated = true;
            if (vi.weightPainted) mergedInfo.weightPainted = true;
            if (vi.gameReady) mergedInfo.gameReady = true;
            mergedInfo.boneCount = Math.max(mergedInfo.boneCount, vi.boneCount);
            mergedInfo.animationCount = Math.max(mergedInfo.animationCount, vi.animationCount);
            if (!mergedInfo.profileId && vi.profileId) mergedInfo.profileId = vi.profileId;
            if (Array.isArray(v.tags)) v.tags.forEach((t) => mergedTags.add(t));
        });

        const combinedAsset = {
            ...primary,
            tags: Array.from(mergedTags),
            meta: {
                ...(primary.meta || {}),
                input_image_name: inputImg,
                mesh_info: {
                    ...((primary.meta && primary.meta.mesh_info) || {}),
                    textured: mergedInfo.textured,
                    has_pbr: mergedInfo.hasPbr,
                    has_uvs: mergedInfo.hasUvs,
                    rigged: mergedInfo.rigged,
                    bone_count: mergedInfo.boneCount,
                    animated: mergedInfo.animated,
                    animation_count: mergedInfo.animationCount,
                    weight_painted: mergedInfo.weightPainted,
                    game_ready: mergedInfo.gameReady,
                    profile_id: mergedInfo.profileId,
                    triangles: mergedInfo.triangles,
                    vertices: mergedInfo.vertices,
                },
            },
        };

        out.push({
            key: g.key,
            title,
            inputImageName: inputImg,
            variants: g.variants,
            primary,
            combinedAsset,
            thumbUrl: getThumbUrl(primary),
        });
    });

    return out;
}

export function renderMeshBadgesHtml(asset, opts = {}) {
    const info = getMeshInfo(asset);
    const maxBadges = Number.isFinite(opts.maxBadges) ? opts.maxBadges : 6;
    const badges = [];

    if (info.hasPbr) {
        badges.push({ cls: 'tex', text: 'PBR', title: `PBR textured (${info.textureCount || 1} textures)` });
    } else if (info.textured) {
        badges.push({ cls: 'tex', text: 'Textured', title: `Textured (${info.textureCount || 1} textures)` });
    } else if (opts.showUntextured !== false) {
        badges.push({ cls: 'muted', text: 'Untextured', title: 'No embedded textures detected' });
    }

    if (info.rigged) {
        const label = info.boneCount > 0 ? `Rigged ${info.boneCount}B` : 'Rigged';
        badges.push({ cls: 'rig', text: label, title: `${info.boneCount || 'Skeleton'} bones` });
    }

    if (info.animated) {
        const label = info.animationCount > 0 ? `Anim ${info.animationCount}` : 'Animated';
        badges.push({ cls: 'anim', text: label, title: `${info.animationCount || 1} animation clip(s)` });
    }

    if (info.weightPainted) {
        badges.push({ cls: 'wp', text: 'Painted', title: 'Custom skin weights painted' });
    }

    if (info.gameReady) {
        const label = info.profileId ? info.profileId : 'Game-Ready';
        badges.push({ cls: 'game', text: label, title: `Game-ready profile${info.profileId ? `: ${info.profileId}` : ''}` });
    }

    if (info.triangles > 0) {
        const triText = formatTriCount(info.triangles);
        badges.push({ cls: 'tris', text: triText, title: `${info.triangles.toLocaleString()} triangles / ${info.vertices.toLocaleString()} vertices` });
    }

    const baseClass = opts.badgeClass || 'td-mbadge';
    return badges
        .slice(0, maxBadges)
        .map((b) => `<span class="${baseClass} ${baseClass}--${b.cls}" title="${escHtml(b.title)}">${escHtml(b.text)}</span>`)
        .join('');
}

export function matchesMeshFilter(asset, query = '', filter = 'all') {
    const info = getMeshInfo(asset);
    if (filter && filter !== 'all') {
        if (filter === 'textured' && !info.textured) return false;
        if (filter === 'rigged' && !info.rigged) return false;
        if (filter === 'animated' && !info.animated) return false;
        if (filter === 'game_ready' && !info.gameReady) return false;
        if (filter === 'weight_painted' && !info.weightPainted) return false;
    }
    const q = String(query || '').trim().toLowerCase();
    if (!q) return true;
    const meta = (asset && typeof asset.meta === 'object' && asset.meta) ? asset.meta : {};
    const tags = Array.isArray(asset?.tags) ? asset.tags.join(' ') : '';
    const hay = [
        asset?.id,
        asset?.name,
        asset?.ext,
        asset?.source,
        asset?.project,
        tags,
        info.inputImageName,
        info.model,
        info.profileId,
        meta.prompt,
        info.textured ? 'textured' : 'untextured',
        info.hasPbr ? 'pbr' : '',
        info.rigged ? 'rigged' : 'unrigged',
        info.animated ? 'animated' : '',
        info.gameReady ? 'game-ready game_ready' : '',
        info.weightPainted ? 'weight-painted' : '',
    ].filter(Boolean).join(' ').toLowerCase();
    return q.split(/\s+/).every((tok) => hay.includes(tok));
}

export function getThumbUrl(asset) {
    if (!asset) return '';
    if (asset.thumbnail_url) return asset.thumbnail_url;
    const id = asset.asset_id || asset.id;
    if (!id || !String(id).startsWith('ast_')) return '';
    const ver = asset?.meta?.thumb_version || 0;
    return ver ? `/api/assets/${encodeURIComponent(id)}/thumbnail?v=${ver}` : `/api/assets/${encodeURIComponent(id)}/thumbnail`;
}

/**
 * Synchronously renders a fresh frame on a Three.js WebGLRenderer and crops a centered
 * square thumbnail onto an offscreen 2D canvas (`size x size` PNG data URL).
 * Safe even when `preserveDrawingBuffer` is false because capture runs right after `render()`.
 */
export function captureRendererThumbnail(renderer, scene, camera, size = 256) {
    if (!renderer || !scene || !camera || !renderer.domElement) return null;
    try {
        renderer.render(scene, camera);
        const src = renderer.domElement;
        const srcW = src.width || src.clientWidth || 0;
        const srcH = src.height || src.clientHeight || 0;
        if (srcW < 16 || srcH < 16) return null;

        const out = document.createElement('canvas');
        out.width = size;
        out.height = size;
        const ctx = out.getContext('2d');
        if (!ctx) return null;

        const grad = ctx.createRadialGradient(
            size * 0.5, size * 0.38, size * 0.08,
            size * 0.5, size * 0.5, size * 0.72
        );
        grad.addColorStop(0, '#162235');
        grad.addColorStop(1, '#080c14');
        ctx.fillStyle = grad;
        ctx.fillRect(0, 0, size, size);

        const side = Math.min(srcW, srcH);
        const sx = Math.max(0, Math.floor((srcW - side) / 2));
        const sy = Math.max(0, Math.floor((srcH - side) / 2));
        ctx.imageSmoothingEnabled = true;
        ctx.imageSmoothingQuality = 'high';
        ctx.drawImage(src, sx, sy, side, side, 0, 0, size, size);
        return out.toDataURL('image/png');
    } catch (_) {
        return null;
    }
}

export async function uploadAssetThumbnail(assetId, dataUrl, source = 'webgl') {
    if (!assetId || !dataUrl || !String(assetId).startsWith('ast_')) return null;
    const base64 = String(dataUrl).includes(',') ? String(dataUrl).split(',')[1] : String(dataUrl);
    if (!base64) return null;
    try {
        const res = await fetch(`/api/assets/${encodeURIComponent(assetId)}/thumbnail`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ image_base64: base64, source }),
        });
        if (!res.ok) return null;
        return await res.json();
    } catch (_) {
        return null;
    }
}

if (typeof window !== 'undefined') {
    window.ThreeDAssetUtils = {
        escHtml,
        formatTriCount,
        getMeshInfo,
        variantRoleLabel,
        groupMeshAssets,
        renderMeshBadgesHtml,
        matchesMeshFilter,
        getThumbUrl,
        captureRendererThumbnail,
        uploadAssetThumbnail,
    };
}
