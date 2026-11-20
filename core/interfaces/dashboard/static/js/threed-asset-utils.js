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
        renderMeshBadgesHtml,
        matchesMeshFilter,
        getThumbUrl,
        captureRendererThumbnail,
        uploadAssetThumbnail,
    };
}
