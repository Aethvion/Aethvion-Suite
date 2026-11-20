/**
 * Aethvion Suite — Rigging & Animation Studio
 * Interactive skeleton viewer, manual bone hierarchy editor, 3D vertex weight painting,
 * built-in/Blender/UniRig auto-rigging, MMD Stress Test & .vmd loader, and Game-Ready export.
 */

import * as THREE from 'three';
import { OrbitControls } from 'three/addons/controls/OrbitControls.js';
import { TransformControls } from 'three/addons/controls/TransformControls.js';
import { GLTFLoader } from 'three/addons/loaders/GLTFLoader.js';
import { RoomEnvironment } from 'three/addons/environments/RoomEnvironment.js';
import {
    getMeshInfo,
    renderMeshBadgesHtml,
    matchesMeshFilter,
    getThumbUrl,
    captureRendererThumbnail,
    uploadAssetThumbnail,
} from './threed-asset-utils.js';

(function () {
    'use strict';

    const HUMANOID_TREE = [
        ['hips', null, 'hips', 'spine'],
        ['spine', 'hips', 'spine', 'chest'],
        ['chest', 'spine', 'chest', 'neck'],
        ['upper_chest', 'chest', 'chest', 'neck'],
        ['neck', 'upper_chest', 'neck', 'head'],
        ['head', 'neck', 'head', 'head_top'],
        ['left_shoulder', 'upper_chest', 'chest', 'left_shoulder'],
        ['left_upper_arm', 'left_shoulder', 'left_shoulder', 'left_elbow'],
        ['left_lower_arm', 'left_upper_arm', 'left_elbow', 'left_wrist'],
        ['left_hand', 'left_lower_arm', 'left_wrist', '_left_hand_tip'],
        ['right_shoulder', 'upper_chest', 'chest', 'right_shoulder'],
        ['right_upper_arm', 'right_shoulder', 'right_shoulder', 'right_elbow'],
        ['right_lower_arm', 'right_upper_arm', 'right_elbow', 'right_wrist'],
        ['right_hand', 'right_lower_arm', 'right_wrist', '_right_hand_tip'],
        ['left_upper_leg', 'hips', 'left_hip', 'left_knee'],
        ['left_lower_leg', 'left_upper_leg', 'left_knee', 'left_ankle'],
        ['left_foot', 'left_lower_leg', 'left_ankle', 'left_toe'],
        ['left_toes', 'left_foot', 'left_toe', '_left_toe_tip'],
        ['right_upper_leg', 'hips', 'right_hip', 'right_knee'],
        ['right_lower_leg', 'right_upper_leg', 'right_knee', 'right_ankle'],
        ['right_foot', 'right_lower_leg', 'right_ankle', 'right_toe'],
        ['right_toes', 'right_foot', 'right_toe', '_right_toe_tip'],
    ];

    const CONV_NAMES = {
        unity_humanoid: {
            hips: 'Hips', spine: 'Spine', chest: 'Chest', upper_chest: 'UpperChest',
            neck: 'Neck', head: 'Head',
            left_shoulder: 'LeftShoulder', left_upper_arm: 'LeftUpperArm', left_lower_arm: 'LeftLowerArm', left_hand: 'LeftHand',
            right_shoulder: 'RightShoulder', right_upper_arm: 'RightUpperArm', right_lower_arm: 'RightLowerArm', right_hand: 'RightHand',
            left_upper_leg: 'LeftUpperLeg', left_lower_leg: 'LeftLowerLeg', left_foot: 'LeftFoot', left_toes: 'LeftToes',
            right_upper_leg: 'RightUpperLeg', right_lower_leg: 'RightLowerLeg', right_foot: 'RightFoot', right_toes: 'RightToes',
        },
        mixamo: {
            hips: 'mixamorig:Hips', spine: 'mixamorig:Spine', chest: 'mixamorig:Spine1', upper_chest: 'mixamorig:Spine2',
            neck: 'mixamorig:Neck', head: 'mixamorig:Head',
            left_shoulder: 'mixamorig:LeftShoulder', left_upper_arm: 'mixamorig:LeftArm', left_lower_arm: 'mixamorig:LeftForeArm', left_hand: 'mixamorig:LeftHand',
            right_shoulder: 'mixamorig:RightShoulder', right_upper_arm: 'mixamorig:RightArm', right_lower_arm: 'mixamorig:RightForeArm', right_hand: 'mixamorig:RightHand',
            left_upper_leg: 'mixamorig:LeftUpLeg', left_lower_leg: 'mixamorig:LeftLeg', left_foot: 'mixamorig:LeftFoot', left_toes: 'mixamorig:LeftToeBase',
            right_upper_leg: 'mixamorig:RightUpLeg', right_lower_leg: 'mixamorig:RightLeg', right_foot: 'mixamorig:RightFoot', right_toes: 'mixamorig:RightToeBase',
        },
        unreal_mannequin: {
            hips: 'pelvis', spine: 'spine_01', chest: 'spine_02', upper_chest: 'spine_03',
            neck: 'neck_01', head: 'head',
            left_shoulder: 'clavicle_l', left_upper_arm: 'upperarm_l', left_lower_arm: 'lowerarm_l', left_hand: 'hand_l',
            right_shoulder: 'clavicle_r', right_upper_arm: 'upperarm_r', right_lower_arm: 'lowerarm_r', right_hand: 'hand_r',
            left_upper_leg: 'thigh_l', left_lower_leg: 'calf_l', left_foot: 'foot_l', left_toes: 'ball_l',
            right_upper_leg: 'thigh_r', right_lower_leg: 'calf_r', right_foot: 'foot_r', right_toes: 'ball_r',
        },
    };

    function escHtml(s) {
        return String(s ?? '').replace(/[&<>"']/g, (c) => ({
            '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
        }[c]));
    }

    function arrayBufferToBase64(buffer) {
        const bytes = new Uint8Array(buffer);
        const chunks = [];
        const step = 0x8000;
        for (let i = 0; i < bytes.length; i += step) {
            chunks.push(String.fromCharCode.apply(null, bytes.subarray(i, i + step)));
        }
        return btoa(chunks.join(''));
    }

    function mirrorBoneName(name) {
        if (!name) return null;
        if (name.includes('Left')) return name.replace(/Left/g, 'Right');
        if (name.includes('Right')) return name.replace(/Right/g, 'Left');
        if (name.includes('left')) return name.replace(/left/g, 'right');
        if (name.includes('right')) return name.replace(/right/g, 'left');
        if (/_l\b/i.test(name)) return name.replace(/_l\b/g, '_r').replace(/_L\b/g, '_R');
        if (/_r\b/i.test(name)) return name.replace(/_r\b/g, '_l').replace(/_R\b/g, '_L');
        if (/\.l\b/i.test(name)) return name.replace(/\.l\b/g, '.r').replace(/\.L\b/g, '.R');
        if (/\.r\b/i.test(name)) return name.replace(/\.r\b/g, '.l').replace(/\.R\b/g, '.L');
        if (name.includes('左')) return name.replace(/左/g, '右');
        if (name.includes('右')) return name.replace(/右/g, '左');
        return null;
    }

    function weightToRgb(w, out) {
        const v = Math.max(0, Math.min(1, w));
        let r, g, b;
        if (v < 0.005) {
            out[0] = 0.086; out[1] = 0.141; out[2] = 0.231; // #16243b
            return;
        }
        if (v < 0.25) {
            const t = v / 0.25;
            r = 0.086 * (1 - t) + 0.024 * t;
            g = 0.141 * (1 - t) + 0.714 * t;
            b = 0.231 * (1 - t) + 0.831 * t;
        } else if (v < 0.5) {
            const t = (v - 0.25) / 0.25;
            r = 0.024 * (1 - t) + 0.133 * t;
            g = 0.714 * (1 - t) + 0.773 * t;
            b = 0.831 * (1 - t) + 0.369 * t;
        } else if (v < 0.75) {
            const t = (v - 0.5) / 0.25;
            r = 0.133 * (1 - t) + 0.918 * t;
            g = 0.773 * (1 - t) + 0.702 * t;
            b = 0.369 * (1 - t) + 0.031 * t;
        } else {
            const t = (v - 0.75) / 0.25;
            r = 0.918 * (1 - t) + 0.937 * t;
            g = 0.702 * (1 - t) + 0.267 * t;
            b = 0.031 * (1 - t) + 0.267 * t;
        }
        out[0] = r; out[1] = g; out[2] = b;
    }

    function buildVertexAdjacency(mesh) {
        const geo = mesh.geometry;
        const pos = geo.attributes.position;
        const n = pos.count;
        const adjSets = Array.from({ length: n }, () => []);
        const addEdge = (a, b) => {
            if (a !== b && a >= 0 && b >= 0 && a < n && b < n) {
                adjSets[a].push(b);
                adjSets[b].push(a);
            }
        };
        const idx = geo.index;
        if (idx) {
            const arr = idx.array;
            for (let i = 0; i + 2 < arr.length; i += 3) {
                addEdge(arr[i], arr[i + 1]);
                addEdge(arr[i + 1], arr[i + 2]);
                addEdge(arr[i + 2], arr[i]);
            }
        } else {
            for (let i = 0; i + 2 < n; i += 3) {
                addEdge(i, i + 1);
                addEdge(i + 1, i + 2);
                addEdge(i + 2, i);
            }
        }
        const uniqueLists = adjSets.map((nbrs) => Array.from(new Set(nbrs)));
        let total = 0;
        for (const l of uniqueLists) total += l.length;
        const offsets = new Int32Array(n + 1);
        const neighbors = new Int32Array(total);
        let cur = 0;
        for (let i = 0; i < n; i++) {
            offsets[i] = cur;
            const list = uniqueLists[i];
            for (let k = 0; k < list.length; k++) {
                neighbors[cur++] = list[k];
            }
        }
        offsets[n] = cur;
        return { offsets, neighbors };
    }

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
            skinnedMeshes: [],
            restPose: new Map(),
            selectedBone: null,
            mixer: null,
            animations: [],
            activeAction: null,
            playing: false,
            animSpeed: 1.0,
            showSkeleton: true,
            wireframe: false,
            opacity: 1.0,
            viewportMode: 'view', // 'view' | 'pose' | 'edit_bones' | 'weight_paint'
            assetCatalog: [],
            assetSearch: '',
            assetFilter: 'all',
            loadedAssetName: '',
            currentAssetMeta: null,
            thumbCaptureTimer: null,
            currentAssetId: null,
            currentMeshBase64: null,
            currentUrl: null,
            currentName: 'character',
            currentStats: null,
            currentInspect: null,
            profiles: [],
            landmarks: null,
            editableBones: [],
            selectedEditableId: null,
            boneEditGroup: null,
            boneHandles: {},
            boneGuideLines: null,
            // Weight Paint state
            origMaterials: new Map(),
            origColors: new Map(),
            meshCache: new Map(),
            brushCursor: null,
            wpMode: 'add',
            wpRadius: 0.12,
            wpStrength: 0.45,
            wpTarget: 1.0,
            isPainting: false,
            currentStrokeUndo: null,
            wpUndoStack: [],
            wpRedoStack: [],
            // VMD state
            lastVmdBase64: null,
            lastVmdName: null,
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
            const camera = new THREE.PerspectiveCamera(45, w / h, 0.03, 500);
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

            // 3D brush cursor ring for weight painting
            const cursorGeo = new THREE.RingGeometry(0.88, 1.0, 36);
            const cursorMat = new THREE.MeshBasicMaterial({
                color: 0x38bdf8, side: THREE.DoubleSide, depthTest: false, transparent: true, opacity: 0.9,
            });
            const cursor = new THREE.Mesh(cursorGeo, cursorMat);
            cursor.visible = false;
            cursor.renderOrder = 1005;
            scene.add(cursor);

            this.state.scene = scene;
            this.state.camera = camera;
            this.state.renderer = renderer;
            this.state.controls = controls;
            this.state.transform = transform;
            this.state.floorGrid = grid;
            this.state.brushCursor = cursor;
            this.state.loader = new GLTFLoader();

            this.setLighting('studio');
            this.resizeObserver = new ResizeObserver(() => this.onResize());
            this.resizeObserver.observe(container);

            const dom = renderer.domElement;
            dom.addEventListener('pointerdown', (ev) => this.onViewportPointerDown(ev));
            window.addEventListener('pointermove', (ev) => this.onViewportPointerMove(ev));
            window.addEventListener('pointerup', (ev) => this.onViewportPointerUp(ev));
            window.addEventListener('keydown', (ev) => this.onKeyDown(ev));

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
            on('rg-asset-search', 'input', (e) => {
                this.state.assetSearch = e.target.value || '';
                this.renderAssetList();
            });
            const filtersEl = document.getElementById('rg-asset-filters');
            if (filtersEl) {
                filtersEl.addEventListener('click', (e) => {
                    const btn = e.target.closest('.rg-fchip');
                    if (!btn) return;
                    this.state.assetFilter = btn.dataset.filter || 'all';
                    filtersEl.querySelectorAll('.rg-fchip').forEach((b) => {
                        b.classList.toggle('active', b === btn);
                    });
                    this.renderAssetList();
                });
            }
            on('rg-rename-asset', 'click', () => this.renameCurrentAsset());
            on('rg-output-name', 'keydown', (e) => {
                if (e.key === 'Enter' && this.state.currentAssetId) {
                    e.preventDefault();
                    this.renameCurrentAsset();
                }
            });

            const dz = document.getElementById('rg-dropzone');
            const fi = document.getElementById('rg-file-input');
            if (dz && fi) {
                dz.addEventListener('click', () => fi.click());
                fi.addEventListener('change', (e) => {
                    if (e.target.files?.[0]) this.handleDroppedFile(e.target.files[0]);
                });
                dz.addEventListener('dragover', (e) => { e.preventDefault(); dz.classList.add('drag-over'); });
                dz.addEventListener('dragleave', () => dz.classList.remove('drag-over'));
                dz.addEventListener('drop', (e) => {
                    e.preventDefault();
                    dz.classList.remove('drag-over');
                    if (e.dataTransfer.files?.[0]) this.handleDroppedFile(e.dataTransfer.files[0]);
                });
            }

            on('rg-toggle-landmarks', 'click', () => {
                this.setViewportMode(this.state.viewportMode === 'edit_bones' ? 'view' : 'edit_bones');
            });
            on('rg-reset-landmarks', 'click', () => this.resetEditableBonesFromEstimate(true));
            on('rg-autorig-btn', 'click', () => this.runAutoRig(false));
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
                this.setViewportMode(this.state.viewportMode === 'pose' ? 'view' : 'pose');
            });
            on('rg-btn-edit-bones', 'click', () => {
                this.setViewportMode(this.state.viewportMode === 'edit_bones' ? 'view' : 'edit_bones');
            });
            on('rg-btn-weight-paint', 'click', () => {
                this.setViewportMode(this.state.viewportMode === 'weight_paint' ? 'view' : 'weight_paint');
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
            on('rg-btn-snap-thumb', 'click', () => this.captureAndUploadCurrentThumbnail(true));

            // Timeline & MMD controls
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

            on('rg-btn-mmd-test', 'click', () => this.playMmdStressTest());
            const vmdBtn = document.getElementById('rg-btn-load-vmd');
            const vmdIn = document.getElementById('rg-vmd-input');
            if (vmdBtn && vmdIn) {
                vmdBtn.addEventListener('click', () => vmdIn.click());
                vmdIn.addEventListener('change', (e) => {
                    if (e.target.files?.[0]) {
                        this.handleVmdFile(e.target.files[0]);
                        vmdIn.value = '';
                    }
                });
            }
            on('rg-vmd-flip', 'change', () => {
                if (this.state.lastVmdBase64) {
                    this.loadVmdFromBase64(this.state.lastVmdBase64, this.state.lastVmdName, false);
                }
            });
            on('rg-btn-bake-vmd', 'click', () => {
                if (this.state.lastVmdBase64) {
                    this.loadVmdFromBase64(this.state.lastVmdBase64, this.state.lastVmdName, true);
                }
            });

            // Bone Pose inspector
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

            // Manual Bone Editor controls
            on('rg-eb-name', 'change', (e) => this.updateSelectedEditableProp('name', e.target.value));
            on('rg-eb-parent', 'change', (e) => this.updateSelectedEditableProp('parent', e.target.value || null));
            ['x', 'y', 'z'].forEach((axis, idx) => {
                on(`rg-eb-${axis}`, 'change', (e) => this.updateSelectedEditableAxis(idx, parseFloat(e.target.value)));
            });
            on('rg-eb-add', 'click', () => this.addChildEditableBone());
            on('rg-eb-delete', 'click', () => this.deleteSelectedEditableBone());
            on('rg-eb-reset', 'click', () => this.resetEditableBonesFromEstimate(true));
            on('rg-eb-apply', 'click', () => this.runAutoRig(true));
            on('rg-mirror-x', 'change', (e) => {
                const ebM = document.getElementById('rg-eb-mirror');
                if (ebM) ebM.checked = e.target.checked;
            });
            on('rg-eb-mirror', 'change', (e) => {
                const lmM = document.getElementById('rg-mirror-x');
                if (lmM) lmM.checked = e.target.checked;
            });

            // Weight Paint controls
            document.querySelectorAll('[data-wp-mode]').forEach((btn) => {
                btn.addEventListener('click', () => {
                    document.querySelectorAll('[data-wp-mode]').forEach((b) => b.classList.remove('active'));
                    btn.classList.add('active');
                    this.state.wpMode = btn.dataset.wpMode;
                    const tRow = document.getElementById('rg-wp-target-row');
                    if (tRow) tRow.style.display = this.state.wpMode === 'set' ? 'grid' : 'none';
                });
            });
            on('rg-wp-radius', 'input', (e) => {
                this.state.wpRadius = parseFloat(e.target.value) || 0.12;
                const v = document.getElementById('rg-wp-radius-val');
                if (v) v.textContent = this.state.wpRadius.toFixed(2);
                if (this.state.brushCursor) this.state.brushCursor.scale.setScalar(this.state.wpRadius);
            });
            on('rg-wp-strength', 'input', (e) => {
                this.state.wpStrength = parseFloat(e.target.value) || 0.45;
                const v = document.getElementById('rg-wp-strength-val');
                if (v) v.textContent = this.state.wpStrength.toFixed(2);
            });
            on('rg-wp-target', 'input', (e) => {
                this.state.wpTarget = parseFloat(e.target.value) || 0;
                const v = document.getElementById('rg-wp-target-val');
                if (v) v.textContent = this.state.wpTarget.toFixed(2);
            });
            on('rg-wp-undo', 'click', () => this.undoWeightStroke());
            on('rg-wp-redo', 'click', () => this.redoWeightStroke());
            on('rg-wp-smooth-all', 'click', () => this.runAutoWeights('smooth_only'));
            on('rg-wp-norm-all', 'click', () => this.normalizeAllWeights());
            on('rg-wp-auto-geo', 'click', () => this.runAutoWeights('geodesic'));
            on('rg-wp-auto-blender', 'click', () => this.runAutoWeights('blender_heat'));
            on('rg-wp-save', 'click', () => this.savePaintedWeights());
        },

        // ── Mode Management ──────────────────────────────────────────────────

        setViewportMode(nextMode) {
            const s = this.state;
            if (nextMode === 'weight_paint' && (!s.bones.length || !s.skinnedMeshes.length)) {
                window.showToast?.('Auto-rig the character first before using Weight Paint.', 'warn');
                return;
            }
            if (nextMode === 'edit_bones' && !s.currentAssetId && !s.currentMeshBase64) {
                window.showToast?.('Load a 3D mesh first before editing bones.', 'warn');
                return;
            }

            // Cleanup previous mode
            if (s.viewportMode === 'weight_paint' && nextMode !== 'weight_paint') {
                this.exitWeightPaint();
            }
            if (s.viewportMode === 'edit_bones' && nextMode !== 'edit_bones') {
                this.exitEditBones();
            }
            if (s.viewportMode === 'pose' && nextMode !== 'pose') {
                if (s.transform) s.transform.detach();
            }

            s.viewportMode = nextMode;

            // Update HUD & tool chips
            document.getElementById('rg-btn-pose')?.classList.toggle('active', nextMode === 'pose');
            document.getElementById('rg-btn-edit-bones')?.classList.toggle('active', nextMode === 'edit_bones');
            document.getElementById('rg-btn-weight-paint')?.classList.toggle('active', nextMode === 'weight_paint');
            document.getElementById('rg-toggle-landmarks')?.classList.toggle('active', nextMode === 'edit_bones');
            const mRow = document.getElementById('rg-mirror-row');
            if (mRow) mRow.style.display = nextMode === 'edit_bones' ? 'flex' : 'none';

            // Update contextual right-side panels
            document.getElementById('rg-bone-editor-panel').style.display = nextMode === 'edit_bones' ? 'flex' : 'none';
            document.getElementById('rg-weight-paint-panel').style.display = nextMode === 'weight_paint' ? 'flex' : 'none';
            document.getElementById('rg-bone-pose').style.display =
                (nextMode === 'pose' || nextMode === 'view') && s.selectedBone ? 'flex' : 'none';

            // Mode hint banner & entry
            const hint = document.getElementById('rg-mode-hint');
            if (nextMode === 'edit_bones') {
                this.enterEditBones();
                if (hint) {
                    hint.textContent = 'Edit Bones: Click any joint sphere or bone in the tree to drag it · Add custom bones (skirt/hair/cape) · Click "Apply Skeleton & Re-Bind" when done.';
                    hint.style.display = 'block';
                }
            } else if (nextMode === 'weight_paint') {
                this.enterWeightPaint();
                if (hint) {
                    hint.textContent = 'Weight Paint: LMB on mesh to paint · Drag background / RMB to Orbit · [ / ] adjusts brush size · Ctrl+Z Undo.';
                    hint.style.display = 'block';
                }
            } else if (nextMode === 'pose') {
                if (s.selectedBone) this.selectBone(s.selectedBone);
                if (hint) {
                    hint.textContent = 'Pose Mode: Click a bone or select in Skeleton tree to rotate joints cleanly.';
                    hint.style.display = 'block';
                }
            } else {
                if (hint) hint.style.display = 'none';
            }

            if (s.renderer) {
                s.renderer.domElement.style.cursor = nextMode === 'weight_paint' ? 'crosshair' : 'grab';
            }
        },

        // ── Status, Profiles & Asset Loading ─────────────────────────────────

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
                const wpBl = document.getElementById('rg-wp-auto-blender');
                if (wpBl) wpBl.disabled = !data.blender_available;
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
                <span class="rg-spec-chip">${escHtml(prof.texture_size)}px Tex</span>
                <span class="rg-spec-chip">${escHtml(prof.target_height_m)}m · ${escHtml(prof.pivot)}</span>
                <span class="rg-spec-chip">${escHtml(String(prof.normal_format || 'opengl').toUpperCase())} Normal</span>
                <span class="rg-spec-chip">${escHtml(prof.pbr_packing)}</span>
            `;
        },

        async loadAssetList() {
            const listEl = document.getElementById('rg-asset-list');
            try {
                const res = await fetch('/api/assets?kind=mesh&limit=150');
                if (!res.ok) return;
                const data = await res.json();
                this.state.assetCatalog = data.assets || [];
                this.renderAssetList();
            } catch (e) {
                console.warn('[ModeRigging] Asset list failed:', e);
                if (listEl) listEl.innerHTML = '<div class="rg-asset-empty">Could not load 3D assets.</div>';
            }
        },

        renderAssetList() {
            const listEl = document.getElementById('rg-asset-list');
            if (!listEl) return;
            const items = (this.state.assetCatalog || []).filter((a) =>
                matchesMeshFilter(a, this.state.assetSearch, this.state.assetFilter)
            );
            if (!items.length) {
                listEl.innerHTML = '<div class="rg-asset-empty">No 3D models match your filter.</div>';
                return;
            }
            listEl.innerHTML = '';
            items.forEach((a) => {
                const info = getMeshInfo(a);
                const btn = document.createElement('button');
                btn.type = 'button';
                btn.className = `rg-asset-card${a.id === this.state.currentAssetId ? ' active' : ''}`;
                btn.dataset.assetId = a.id;

                const subText = info.inputImageName
                    ? `from ${info.inputImageName}`
                    : (info.model || a.source || `${info.format} mesh`);
                const thumbUrl = getThumbUrl(a);
                const badgesHtml = renderMeshBadgesHtml(a, {
                    badgeClass: 'rg-mbadge',
                    maxBadges: 4,
                    showUntextured: true,
                });

                btn.innerHTML = `
                    <img class="rg-card-thumb" src="${escHtml(thumbUrl)}" alt="" loading="lazy">
                    <div class="rg-card-body">
                        <div class="rg-card-title" title="${escHtml(a.name || a.id)}">${escHtml(a.name || a.id)}</div>
                        <div class="rg-card-sub" title="${escHtml(subText)}">${escHtml(subText)}</div>
                        <div class="rg-meta-badges">${badgesHtml}</div>
                    </div>
                `;
                btn.addEventListener('click', () => {
                    this.loadMeshFromDescriptor({ assetId: a.id, name: a.name || a.id, asset: a });
                });
                listEl.appendChild(btn);
            });
        },

        getCustomOutputName() {
            const input = document.getElementById('rg-output-name');
            const val = input ? input.value.trim() : '';
            if (!val || val === this.state.loadedAssetName) return null;
            return val;
        },

        async renameCurrentAsset() {
            const assetId = this.state.currentAssetId;
            if (!assetId) return;
            const input = document.getElementById('rg-output-name');
            const nextName = input ? input.value.trim() : '';
            if (!nextName) {
                window.showToast?.('Enter a non-empty model name.', 'warn');
                return;
            }
            try {
                const res = await fetch(`/api/assets/${encodeURIComponent(assetId)}`, {
                    method: 'PATCH',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify({ name: nextName }),
                });
                const data = await res.json();
                if (!res.ok) throw new Error(data.detail || 'Rename failed');
                const updated = data.asset;
                this.state.currentName = updated.name;
                this.state.loadedAssetName = updated.name;
                this.state.currentAssetMeta = updated.meta || this.state.currentAssetMeta;
                const idx = this.state.assetCatalog.findIndex((x) => x.id === assetId);
                if (idx >= 0) this.state.assetCatalog[idx] = updated;
                this.renderAssetList();
                window.showToast?.(`Renamed model to '${updated.name}'.`, 'success');
            } catch (err) {
                window.showToast?.(`Rename failed: ${err.message}`, 'error');
            }
        },

        scheduleAutoThumbCapture(assetId) {
            if (this.state.thumbCaptureTimer) {
                clearTimeout(this.state.thumbCaptureTimer);
            }
            this.state.thumbCaptureTimer = setTimeout(() => {
                if (this.state.currentAssetId === assetId && this.state.modelRoot) {
                    this.captureAndUploadCurrentThumbnail(false);
                }
            }, 450);
        },

        async captureAndUploadCurrentThumbnail(manual = false) {
            const s = this.state;
            if (!s.currentAssetId || !s.renderer || !s.scene || !s.camera || !s.modelRoot) {
                if (manual) window.showToast?.('Load a saved Asset Library 3D model first.', 'warn');
                return;
            }
            const helpers = [s.skeletonHelper, s.boneEditGroup, s.brushCursor, s.transformControls].filter(Boolean);
            const prevVis = helpers.map((h) => h.visible);
            let dataUrl = null;
            try {
                helpers.forEach((h) => { h.visible = false; });
                dataUrl = captureRendererThumbnail(s.renderer, s.scene, s.camera, 256);
            } finally {
                helpers.forEach((h, i) => { h.visible = prevVis[i]; });
                s.renderer.render(s.scene, s.camera);
            }
            if (!dataUrl) return;
            const out = await uploadAssetThumbnail(s.currentAssetId, dataUrl, 'webgl');
            if (out && out.asset) {
                const idx = s.assetCatalog.findIndex((x) => x.id === s.currentAssetId);
                if (idx >= 0) s.assetCatalog[idx] = out.asset;
                s.currentAssetMeta = out.asset.meta || s.currentAssetMeta;
                this.renderAssetList();
                if (manual) window.showToast?.('Updated cached 3D model icon!', 'success');
            }
        },

        handleDroppedFile(file) {
            if (/\.vmd$/i.test(file.name)) {
                this.handleVmdFile(file);
                return;
            }
            const label = document.getElementById('rg-drop-label');
            if (label) label.textContent = file.name;
            const reader = new FileReader();
            reader.onload = (e) => {
                this.loadMeshFromDescriptor({
                    meshBase64: e.target.result,
                    name: file.name.replace(/\.(glb|gltf)$/i, ''),
                });
            };
            reader.readAsDataURL(file);
        },

        async loadMeshFromDescriptor(desc, preserveMode = null) {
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
                    const ab = await blob.arrayBuffer();
                    meshBase64 = 'data:model/gltf-binary;base64,' + arrayBufferToBase64(ab);
                }

                const foundAsset = desc.asset || (assetId ? this.state.assetCatalog.find((x) => x.id === assetId) : null);
                this.state.currentAssetId = assetId;
                this.state.currentMeshBase64 = meshBase64;
                this.state.currentUrl = url;
                this.state.currentName = foundAsset?.name || name;
                this.state.loadedAssetName = foundAsset?.name || name;
                this.state.currentAssetMeta = foundAsset?.meta || null;

                const nameInput = document.getElementById('rg-output-name');
                if (nameInput) nameInput.value = this.state.loadedAssetName;
                const renameBtn = document.getElementById('rg-rename-asset');
                if (renameBtn) renameBtn.disabled = !assetId;
                const snapBtn = document.getElementById('rg-btn-snap-thumb');
                if (snapBtn) snapBtn.disabled = !assetId;

                document.querySelectorAll('#rg-asset-list .rg-asset-card').forEach((card) => {
                    card.classList.toggle('active', Boolean(assetId && card.dataset.assetId === assetId));
                });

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
                this.state.currentInspect = inspectData;
                this.state.landmarks = inspectData.landmarks;
                this.state.editableBones = [];

                const gltfSource = url || meshBase64;
                await this.loadIntoViewport(gltfSource, inspectData, Boolean(preserveMode));

                if (assetId && this.state.currentAssetMeta?.thumb_source !== 'webgl') {
                    this.scheduleAutoThumbCapture(assetId);
                }

                document.getElementById('rg-autorig-btn').disabled = false;
                document.getElementById('rg-apply-profile-btn').disabled = false;
                this.renderProfileSpecs();

                if (preserveMode && preserveMode !== 'view') {
                    this.setViewportMode(preserveMode);
                }
            } catch (err) {
                console.error('[ModeRigging] Load failed:', err);
                window.showToast?.(`Could not load mesh: ${err.message}`, 'error');
            } finally {
                this.setLoading(false);
            }
        },

        loadIntoViewport(sourceUrl, inspectData, skipAutoPlay = false) {
            return new Promise((resolve, reject) => {
                this.clearModel();
                this.state.loader.load(
                    sourceUrl,
                    (gltf) => {
                        const root = gltf.scene;
                        this.state.scene.add(root);
                        this.state.modelRoot = root;

                        document.getElementById('rg-empty').style.display = 'none';

                        // Collect skinned meshes and skeleton bones
                        const bones = [];
                        const seen = new Set();
                        const skinnedMeshes = [];
                        root.traverse((obj) => {
                            if (obj.isSkinnedMesh) {
                                skinnedMeshes.push(obj);
                                if (obj.skeleton) {
                                    obj.skeleton.bones.forEach((b) => {
                                        if (!seen.has(b)) {
                                            seen.add(b);
                                            bones.push(b);
                                        }
                                    });
                                }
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

                        this.state.skinnedMeshes = skinnedMeshes;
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

                        // Align floor grid to bottom of model so ungrounded meshes stand nicely on grid
                        const box = new THREE.Box3().setFromObject(root);
                        if (!box.isEmpty() && this.state.floorGrid) {
                            this.state.floorGrid.position.y = box.min.y;
                        }

                        // Animations
                        this.state.animations = gltf.animations || [];
                        this.state.mixer = new THREE.AnimationMixer(root);
                        this.populateAnimationUI();

                        const rigBadge = document.getElementById('rg-rig-badge');
                        if (rigBadge) {
                            rigBadge.textContent = bones.length ? `Rigged (${bones.length} bones)` : 'Unrigged';
                            rigBadge.className = bones.length ? 'rg-badge' : 'rg-badge muted';
                        }
                        const boneCount = document.getElementById('rg-bone-count');
                        if (boneCount) boneCount.textContent = `${bones.length} bones`;

                        const vmdBtn = document.getElementById('rg-btn-load-vmd');
                        if (vmdBtn) vmdBtn.disabled = bones.length === 0;

                        this.renderBoneTree();
                        this.updateTelemetry(inspectData);
                        this.applyMaterialFlags();
                        this.fitCameraToModel();

                        if (!skipAutoPlay && this.state.animations.length > 0) {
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
            if (s.viewportMode === 'weight_paint') this.exitWeightPaint();
            if (s.viewportMode === 'edit_bones') this.exitEditBones();
            s.viewportMode = 'view';
            document.getElementById('rg-btn-pose')?.classList.remove('active');
            document.getElementById('rg-btn-edit-bones')?.classList.remove('active');
            document.getElementById('rg-btn-weight-paint')?.classList.remove('active');
            document.getElementById('rg-toggle-landmarks')?.classList.remove('active');
            document.getElementById('rg-bone-editor-panel').style.display = 'none';
            document.getElementById('rg-weight-paint-panel').style.display = 'none';
            document.getElementById('rg-mode-hint').style.display = 'none';
            document.getElementById('rg-mirror-row').style.display = 'none';
            document.getElementById('rg-btn-bake-vmd').style.display = 'none';
            s.lastVmdBase64 = null;
            s.lastVmdName = null;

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
            s.skinnedMeshes = [];
            s.bones = [];
            s.boneMap = {};
            s.restPose.clear();
            s.selectedBone = null;
            s.animations = [];
            s.mixer = null;
            s.meshCache.clear();
            s.origMaterials.clear();
            s.origColors.clear();
            s.wpUndoStack = [];
            s.wpRedoStack = [];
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

        // ── Manual Bone Editor ───────────────────────────────────────────────

        initEditableBonesFromCurrent() {
            const s = this.state;
            const inspBones = s.currentInspect?.bones;
            if (Array.isArray(inspBones) && inspBones.length > 0) {
                const byIdx = {};
                inspBones.forEach((b) => { byIdx[b.index] = b; });
                s.editableBones = inspBones.map((b) => ({
                    id: b.name,
                    canonical: b.canonical || null,
                    name: b.name,
                    parent: (b.parent_index >= 0 && byIdx[b.parent_index]) ? byIdx[b.parent_index].name : null,
                    head: [...b.head],
                    tail: [...b.tail],
                    isCustom: !b.canonical,
                }));
                if (!s.selectedEditableId && s.editableBones.length) {
                    s.selectedEditableId = s.editableBones[0].id;
                }
                return;
            }

            // Build from estimated landmarks for an unrigged mesh
            const lm = s.landmarks || {};
            const conv = CONV_NAMES[document.getElementById('rg-bone-naming')?.value || 'unity_humanoid'] || CONV_NAMES.unity_humanoid;
            const ankleL = lm.left_ankle || [0.1, 0.1, 0];
            const headTop = lm.head_top || [0, 1.75, 0];
            const h = Math.max(0.2, headTop[1] - ankleL[1]);
            const resolved = { ...lm };

            ['left', 'right'].forEach((side) => {
                const elbow = lm[`${side}_elbow`] || [side === 'left' ? 0.25 : -0.25, 1.1, 0];
                const wrist = lm[`${side}_wrist`] || [side === 'left' ? 0.45 : -0.45, 0.95, 0];
                let dx = wrist[0] - elbow[0], dy = wrist[1] - elbow[1], dz = wrist[2] - elbow[2];
                const len = Math.hypot(dx, dy, dz);
                if (len > 1e-6) { dx /= len; dy /= len; dz /= len; }
                else { dx = side === 'left' ? 1 : -1; dy = -0.3; dz = 0; }
                resolved[`_${side}_hand_tip`] = [wrist[0] + dx * 0.08 * h, wrist[1] + dy * 0.08 * h, wrist[2] + dz * 0.08 * h];

                const toe = lm[`${side}_toe`] || [ankleL[0] * (side === 'left' ? 1 : -1), ankleL[1] - 0.04 * h, (ankleL[2] || 0) + 0.08 * h];
                resolved[`${side}_toe`] = toe;
                resolved[`_${side}_toe_tip`] = [toe[0], toe[1] - 0.004 * h, toe[2] + 0.05 * h];
            });

            s.editableBones = HUMANOID_TREE.map(([can, parentCan, hk, tk]) => {
                let hp = resolved[hk] ? [...resolved[hk]] : [0, 1, 0];
                let tp = resolved[tk] ? [...resolved[tk]] : [hp[0], hp[1] + 0.08, hp[2]];
                if (can === 'chest' && resolved.chest && resolved.neck) {
                    tp = [0.5 * (resolved.chest[0] + resolved.neck[0]), 0.5 * (resolved.chest[1] + resolved.neck[1]), 0.5 * (resolved.chest[2] + resolved.neck[2])];
                } else if (can === 'upper_chest' && resolved.chest && resolved.neck) {
                    hp = [0.5 * (resolved.chest[0] + resolved.neck[0]), 0.5 * (resolved.chest[1] + resolved.neck[1]), 0.5 * (resolved.chest[2] + resolved.neck[2])];
                    tp = [...resolved.neck];
                }
                return {
                    id: can,
                    canonical: can,
                    name: conv[can] || can,
                    parent: parentCan,
                    head: hp,
                    tail: tp,
                    isCustom: false,
                };
            });
            s.selectedEditableId = s.editableBones[0]?.id || null;
        },

        enterEditBones() {
            const s = this.state;
            if (s.playing) this.stopAnimation();
            this.resetAllBones();
            if (!s.editableBones.length) {
                this.initEditableBonesFromCurrent();
            }
            this.rebuildEditableBoneHandles();
            this.renderBoneTree();
            this.syncEditableBoneInspector();
        },

        exitEditBones() {
            const s = this.state;
            if (s.transform) s.transform.detach();
            if (s.boneEditGroup) {
                s.scene.remove(s.boneEditGroup);
                s.boneEditGroup = null;
            }
            s.boneHandles = {};
            s.boneGuideLines = null;
        },

        async resetEditableBonesFromEstimate(forceToast = false) {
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
                this.state.editableBones = [];
                this.initEditableBonesFromCurrent();
                if (this.state.viewportMode === 'edit_bones') {
                    this.rebuildEditableBoneHandles();
                    this.renderBoneTree();
                    this.syncEditableBoneInspector();
                }
                if (forceToast) window.showToast?.('Bones reset from mesh geometry.', 'info');
            } catch (e) {
                window.showToast?.(`Could not reset bones: ${e.message}`, 'error');
            }
        },

        rebuildEditableBoneHandles() {
            const s = this.state;
            if (s.transform) s.transform.detach();
            if (s.boneEditGroup) {
                s.scene.remove(s.boneEditGroup);
                s.boneEditGroup = null;
            }
            s.boneHandles = {};
            if (!s.editableBones.length) return;

            const grp = new THREE.Group();
            const box = s.modelRoot ? new THREE.Box3().setFromObject(s.modelRoot) : null;
            const h = box && !box.isEmpty() ? Math.max(0.2, box.getSize(new THREE.Vector3()).y) : 1.75;
            const radius = Math.max(0.011, h * 0.013);
            const geo = new THREE.SphereGeometry(radius, 16, 12);

            s.editableBones.forEach((b) => {
                const nLower = b.name.toLowerCase();
                let color = 0x34d399;
                if (b.isCustom) color = 0xf59e0b;
                else if (nLower.includes('left') || nLower.endsWith('_l')) color = 0x38bdf8;
                else if (nLower.includes('right') || nLower.endsWith('_r')) color = 0xf472b6;
                const isSel = b.id === s.selectedEditableId;
                const mat = new THREE.MeshBasicMaterial({
                    color: isSel ? 0xffffff : color,
                    depthTest: false,
                    transparent: true,
                    opacity: 0.94,
                });
                const sphere = new THREE.Mesh(geo, mat);
                sphere.position.set(b.head[0], b.head[1], b.head[2]);
                sphere.scale.setScalar(isSel ? 1.35 : 1.0);
                sphere.renderOrder = 999;
                sphere.userData = { editableId: b.id, baseColor: color };
                grp.add(sphere);
                s.boneHandles[b.id] = sphere;
            });

            const lGeo = new THREE.BufferGeometry();
            const lMat = new THREE.LineBasicMaterial({ color: 0xfacc15, depthTest: false, transparent: true, opacity: 0.85 });
            const lines = new THREE.LineSegments(lGeo, lMat);
            lines.renderOrder = 998;
            s.boneGuideLines = lines;
            grp.add(lines);

            s.scene.add(grp);
            s.boneEditGroup = grp;
            this.updateEditableBoneLines();

            if (s.selectedEditableId && s.boneHandles[s.selectedEditableId]) {
                s.transform.setMode('translate');
                s.transform.attach(s.boneHandles[s.selectedEditableId]);
            }
        },

        updateEditableBoneLines() {
            const s = this.state;
            if (!s.boneGuideLines) return;
            const byId = {};
            s.editableBones.forEach((b) => { byId[b.id] = b; });
            const pos = [];
            s.editableBones.forEach((b) => {
                if (b.parent && byId[b.parent]) {
                    const p = byId[b.parent];
                    pos.push(p.head[0], p.head[1], p.head[2], b.head[0], b.head[1], b.head[2]);
                } else {
                    pos.push(b.head[0], b.head[1], b.head[2], b.tail[0], b.tail[1], b.tail[2]);
                }
            });
            s.boneGuideLines.geometry.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
            s.boneGuideLines.geometry.attributes.position.needsUpdate = true;
        },

        selectEditableBone(id) {
            const s = this.state;
            s.selectedEditableId = id;
            Object.entries(s.boneHandles).forEach(([bid, mesh]) => {
                const sel = bid === id;
                mesh.material.color.setHex(sel ? 0xffffff : (mesh.userData.baseColor || 0x34d399));
                mesh.scale.setScalar(sel ? 1.35 : 1.0);
            });
            if (s.boneHandles[id] && s.transform) {
                s.transform.setMode('translate');
                s.transform.attach(s.boneHandles[id]);
            }
            this.renderBoneTree();
            this.syncEditableBoneInspector();
        },

        syncEditableBoneInspector() {
            const b = this.state.editableBones.find((x) => x.id === this.state.selectedEditableId);
            const title = document.getElementById('rg-eb-selected-title');
            const nameIn = document.getElementById('rg-eb-name');
            const parentSel = document.getElementById('rg-eb-parent');
            const delBtn = document.getElementById('rg-eb-delete');
            if (!b) {
                if (title) title.textContent = 'Select a Joint';
                if (nameIn) nameIn.value = '';
                return;
            }
            if (title) title.textContent = b.name;
            if (nameIn) nameIn.value = b.name;

            // Collect descendants to block circular parent selection
            const childrenOf = {};
            this.state.editableBones.forEach((x) => {
                if (x.parent) (childrenOf[x.parent] = childrenOf[x.parent] || []).push(x.id);
            });
            const desc = new Set([b.id]);
            const queue = [b.id];
            while (queue.length) {
                const cur = queue.shift();
                (childrenOf[cur] || []).forEach((cid) => {
                    if (!desc.has(cid)) { desc.add(cid); queue.push(cid); }
                });
            }

            if (parentSel) {
                parentSel.innerHTML = '<option value="">(Root / None)</option>';
                this.state.editableBones.forEach((x) => {
                    if (desc.has(x.id)) return;
                    const opt = document.createElement('option');
                    opt.value = x.id;
                    opt.textContent = x.name;
                    parentSel.appendChild(opt);
                });
                parentSel.value = b.parent || '';
            }

            ['x', 'y', 'z'].forEach((axis, i) => {
                const inp = document.getElementById(`rg-eb-${axis}`);
                if (inp) inp.value = Number(b.head[i]).toFixed(3);
            });
            if (delBtn) delBtn.disabled = !b.parent;
        },

        moveEditableBoneWithDescendants(bone, newHead, shiftChildren, allowMirror) {
            const s = this.state;
            const oldHead = [...bone.head];
            const dx = newHead[0] - oldHead[0];
            const dy = newHead[1] - oldHead[1];
            const dz = newHead[2] - oldHead[2];

            const applyDelta = (rootBone, ddx, ddy, ddz) => {
                rootBone.head = [rootBone.head[0] + ddx, rootBone.head[1] + ddy, rootBone.head[2] + ddz];
                rootBone.tail = [rootBone.tail[0] + ddx, rootBone.tail[1] + ddy, rootBone.tail[2] + ddz];
                if (s.boneHandles[rootBone.id]) {
                    s.boneHandles[rootBone.id].position.set(rootBone.head[0], rootBone.head[1], rootBone.head[2]);
                }
                if (shiftChildren) {
                    const stack = [rootBone.id];
                    const seen = new Set(stack);
                    while (stack.length) {
                        const pid = stack.shift();
                        s.editableBones.forEach((ch) => {
                            if (ch.parent === pid && !seen.has(ch.id)) {
                                seen.add(ch.id);
                                ch.head = [ch.head[0] + ddx, ch.head[1] + ddy, ch.head[2] + ddz];
                                ch.tail = [ch.tail[0] + ddx, ch.tail[1] + ddy, ch.tail[2] + ddz];
                                if (s.boneHandles[ch.id]) {
                                    s.boneHandles[ch.id].position.set(ch.head[0], ch.head[1], ch.head[2]);
                                }
                                stack.push(ch.id);
                            }
                        });
                    }
                }
            };

            applyDelta(bone, dx, dy, dz);

            if (allowMirror) {
                const oppName = mirrorBoneName(bone.name);
                const opp = oppName ? s.editableBones.find((x) => x.name === oppName) : null;
                if (opp && opp !== bone) {
                    const rootB = s.editableBones[0];
                    const cx = rootB ? rootB.head[0] : 0;
                    const targetX = 2 * cx - bone.head[0];
                    applyDelta(opp, targetX - opp.head[0], bone.head[1] - opp.head[1], bone.head[2] - opp.head[2]);
                }
            }

            // Refresh parent tails gently toward children
            const childrenByParent = {};
            s.editableBones.forEach((x) => {
                if (x.parent) (childrenByParent[x.parent] = childrenByParent[x.parent] || []).push(x);
            });
            s.editableBones.forEach((x) => {
                const ch = childrenByParent[x.id];
                if (ch && ch.length === 1) {
                    x.tail = [...ch[0].head];
                }
            });

            this.updateEditableBoneLines();
            this.syncEditableBoneInspector();
        },

        updateSelectedEditableProp(prop, val) {
            const b = this.state.editableBones.find((x) => x.id === this.state.selectedEditableId);
            if (!b) return;
            if (prop === 'name') {
                const trimmed = String(val || '').trim();
                if (!trimmed) return;
                b.name = trimmed;
                this.renderBoneTree();
                this.syncEditableBoneInspector();
            } else if (prop === 'parent') {
                b.parent = val;
                this.updateEditableBoneLines();
                this.renderBoneTree();
            }
        },

        updateSelectedEditableAxis(axisIdx, val) {
            if (!Number.isFinite(val)) return;
            const b = this.state.editableBones.find((x) => x.id === this.state.selectedEditableId);
            if (!b) return;
            const nh = [...b.head];
            nh[axisIdx] = val;
            const mirror = Boolean(document.getElementById('rg-eb-mirror')?.checked);
            const moveCh = Boolean(document.getElementById('rg-eb-move-children')?.checked);
            this.moveEditableBoneWithDescendants(b, nh, moveCh, mirror);
        },

        addChildEditableBone() {
            const s = this.state;
            if (!s.editableBones.length) return;
            const parentB = s.editableBones.find((x) => x.id === s.selectedEditableId) || s.editableBones[0];
            let idx = s.editableBones.filter((x) => x.isCustom).length + 1;
            const used = new Set(s.editableBones.map((x) => x.name));
            let bname = `CustomBone_${idx}`;
            while (used.has(bname)) { idx++; bname = `CustomBone_${idx}`; }
            const bid = `custom_${Date.now()}_${idx}`;
            const nb = {
                id: bid,
                canonical: null,
                name: bname,
                parent: parentB.id,
                head: [parentB.head[0], parentB.head[1] - 0.04, parentB.head[2] + 0.12],
                tail: [parentB.head[0], parentB.head[1] - 0.14, parentB.head[2] + 0.14],
                isCustom: true,
            };
            s.editableBones.push(nb);
            s.selectedEditableId = bid;
            this.rebuildEditableBoneHandles();
            this.renderBoneTree();
            this.syncEditableBoneInspector();
            document.getElementById('rg-eb-name')?.focus();
        },

        deleteSelectedEditableBone() {
            const s = this.state;
            const b = s.editableBones.find((x) => x.id === s.selectedEditableId);
            if (!b || !b.parent) {
                window.showToast?.('Root bone cannot be deleted.', 'warn');
                return;
            }
            s.editableBones.forEach((ch) => {
                if (ch.parent === b.id) ch.parent = b.parent;
            });
            s.editableBones = s.editableBones.filter((x) => x.id !== b.id);
            s.selectedEditableId = b.parent || s.editableBones[0]?.id || null;
            this.rebuildEditableBoneHandles();
            this.renderBoneTree();
            this.syncEditableBoneInspector();
        },

        // ── Interactive 3D Weight Painting ───────────────────────────────────

        enterWeightPaint() {
            const s = this.state;
            if (s.playing) this.pauseAnimation();

            s.skinnedMeshes.forEach((mesh) => {
                if (!s.meshCache.has(mesh)) {
                    const adj = buildVertexAdjacency(mesh);
                    const posAttr = mesh.geometry.attributes.position;
                    const vCount = posAttr.count;
                    const worldBind = new Float32Array(vCount * 3);
                    const mw = mesh.matrixWorld;
                    const vTmp = new THREE.Vector3();
                    for (let i = 0; i < vCount; i++) {
                        vTmp.fromBufferAttribute(posAttr, i).applyMatrix4(mw);
                        worldBind[i * 3] = vTmp.x;
                        worldBind[i * 3 + 1] = vTmp.y;
                        worldBind[i * 3 + 2] = vTmp.z;
                    }
                    s.meshCache.set(mesh, { ...adj, worldBind });
                }

                if (!s.origMaterials.has(mesh)) {
                    s.origMaterials.set(mesh, mesh.material);
                }
                const geo = mesh.geometry;
                if (!s.origColors.has(mesh)) {
                    s.origColors.set(mesh, geo.attributes.color || null);
                }
                if (!geo.attributes.color || geo.attributes.color.count !== geo.attributes.position.count) {
                    const colors = new Float32Array(geo.attributes.position.count * 3);
                    geo.setAttribute('color', new THREE.BufferAttribute(colors, 3));
                }
                mesh.material = new THREE.MeshStandardMaterial({
                    vertexColors: true,
                    roughness: 0.72,
                    metalness: 0.05,
                    side: THREE.DoubleSide,
                    wireframe: s.wireframe,
                });
            });

            if (!s.selectedBone && s.bones.length) {
                s.selectedBone = s.bones[1] || s.bones[0];
            }
            if (s.brushCursor) {
                s.brushCursor.scale.setScalar(s.wpRadius);
            }
            this.renderBoneTree();
            this.refreshWeightHeatmap();
        },

        exitWeightPaint() {
            const s = this.state;
            s.isPainting = false;
            if (s.controls) s.controls.enabled = true;
            if (s.brushCursor) s.brushCursor.visible = false;

            s.skinnedMeshes.forEach((mesh) => {
                const origMat = s.origMaterials.get(mesh);
                if (origMat) mesh.material = origMat;
                const origCol = s.origColors.get(mesh);
                if (origCol === null) {
                    mesh.geometry.deleteAttribute('color');
                } else if (origCol) {
                    mesh.geometry.setAttribute('color', origCol);
                }
            });
            this.applyMaterialFlags();
        },

        refreshWeightHeatmap() {
            const s = this.state;
            const bone = s.selectedBone;
            const lbl = document.getElementById('rg-wp-bone-name');
            if (lbl) lbl.textContent = bone ? bone.name : 'Select Bone';
            if (s.viewportMode !== 'weight_paint' || !bone) return;

            const rgb = [0, 0, 0];
            s.skinnedMeshes.forEach((mesh) => {
                const skBones = mesh.skeleton?.bones || s.bones;
                let boneIdx = skBones.indexOf(bone);
                if (boneIdx < 0) boneIdx = skBones.findIndex((b) => b.name === bone.name);

                const colAttr = mesh.geometry.attributes.color;
                const jAttr = mesh.geometry.attributes.skinIndex;
                const wAttr = mesh.geometry.attributes.skinWeight;
                if (!colAttr || !jAttr || !wAttr) return;

                const colArr = colAttr.array;
                const n = mesh.geometry.attributes.position.count;
                for (let i = 0; i < n; i++) {
                    let w = 0;
                    if (boneIdx >= 0) {
                        if (jAttr.getX(i) === boneIdx) w += wAttr.getX(i);
                        if (jAttr.getY(i) === boneIdx) w += wAttr.getY(i);
                        if (jAttr.getZ(i) === boneIdx) w += wAttr.getZ(i);
                        if (jAttr.getW(i) === boneIdx) w += wAttr.getW(i);
                    }
                    weightToRgb(w, rgb);
                    const off = i * 3;
                    colArr[off] = rgb[0];
                    colArr[off + 1] = rgb[1];
                    colArr[off + 2] = rgb[2];
                }
                colAttr.needsUpdate = true;
            });
        },

        captureWeightSnapshot() {
            return this.state.skinnedMeshes.map((mesh) => ({
                mesh,
                skinIndex: new Uint16Array(mesh.geometry.attributes.skinIndex.array),
                skinWeight: new Float32Array(mesh.geometry.attributes.skinWeight.array),
            }));
        },

        restoreWeightSnapshot(snap) {
            snap.forEach(({ mesh, skinIndex, skinWeight }) => {
                mesh.geometry.attributes.skinIndex.array.set(skinIndex);
                mesh.geometry.attributes.skinWeight.array.set(skinWeight);
                mesh.geometry.attributes.skinIndex.needsUpdate = true;
                mesh.geometry.attributes.skinWeight.needsUpdate = true;
            });
            this.refreshWeightHeatmap();
        },

        undoWeightStroke() {
            const s = this.state;
            if (s.viewportMode !== 'weight_paint' || !s.wpUndoStack.length) return;
            s.wpRedoStack.push(this.captureWeightSnapshot());
            this.restoreWeightSnapshot(s.wpUndoStack.pop());
        },

        redoWeightStroke() {
            const s = this.state;
            if (s.viewportMode !== 'weight_paint' || !s.wpRedoStack.length) return;
            s.wpUndoStack.push(this.captureWeightSnapshot());
            this.restoreWeightSnapshot(s.wpRedoStack.pop());
        },

        getBoneWeight(jAttr, wAttr, vIdx, boneIdx) {
            let w = 0;
            if (jAttr.getX(vIdx) === boneIdx) w += wAttr.getX(vIdx);
            if (jAttr.getY(vIdx) === boneIdx) w += wAttr.getY(vIdx);
            if (jAttr.getZ(vIdx) === boneIdx) w += wAttr.getZ(vIdx);
            if (jAttr.getW(vIdx) === boneIdx) w += wAttr.getW(vIdx);
            return w;
        },

        setVertexBoneWeight(jAttr, wAttr, vIdx, boneIdx, newW, autoNormalize) {
            const clamped = Math.max(0, Math.min(1, newW));
            const slots = [
                [jAttr.getX(vIdx), wAttr.getX(vIdx)],
                [jAttr.getY(vIdx), wAttr.getY(vIdx)],
                [jAttr.getZ(vIdx), wAttr.getZ(vIdx)],
                [jAttr.getW(vIdx), wAttr.getW(vIdx)],
            ];
            const map = new Map();
            let otherSum = 0;
            for (const [ji, wi] of slots) {
                if (wi <= 1e-6) continue;
                if (ji === boneIdx) continue;
                const acc = (map.get(ji) || 0) + wi;
                map.set(ji, acc);
                otherSum += wi;
            }
            if (autoNormalize && otherSum > 1e-6) {
                const remain = Math.max(0, 1 - clamped);
                const ratio = remain / otherSum;
                for (const [ji, wi] of map.entries()) {
                    map.set(ji, wi * ratio);
                }
            }
            if (clamped > 1e-5) {
                map.set(boneIdx, clamped);
            }
            const sorted = Array.from(map.entries()).filter(([, w]) => w > 1e-5).sort((a, b) => b[1] - a[1]).slice(0, 4);
            if (!sorted.length) {
                sorted.push([0, 1.0]);
            }
            if (autoNormalize) {
                let s = sorted.reduce((acc, p) => acc + p[1], 0);
                if (s > 1e-6) {
                    for (const p of sorted) p[1] /= s;
                }
            }
            while (sorted.length < 4) sorted.push([0, 0]);
            jAttr.setXYZW(vIdx, sorted[0][0], sorted[1][0], sorted[2][0], sorted[3][0]);
            wAttr.setXYZW(vIdx, sorted[0][1], sorted[1][1], sorted[2][1], sorted[3][1]);
        },

        computeBindHitFromPosedHit(hit) {
            const mesh = hit.object;
            const face = hit.face;
            if (!mesh || !face || !mesh.isSkinnedMesh) return null;
            const cache = this.state.meshCache.get(mesh);
            if (!cache) return null;
            const { worldBind } = cache;

            const vA = new THREE.Vector3(), vB = new THREE.Vector3(), vC = new THREE.Vector3();
            const getPos = (idx, out) => {
                if (typeof mesh.getVertexPosition === 'function') return mesh.getVertexPosition(idx, out);
                if (typeof mesh.applyBoneTransform === 'function') {
                    out.fromBufferAttribute(mesh.geometry.attributes.position, idx);
                    return mesh.applyBoneTransform(idx, out);
                }
                return out.fromBufferAttribute(mesh.geometry.attributes.position, idx);
            };
            getPos(face.a, vA).applyMatrix4(mesh.matrixWorld);
            getPos(face.b, vB).applyMatrix4(mesh.matrixWorld);
            getPos(face.c, vC).applyMatrix4(mesh.matrixWorld);

            const bary = new THREE.Vector3();
            THREE.Triangle.getBarycoord(hit.point, vA, vB, vC, bary);
            if (!Number.isFinite(bary.x)) {
                bary.set(1 / 3, 1 / 3, 1 / 3);
            }
            const a3 = face.a * 3, b3 = face.b * 3, c3 = face.c * 3;
            const bx = worldBind[a3] * bary.x + worldBind[b3] * bary.y + worldBind[c3] * bary.z;
            const by = worldBind[a3 + 1] * bary.x + worldBind[b3 + 1] * bary.y + worldBind[c3 + 1] * bary.z;
            const bz = worldBind[a3 + 2] * bary.x + worldBind[b3 + 2] * bary.y + worldBind[c3 + 2] * bary.z;

            // Posed world normal for brush ring alignment
            const nrm = vB.clone().sub(vA).cross(vC.clone().sub(vA));
            if (nrm.lengthSq() > 1e-10) nrm.normalize();
            else nrm.set(0, 1, 0);

            return { bindPoint: new THREE.Vector3(bx, by, bz), normal: nrm };
        },

        paintAtHit(hit) {
            const s = this.state;
            const bone = s.selectedBone;
            if (!bone) return;
            const info = this.computeBindHitFromPosedHit(hit);
            if (!info) return;

            const { bindPoint } = info;
            const r = s.wpRadius;
            const r2 = r * r;
            const strength = s.wpStrength;
            const mode = s.wpMode;
            const autoNorm = Boolean(document.getElementById('rg-wp-normalize')?.checked ?? true);
            const mirror = Boolean(document.getElementById('rg-wp-mirror')?.checked ?? true);

            const rootBone = s.bones[0];
            const rootWorld = new THREE.Vector3();
            if (rootBone) rootBone.getWorldPosition(rootWorld);
            const cx = rootWorld.x;
            const mirrorPoint = new THREE.Vector3(2 * cx - bindPoint.x, bindPoint.y, bindPoint.z);
            const oppName = mirrorBoneName(bone.name);

            const paintPass = (targetBone, centerPt) => {
                const rgb = [0, 0, 0];
                s.skinnedMeshes.forEach((mesh) => {
                    const skBones = mesh.skeleton?.bones || s.bones;
                    let boneIdx = skBones.indexOf(targetBone);
                    if (boneIdx < 0) boneIdx = skBones.findIndex((b) => b.name === targetBone.name);
                    if (boneIdx < 0) return;

                    const cache = s.meshCache.get(mesh);
                    const jAttr = mesh.geometry.attributes.skinIndex;
                    const wAttr = mesh.geometry.attributes.skinWeight;
                    const colAttr = mesh.geometry.attributes.color;
                    if (!cache || !jAttr || !wAttr) return;

                    const { worldBind, offsets, neighbors } = cache;
                    const n = mesh.geometry.attributes.position.count;
                    const px = centerPt.x, py = centerPt.y, pz = centerPt.z;

                    // Pre-read current weights if smooth brush
                    let oldWeights = null;
                    if (mode === 'smooth') {
                        oldWeights = new Float32Array(n);
                        for (let i = 0; i < n; i++) {
                            oldWeights[i] = this.getBoneWeight(jAttr, wAttr, i, boneIdx);
                        }
                    }

                    const activeColorUpdate = targetBone === bone;
                    for (let i = 0; i < n; i++) {
                        const off3 = i * 3;
                        const dx = worldBind[off3] - px;
                        const dy = worldBind[off3 + 1] - py;
                        const dz = worldBind[off3 + 2] - pz;
                        const d2 = dx * dx + dy * dy + dz * dz;
                        if (d2 >= r2) continue;

                        const fall = 1 - Math.sqrt(d2) / r;
                        const eff = fall * fall * strength;
                        const curW = this.getBoneWeight(jAttr, wAttr, i, boneIdx);
                        let nextW = curW;

                        if (mode === 'add') {
                            nextW = curW + eff * (1 - curW * 0.35);
                        } else if (mode === 'sub') {
                            nextW = curW - eff;
                        } else if (mode === 'set') {
                            nextW = curW + (s.wpTarget - curW) * Math.min(1, eff * 1.6);
                        } else if (mode === 'smooth' && oldWeights) {
                            const s0 = offsets[i], s1 = offsets[i + 1];
                            if (s1 > s0) {
                                let sum = 0;
                                for (let k = s0; k < s1; k++) sum += oldWeights[neighbors[k]];
                                const avg = sum / (s1 - s0);
                                nextW = curW + (avg - curW) * Math.min(1, eff * 1.4);
                            }
                        }

                        this.setVertexBoneWeight(jAttr, wAttr, i, boneIdx, nextW, autoNorm);
                        if (activeColorUpdate && colAttr) {
                            const updatedW = this.getBoneWeight(jAttr, wAttr, i, boneIdx);
                            weightToRgb(updatedW, rgb);
                            colAttr.array[off3] = rgb[0];
                            colAttr.array[off3 + 1] = rgb[1];
                            colAttr.array[off3 + 2] = rgb[2];
                        }
                    }
                    jAttr.needsUpdate = true;
                    wAttr.needsUpdate = true;
                    if (activeColorUpdate && colAttr) colAttr.needsUpdate = true;
                });
            };

            paintPass(bone, bindPoint);
            if (mirror) {
                const oppBone = oppName ? s.bones.find((b) => b.name === oppName) : bone;
                if (oppBone) {
                    paintPass(oppBone, mirrorPoint);
                    if (oppBone !== bone) this.refreshWeightHeatmap();
                }
            }
        },

        normalizeAllWeights() {
            const s = this.state;
            if (!s.skinnedMeshes.length) return;
            s.wpUndoStack.push(this.captureWeightSnapshot());
            if (s.wpUndoStack.length > 25) s.wpUndoStack.shift();
            s.wpRedoStack = [];

            s.skinnedMeshes.forEach((mesh) => {
                const jAttr = mesh.geometry.attributes.skinIndex;
                const wAttr = mesh.geometry.attributes.skinWeight;
                const n = mesh.geometry.attributes.position.count;
                for (let i = 0; i < n; i++) {
                    const sum = wAttr.getX(i) + wAttr.getY(i) + wAttr.getZ(i) + wAttr.getW(i);
                    if (sum > 1e-6) {
                        wAttr.setXYZW(i, wAttr.getX(i) / sum, wAttr.getY(i) / sum, wAttr.getZ(i) / sum, wAttr.getW(i) / sum);
                    } else {
                        jAttr.setXYZW(i, 0, 0, 0, 0);
                        wAttr.setXYZW(i, 1, 0, 0, 0);
                    }
                }
                jAttr.needsUpdate = true;
                wAttr.needsUpdate = true;
            });
            this.refreshWeightHeatmap();
            window.showToast?.('Normalized all vertex weights.', 'info');
        },

        // ── Pointer & Keyboard Events ────────────────────────────────────────

        raycastViewport(ev) {
            const s = this.state;
            if (!s.renderer || !s.camera) return null;
            const rect = s.renderer.domElement.getBoundingClientRect();
            const ndc = new THREE.Vector2(
                ((ev.clientX - rect.left) / rect.width) * 2 - 1,
                -((ev.clientY - rect.top) / rect.height) * 2 + 1
            );
            const ray = new THREE.Raycaster();
            ray.setFromCamera(ndc, s.camera);
            return ray;
        },

        onViewportPointerDown(ev) {
            const s = this.state;
            const ray = this.raycastViewport(ev);
            if (!ray) return;

            if (s.viewportMode === 'edit_bones' && s.boneEditGroup) {
                const handles = Object.values(s.boneHandles);
                const hits = ray.intersectObjects(handles, false);
                if (hits.length) {
                    const id = hits[0].object.userData.editableId;
                    if (id) this.selectEditableBone(id);
                }
                return;
            }

            if (s.viewportMode === 'weight_paint' && ev.button === 0 && s.skinnedMeshes.length) {
                const hits = ray.intersectObjects(s.skinnedMeshes, false);
                if (hits.length) {
                    s.currentStrokeUndo = this.captureWeightSnapshot();
                    s.isPainting = true;
                    s.controls.enabled = false;
                    this.paintAtHit(hits[0]);
                }
                return;
            }

            if (s.viewportMode === 'pose' && s.bones.length) {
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

        onViewportPointerMove(ev) {
            const s = this.state;
            if (s.viewportMode !== 'weight_paint' || !s.skinnedMeshes.length || !s.renderer) return;
            const rect = s.renderer.domElement.getBoundingClientRect();
            if (ev.clientX < rect.left || ev.clientX > rect.right || ev.clientY < rect.top || ev.clientY > rect.bottom) {
                if (s.brushCursor && !s.isPainting) s.brushCursor.visible = false;
                return;
            }
            const ray = this.raycastViewport(ev);
            if (!ray) return;
            const hits = ray.intersectObjects(s.skinnedMeshes, false);
            if (hits.length) {
                const hit = hits[0];
                const info = this.computeBindHitFromPosedHit(hit);
                if (s.brushCursor && info) {
                    s.brushCursor.visible = true;
                    s.brushCursor.position.copy(hit.point).addScaledVector(info.normal, 0.004);
                    s.brushCursor.quaternion.setFromUnitVectors(new THREE.Vector3(0, 0, 1), info.normal);
                    s.brushCursor.scale.setScalar(s.wpRadius);
                }
                if (s.isPainting) {
                    this.paintAtHit(hit);
                }
            } else if (s.brushCursor) {
                s.brushCursor.visible = false;
            }
        },

        onViewportPointerUp() {
            const s = this.state;
            if (s.isPainting) {
                s.isPainting = false;
                if (s.controls) s.controls.enabled = true;
                if (s.currentStrokeUndo) {
                    s.wpUndoStack.push(s.currentStrokeUndo);
                    if (s.wpUndoStack.length > 25) s.wpUndoStack.shift();
                    s.wpRedoStack = [];
                    s.currentStrokeUndo = null;
                }
            }
        },

        onKeyDown(ev) {
            const s = this.state;
            if (s.viewportMode !== 'weight_paint') return;
            const tag = ev.target?.tagName;
            if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') return;

            if ((ev.ctrlKey || ev.metaKey) && ev.key.toLowerCase() === 'z') {
                ev.preventDefault();
                if (ev.shiftKey) this.redoWeightStroke();
                else this.undoWeightStroke();
            } else if ((ev.ctrlKey || ev.metaKey) && ev.key.toLowerCase() === 'y') {
                ev.preventDefault();
                this.redoWeightStroke();
            } else if (ev.key === '[') {
                s.wpRadius = Math.max(0.02, +(s.wpRadius - 0.02).toFixed(2));
                const sl = document.getElementById('rg-wp-radius');
                const v = document.getElementById('rg-wp-radius-val');
                if (sl) sl.value = String(s.wpRadius);
                if (v) v.textContent = s.wpRadius.toFixed(2);
                if (s.brushCursor) s.brushCursor.scale.setScalar(s.wpRadius);
            } else if (ev.key === ']') {
                s.wpRadius = Math.min(0.40, +(s.wpRadius + 0.02).toFixed(2));
                const sl = document.getElementById('rg-wp-radius');
                const v = document.getElementById('rg-wp-radius-val');
                if (sl) sl.value = String(s.wpRadius);
                if (v) v.textContent = s.wpRadius.toFixed(2);
                if (s.brushCursor) s.brushCursor.scale.setScalar(s.wpRadius);
            }
        },

        onGizmoChanged() {
            const s = this.state;
            if (s.viewportMode === 'edit_bones' && s.selectedEditableId && s.boneHandles[s.selectedEditableId]) {
                const b = s.editableBones.find((x) => x.id === s.selectedEditableId);
                const handle = s.boneHandles[s.selectedEditableId];
                if (b && handle) {
                    const p = handle.position;
                    const mirror = Boolean(document.getElementById('rg-eb-mirror')?.checked ?? true);
                    const moveCh = Boolean(document.getElementById('rg-eb-move-children')?.checked ?? true);
                    this.moveEditableBoneWithDescendants(b, [p.x, p.y, p.z], moveCh, mirror);
                }
            } else if (s.viewportMode === 'pose' && s.selectedBone) {
                this.syncBoneSliders(s.selectedBone);
            }
        },

        // ── Bone Hierarchy & Pose ────────────────────────────────────────────

        renderBoneTree() {
            const tree = document.getElementById('rg-bone-tree');
            if (!tree) return;
            const q = (document.getElementById('rg-bone-search')?.value || '').trim().toLowerCase();
            tree.innerHTML = '';

            if (this.state.viewportMode === 'edit_bones' && this.state.editableBones.length) {
                const byId = {};
                this.state.editableBones.forEach((b) => { byId[b.id] = b; });
                const depthOf = (b) => {
                    let d = 0, cur = b;
                    while (cur?.parent && byId[cur.parent] && d < 12) { d++; cur = byId[cur.parent]; }
                    return d;
                };
                this.state.editableBones.forEach((eb) => {
                    if (q && !eb.name.toLowerCase().includes(q)) return;
                    const row = document.createElement('button');
                    row.type = 'button';
                    row.className = `rg-bone-row${this.state.selectedEditableId === eb.id ? ' selected' : ''}`;
                    row.style.paddingLeft = `${8 + depthOf(eb) * 12}px`;
                    const icon = document.createElement('i');
                    icon.className = eb.isCustom ? 'fas fa-star' : 'fas fa-bone';
                    if (eb.isCustom) icon.style.color = '#f59e0b';
                    const label = document.createElement('span');
                    label.textContent = eb.name;
                    row.append(icon, label);
                    row.addEventListener('click', () => this.selectEditableBone(eb.id));
                    tree.appendChild(row);
                });
                return;
            }

            if (!this.state.bones.length) {
                tree.innerHTML = '<div class="rg-tree-empty">No skeleton bones detected. Click "Edit Bones" to preview or edit joints, then Auto-Rig.</div>';
                return;
            }

            const boneSet = new Set(this.state.bones);
            const depthOf = (b) => {
                let d = 0, p = b.parent;
                while (p && boneSet.has(p) && d < 12) { d++; p = p.parent; }
                return d;
            };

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

            if (this.state.viewportMode === 'weight_paint') {
                this.refreshWeightHeatmap();
                return;
            }

            document.getElementById('rg-bone-pose').style.display = bone ? 'flex' : 'none';
            const title = document.getElementById('rg-selected-bone-name');
            if (title) title.textContent = bone ? bone.name : 'Bone Pose';
            if (bone) {
                this.syncBoneSliders(bone);
                if (this.state.viewportMode === 'pose' && this.state.transform) {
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

        // ── Animation Playback, MMD Stress Test & .vmd Loader ────────────────

        populateAnimationUI() {
            const sel = document.getElementById('rg-anim-select');
            const play = document.getElementById('rg-anim-play');
            const stop = document.getElementById('rg-anim-stop');
            const scrub = document.getElementById('rg-anim-scrub');
            const mmdBtn = document.getElementById('rg-btn-mmd-test');
            const anims = this.state.animations || [];

            if (!sel) return;
            sel.innerHTML = '';
            if (!anims.length) {
                sel.innerHTML = '<option value="">No Embedded Animations</option>';
                sel.disabled = true;
                if (play) play.disabled = true;
                if (stop) stop.disabled = true;
                if (scrub) scrub.disabled = true;
                if (mmdBtn) mmdBtn.disabled = true;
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
            if (mmdBtn) mmdBtn.disabled = !anims.some((c) => c.name === 'MMD_StressTest');
        },

        playMmdStressTest() {
            const idx = (this.state.animations || []).findIndex((c) => c.name === 'MMD_StressTest');
            if (idx < 0) {
                window.showToast?.('Re-rig with "Bake test animations" enabled to use MMD Stress Test.', 'warn');
                return;
            }
            const sel = document.getElementById('rg-anim-select');
            if (sel) sel.value = String(idx);
            this.playClipByIndex(idx, true);
        },

        handleVmdFile(file) {
            if (!this.state.bones.length) {
                window.showToast?.('Auto-rig the character first before loading a .vmd dance file.', 'warn');
                return;
            }
            const clipName = file.name.replace(/\.vmd$/i, '') || 'MMD_Motion';
            const reader = new FileReader();
            reader.onload = (e) => {
                const b64 = arrayBufferToBase64(e.target.result);
                this.state.lastVmdBase64 = b64;
                this.state.lastVmdName = clipName;
                this.loadVmdFromBase64(b64, clipName, false);
            };
            reader.readAsArrayBuffer(file);
        },

        async loadVmdFromBase64(vmdBase64, clipName, bakeIntoGlb = false) {
            const flipZ = Boolean(document.getElementById('rg-vmd-flip')?.checked);
            this.setLoading(true, bakeIntoGlb ? 'Baking MMD .vmd animation into .GLB...' : 'Retargeting MMD .vmd keyframes...');
            try {
                const res = await fetch('/api/rigging/load-vmd', {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify({
                        asset_id: this.state.currentAssetId,
                        mesh_base64: this.state.currentAssetId ? null : this.state.currentMeshBase64,
                        name: this.state.currentName,
                        output_name: bakeIntoGlb ? this.getCustomOutputName() : null,
                        vmd_base64: vmdBase64,
                        clip_name: clipName,
                        flip_z: flipZ,
                        bake_into_glb: bakeIntoGlb,
                    }),
                });
                const data = await res.json();
                if (!res.ok) throw new Error(data.detail || 'Failed to parse .vmd motion');

                if (bakeIntoGlb && data.asset) {
                    window.showToast?.(
                        `Baked '${data.clip_info?.name || clipName}' (${data.clip_info?.matched_count || 0} tracks) into saved GLB!`,
                        'success'
                    );
                    await this.loadAssetList();
                    await this.loadMeshFromDescriptor({
                        assetId: data.asset.id,
                        url: data.asset.url,
                        name: data.asset.name,
                    });
                    return;
                }

                const clipData = data.clip;
                const tracks = [];
                (clipData.tracks || []).forEach((tr) => {
                    const flatVals = [];
                    (tr.values || []).forEach((row) => {
                        for (let k = 0; k < row.length; k++) flatVals.push(row[k]);
                    });
                    if (tr.path === 'rotation') {
                        tracks.push(new THREE.QuaternionKeyframeTrack(`${tr.bone_name}.quaternion`, tr.times, flatVals));
                    } else if (tr.path === 'translation') {
                        tracks.push(new THREE.VectorKeyframeTrack(`${tr.bone_name}.position`, tr.times, flatVals));
                    }
                });

                if (!tracks.length) {
                    window.showToast?.('No matching Japanese MMD/humanoid bones found in this .vmd file.', 'warn');
                    return;
                }

                const threeClip = new THREE.AnimationClip(clipData.name || clipName, clipData.duration || 1, tracks);
                const existingIdx = this.state.animations.findIndex((c) => c.name === threeClip.name);
                if (existingIdx >= 0) {
                    this.state.animations[existingIdx] = threeClip;
                } else {
                    this.state.animations.push(threeClip);
                }
                const targetIdx = this.state.animations.indexOf(threeClip);
                this.populateAnimationUI();
                const sel = document.getElementById('rg-anim-select');
                if (sel) sel.value = String(targetIdx);
                document.getElementById('rg-btn-bake-vmd').style.display = 'inline-flex';
                this.playClipByIndex(targetIdx, true);
                window.showToast?.(
                    `Loaded MMD '${threeClip.name}' (${clipData.matched_bones.length} matched tracks, ${threeClip.duration.toFixed(1)}s).`,
                    'success'
                );
            } catch (err) {
                window.showToast?.(`VMD error: ${err.message}`, 'error');
            } finally {
                this.setLoading(false);
            }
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

        // ── Backend Actions: Auto-Rig, Auto-Weights, Save Painted, Profile ───

        async runAutoRig(useCustomBones = false) {
            if (!this.state.currentAssetId && !this.state.currentMeshBase64) return;
            const engine = document.getElementById('rg-rig-engine')?.value || 'humanoid_fast';
            const boneNaming = document.getElementById('rg-bone-naming')?.value || 'unity_humanoid';
            const weightMode = document.getElementById('rg-weight-mode')?.value || 'geodesic';
            const bakeClips = Boolean(document.getElementById('rg-bake-clips')?.checked ?? true);
            const autoGround = Boolean(document.getElementById('rg-auto-ground')?.checked ?? true);

            const customPayload = (useCustomBones || (this.state.viewportMode === 'edit_bones' && this.state.editableBones.length))
                ? this.state.editableBones.map((b) => ({
                    id: b.id, canonical: b.canonical, name: b.name, parent: b.parent, head: b.head, tail: b.tail,
                }))
                : null;

            this.setLoading(true, `Auto-rigging (${engine})...`);
            try {
                const res = await fetch('/api/rigging/autorig', {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify({
                        asset_id: this.state.currentAssetId,
                        mesh_base64: this.state.currentAssetId ? null : this.state.currentMeshBase64,
                        name: this.state.currentName,
                        output_name: this.getCustomOutputName(),
                        engine,
                        bone_naming: boneNaming,
                        weight_mode: weightMode,
                        auto_ground: autoGround,
                        landmarks: this.state.landmarks,
                        custom_bones: customPayload,
                        bake_test_clips: bakeClips,
                    }),
                });
                const data = await res.json();
                if (!res.ok) throw new Error(data.detail || 'Auto-rigging failed');

                window.showToast?.(`Rigged with ${data.bone_count} bones!`, 'success');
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

        async runAutoWeights(method) {
            if (!this.state.currentAssetId && !this.state.currentMeshBase64) return;
            const prevBoneName = this.state.selectedBone?.name || null;
            this.setLoading(true, `Computing '${method}' skin weights...`);
            try {
                const res = await fetch('/api/rigging/auto-weights', {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify({
                        asset_id: this.state.currentAssetId,
                        mesh_base64: this.state.currentAssetId ? null : this.state.currentMeshBase64,
                        name: this.state.currentName,
                        output_name: this.getCustomOutputName(),
                        method,
                        smooth_iterations: 3,
                    }),
                });
                const data = await res.json();
                if (!res.ok) throw new Error(data.detail || 'Auto-weight computation failed');

                window.showToast?.(`Applied '${method}' automatic weights!`, 'success');
                await this.loadAssetList();
                await this.loadMeshFromDescriptor(
                    { assetId: data.asset.id, url: data.asset.url, name: data.asset.name },
                    null
                );
                if (prevBoneName && this.state.boneMap[prevBoneName]) {
                    this.state.selectedBone = this.state.boneMap[prevBoneName];
                }
                this.setViewportMode('weight_paint');
            } catch (err) {
                window.showToast?.(`Auto-weight failed: ${err.message}`, 'error');
            } finally {
                this.setLoading(false);
            }
        },

        async savePaintedWeights() {
            const s = this.state;
            if (!s.skinnedMeshes.length) return;
            const prevBoneName = s.selectedBone?.name || null;
            this.setLoading(true, 'Baking painted weights into .GLB...');
            try {
                const primitives = s.skinnedMeshes.map((mesh, idx) => {
                    const jAttr = mesh.geometry.attributes.skinIndex;
                    const wAttr = mesh.geometry.attributes.skinWeight;
                    const n = mesh.geometry.attributes.position.count;
                    const jU16 = new Uint16Array(n * 4);
                    const wF32 = new Float32Array(n * 4);
                    for (let i = 0; i < n; i++) {
                        const o = i * 4;
                        jU16[o] = jAttr.getX(i); jU16[o + 1] = jAttr.getY(i); jU16[o + 2] = jAttr.getZ(i); jU16[o + 3] = jAttr.getW(i);
                        wF32[o] = wAttr.getX(i); wF32[o + 1] = wAttr.getY(i); wF32[o + 2] = wAttr.getZ(i); wF32[o + 3] = wAttr.getW(i);
                    }
                    return {
                        primitive_index: idx,
                        joints_u16_b64: arrayBufferToBase64(jU16.buffer),
                        weights_f32_b64: arrayBufferToBase64(wF32.buffer),
                    };
                });

                const res = await fetch('/api/rigging/save-weights', {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify({
                        asset_id: s.currentAssetId,
                        mesh_base64: s.currentAssetId ? null : s.currentMeshBase64,
                        name: s.currentName,
                        output_name: this.getCustomOutputName(),
                        primitives,
                    }),
                });
                const data = await res.json();
                if (!res.ok) throw new Error(data.detail || 'Save failed');

                window.showToast?.('Saved painted skin weights into Asset Library!', 'success');
                await this.loadAssetList();
                await this.loadMeshFromDescriptor(
                    { assetId: data.asset.id, url: data.asset.url, name: data.asset.name },
                    null
                );
                if (prevBoneName && this.state.boneMap[prevBoneName]) {
                    this.state.selectedBone = this.state.boneMap[prevBoneName];
                }
                this.setViewportMode('weight_paint');
            } catch (err) {
                window.showToast?.(`Could not save weights: ${err.message}`, 'error');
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
                        output_name: this.getCustomOutputName(),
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
            const rep = data.report || {};
            const links = [];
            (data.lods || []).forEach((l) => {
                links.push(`<a class="rg-export-link" href="${escHtml(l.url)}" download="${escHtml(l.name)}.glb"><i class="fas fa-cube"></i> ${escHtml(l.lod || 'GLB')}</a>`);
            });
            if (data.fbx_asset) {
                links.push(`<a class="rg-export-link" href="${escHtml(data.fbx_asset.url)}" download="${escHtml(data.fbx_asset.name)}.fbx"><i class="fas fa-file-export"></i> FBX</a>`);
            }
            (data.textures || []).forEach((t) => {
                links.push(`<a class="rg-export-link" href="${escHtml(t.url)}" download="${escHtml(t.filename)}"><i class="fas fa-image"></i> ${escHtml(t.filename)}</a>`);
            });
            const warns = (rep.warnings || []).map((w) => `<div style="color:#fcd34d;font-size:0.68rem;">• ${escHtml(w)}</div>`).join('');
            box.innerHTML = `
                <div style="font-weight:700; color:${rep.passed ? '#6ee7b7' : '#fcd34d'};">
                    ${escHtml(rep.profile_name)} — ${rep.passed ? 'Budget Passed' : 'Check Warnings'}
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
                    <div><span>Size (m)</span><strong>${escHtml(sz)}</strong></div>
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
