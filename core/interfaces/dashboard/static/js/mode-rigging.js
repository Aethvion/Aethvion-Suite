/**
 * Aethvion Suite — Rigging & Animation Studio
 * Interactive skeleton viewer, adjustable joint landmarks, built-in/Blender/UniRig
 * auto-rigging, bone pose controls, animation playback/timeline, and Game-Ready export.
 */

import * as THREE from 'three';
import { OrbitControls } from 'three/addons/controls/OrbitControls.js';
import { TransformControls } from 'three/addons/controls/TransformControls.js';
import { GLTFLoader } from 'three/addons/loaders/GLTFLoader.js';
import { RoomEnvironment } from 'three/addons/environments/RoomEnvironment.js';

(function () {
    'use strict';

    const LANDMARK_LINKS = [
        ['hips', 'spine'], ['spine', 'chest'], ['chest', 'neck'], ['neck', 'head'], ['head', 'head_top'],
        ['chest', 'left_shoulder'], ['left_shoulder', 'left_elbow'], ['left_elbow', 'left_wrist'],
        ['chest', 'right_shoulder'], ['right_shoulder', 'right_elbow'], ['right_elbow', 'right_wrist'],
        ['hips', 'left_hip'], ['left_hip', 'left_knee'], ['left_knee', 'left_ankle'],
        ['hips', 'right_hip'], ['right_hip', 'right_knee'], ['right_knee', 'right_ankle'],
    ];

    const ModeRigging = {
        state: {
            initialized: false,
            scene: null,
            camera: null,
            renderer: null,
            controls: null,
            transform: null,
            loader: null,
            clock: new THREE.Clock(),
            lights: [],
            floorGrid: null,
            modelRoot: null,
            skeletonHelper: null,
            bones: [],
            boneMap: {},
            restPose: new Map(),
            selectedBone: null,
            mixer: null,
            animations: [],
            activeAction: null,
            playing: false,
            animSpeed: 1.0,
            showSkeleton: true,
            poseMode: false,
            wireframe: false,
            opacity: 1.0,
            currentAssetId: null,
            currentMeshBase64: null,
            currentUrl: null,
            currentName: 'character',
            currentStats: null,
            profiles: [],
            landmarks: null,
            showLandmarks: false,
            landmarkGroup: null,
            landmarkHandles: {},
            selectedLandmark: null,
            statusInfo: null,
            rafId: null,
        },

        init() {
            if (!this.state.initialized) {
                this.setupThree();
                this.bindEvents();
                this.state.initialized = true;
            }
            this.loadStatus();
            this.loadProfiles();
            this.loadAssetList();
            this.onResize();

            if (window._pendingRiggingMesh) {
                const pending = window._pendingRiggingMesh;
                window._pendingRiggingMesh = null;
                this.loadMeshFromDescriptor(pending);
            }
        },

        setupThree() {
            const container = document.getElementById('rg-three-container');
            if (!container) return;

            const w = container.clientWidth || 640;
            const h = container.clientHeight || 480;

            const scene = new THREE.Scene();
            const camera = new THREE.PerspectiveCamera(45, w / h, 0.05, 500);
            camera.position.set(1.8, 1.4, 2.2);

            const renderer = new THREE.WebGLRenderer({ antialias: true, alpha: true, powerPreference: 'high-performance' });
            renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 2));
            renderer.setSize(w, h);
            renderer.toneMapping = THREE.ACESFilmicToneMapping;
            renderer.toneMappingExposure = 1.05;
            container.innerHTML = '';
            container.appendChild(renderer.domElement);

            const pmrem = new THREE.PMREMGenerator(renderer);
            scene.environment = pmrem.fromScene(new RoomEnvironment(), 0.04).texture;
            pmrem.dispose();

            const controls = new OrbitControls(camera, renderer.domElement);
            controls.enableDamping = true;
            controls.dampingFactor = 0.06;
            controls.target.set(0, 0.85, 0);

            const transform = new TransformControls(camera, renderer.domElement);
            transform.setSize(0.75);
            transform.addEventListener('dragging-changed', (e) => {
                controls.enabled = !e.value;
            });
            transform.addEventListener('objectChange', () => this.onGizmoChanged());
            scene.add(transform);

            const grid = new THREE.GridHelper(6, 24, 0x38bdf8, 0x1e293b);
            grid.material.opacity = 0.45;
            grid.material.transparent = true;
            scene.add(grid);

            this.state.scene = scene;
            this.state.camera = camera;
            this.state.renderer = renderer;
            this.state.controls = controls;
            this.state.transform = transform;
            this.state.floorGrid = grid;
            this.state.loader = new GLTFLoader();

            this.setLighting('studio');
            this.resizeObserver = new ResizeObserver(() => this.onResize());
            this.resizeObserver.observe(container);

            // Raycast click to select landmarks or bones in Pose Mode
            renderer.domElement.addEventListener('pointerdown', (ev) => this.onViewportPointerDown(ev));

            const animate = () => {
                this.state.rafId = requestAnimationFrame(animate);
                const dt = this.state.clock.getDelta();
                if (this.state.mixer && this.state.playing && this.state.activeAction) {
                    this.state.mixer.update(dt * this.state.animSpeed);
                    this.syncScrubberFromAction();
                }
                if (this.state.skeletonHelper && this.state.modelRoot) {
                    this.state.modelRoot.updateMatrixWorld(true);
                }
                controls.update();
                renderer.render(scene, camera);
            };
            animate();
        },

        onResize() {
            const container = document.getElementById('rg-three-container');
            if (!container || !this.state.renderer || !this.state.camera) return;
            const w = container.clientWidth;
            const h = container.clientHeight;
            if (w > 0 && h > 0) {
                this.state.camera.aspect = w / h;
                this.state.camera.updateProjectionMatrix();
                this.state.renderer.setSize(w, h);
            }
        },

        setLighting(preset) {
            const s = this.state;
            if (!s.scene) return;
            s.lights.forEach((l) => s.scene.remove(l));
            s.lights = [];

            const add = (light) => {
                s.scene.add(light);
                s.lights.push(light);
            };

            if (preset === 'dramatic') {
                add(new THREE.AmbientLight(0x1e293b, 0.5));
                const key = new THREE.DirectionalLight(0xfff1e6, 2.2);
                key.position.set(2.5, 4.0, 2.0);
                add(key);
                const rim = new THREE.DirectionalLight(0x38bdf8, 1.4);
                rim.position.set(-2.5, 2.0, -3.0);
                add(rim);
            } else if (preset === 'outdoor') {
                add(new THREE.HemisphereLight(0xdbeafe, 0x3f6212, 1.3));
                const sun = new THREE.DirectionalLight(0xfffbeb, 2.0);
                sun.position.set(4.0, 6.0, 3.0);
                add(sun);
            } else {
                add(new THREE.HemisphereLight(0xf8fafc, 0x334155, 1.0));
                const key = new THREE.DirectionalLight(0xffffff, 1.5);
                key.position.set(2.5, 4.0, 3.0);
                add(key);
                const fill = new THREE.DirectionalLight(0xbae6fd, 0.7);
                fill.position.set(-2.5, 1.5, -2.0);
                add(fill);
            }
        },

        bindEvents() {
            const on = (id, evt, fn) => {
                const el = document.getElementById(id);
                if (el) el.addEventListener(evt, fn);
            };

            on('rg-refresh-assets', 'click', () => this.loadAssetList());
            on('rg-asset-select', 'change', (e) => {
                const aid = e.target.value;
                if (aid) this.loadMeshFromDescriptor({ assetId: aid });
            });

            const dz = document.getElementById('rg-dropzone');
            const fi = document.getElementById('rg-file-input');
            if (dz && fi) {
                dz.addEventListener('click', () => fi.click());
                fi.addEventListener('change', (e) => {
                    if (e.target.files?.[0]) this.handleLocalFile(e.target.files[0]);
                });
                dz.addEventListener('dragover', (e) => { e.preventDefault(); dz.classList.add('drag-over'); });
                dz.addEventListener('dragleave', () => dz.classList.remove('drag-over'));
                dz.addEventListener('drop', (e) => {
                    e.preventDefault();
                    dz.classList.remove('drag-over');
                    if (e.dataTransfer.files?.[0]) this.handleLocalFile(e.dataTransfer.files[0]);
                });
            }

            on('rg-toggle-landmarks', 'click', () => this.toggleLandmarks());
            on('rg-reset-landmarks', 'click', () => this.estimateLandmarks(true));
            on('rg-autorig-btn', 'click', () => this.runAutoRig());
            on('rg-apply-profile-btn', 'click', () => this.runApplyProfile());
            on('rg-profile-select', 'change', () => this.renderProfileSpecs());

            // Custom Profile Modal
            on('rg-new-profile-btn', 'click', () => this.openProfileModal(true));
            on('rg-modal-close', 'click', () => this.openProfileModal(false));
            on('rg-cp-cancel', 'click', () => this.openProfileModal(false));
            on('rg-cp-save', 'click', () => this.saveCustomProfileFromModal());

            // Viewport HUD
            document.querySelectorAll('[data-rg-light]').forEach((btn) => {
                btn.addEventListener('click', () => {
                    document.querySelectorAll('[data-rg-light]').forEach((b) => b.classList.remove('active'));
                    btn.classList.add('active');
                    this.setLighting(btn.dataset.rgLight);
                });
            });

            on('rg-btn-skeleton', 'click', () => {
                this.state.showSkeleton = !this.state.showSkeleton;
                document.getElementById('rg-btn-skeleton')?.classList.toggle('active', this.state.showSkeleton);
                if (this.state.skeletonHelper) this.state.skeletonHelper.visible = this.state.showSkeleton;
            });

            on('rg-btn-pose', 'click', () => {
                this.state.poseMode = !this.state.poseMode;
                document.getElementById('rg-btn-pose')?.classList.toggle('active', this.state.poseMode);
                if (this.state.poseMode && this.state.showLandmarks) this.toggleLandmarks(false);
                if (!this.state.poseMode) {
                    if (this.state.transform && !this.state.showLandmarks) this.state.transform.detach();
                } else if (this.state.selectedBone) {
                    this.selectBone(this.state.selectedBone);
                }
            });

            on('rg-btn-wire', 'click', () => {
                this.state.wireframe = !this.state.wireframe;
                document.getElementById('rg-btn-wire')?.classList.toggle('active', this.state.wireframe);
                this.applyMaterialFlags();
            });

            on('rg-btn-floor', 'click', () => {
                const onFloor = !document.getElementById('rg-btn-floor')?.classList.contains('active');
                document.getElementById('rg-btn-floor')?.classList.toggle('active', onFloor);
                if (this.state.floorGrid) this.state.floorGrid.visible = onFloor;
            });

            on('rg-xray-slider', 'input', (e) => {
                this.state.opacity = parseFloat(e.target.value) || 1.0;
                this.applyMaterialFlags();
            });

            on('rg-btn-reset-pose', 'click', () => this.resetAllBones());
            on('rg-btn-reset-cam', 'click', () => this.fitCameraToModel());

            // Timeline controls
            on('rg-anim-select', 'change', (e) => this.playClipByIndex(parseInt(e.target.value, 10), false));
            on('rg-anim-play', 'click', () => this.togglePlay());
            on('rg-anim-stop', 'click', () => this.stopAnimation());
            on('rg-anim-loop', 'change', (e) => {
                if (this.state.activeAction) {
                    this.state.activeAction.setLoop(e.target.checked ? THREE.LoopRepeat : THREE.LoopOnce, Infinity);
                    this.state.activeAction.clampWhenFinished = !e.target.checked;
                }
            });
            on('rg-anim-speed', 'change', (e) => {
                this.state.animSpeed = parseFloat(e.target.value) || 1.0;
            });
            on('rg-anim-scrub', 'input', (e) => this.scrubToFraction(parseFloat(e.target.value) || 0));

            // Bone inspector
            on('rg-bone-search', 'input', () => this.renderBoneTree());
            on('rg-reset-selected-bone', 'click', () => {
                const bone = this.state.selectedBone;
                const rest = bone && this.state.restPose.get(bone);
                if (bone && rest) {
                    bone.position.copy(rest.pos);
                    bone.quaternion.copy(rest.quat);
                    bone.scale.copy(rest.scale);
                    this.syncBoneSliders(bone);
                }
            });

            ['x', 'y', 'z'].forEach((axis) => {
                on(`rg-rot-${axis}`, 'input', () => this.applySlidersToSelectedBone());
            });
        },

        async loadStatus() {
            try {
                const res = await fetch('/api/rigging/status');
                if (!res.ok) return;
                const data = await res.json();
                this.state.statusInfo = data;

                const pill = document.getElementById('rg-cap-status');
                if (pill) {
                    const parts = ['Humanoid Fast'];
                    if (data.blender_available) parts.push('Blender');
                    if (data.unirig_installed) parts.push('UniRig AI');
                    pill.textContent = parts.join(' · ');
                }
                const sel = document.getElementById('rg-rig-engine');
                if (sel) {
                    const blOpt = sel.querySelector('option[value="blender_heat"]');
                    if (blOpt) blOpt.textContent = data.blender_available ? 'Blender Automatic Weights (Ready)' : 'Blender Automatic Weights (Blender not found)';
                    const urOpt = sel.querySelector('option[value="unirig"]');
                    if (urOpt) urOpt.textContent = data.unirig_installed ? 'UniRig AI (Installed)' : 'UniRig AI (Install in 3D Models tab)';
                }
            } catch (e) {
                console.warn('[ModeRigging] Status check failed:', e);
            }
        },

        async loadProfiles() {
            try {
                const res = await fetch('/api/rigging/profiles');
                if (!res.ok) return;
                const data = await res.json();
                this.state.profiles = data.profiles || [];
                const sel = document.getElementById('rg-profile-select');
                if (sel) {
                    const cur = sel.value;
                    sel.innerHTML = '';
                    this.state.profiles.forEach((p) => {
                        const opt = document.createElement('option');
                        opt.value = p.id;
                        opt.textContent = p.builtin === false ? `★ ${p.name}` : p.name;
                        sel.appendChild(opt);
                    });
                    if (cur && this.state.profiles.some((p) => p.id === cur)) {
                        sel.value = cur;
                    }
                }
                this.renderProfileSpecs();
            } catch (e) {
                console.warn('[ModeRigging] Failed to load profiles:', e);
            }
        },

        renderProfileSpecs() {
            const box = document.getElementById('rg-profile-specs');
            const selId = document.getElementById('rg-profile-select')?.value;
            const prof = this.state.profiles.find((p) => p.id === selId);
            if (!box || !prof) return;

            const stats = this.state.currentStats;
            const tris = stats?.triangles ?? null;
            const triOk = tris === null ? '' : (tris <= prof.max_triangles ? 'ok' : 'warn');
            const fbxCheck = document.getElementById('rg-opt-fbx');
            if (fbxCheck && Array.isArray(prof.export_formats)) {
                fbxCheck.checked = prof.export_formats.includes('fbx') && Boolean(this.state.statusInfo?.blender_available);
            }
            const boneSel = document.getElementById('rg-bone-naming');
            if (boneSel && prof.bone_naming) {
                boneSel.value = prof.bone_naming;
            }

            box.innerHTML = `
                <span class="rg-spec-chip ${triOk}">≤ ${Number(prof.max_triangles).toLocaleString()} tris</span>
                <span class="rg-spec-chip">${prof.texture_size}px Tex</span>
                <span class="rg-spec-chip">${prof.target_height_m}m · ${prof.pivot}</span>
                <span class="rg-spec-chip">${String(prof.normal_format || 'opengl').toUpperCase()} Normal</span>
                <span class="rg-spec-chip">${prof.pbr_packing}</span>
            `;
        },

        async loadAssetList() {
            const sel = document.getElementById('rg-asset-select');
            if (!sel) return;
            try {
                const res = await fetch('/api/assets?kind=mesh&limit=80');
                if (!res.ok) return;
                const data = await res.json();
                const assets = data.assets || [];
                const cur = sel.value;
                sel.innerHTML = '<option value="">Select a 3D mesh from Assets...</option>';
                assets.forEach((a) => {
                    const opt = document.createElement('option');
                    opt.value = a.id;
                    const ext = a.ext ? `.${a.ext}` : '';
                    opt.textContent = `${a.name || a.id}${ext}`;
                    sel.appendChild(opt);
                });
                if (cur) sel.value = cur;
            } catch (e) {
                console.warn('[ModeRigging] Asset list failed:', e);
            }
        },

        handleLocalFile(file) {
            const label = document.getElementById('rg-drop-label');
            if (label) label.textContent = file.name;
            const reader = new FileReader();
            reader.onload = (e) => {
                const b64 = e.target.result;
                this.loadMeshFromDescriptor({
                    meshBase64: b64,
                    name: file.name.replace(/\.(glb|gltf)$/i, ''),
                });
            };
            reader.readAsDataURL(file);
        },

        async loadMeshFromDescriptor(desc) {
            if (!desc) return;
            if (!this.state.initialized) {
                window._pendingRiggingMesh = desc;
                return;
            }
            this.setLoading(true, 'Loading mesh & analyzing skeleton...');
            try {
                let assetId = desc.assetId || null;
                let meshBase64 = desc.meshBase64 || null;
                let url = desc.url || null;
                const name = desc.name || 'character';

                if (assetId && !url) {
                    url = `/api/assets/${encodeURIComponent(assetId)}/file`;
                }
                if (!assetId && !meshBase64 && url) {
                    const resp = await fetch(url);
                    if (!resp.ok) throw new Error(`Could not fetch mesh (${resp.status})`);
                    const blob = await resp.blob();
                    meshBase64 = await new Promise((resolve) => {
                        const fr = new FileReader();
                        fr.onload = () => resolve(fr.result);
                        fr.readAsDataURL(blob);
                    });
                }

                this.state.currentAssetId = assetId;
                this.state.currentMeshBase64 = meshBase64;
                this.state.currentUrl = url;
                this.state.currentName = name;

                if (assetId) {
                    const sel = document.getElementById('rg-asset-select');
                    if (sel) sel.value = assetId;
                }

                // Inspect skeleton, animations & landmarks on backend
                const inspectRes = await fetch('/api/rigging/inspect', {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify({
                        asset_id: assetId,
                        mesh_base64: assetId ? null : meshBase64,
                        name,
                    }),
                });
                const inspectData = await inspectRes.json();
                if (!inspectRes.ok) throw new Error(inspectData.detail || 'Inspect failed');

                this.state.currentStats = inspectData.stats;
                this.state.landmarks = inspectData.landmarks;

                const gltfSource = url || meshBase64;
                await this.loadIntoViewport(gltfSource, inspectData);

                document.getElementById('rg-autorig-btn').disabled = false;
                document.getElementById('rg-apply-profile-btn').disabled = false;
                this.renderProfileSpecs();
            } catch (err) {
                console.error('[ModeRigging] Load failed:', err);
                window.showToast?.(`Could not load mesh: ${err.message}`, 'error');
            } finally {
                this.setLoading(false);
            }
        },

        loadIntoViewport(sourceUrl, inspectData) {
            return new Promise((resolve, reject) => {
                this.clearModel();
                this.state.loader.load(
                    sourceUrl,
                    (gltf) => {
                        const root = gltf.scene;
                        this.state.scene.add(root);
                        this.state.modelRoot = root;

                        document.getElementById('rg-empty').style.display = 'none';

                        // Collect unique bones cleanly from skeleton/scene
                        const bones = [];
                        const seen = new Set();
                        root.traverse((obj) => {
                            if (obj.isSkinnedMesh && obj.skeleton) {
                                obj.skeleton.bones.forEach((b) => {
                                    if (!seen.has(b)) {
                                        seen.add(b);
                                        bones.push(b);
                                    }
                                });
                            }
                        });
                        if (bones.length === 0) {
                            root.traverse((obj) => {
                                if (obj.isBone && !seen.has(obj)) {
                                    seen.add(obj);
                                    bones.push(obj);
                                }
                            });
                        }

                        this.state.bones = bones;
                        this.state.boneMap = {};
                        this.state.restPose.clear();
                        bones.forEach((b) => {
                            this.state.boneMap[b.name] = b;
                            this.state.restPose.set(b, {
                                pos: b.position.clone(),
                                quat: b.quaternion.clone(),
                                scale: b.scale.clone(),
                            });
                        });

                        if (bones.length > 0) {
                            const helper = new THREE.SkeletonHelper(root);
                            helper.visible = this.state.showSkeleton;
                            this.state.scene.add(helper);
                            this.state.skeletonHelper = helper;
                        }

                        // Animations
                        this.state.animations = gltf.animations || [];
                        this.state.mixer = this.state.animations.length ? new THREE.AnimationMixer(root) : null;
                        this.populateAnimationUI();

                        // UI Badges & Tree
                        const rigBadge = document.getElementById('rg-rig-badge');
                        if (rigBadge) {
                            rigBadge.textContent = bones.length ? `Rigged (${bones.length} bones)` : 'Unrigged';
                            rigBadge.className = bones.length ? 'rg-badge' : 'rg-badge muted';
                        }
                        const boneCount = document.getElementById('rg-bone-count');
                        if (boneCount) boneCount.textContent = `${bones.length} bones`;

                        this.renderBoneTree();
                        this.updateTelemetry(inspectData);
                        this.applyMaterialFlags();
                        this.rebuildLandmarkMarkers();
                        this.fitCameraToModel();

                        if (this.state.animations.length > 0) {
                            this.playClipByIndex(0, true);
                        }
                        resolve();
                    },
                    undefined,
                    (err) => reject(err)
                );
            });
        },

        clearModel() {
            const s = this.state;
            this.stopAnimation();
            if (s.transform) s.transform.detach();
            if (s.skeletonHelper) {
                s.scene.remove(s.skeletonHelper);
                s.skeletonHelper.dispose?.();
                s.skeletonHelper = null;
            }
            if (s.modelRoot) {
                s.scene.remove(s.modelRoot);
                s.modelRoot = null;
            }
            if (s.landmarkGroup) {
                s.scene.remove(s.landmarkGroup);
                s.landmarkGroup = null;
            }
            s.landmarkHandles = {};
            s.selectedLandmark = null;
            s.bones = [];
            s.boneMap = {};
            s.restPose.clear();
            s.selectedBone = null;
            s.animations = [];
            s.mixer = null;
            document.getElementById('rg-bone-pose').style.display = 'none';
        },

        fitCameraToModel() {
            if (!this.state.modelRoot || !this.state.camera || !this.state.controls) return;
            const box = new THREE.Box3().setFromObject(this.state.modelRoot);
            if (box.isEmpty()) return;
            const size = box.getSize(new THREE.Vector3());
            const center = box.getCenter(new THREE.Vector3());
            const maxDim = Math.max(size.x, size.y, size.z, 0.25);
            const dist = maxDim * 1.9;
            this.state.controls.target.copy(center);
            this.state.camera.position.set(center.x + dist * 0.45, center.y + maxDim * 0.25, center.z + dist * 0.95);
            this.state.controls.update();
        },

        applyMaterialFlags() {
            if (!this.state.modelRoot) return;
            this.state.modelRoot.traverse((obj) => {
                if (!obj.isMesh || !obj.material) return;
                const mats = Array.isArray(obj.material) ? obj.material : [obj.material];
                mats.forEach((m) => {
                    m.wireframe = this.state.wireframe;
                    m.transparent = this.state.opacity < 0.99;
                    m.opacity = this.state.opacity;
                    m.depthWrite = this.state.opacity >= 0.99;
                    m.needsUpdate = true;
                });
            });
        },

        // ── Joint Landmarks ──────────────────────────────────────────────────

        toggleLandmarks(forceVal) {
            this.state.showLandmarks = forceVal !== undefined ? Boolean(forceVal) : !this.state.showLandmarks;
            const btn = document.getElementById('rg-toggle-landmarks');
            const mRow = document.getElementById('rg-mirror-row');
            if (btn) btn.classList.toggle('active', this.state.showLandmarks);
            if (mRow) mRow.style.display = this.state.showLandmarks ? 'flex' : 'none';
            if (!this.state.showLandmarks) {
                this.state.selectedLandmark = null;
                if (this.state.transform && !this.state.poseMode) this.state.transform.detach();
            } else if (this.state.poseMode) {
                this.state.poseMode = false;
                document.getElementById('rg-btn-pose')?.classList.remove('active');
            }
            this.rebuildLandmarkMarkers();
        },

        async estimateLandmarks(forceToast = false) {
            if (!this.state.currentAssetId && !this.state.currentMeshBase64) return;
            try {
                const res = await fetch('/api/rigging/landmarks', {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify({
                        asset_id: this.state.currentAssetId,
                        mesh_base64: this.state.currentAssetId ? null : this.state.currentMeshBase64,
                    }),
                });
                const data = await res.json();
                if (!res.ok) throw new Error(data.detail || 'Estimate failed');
                this.state.landmarks = data.landmarks;
                this.rebuildLandmarkMarkers();
                if (forceToast) window.showToast?.('Joint markers reset from silhouette.', 'info');
            } catch (e) {
                window.showToast?.(`Could not reset markers: ${e.message}`, 'error');
            }
        },

        rebuildLandmarkMarkers() {
            const s = this.state;
            if (s.landmarkGroup) {
                s.scene.remove(s.landmarkGroup);
                s.landmarkGroup = null;
            }
            s.landmarkHandles = {};
            if (!s.showLandmarks || !s.landmarks) return;

            const grp = new THREE.Group();
            const box = s.modelRoot ? new THREE.Box3().setFromObject(s.modelRoot) : null;
            const h = box ? Math.max(0.2, box.getSize(new THREE.Vector3()).y) : 1.75;
            const radius = Math.max(0.012, h * 0.015);
            const geo = new THREE.SphereGeometry(radius, 16, 12);

            Object.entries(s.landmarks).forEach(([key, pt]) => {
                const isLeft = key.startsWith('left_');
                const isRight = key.startsWith('right_');
                const color = isLeft ? 0x38bdf8 : isRight ? 0xf472b6 : 0x34d399;
                const mat = new THREE.MeshBasicMaterial({ color, depthTest: false, transparent: true, opacity: 0.92 });
                const mesh = new THREE.Mesh(geo, mat);
                mesh.position.set(pt[0], pt[1], pt[2]);
                mesh.renderOrder = 999;
                mesh.userData = { landmarkKey: key };
                grp.add(mesh);
                s.landmarkHandles[key] = mesh;
            });

            // Skeleton guide lines between landmarks
            const linePos = [];
            LANDMARK_LINKS.forEach(([a, b]) => {
                const pa = s.landmarks[a];
                const pb = s.landmarks[b];
                if (pa && pb) linePos.push(pa[0], pa[1], pa[2], pb[0], pb[1], pb[2]);
            });
            if (linePos.length) {
                const lGeo = new THREE.BufferGeometry();
                lGeo.setAttribute('position', new THREE.Float32BufferAttribute(linePos, 3));
                const lines = new THREE.LineSegments(
                    lGeo,
                    new THREE.LineBasicMaterial({ color: 0xfacc15, depthTest: false, transparent: true, opacity: 0.75 })
                );
                lines.renderOrder = 998;
                s.landmarkGuideLines = lines;
                grp.add(lines);
            }

            s.scene.add(grp);
            s.landmarkGroup = grp;
        },

        onViewportPointerDown(ev) {
            const s = this.state;
            if (!s.renderer || !s.camera) return;
            const rect = s.renderer.domElement.getBoundingClientRect();
            const ndc = new THREE.Vector2(
                ((ev.clientX - rect.left) / rect.width) * 2 - 1,
                -((ev.clientY - rect.top) / rect.height) * 2 + 1
            );
            const ray = new THREE.Raycaster();
            ray.setFromCamera(ndc, s.camera);

            if (s.showLandmarks && s.landmarkGroup) {
                const handles = Object.values(s.landmarkHandles);
                const hits = ray.intersectObjects(handles, false);
                if (hits.length) {
                    const hitObj = hits[0].object;
                    s.selectedLandmark = hitObj.userData.landmarkKey;
                    s.transform.setMode('translate');
                    s.transform.attach(hitObj);
                }
                return;
            }

            if (s.poseMode && s.bones.length) {
                // Pick nearest bone joint in screen/world distance
                let bestBone = null;
                let bestDist = Infinity;
                const worldPos = new THREE.Vector3();
                s.bones.forEach((b) => {
                    b.getWorldPosition(worldPos);
                    const d = ray.ray.distanceSqToPoint(worldPos);
                    if (d < bestDist) {
                        bestDist = d;
                        bestBone = b;
                    }
                });
                if (bestBone && bestDist < 0.04) {
                    this.selectBone(bestBone);
                }
            }
        },

        onGizmoChanged() {
            const s = this.state;
            if (s.showLandmarks && s.selectedLandmark && s.landmarkHandles[s.selectedLandmark]) {
                const key = s.selectedLandmark;
                const pos = s.landmarkHandles[key].position;
                s.landmarks[key] = [pos.x, pos.y, pos.z];

                const mirror = Boolean(document.getElementById('rg-mirror-x')?.checked);
                if (mirror && (key.startsWith('left_') || key.startsWith('right_'))) {
                    const opp = key.startsWith('left_') ? key.replace('left_', 'right_') : key.replace('right_', 'left_');
                    const cx = s.landmarks.hips ? s.landmarks.hips[0] : 0;
                    const mx = 2 * cx - pos.x;
                    s.landmarks[opp] = [mx, pos.y, pos.z];
                    if (s.landmarkHandles[opp]) s.landmarkHandles[opp].position.set(mx, pos.y, pos.z);
                }

                if (s.landmarkGuideLines) {
                    const linePos = [];
                    LANDMARK_LINKS.forEach(([a, b]) => {
                        const pa = s.landmarks[a];
                        const pb = s.landmarks[b];
                        if (pa && pb) linePos.push(pa[0], pa[1], pa[2], pb[0], pb[1], pb[2]);
                    });
                    s.landmarkGuideLines.geometry.setAttribute('position', new THREE.Float32BufferAttribute(linePos, 3));
                    s.landmarkGuideLines.geometry.attributes.position.needsUpdate = true;
                }
            } else if (s.poseMode && s.selectedBone) {
                this.syncBoneSliders(s.selectedBone);
            }
        },

        // ── Bone Hierarchy & Pose ────────────────────────────────────────────

        renderBoneTree() {
            const tree = document.getElementById('rg-bone-tree');
            if (!tree) return;
            const q = (document.getElementById('rg-bone-search')?.value || '').trim().toLowerCase();
            if (!this.state.bones.length) {
                tree.innerHTML = '<div class="rg-tree-empty">No skeleton bones detected on this mesh.</div>';
                return;
            }

            const boneSet = new Set(this.state.bones);
            const depthOf = (b) => {
                let d = 0;
                let p = b.parent;
                while (p && boneSet.has(p) && d < 12) { d++; p = p.parent; }
                return d;
            };

            tree.innerHTML = '';
            this.state.bones.forEach((bone) => {
                if (q && !bone.name.toLowerCase().includes(q)) return;
                const row = document.createElement('button');
                row.type = 'button';
                row.className = `rg-bone-row${this.state.selectedBone === bone ? ' selected' : ''}`;
                row.style.paddingLeft = `${8 + depthOf(bone) * 12}px`;
                const icon = document.createElement('i');
                icon.className = 'fas fa-bone';
                const label = document.createElement('span');
                label.textContent = bone.name;
                row.append(icon, label);
                row.addEventListener('click', () => this.selectBone(bone));
                tree.appendChild(row);
            });
        },

        selectBone(bone) {
            this.state.selectedBone = bone;
            this.renderBoneTree();
            document.getElementById('rg-bone-pose').style.display = bone ? 'flex' : 'none';
            const title = document.getElementById('rg-selected-bone-name');
            if (title) title.textContent = bone ? bone.name : 'Bone Pose';
            if (bone) {
                this.syncBoneSliders(bone);
                if (this.state.poseMode && this.state.transform) {
                    this.state.transform.setMode('rotate');
                    this.state.transform.attach(bone);
                }
            }
        },

        syncBoneSliders(bone) {
            if (!bone) return;
            const euler = new THREE.Euler().setFromQuaternion(bone.quaternion, 'XYZ');
            const toDeg = (r) => Math.round((r * 180) / Math.PI);
            const vals = { x: toDeg(euler.x), y: toDeg(euler.y), z: toDeg(euler.z) };
            ['x', 'y', 'z'].forEach((axis) => {
                const sl = document.getElementById(`rg-rot-${axis}`);
                const lbl = document.getElementById(`rg-rot-${axis}-val`);
                if (sl) sl.value = vals[axis];
                if (lbl) lbl.textContent = `${vals[axis]}°`;
            });
        },

        applySlidersToSelectedBone() {
            const bone = this.state.selectedBone;
            if (!bone) return;
            if (this.state.playing) this.pauseAnimation();
            const rad = (id) => (parseFloat(document.getElementById(id)?.value || '0') * Math.PI) / 180;
            const x = rad('rg-rot-x');
            const y = rad('rg-rot-y');
            const z = rad('rg-rot-z');
            ['x', 'y', 'z'].forEach((axis) => {
                const lbl = document.getElementById(`rg-rot-${axis}-val`);
                const val = document.getElementById(`rg-rot-${axis}`)?.value || '0';
                if (lbl) lbl.textContent = `${val}°`;
            });
            bone.quaternion.setFromEuler(new THREE.Euler(x, y, z, 'XYZ'));
        },

        resetAllBones() {
            this.stopAnimation();
            this.state.restPose.forEach((rest, bone) => {
                bone.position.copy(rest.pos);
                bone.quaternion.copy(rest.quat);
                bone.scale.copy(rest.scale);
            });
            if (this.state.selectedBone) this.syncBoneSliders(this.state.selectedBone);
        },

        // ── Animation Playback & Timeline ────────────────────────────────────

        populateAnimationUI() {
            const sel = document.getElementById('rg-anim-select');
            const play = document.getElementById('rg-anim-play');
            const stop = document.getElementById('rg-anim-stop');
            const scrub = document.getElementById('rg-anim-scrub');
            const anims = this.state.animations || [];

            if (!sel) return;
            sel.innerHTML = '';
            if (!anims.length) {
                sel.innerHTML = '<option value="">No Embedded Animations</option>';
                sel.disabled = true;
                if (play) play.disabled = true;
                if (stop) stop.disabled = true;
                if (scrub) scrub.disabled = true;
                document.getElementById('rg-anim-time').textContent = '0.00s / 0.00s';
                return;
            }

            anims.forEach((clip, idx) => {
                const opt = document.createElement('option');
                opt.value = String(idx);
                opt.textContent = `${clip.name || `Clip ${idx + 1}`} (${clip.duration.toFixed(2)}s)`;
                sel.appendChild(opt);
            });
            sel.disabled = false;
            if (play) play.disabled = false;
            if (stop) stop.disabled = false;
            if (scrub) scrub.disabled = false;
        },

        playClipByIndex(idx, autoPlay = true) {
            const clip = this.state.animations?.[idx];
            if (!clip || !this.state.mixer) return;
            this.state.mixer.stopAllAction();
            const action = this.state.mixer.clipAction(clip);
            const loop = Boolean(document.getElementById('rg-anim-loop')?.checked ?? true);
            action.setLoop(loop ? THREE.LoopRepeat : THREE.LoopOnce, Infinity);
            action.clampWhenFinished = !loop;
            action.reset().play();
            this.state.activeAction = action;
            this.state.playing = autoPlay;
            if (!autoPlay) {
                this.state.mixer.update(0);
            }
            this.syncPlayIcon();
            this.syncScrubberFromAction();
        },

        togglePlay() {
            if (!this.state.animations.length) return;
            if (!this.state.activeAction) {
                const idx = parseInt(document.getElementById('rg-anim-select')?.value || '0', 10) || 0;
                this.playClipByIndex(idx, true);
                return;
            }
            this.state.playing = !this.state.playing;
            this.syncPlayIcon();
        },

        pauseAnimation() {
            this.state.playing = false;
            this.syncPlayIcon();
        },

        stopAnimation() {
            this.state.playing = false;
            if (this.state.activeAction) {
                this.state.activeAction.time = 0;
                this.state.mixer?.update(0);
            }
            this.syncPlayIcon();
            this.syncScrubberFromAction();
        },

        scrubToFraction(frac) {
            if (!this.state.activeAction || !this.state.mixer) return;
            this.pauseAnimation();
            const dur = this.state.activeAction.getClip().duration || 1;
            const targetT = Math.max(0, Math.min(dur, frac * dur));
            this.state.activeAction.time = targetT;
            this.state.mixer.update(0);
            this.syncScrubberFromAction();
        },

        syncPlayIcon() {
            const btn = document.getElementById('rg-anim-play');
            if (!btn) return;
            btn.innerHTML = this.state.playing ? '<i class="fas fa-pause"></i>' : '<i class="fas fa-play"></i>';
        },

        syncScrubberFromAction() {
            const scrub = document.getElementById('rg-anim-scrub');
            const lbl = document.getElementById('rg-anim-time');
            const action = this.state.activeAction;
            if (!action) return;
            const dur = Math.max(0.001, action.getClip().duration || 0.001);
            const cur = ((action.time % dur) + dur) % dur;
            if (scrub) scrub.value = String(cur / dur);
            if (lbl) lbl.textContent = `${cur.toFixed(2)}s / ${dur.toFixed(2)}s`;
        },

        // ── Backend Actions: Auto-Rig & Game Profile Export ──────────────────

        async runAutoRig() {
            if (!this.state.currentAssetId && !this.state.currentMeshBase64) return;
            const engine = document.getElementById('rg-rig-engine')?.value || 'humanoid_fast';
            const boneNaming = document.getElementById('rg-bone-naming')?.value || 'unity_humanoid';
            const bakeClips = Boolean(document.getElementById('rg-bake-clips')?.checked ?? true);

            this.setLoading(true, `Auto-rigging (${engine})...`);
            try {
                const res = await fetch('/api/rigging/autorig', {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify({
                        asset_id: this.state.currentAssetId,
                        mesh_base64: this.state.currentAssetId ? null : this.state.currentMeshBase64,
                        name: this.state.currentName,
                        engine,
                        bone_naming: boneNaming,
                        landmarks: this.state.landmarks,
                        bake_test_clips: bakeClips,
                    }),
                });
                const data = await res.json();
                if (!res.ok) throw new Error(data.detail || 'Auto-rigging failed');

                window.showToast?.(`Rigged with ${data.bone_count} bones!`, 'success');
                this.state.showLandmarks = false;
                document.getElementById('rg-toggle-landmarks')?.classList.remove('active');
                document.getElementById('rg-mirror-row').style.display = 'none';

                await this.loadAssetList();
                await this.loadMeshFromDescriptor({
                    assetId: data.asset.id,
                    url: data.asset.url,
                    name: data.asset.name,
                });
            } catch (err) {
                window.showToast?.(`Auto-rig failed: ${err.message}`, 'error');
            } finally {
                this.setLoading(false);
            }
        },

        async runApplyProfile() {
            if (!this.state.currentAssetId && !this.state.currentMeshBase64) return;
            const profileId = document.getElementById('rg-profile-select')?.value || 'unity_urp_character';
            const genLods = Boolean(document.getElementById('rg-opt-lods')?.checked);
            const expFbx = Boolean(document.getElementById('rg-opt-fbx')?.checked);
            const packTex = Boolean(document.getElementById('rg-opt-pack')?.checked ?? true);

            this.setLoading(true, `Applying profile '${profileId}'...`);
            try {
                const res = await fetch('/api/rigging/apply-profile', {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify({
                        asset_id: this.state.currentAssetId,
                        mesh_base64: this.state.currentAssetId ? null : this.state.currentMeshBase64,
                        name: this.state.currentName,
                        profile_id: profileId,
                        generate_lods: genLods,
                        export_fbx: expFbx,
                        pack_textures: packTex,
                    }),
                });
                const data = await res.json();
                if (!res.ok) throw new Error(data.detail || 'Profile export failed');

                const rep = data.report || {};
                window.showToast?.(
                    rep.passed ? `Game-ready export passed (${rep.triangles?.toLocaleString()} tris)!` : `Exported with warnings — see report.`,
                    rep.passed ? 'success' : 'warn'
                );

                this.renderExportResults(data);
                await this.loadAssetList();
                if (data.asset) {
                    await this.loadMeshFromDescriptor({
                        assetId: data.asset.id,
                        url: data.asset.url,
                        name: data.asset.name,
                    });
                }
            } catch (err) {
                window.showToast?.(`Profile export failed: ${err.message}`, 'error');
            } finally {
                this.setLoading(false);
            }
        },

        renderExportResults(data) {
            const box = document.getElementById('rg-export-results');
            if (!box) return;
            const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({
                '&': '&amp;',
                '<': '&lt;',
                '>': '&gt;',
                '"': '&quot;',
                "'": '&#39;',
            }[c]));
            const rep = data.report || {};
            const links = [];
            (data.lods || []).forEach((l) => {
                links.push(`<a class="rg-export-link" href="${esc(l.url)}" download="${esc(l.name)}.glb"><i class="fas fa-cube"></i> ${esc(l.lod || 'GLB')}</a>`);
            });
            if (data.fbx_asset) {
                links.push(`<a class="rg-export-link" href="${esc(data.fbx_asset.url)}" download="${esc(data.fbx_asset.name)}.fbx"><i class="fas fa-file-export"></i> FBX</a>`);
            }
            (data.textures || []).forEach((t) => {
                links.push(`<a class="rg-export-link" href="${esc(t.url)}" download="${esc(t.filename)}"><i class="fas fa-image"></i> ${esc(t.filename)}</a>`);
            });
            const warns = (rep.warnings || []).map((w) => `<div style="color:#fcd34d;font-size:0.68rem;">• ${esc(w)}</div>`).join('');
            box.innerHTML = `
                <div style="font-weight:700; color:${rep.passed ? '#6ee7b7' : '#fcd34d'};">
                    ${esc(rep.profile_name)} — ${rep.passed ? 'Budget Passed' : 'Check Warnings'}
                </div>
                <div class="rg-export-links">${links.join('')}</div>
                ${warns}
            `;
            box.style.display = 'flex';
        },

        updateTelemetry(inspectData) {
            const grid = document.getElementById('rg-tel-grid');
            const dl = document.getElementById('rg-download-current');
            const st = inspectData?.stats || {};
            const sz = Array.isArray(st.size) ? st.size.map((n) => Number(n).toFixed(2)).join('×') : '—';
            if (grid) {
                grid.innerHTML = `
                    <div><span>Triangles</span><strong>${(st.triangles || 0).toLocaleString()}</strong></div>
                    <div><span>Vertices</span><strong>${(st.vertices || 0).toLocaleString()}</strong></div>
                    <div><span>UVs / Tex</span><strong>${st.has_uvs ? 'UVs' : 'No UV'} · ${st.textures || 0} tex</strong></div>
                    <div><span>Size (m)</span><strong>${sz}</strong></div>
                `;
            }
            if (dl && this.state.currentUrl) {
                dl.href = this.state.currentUrl;
                dl.download = `${this.state.currentName || 'character'}.glb`;
                dl.style.display = 'inline-flex';
            }
        },

        openProfileModal(show) {
            const m = document.getElementById('rg-profile-modal');
            if (m) m.style.display = show ? 'flex' : 'none';
        },

        async saveCustomProfileFromModal() {
            const name = document.getElementById('rg-cp-name')?.value.trim();
            if (!name) {
                window.showToast?.('Enter a profile name.', 'warn');
                return;
            }
            const payload = {
                name,
                engine: document.getElementById('rg-cp-engine')?.value || 'unity_urp',
                max_triangles: parseInt(document.getElementById('rg-cp-tris')?.value || '35000', 10),
                target_height_m: parseFloat(document.getElementById('rg-cp-height')?.value || '1.75'),
                texture_size: parseInt(document.getElementById('rg-cp-tex')?.value || '2048', 10),
                normal_format: document.getElementById('rg-cp-normal')?.value || 'opengl',
                pbr_packing: document.getElementById('rg-cp-engine')?.value === 'unity_urp'
                    ? 'unity_urp_metallic_smoothness'
                    : (document.getElementById('rg-cp-engine')?.value === 'unreal5' ? 'unreal_orm' : 'gltf_orm'),
                export_formats: ['glb', 'fbx'],
            };
            try {
                const res = await fetch('/api/rigging/profiles', {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify(payload),
                });
                const data = await res.json();
                if (!res.ok) throw new Error(data.detail || 'Save failed');
                this.openProfileModal(false);
                await this.loadProfiles();
                const sel = document.getElementById('rg-profile-select');
                if (sel && data.profile?.id) {
                    sel.value = data.profile.id;
                    this.renderProfileSpecs();
                }
                window.showToast?.(`Saved custom profile '${name}'.`, 'success');
            } catch (err) {
                window.showToast?.(`Could not save profile: ${err.message}`, 'error');
            }
        },

        setLoading(show, msg = 'Working...') {
            const el = document.getElementById('rg-loading');
            const txt = document.getElementById('rg-loading-text');
            if (el) el.style.display = show ? 'flex' : 'none';
            if (txt) txt.textContent = msg;
        },
    };

    if (typeof registerTabInit === 'function') {
        registerTabInit('rigging', () => ModeRigging.init());
    }
    document.addEventListener('panelLoaded', (e) => {
        if (e.detail?.tabName === 'rigging') {
            ModeRigging.init();
        }
    });

    window.ModeRigging = ModeRigging;
})();
