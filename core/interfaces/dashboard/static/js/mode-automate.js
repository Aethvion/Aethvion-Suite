/**
 * mode-automate.js
 * Aethvion Suite — Automate: node-editor workspace
 *
 * Fully isolated — does not share state with any other feature module.
 * All API calls go to /api/automate/*, which is equally isolated.
 *
 * Architecture:
 *   • Left sidebar  — saved workflow list
 *   • Canvas        — infinite canvas with pan (middle-mouse/alt-drag) + zoom (wheel)
 *   • Right palette — draggable node types, click to insert
 *   • Bottom panel  — slides up to show properties of the selected node
 *   • SVG overlay   — bezier connection curves rendered inside canvas-inner
 */
(function () {
    'use strict';

    // Constants
    const MIN_SCALE    = 0.12;
    const MAX_SCALE    = 3.5;
    const ZOOM_STEP    = 0.12;
    const NODE_WIDTH   = 230;    // matches CSS .at-node width
    const NODE_H_EST   = 90;     // estimated height for fit-to-screen
    const BEZIER_MIN_CP = 70;    // minimum bezier control-point offset

    const SCHEDULE_RULES = [
        { value: 'once',             label: 'Once (at date/time)',      hasParam: false },
        { value: 'every_minute',     label: 'Every minute',             hasParam: false },
        { value: 'every_x_minutes',  label: 'Every X minutes',          hasParam: true,  paramLabel: 'Minutes' },
        { value: 'every_hour',       label: 'Every hour',               hasParam: false },
        { value: 'every_x_hours',    label: 'Every X hours',            hasParam: true,  paramLabel: 'Hours' },
        { value: 'every_day',        label: 'Every day',                hasParam: false },
        { value: 'every_x_days',     label: 'Every X days',             hasParam: true,  paramLabel: 'Days' },
        { value: 'every_week',       label: 'Every week (same day)',     hasParam: false },
        { value: 'every_monday',     label: 'Every Monday',             hasParam: false },
        { value: 'every_tuesday',    label: 'Every Tuesday',            hasParam: false },
        { value: 'every_wednesday',  label: 'Every Wednesday',          hasParam: false },
        { value: 'every_thursday',   label: 'Every Thursday',           hasParam: false },
        { value: 'every_friday',     label: 'Every Friday',             hasParam: false },
        { value: 'every_saturday',   label: 'Every Saturday',           hasParam: false },
        { value: 'every_sunday',     label: 'Every Sunday',             hasParam: false },
        { value: 'every_weekday',    label: 'Every weekday (Mon–Fri)',   hasParam: false },
        { value: 'every_weekend',    label: 'Every weekend (Sat–Sun)',   hasParam: false },
    ];

    // State
    let _nodeTypes      = [];   // [{ type, label, category, icon, color, inputs, outputs, properties }]
    let _availModels    = [];   // [{ id, provider_id, provider_name, label, description }]
    let _modelsBySource = {};   // cache: source-url → model list
    let _workflows   = [];   // [{ id, name, node_count, updated }]
    let _active      = null; // { id, name, nodes:[], connections:[] }  — full workflow
    let _selNodeId   = null; // primary selected node id
    let _selNodeIds  = new Set(); // multi-selected node IDs
    let _selConnId   = null; // selected connection id
    let _marquee     = null; // marquee drag selection: { startCX, startCY, el, isShift, initialSelection, nodeBounds, didDrag }
    let _suppressCanvasClick = false; // suppresses synthetic click after drag / marquee
    let _dragging    = null; // { startCX, startCY, nodes: [{ nodeId, startNX, startNY }] }
    let _panning     = null; // { startCX, startCY, startVX, startVY }
    let _resizingPlate = null; // { plateId, handle, startCX, startCY, startPW, startPH, snapshot }
    let _pending     = null; // { nodeId, portName, portType:'output' }
    let _dirty       = false;
    let _zTopNormal  = 50;   // z-index counter for normal raised nodes
    let _zTopPlates  = 2;    // z-index counter for plate raised nodes
    let _placeOffset = 0;    // stagger offset for newly added nodes
    let _eventsWired = false;// guard for singleton event wiring
    let _view        = { x: 0, y: 0, scale: 1 };
    let _sidebarPage   = 'workflows'; // 'workflows' | 'inspector' | 'results' | 'pubvars'
    let _nodeSelected  = false;       // whether inspector currently shows a node
    let _lastExecData  = null;        // most recent workflow execution result
    let _selTriggerId  = null;        // null = run all triggers; string = specific trigger node id

    // Undo / Redo History State
    let _undoStack       = [];   // snapshots: [{ nodes, connections, selNodeId, selConnId, description }]
    let _redoStack       = [];
    let _isHistoryAction = false;
    let _preDragSnapshot = null;
    let _prePropSnapshot = null;
    const MAX_HISTORY    = 40;

    // Spotlight Quick-Add State
    let _lastMouseX           = null;
    let _lastMouseY           = null;
    let _spotlightActiveIndex = 0;
    let _spotlightItems       = [];
    let _spotlightSpawnCoords = null; // { canvasX, canvasY }
    let _currentSpotlightCat  = 'all';

    // Workflow Management & Filtering
    let _wfFilter             = 'all'; // 'all' | 'active' | 'draft'
    let _wfSearchQuery        = '';

    // Mini-Map & Health Validator (Item 5)
    let _minimapCollapsed     = false;
    let _minimapDragging      = false;
    let _minimapBounds        = null; // { minX, minY, maxX, maxY, scale, offsetX, offsetY }
    let _lastHealthReport     = null;

    // Nav page metadata
    var _NAV_META = {
        workflows: { label: 'Workflows',        icon: 'fa-bolt'        },
        inspector: { label: 'Inspector',        icon: 'fa-sliders'     },
        results:   { label: 'Results',          icon: 'fa-chart-bar'   },
        pubvars:   { label: 'Public Variables', icon: 'fa-dollar-sign' },
    };

    // DOM refs
    let _e = {}; // filled by _init

    //  Initialisation

    function _init() {
        _e = {
            wfLabel:       _$('at-wf-label'),
            wfRenameBtn:   _$('at-wf-rename-btn'),
            btnNew:        _$('at-btn-new'),
            btnSave:       _$('at-btn-save'),
            btnUndo:       _$('at-btn-undo'),
            btnRedo:       _$('at-btn-redo'),
            btnDelete:     _$('at-btn-delete'),
            btnRun:            _$('at-btn-run'),
            triggerDrop:       _$('at-trigger-drop'),
            triggerDropBtn:    _$('at-trigger-drop-btn'),
            triggerDropMenu:   _$('at-trigger-drop-menu'),
            triggerDropLabel:  _$('at-trigger-drop-label'),
            btnResetView:      _$('at-btn-reset-view'),
            btnFit:        _$('at-btn-fit'),
            btnZoomIn:     _$('at-btn-zoom-in'),
            btnZoomOut:    _$('at-btn-zoom-out'),
            zoomLabel:     _$('at-zoom-label'),
            sidebarAdd:    _$('at-sidebar-add'),
            wfList:        _$('at-wf-list'),
            wfEmpty:       _$('at-wf-empty'),
            wfCreateFirst: _$('at-wf-create-first'),
            // Active Workflows & Management
            wfActivePill:         _$('at-wf-active-pill'),
            wfActiveText:         _$('at-wf-active-text'),
            activeWfWrap:         _$('at-active-wf-wrap'),
            activeWfBtn:          _$('at-active-wf-btn'),
            activeWfCount:        _$('at-active-wf-count'),
            activeWfDropdown:     _$('at-active-wf-dropdown'),
            activeWfDropdownList: _$('at-active-wf-dropdown-list'),
            wfSearchInput:        _$('at-wf-search'),
            wfFilterTabs:         _$('at-wf-filter-tabs'),
            canvas:        _$('at-canvas'),
            canvasEmpty:   _$('at-canvas-empty'),
            canvasNewBtn:  _$('at-canvas-new-btn'),
            canvasInner:   _$('at-canvas-inner'),
            svg:           _$('at-svg'),
            paletteSearch:  _$('at-palette-search'),
            paletteList:    _$('at-palette-list'),
            explorer:       _$('at-explorer'),
            inspector:      _$('at-inspector'),
            pubvars:        _$('at-pubvars'),
            pubvarsBody:    _$('at-pubvars-body'),
            // Sidebar nav dropdown
            sidebarNav:         _$('at-sidebar-nav'),
            sidebarNavBtn:      _$('at-sidebar-nav-btn'),
            sidebarNavMenu:     _$('at-sidebar-nav-menu'),
            navIcon:            _$('at-nav-icon'),
            navLabel:           _$('at-nav-label'),
            navChevron:         _$('at-nav-chevron'),
            navResultsDot:      _$('at-nav-results-dot'),
            navPubvarsCount:    _$('at-nav-pubvars-count'),
            inspectorIcon:  _$('at-inspector-icon'),
            inspectorTitle: _$('at-inspector-title'),
            inspectorBody:  _$('at-inspector-body'),
            inspectorNone:  _$('at-inspector-none'),
            inspectorClose:      _$('at-inspector-close'),
            // Multi-selection ribbon
            msRibbon:        _$('at-multiselect-ribbon'),
            msCountText:     _$('at-ms-count-text'),
            msBtnGroup:      _$('at-ms-group'),
            msBtnUngroup:    _$('at-ms-ungroup'),
            msBtnAlignLeft:  _$('at-ms-align-left'),
            msBtnAlignTop:   _$('at-ms-align-top'),
            msBtnDistH:      _$('at-ms-dist-h'),
            msBtnDistV:      _$('at-ms-dist-v'),
            msBtnDuplicate:  _$('at-ms-duplicate'),
            msBtnDelete:     _$('at-ms-delete'),
            // Spotlight Quick-Add
            spotlightOverlay: _$('at-spotlight-overlay'),
            spotlightModal:   _$('at-spotlight-modal'),
            spotlightInput:   _$('at-spotlight-input'),
            spotlightCats:    _$('at-spotlight-cats'),
            spotlightList:    _$('at-spotlight-list'),
            spotlightCount:   _$('at-spotlight-results-count'),
            // Health Validator & Mini-Map (Item 5)
            btnHealth:          _$('at-btn-health'),
            healthText:         _$('at-health-text'),
            healthOverlay:      _$('at-health-overlay'),
            healthClose:        _$('at-health-close'),
            healthScoreCard:    _$('at-health-score-card'),
            healthScoreCircle:  _$('at-health-score-circle'),
            healthScoreTitle:   _$('at-health-score-title'),
            healthScoreDesc:    _$('at-health-score-desc'),
            healthIssuesList:   _$('at-health-issues-list'),
            healthRecheck:      _$('at-health-recheck'),
            btnMinimap:         _$('at-btn-minimap'),
            minimap:            _$('at-minimap'),
            minimapCanvas:      _$('at-minimap-canvas'),
            minimapViewport:    _$('at-minimap-viewport'),
            minimapToggle:      _$('at-minimap-toggle'),
            toast:          _$('at-toast'),
            // Port tooltip
            portTooltip:    _$('at-port-tooltip'),
            ptDir:          _$('at-pt-dir'),
            ptLabel:        _$('at-pt-label'),
            ptDesc:         _$('at-pt-desc'),
            // Examples modal
            btnExamples:        _$('at-btn-examples'),
            examplesOverlay:    _$('at-examples-overlay'),
            examplesGrid:       _$('at-examples-grid'),
            examplesClose:      _$('at-examples-close'),
            // Share modal
            btnShare:           _$('at-btn-share'),
            shareOverlay:       _$('at-share-overlay'),
            shareCode:          _$('at-share-code'),
            shareClose:         _$('at-share-close'),
            shareCopyBtn:       _$('at-share-copy-btn'),
            // Import modal
            btnImport:          _$('at-btn-import'),
            importOverlay:      _$('at-import-overlay'),
            importClose:        _$('at-import-close'),
            importFileBtn:      _$('at-import-file-btn'),
            importFileInput:    _$('at-import-file-input'),
            importCodeInput:    _$('at-import-code-input'),
            importCodeBtn:      _$('at-import-code-btn'),
            // Export button
            btnExport:          _$('at-btn-export'),
            // Compile modal
            btnCompile:            _$('at-btn-compile'),
            viewGraph:          _$('at-view-graph'),
            viewInterface:      _$('at-view-interface'),
            interfaceWrap:      _$('at-interface-wrap'),
            interfaceContainer: _$('at-interface-container'),
            compileOverlay:        _$('at-compile-overlay'),
            compileClose:          _$('at-compile-close'),
            compileBtn:            _$('at-compile-btn'),
            compilePkgs:           _$('at-compile-packages'),
            compileApiKeyRow:      _$('at-compile-apikey-row'),
            compileApiKey:         _$('at-compile-apikey'),
            compileSnapshotRow:    _$('at-compile-snapshot-row'),
            compileSnapshot:       _$('at-compile-snapshot'),
            compileSnapshotDesc:   _$('at-compile-snapshot-desc'),
            compileStatus:         _$('at-compile-status'),
            compileStatusText:     _$('at-compile-status-text'),
            compileWarn:           _$('at-compile-warn'),
            compileWarnText:       _$('at-compile-warn-text'),
        };

        // Load data then render
        _refreshData();

        if (!_eventsWired) {
            _wireEvents();
            _eventsWired = true;
        }
        _updateToolbar();
    }

    function _refreshData() {
        return Promise.all([_apiFetchNodeTypes(), _apiFetchWorkflows(), _apiFetchModels()]).then(function () {
            _renderPalette(null);
            _renderWfList();
        }).catch(function (err) {
            console.error('[Automate] Load failed:', err);
            _toast('Failed to load Automate data.', true);
        });
    }

    function _$(id) { return document.getElementById(id); }

    //  API helpers

    async function _apiFetchNodeTypes() {
        const r = await fetch('/api/automate/node-types');
        if (!r.ok) throw new Error('node-types ' + r.status);
        const d = await r.json();
        _nodeTypes = d.node_types || [];
    }

    async function _apiFetchWorkflows() {
        const r = await fetch('/api/automate/workflows');
        if (!r.ok) throw new Error('workflows ' + r.status);
        const d = await r.json();
        _workflows = d.workflows || [];
    }

    async function _apiFetchModels(source) {
        const url = source || '/api/automate/models';
        if (_modelsBySource[url]) return _modelsBySource[url];
        try {
            const r = await fetch(url);
            if (!r.ok) return [];
            const d = await r.json();
            const list = d.models || [];
            _modelsBySource[url] = list;
            if (!source) _availModels = list;
            return list;
        } catch (_) { return []; }
    }

    async function _apiFetchAethvionDBs() {
        try {
            const r = await fetch('/api/automate/aethviondb/databases');
            if (!r.ok) return ['default'];
            const d = await r.json();
            return (d.databases && d.databases.length) ? d.databases : ['default'];
        } catch (_) { return ['default']; }
    }

    async function _apiFetchAethvionSnaps(dbName) {
        if (!dbName) return [];
        try {
            const r = await fetch('/api/automate/aethviondb/snapshots?db=' + encodeURIComponent(dbName));
            if (!r.ok) return [];
            const d = await r.json();
            return d.snapshots || [];
        } catch (_) { return []; }
    }

    async function _apiFetchCompanions() {
        try {
            const r = await fetch('/api/companion-creator/all');
            if (!r.ok) return [];
            const d = await r.json();
            return (d.companions || []).map(function (c) {
                return { id: c.id, label: c.name || c.id };
            });
        } catch (_) { return []; }
    }

    async function _apiTestNode(node, inputData) {
        const r = await fetch('/api/automate/node/test', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ node: node, input_data: inputData || '' }),
        });
        return r.json();
    }

    async function _apiGetWorkflow(id) {
        const r = await fetch('/api/automate/workflows/' + id);
        if (!r.ok) throw new Error('get-workflow ' + r.status);
        return (await r.json()).workflow;
    }

    async function _apiCreateWorkflow(name) {
        const r = await fetch('/api/automate/workflows', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ name: name, nodes: [], connections: [] }),
        });
        if (!r.ok) throw new Error('create-workflow ' + r.status);
        return (await r.json()).workflow;
    }

    async function _apiSaveWorkflow() {
        if (!_active) return;
        const r = await fetch('/api/automate/workflows/' + _active.id, {
            method: 'PUT',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
                name: _active.name,
                active: !!_active.active,
                nodes: _active.nodes,
                connections: _active.connections,
                viewport: { x: _view.x, y: _view.y, scale: _view.scale },
            }),
        });
        if (!r.ok) throw new Error('save-workflow ' + r.status);
        _dirty = false;
        _updateToolbar();
        _updateActiveWorkflowsUI();
        _toast('Workflow saved.');
    }

    async function _apiToggleActiveWorkflow(wfId) {
        try {
            const res = await fetch('/api/automate/workflows/' + wfId + '/toggle-active', {
                method: 'PATCH'
            });
            if (!res.ok) throw new Error('Failed to toggle workflow');
            const data = await res.json();
            const target = _workflows.find(function (w) { return w.id === wfId; });
            if (target) target.active = data.active;
            if (_active && _active.id === wfId) {
                _active.active = data.active;
            }
            _renderWfList();
            _updateActiveWorkflowsUI();
            _toast('Workflow ' + (data.active ? 'activated' : 'set to draft'));
        } catch (err) {
            _toast('Error toggling workflow: ' + err.message, true);
        }
    }

    async function _apiDuplicateWorkflow(wfId) {
        try {
            const res = await fetch('/api/automate/workflows/' + wfId + '/duplicate', {
                method: 'POST'
            });
            if (!res.ok) throw new Error('Failed to duplicate workflow');
            const data = await res.json();
            await _apiFetchWorkflows();
            if (data && data.workflow && data.workflow.id) {
                _openWorkflow(data.workflow.id);
                _toast('Workflow duplicated: ' + data.workflow.name);
            }
        } catch (err) {
            _toast('Error duplicating workflow: ' + err.message, true);
        }
    }

    async function _apiDeleteWorkflowById(wfId, wfName) {
        const ok = confirm('Delete "' + (wfName || 'this workflow') + '"? This cannot be undone.');
        if (!ok) return;
        try {
            const r = await fetch('/api/automate/workflows/' + wfId, { method: 'DELETE' });
            if (!r.ok) throw new Error('delete-workflow ' + r.status);
            _workflows = _workflows.filter(function (w) { return w.id !== wfId; });
            if (_active && _active.id === wfId) {
                _active = null;
                _showEmpty();
            }
            _renderWfList();
            _updateToolbar();
            _updateActiveWorkflowsUI();
            _toast('Workflow deleted.');
        } catch (err) {
            _toast('Failed to delete workflow: ' + err.message, true);
        }
    }

    async function _apiDeleteWorkflow() {
        if (!_active) return;
        const ok = confirm('Delete "' + _active.name + '"? This cannot be undone.');
        if (!ok) return;
        const r = await fetch('/api/automate/workflows/' + _active.id, { method: 'DELETE' });
        if (!r.ok) throw new Error('delete-workflow ' + r.status);
        const id = _active.id;
        _active = null;
        _workflows = _workflows.filter(function (w) { return w.id !== id; });
        _renderWfList();
        _showEmpty();
        _updateToolbar();
    }

    // Examples / Export / Import / Share API calls

    async function _apiListExamples() {
        const r = await fetch('/api/automate/examples');
        if (!r.ok) throw new Error('list-examples ' + r.status);
        return (await r.json()).examples || [];
    }

    async function _apiLoadExample(exampleId) {
        const r = await fetch('/api/automate/examples/' + exampleId + '/load', { method: 'POST' });
        if (!r.ok) throw new Error('load-example ' + r.status);
        return (await r.json()).workflow;
    }

    function _apiExportWorkflow() {
        if (!_active) return;
        // Trigger browser download via a temporary link
        var a = document.createElement('a');
        a.href = '/api/automate/workflows/' + _active.id + '/export';
        a.download = '';
        document.body.appendChild(a);
        a.click();
        document.body.removeChild(a);
    }

    async function _apiImportWorkflowData(wfData) {
        const r = await fetch('/api/automate/workflows/import', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ workflow: wfData }),
        });
        if (!r.ok) throw new Error('import-workflow ' + r.status);
        return (await r.json()).workflow;
    }

    async function _apiShareWorkflow() {
        if (!_active) return null;
        const r = await fetch('/api/automate/workflows/' + _active.id + '/share', { method: 'POST' });
        if (!r.ok) throw new Error('share-workflow ' + r.status);
        return (await r.json()).code;
    }

    async function _apiGetSharedWorkflow(code) {
        const r = await fetch('/api/automate/share/' + code.toUpperCase());
        if (!r.ok) throw new Error('get-share ' + r.status);
        return (await r.json()).workflow;
    }

    // Examples modal

    function _openExamplesModal() {
        _e.examplesGrid.innerHTML =
            '<div style="grid-column:1/-1;text-align:center;padding:2rem;color:var(--text-muted,#64748b);font-size:0.8rem;">' +
            '<i class="fas fa-spinner fa-spin"></i> Loading…</div>';
        _e.examplesOverlay.style.display = '';
        _apiListExamples().then(function (examples) {
            _e.examplesGrid.innerHTML = '';
            if (examples.length === 0) {
                _e.examplesGrid.innerHTML =
                    '<div style="grid-column:1/-1;text-align:center;padding:2rem;color:var(--text-muted,#64748b);">No examples found.</div>';
                return;
            }
            examples.forEach(function (ex) {
                var card = document.createElement('div');
                card.className = 'at-example-card';
                var tagsHtml = (ex.tags || []).map(function (t) {
                    return '<span class="at-example-tag">' + _esc(t) + '</span>';
                }).join('');
                card.innerHTML =
                    '<div class="at-example-card-name">' + _esc(ex.name) + '</div>' +
                    '<div class="at-example-card-desc">' + _esc(ex.description || '') + '</div>' +
                    '<div class="at-example-card-meta">' +
                    '  <span class="at-example-card-nodes"><i class="fas fa-circle-nodes"></i> ' +
                         _esc(String(ex.node_count || 0)) + ' nodes</span>' +
                    '  <div class="at-example-card-tags">' + tagsHtml + '</div>' +
                    '</div>';
                card.addEventListener('click', function () { _doLoadExample(ex.id, ex.name); });
                _e.examplesGrid.appendChild(card);
            });
        }).catch(function (e) {
            _e.examplesGrid.innerHTML =
                '<div style="grid-column:1/-1;text-align:center;padding:2rem;color:#f87171;">Failed to load examples.</div>';
            console.error('[Automate]', e);
        });
    }

    function _closeExamplesModal() {
        _e.examplesOverlay.style.display = 'none';
    }

    function _doLoadExample(exampleId, exampleName) {
        _closeExamplesModal();
        _apiLoadExample(exampleId).then(function (wf) {
            _workflows.unshift({ id: wf.id, name: wf.name, node_count: wf.nodes.length, updated: wf.updated });
            _renderWfList();
            _openWorkflow(wf.id);
            _toast('Loaded "' + (exampleName || wf.name) + '".');
        }).catch(function (e) {
            _toast('Failed to load example.', true);
            console.error('[Automate]', e);
        });
    }

    // Compile modal

    function _openCompileModal() {
        if (!_active) return;
        if (_e.compileWarn) _e.compileWarn.style.display = 'none';
        if (_e.compileStatus) _e.compileStatus.style.display = 'none';
        if (_e.compileBtn) _e.compileBtn.disabled = false;

        // Reset conditional options to hidden while we fetch compile-info
        if (_e.compileApiKeyRow)   _e.compileApiKeyRow.style.display   = 'none';
        if (_e.compileSnapshotRow) _e.compileSnapshotRow.style.display = 'none';

        _e.compileOverlay.style.display = '';

        // Fetch compile-info to conditionally show relevant options
        fetch('/api/automate/workflows/' + _active.id + '/compile-info')
            .then(function (r) { return r.ok ? r.json() : null; })
            .then(function (info) {
                if (!info) return;

                // API key option — only relevant when workflow uses AI / keyed nodes
                if (_e.compileApiKeyRow) {
                    _e.compileApiKeyRow.style.display = info.needs_api_key ? '' : 'none';
                }

                // Snapshot option — only when workflow has snapshot_search nodes
                if (_e.compileSnapshotRow) {
                    _e.compileSnapshotRow.style.display = info.has_snapshot_nodes ? '' : 'none';
                    if (info.has_snapshot_nodes && _e.compileSnapshotDesc && info.snapshot_info && info.snapshot_info.length) {
                        // Build a concise description: "snapshot_name (X KB)" per unique snapshot
                        var parts = info.snapshot_info.map(function (s) {
                            return '“' + s.snap_name + '” – ' + s.size_display
                                + ' (db: ' + s.db + ')';
                        });
                        _e.compileSnapshotDesc.textContent =
                            'Bundles the snapshot ' + parts.join(', ') +
                            ' so the workflow runs offline without a live Aethvion Suite connection.';
                    }
                }
            })
            .catch(function () { /* silently ignore — options stay hidden */ });
    }

    function _closeCompileModal() {
        _e.compileOverlay.style.display = 'none';
    }

    function _doCompile() {
        if (!_active) return;
        var includePkgs      = _e.compilePkgs      ? _e.compilePkgs.checked      : true;
        var includeApiKey    = _e.compileApiKey    ? _e.compileApiKey.checked    : false;
        var includeSnapshot  = _e.compileSnapshot  ? _e.compileSnapshot.checked  : false;

        // Show spinner, disable button
        if (_e.compileStatus) {
            _e.compileStatus.style.display = '';
            _e.compileStatusText.textContent = includePkgs
                ? 'Compiling and downloading packages (may take a minute)…'
                : 'Compiling…';
        }
        if (_e.compileBtn) _e.compileBtn.disabled = true;
        if (_e.compileWarn) _e.compileWarn.style.display = 'none';

        // Auto-save first
        var doCompile = function () {
            fetch('/api/automate/workflows/' + _active.id + '/compile', {
                method:  'POST',
                headers: { 'Content-Type': 'application/json' },
                body:    JSON.stringify({
                    include_packages: includePkgs,
                    include_api_key:  includeApiKey,
                    include_snapshot: includeSnapshot,
                }),
            }).then(function (resp) {
                if (!resp.ok) {
                    return resp.json().then(function (j) {
                        throw new Error(j.detail || 'Compile failed');
                    });
                }
                // Trigger download
                var warnings = resp.headers.get('X-Compile-Warnings') || '';
                return resp.blob().then(function (blob) {
                    var wfName = _workflows.find(function (w) { return w.id === _active.id; });
                    var filename = (wfName ? wfName.name.replace(/[^\w\-]/g, '_') : 'workflow') + '_standalone.zip';
                    var url = URL.createObjectURL(blob);
                    var a = document.createElement('a');
                    a.href = url; a.download = filename;
                    document.body.appendChild(a); a.click();
                    document.body.removeChild(a);
                    URL.revokeObjectURL(url);
                    // Done
                    if (_e.compileStatus) _e.compileStatus.style.display = 'none';
                    if (_e.compileBtn) _e.compileBtn.disabled = false;
                    if (warnings) {
                        if (_e.compileWarn) {
                            _e.compileWarn.style.display = '';
                            _e.compileWarnText.textContent = warnings;
                        }
                    } else {
                        _toast('Bundle downloaded!');
                        _closeCompileModal();
                    }
                });
            }).catch(function (err) {
                if (_e.compileStatus) _e.compileStatus.style.display = 'none';
                if (_e.compileBtn) _e.compileBtn.disabled = false;
                if (_e.compileWarn) {
                    _e.compileWarn.style.display = '';
                    _e.compileWarnText.textContent = 'Error: ' + err.message;
                }
                console.error('[Automate] compile error:', err);
            });
        };

        // Save first if dirty
        if (_dirty && _active && _active.id) {
            _apiSaveWorkflow().then(doCompile).catch(doCompile);
        } else {
            doCompile();
        }
    }

    // Share modal

    function _openShareModal(code) {
        _e.shareCode.textContent = code;
        _e.shareOverlay.style.display = '';
    }

    function _closeShareModal() {
        _e.shareOverlay.style.display = 'none';
    }

    function _doShare() {
        if (!_active) return;
        // Auto-save first so the shared version is current
        var doShare = function () {
            _apiShareWorkflow().then(function (code) {
                _openShareModal(code);
            }).catch(function (e) {
                _toast('Failed to generate share code.', true);
                console.error('[Automate]', e);
            });
        };
        if (_dirty) {
            _apiSaveWorkflow().then(doShare).catch(doShare);
        } else {
            doShare();
        }
    }

    // Import modal

    function _openImportModal() {
        // Reset to file tab
        _setImportTab('file');
        if (_e.importCodeInput) _e.importCodeInput.value = '';
        _e.importOverlay.style.display = '';
    }

    function _closeImportModal() {
        _e.importOverlay.style.display = 'none';
    }

    function _setImportTab(tab) {
        var fileSec = document.getElementById('at-import-file-section');
        var codeSec = document.getElementById('at-import-code-section');
        var tabs    = document.querySelectorAll('.at-import-tab');
        tabs.forEach(function (t) {
            t.classList.toggle('active', t.dataset.importTab === tab);
        });
        if (fileSec) fileSec.style.display = tab === 'file' ? '' : 'none';
        if (codeSec) codeSec.style.display = tab === 'code' ? '' : 'none';
    }

    function _doImportFile(file) {
        if (!file) return;
        var reader = new FileReader();
        reader.onload = function (ev) {
            try {
                var wfData = JSON.parse(ev.target.result);
                _apiImportWorkflowData(wfData).then(function (wf) {
                    _closeImportModal();
                    _workflows.unshift({ id: wf.id, name: wf.name, node_count: (wf.nodes || []).length, updated: wf.updated });
                    _renderWfList();
                    _openWorkflow(wf.id);
                    _toast('Imported "' + wf.name + '".');
                }).catch(function (e) {
                    _toast('Import failed: ' + e.message, true);
                    console.error('[Automate]', e);
                });
            } catch (_) {
                _toast('Invalid JSON file.', true);
            }
        };
        reader.readAsText(file);
    }

    function _doImportByCode() {
        var code = (_e.importCodeInput && _e.importCodeInput.value || '').trim().toUpperCase();
        if (code.length < 4) { _toast('Enter a valid share code.', true); return; }
        _apiGetSharedWorkflow(code).then(function (wfData) {
            return _apiImportWorkflowData(wfData);
        }).then(function (wf) {
            _closeImportModal();
            _workflows.unshift({ id: wf.id, name: wf.name, node_count: (wf.nodes || []).length, updated: wf.updated });
            _renderWfList();
            _openWorkflow(wf.id);
            _toast('Imported "' + wf.name + '".');
        }).catch(function (e) {
            _toast('Could not load share code. Check it and try again.', true);
            console.error('[Automate]', e);
        });
    }

    //  Trigger reachability (mirrors the three-phase Python algorithm)

    /**
     * Returns a Set of node IDs that would be executed if triggerId fires.
     * Phase 1: forward BFS from triggerId.
     * Phase 2: forward BFS from every OTHER trigger → "other territory".
     * Phase 3: backward BFS from phase-1 set, skipping trigger nodes and
     *          anything in other territory.
     */
    function _computeReachableFromTrigger(triggerId) {
        if (!_active) return new Set();
        var nodes = _active.nodes;
        var conns = _active.connections || [];

        var fwd = {}, rev = {};
        nodes.forEach(function (n) { fwd[n.id] = []; rev[n.id] = []; });
        conns.forEach(function (c) {
            var s = c.sourceNodeId, t = c.targetNodeId;
            if (fwd[s] && rev[t]) { fwd[s].push(t); rev[t].push(s); }
        });

        var allTriggers = nodes
            .filter(function (n) { return n.type && n.type.startsWith('trigger.'); })
            .map(function (n) { return n.id; });

        function forwardBFS(seeds) {
            var visited = new Set(seeds);
            var queue   = seeds.slice();
            while (queue.length) {
                var nid = queue.shift();
                (fwd[nid] || []).forEach(function (nx) {
                    if (!visited.has(nx)) { visited.add(nx); queue.push(nx); }
                });
            }
            return visited;
        }

        // Phase 1
        var forward = forwardBFS([triggerId]);

        // Phase 2 — other territory
        var otherTerritory = new Set();
        allTriggers.forEach(function (t) {
            if (t !== triggerId) {
                forwardBFS([t]).forEach(function (nid) { otherTerritory.add(nid); });
            }
        });

        // Phase 3 — backward, blocked by triggers + other territory
        var triggerSet = new Set(allTriggers);
        var blocked    = new Set([...triggerSet, ...otherTerritory]);
        var reachable  = new Set(forward);
        var queue      = [...forward].filter(function (nid) { return !triggerSet.has(nid); });
        while (queue.length) {
            var nid = queue.shift();
            (rev[nid] || []).forEach(function (up) {
                if (!reachable.has(up) && !blocked.has(up)) {
                    reachable.add(up);
                    queue.push(up);
                }
            });
        }
        return reachable;
    }

    /** Highlight nodes reachable from triggerId; dim everything else. */
    function _applyTriggerHighlight(triggerId) {
        _clearTriggerHighlight();
        if (!triggerId || !_e.canvasInner) return;
        var reachable = _computeReachableFromTrigger(triggerId);
        _e.canvasInner.querySelectorAll('.at-node').forEach(function (el) {
            var nid = el.dataset.nodeId;
            var targetNode = _active && _active.nodes.find(function (n) { return n.id === nid; });
            if (targetNode && targetNode.type === 'ui.plate') {
                return; // Plate containers are visual groups and should never be dimmed
            }
            if (reachable.has(nid)) {
                el.classList.add('at-trigger-highlight');
            } else {
                el.classList.add('at-trigger-dimmed');
            }
        });
    }

    /** Remove trigger highlight / dim from all nodes. */
    function _clearTriggerHighlight() {
        if (!_e.canvasInner) return;
        _e.canvasInner.querySelectorAll('.at-node').forEach(function (el) {
            el.classList.remove('at-trigger-highlight', 'at-trigger-dimmed');
        });
    }

    /**
     * Highlight nodes directly wired from a global node; dim everything else.
     * Shows at a glance which nodes are affected by changing this parameter.
     */
    function _applyGlobalHighlight(globalNodeId) {
        _clearGlobalHighlight();
        if (!globalNodeId || !_e.canvasInner || !_active) return;
        var connected = new Set();
        (_active.connections || []).forEach(function (conn) {
            if (conn.sourceNodeId === globalNodeId) connected.add(conn.targetNodeId);
        });
        _e.canvasInner.querySelectorAll('.at-node').forEach(function (el) {
            var nid = el.dataset.nodeId;
            var targetNode = _active && _active.nodes.find(function (n) { return n.id === nid; });
            if (targetNode && targetNode.type === 'ui.plate') {
                return; // Plate containers are visual groups and should never be dimmed
            }
            if (nid === globalNodeId) {
                el.classList.add('at-global-highlight'); // the global node itself
            } else if (connected.has(nid)) {
                el.classList.add('at-global-highlight');
            } else {
                el.classList.add('at-global-dimmed');
            }
        });
    }

    /** Remove global highlight / dim from all nodes. */
    function _clearGlobalHighlight() {
        if (!_e.canvasInner) return;
        _e.canvasInner.querySelectorAll('.at-node').forEach(function (el) {
            el.classList.remove('at-global-highlight', 'at-global-dimmed');
        });
    }

    //  Workflow execution

    async function _apiRunWorkflow() {
        if (!_active) return;

        // Auto-save before running so the backend has current node config
        if (_dirty) {
            try { await _apiSaveWorkflow(); } catch (_) {}
        }

        // Pre-flight health validation
        const health = _validateWorkflowHealth();
        if (health && health.criticalCount > 0) {
            const review = confirm('Workflow Health Check found ' + health.criticalCount + ' critical error(s) in this graph.\n\nClick OK to review issues, or Cancel to execute anyway.');
            if (review) {
                _openHealthModal();
                return;
            }
        }

        // Determine which triggers to run:
        // • specific trigger selected → run just that one (preserve other chains' states)
        // • "All" selected           → find every trigger.* node and run sequentially
        var triggerIds;
        if (_selTriggerId) {
            triggerIds = [_selTriggerId];
        } else {
            triggerIds = (_active.nodes || [])
                .filter(function (n) { return n.type && n.type.startsWith('trigger.'); })
                .map(function (n) { return n.id; });
            if (!triggerIds.length) triggerIds = [null]; // no trigger nodes → single run
        }

        // Compute the full set of nodes this run will touch
        var pendingIds = new Set();
        triggerIds.forEach(function (tid) {
            if (tid) {
                _computeReachableFromTrigger(tid).forEach(function (nid) { pendingIds.add(nid); });
            } else {
                (_active.nodes || []).forEach(function (n) { pendingIds.add(n.id); });
            }
        });

        // Reset execution visuals — but ONLY for nodes in the current run's chains,
        // so that a single-trigger run doesn't wipe the results of other trigger chains.
        _clearExecState(pendingIds);
        _clearTriggerHighlight();
        _closeProps();

        pendingIds.forEach(function (nid) { _setNodeExecState(nid, 'pending'); });
        _openExecPanelRunning();

        // While running, the Run button becomes a Stop button (cancels the run server-side).
        _runCancelled = false;
        _activeRunId  = null;
        _e.btnRun.dataset.mode = 'stop';
        _e.btnRun.title = 'Stop the running workflow';
        _e.btnRun.innerHTML = '<i class="fas fa-stop"></i><span>Stop</span>';

        try {
            if (triggerIds.length === 1) {
                // Single trigger: apply its result directly.
                // Pass pendingIds so live node_status events from sibling chains are ignored.
                var singleResult = await _streamOneTrigger(triggerIds[0], pendingIds);
                if (singleResult) _applyExecResults(singleResult, pendingIds);
            } else {
                // Multiple triggers: accumulate results so each chain's outputs are preserved.
                // _lastExecData is kept as the growing merged object so the Results view
                // always shows the combined picture even as triggers complete one by one.
                var accumulated = { node_status: {}, node_outputs: {}, node_errors: {}, log: [], ok: true };
                for (var i = 0; i < triggerIds.length; i++) {
                    if (_runCancelled) break;   // Stop pressed: don't start the remaining triggers
                    // Compute this trigger's own pending set for fine-grained filtering
                    var thisTriggerIds = new Set(
                        triggerIds[i]
                            ? _computeReachableFromTrigger(triggerIds[i])
                            : (_active.nodes || []).map(function (n) { return n.id; })
                    );
                    var res = await _streamOneTrigger(triggerIds[i], thisTriggerIds);
                    if (res) {
                        Object.assign(accumulated.node_status,  res.node_status  || {});
                        Object.assign(accumulated.node_outputs, res.node_outputs || {});
                        Object.assign(accumulated.node_errors,  res.node_errors  || {});
                        (res.log || []).forEach(function (e) { accumulated.log.push(e); });
                        if (res.ok === false) accumulated.ok = false;
                        // Apply after each trigger so canvas visuals update progressively
                        _applyExecResults(accumulated);
                    }
                }
            }
        } catch (e) {
            _toast('Execution failed: ' + e.message, true);
        } finally {
            _activeRunId = null;
            delete _e.btnRun.dataset.mode;
            _e.btnRun.title = 'Run workflow';
            _e.btnRun.disabled = false;
            _e.btnRun.innerHTML = '<i class="fas fa-play"></i><span>Run</span>';
        }
    }

    // Run / Stop

    var _activeRunId  = null;    // id of the run currently streaming (from the run_started event)
    var _runCancelled = false;

    function _onRunButton() {
        if (_e.btnRun.dataset.mode === 'stop') { _stopActiveRun(); return; }
        _apiRunWorkflow();
    }

    function _stopActiveRun() {
        _runCancelled = true;
        _e.btnRun.disabled = true;
        _e.btnRun.innerHTML = '<i class="fas fa-spinner fa-spin"></i><span>Stopping</span>';
        if (!_activeRunId) return;   // not started yet; the run loop checks _runCancelled
        fetch('/api/automate/runs/' + encodeURIComponent(_activeRunId) + '/cancel', { method: 'POST' })
            .catch(function () { /* run already finished */ });
    }

    // Asset previews
    //
    // Model / asset nodes put "asset refs" on their output ports:
    //   { __asset__: true, id, kind: 'image'|'mesh'|'audio'|…, name, ext, url, path }

    function _isAssetRef(v) {
        return !!v && typeof v === 'object' && v.__asset__ === true && !!v.id;
    }

    /** First asset ref found in a value (a ref, or a list of refs). */
    function _firstAssetRef(v) {
        if (_isAssetRef(v)) return v;
        if (Array.isArray(v)) { for (var i = 0; i < v.length; i++) { if (_isAssetRef(v[i])) return v[i]; } }
        return null;
    }

    var _ASSET_NODE_RE = /^(model\.|model3d\.|mesh\.|quality\.|asset\.|flow\.|image\.|input\.image$)/;

    var _ASSET_ICONS = { image: 'fa-image', mesh: 'fa-cube', audio: 'fa-volume-high', video: 'fa-film',
                         text: 'fa-file-lines', json: 'fa-file-code', file: 'fa-file' };

    var _ThreeDViewerPromise = null;
    var _inline3DViewers = Object.create(null);
    var _lastPreviewValues = Object.create(null);
    var _modal3DViewer = null;
    var _modal3DEscHandler = null;

    function _assetFilename(ref) {
        var base = String((ref && (ref.name || ref.id)) || 'asset').trim() || 'asset';
        var ext = String((ref && ref.ext) || '').replace(/^\.+/, '');
        if (ext && !base.toLowerCase().endsWith('.' + ext.toLowerCase())) {
            return base + '.' + ext;
        }
        return base;
    }

    function _getThreeDViewerClass() {
        if (!_ThreeDViewerPromise) {
            _ThreeDViewerPromise = import('/static/js/3d-viewer.js').then(function (m) {
                return m.ThreeDViewer;
            });
        }
        return _ThreeDViewerPromise;
    }

    function _disposeInline3DViewer(nodeId) {
        if (_inline3DViewers[nodeId]) {
            try { _inline3DViewers[nodeId].dispose(); } catch (_) {}
            delete _inline3DViewers[nodeId];
        }
        var nodeEl = _e.canvasInner && _e.canvasInner.querySelector('.at-node[data-node-id="' + nodeId + '"]');
        if (nodeEl) {
            delete nodeEl.dataset.loadedMeshUrl;
            delete nodeEl.dataset.inline3dActive;
        }
    }

    function _disposeAll3DViewers() {
        Object.keys(_inline3DViewers).forEach(_disposeInline3DViewer);
        _lastPreviewValues = Object.create(null);
    }

    function _applyViewerPreset(viewer, lighting, shading) {
        if (!viewer) return;
        try { viewer.setLightingPreset(lighting || 'studio'); } catch (_) {}
        try { viewer.setShadingMode(shading || 'normal'); } catch (_) {}
    }

    function _setNodeFullRes(nodeId, enabled) {
        var nd = _active && _active.nodes.find(function (n) { return n.id === nodeId; });
        var el = _e.canvasInner && _e.canvasInner.querySelector('.at-node[data-node-id="' + nodeId + '"]');
        var isFull = !!enabled;
        if (nd) {
            if (!nd.properties) nd.properties = {};
            nd.properties.full_res = isFull;
        }
        if (el) {
            el.classList.toggle('at-node-fullres', isFull);
            el.querySelectorAll('[data-toggle-fullres="' + nodeId + '"]').forEach(function (btn) {
                btn.classList.toggle('active', isFull);
                var sp = btn.querySelector('span');
                if (sp) sp.textContent = isFull ? 'Compact' : 'Full Res';
            });
        }
        if (_inline3DViewers[nodeId]) {
            requestAnimationFrame(function () {
                try { _inline3DViewers[nodeId].onResize(); } catch (_) {}
                _renderConns();
            });
        } else {
            requestAnimationFrame(_renderConns);
        }
    }

    function _syncPauseStrip(nodeId, enabled) {
        var isOn = enabled !== false && enabled !== 'false';
        var el = _e.canvasInner && _e.canvasInner.querySelector('.at-node[data-node-id="' + nodeId + '"]');
        if (!el) return;
        var strip = el.querySelector('[data-pause-strip="' + nodeId + '"]');
        if (!strip) return;
        strip.classList.toggle('at-pause-on', isOn);
        strip.classList.toggle('at-pause-off', !isOn);
        var stateEl = strip.querySelector('[data-pause-label]');
        if (stateEl) stateEl.textContent = isOn ? 'PAUSE ON' : 'BYPASS';
        var cb = strip.querySelector('input[type="checkbox"]');
        if (cb) cb.checked = isOn;
    }

    function _renderPauseGateBar(nodeId, runId, message) {
        var el = _e.canvasInner && _e.canvasInner.querySelector('.at-node[data-node-id="' + nodeId + '"]');
        if (!el) return;
        var slot = el.querySelector('[data-pause-slot="' + nodeId + '"]') || el;
        var existing = el.querySelector('.at-pause-gate-bar');
        if (existing) existing.remove();
        var bar = document.createElement('div');
        bar.className = 'at-pause-gate-bar';
        bar.innerHTML =
            '<div class="at-pause-gate-msg"><i class="fas fa-pause-circle"></i><span>' +
            _esc(message || 'Review the output before continuing.') +
            '</span></div>' +
            '<div class="at-pause-gate-actions">' +
            '  <button type="button" class="at-pause-continue-btn" data-gate-action="continue" data-gate-node="' +
                _esc(nodeId) + '" data-gate-run="' + _esc(runId || '') + '">' +
            '    <i class="fas fa-play"></i> Continue' +
            '  </button>' +
            '  <button type="button" class="at-pause-stop-btn" data-gate-action="stop" data-gate-node="' +
                _esc(nodeId) + '" data-gate-run="' + _esc(runId || '') + '">' +
            '    <i class="fas fa-stop"></i> Stop' +
            '  </button>' +
            '</div>';
        ['mousedown', 'pointerdown'].forEach(function (ev) {
            bar.addEventListener(ev, function (e) { e.stopPropagation(); });
        });
        slot.appendChild(bar);
        requestAnimationFrame(_renderConns);
    }

    function _clearPauseGateBar(nodeId) {
        var el = _e.canvasInner && _e.canvasInner.querySelector('.at-node[data-node-id="' + nodeId + '"]');
        if (!el) return;
        var bar = el.querySelector('.at-pause-gate-bar');
        if (bar) {
            bar.remove();
            requestAnimationFrame(_renderConns);
        }
    }

    function _sendGateDecision(nodeId, runId, action, clickedBtn) {
        var rid = runId || _activeRunId;
        if (!rid) {
            _toast('No active workflow run found to resume.', true);
            return;
        }
        var el = _e.canvasInner && _e.canvasInner.querySelector('.at-node[data-node-id="' + nodeId + '"]');
        if (el) {
            el.querySelectorAll('.at-pause-gate-bar button').forEach(function (b) { b.disabled = true; });
        }
        if (clickedBtn) {
            clickedBtn.innerHTML = '<i class="fas fa-spinner fa-spin"></i> ' +
                (action === 'continue' ? 'Resuming…' : 'Stopping…');
        }
        fetch('/api/automate/runs/' + encodeURIComponent(rid) + '/gates/' + encodeURIComponent(nodeId), {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ action: action }),
        }).then(function (res) {
            if (!res.ok) return res.text().then(function (t) { throw new Error(t || ('HTTP ' + res.status)); });
            _clearPauseGateBar(nodeId);
        }).catch(function (err) {
            _toast('Gate action failed: ' + err.message, true);
            if (el) {
                el.querySelectorAll('.at-pause-gate-bar button').forEach(function (b) { b.disabled = false; });
            }
        });
    }

    function _open3DViewerModal(ref) {
        if (!ref || !ref.url) return;
        var existing = document.getElementById('at-3d-modal');
        if (existing) {
            if (_modal3DViewer) {
                try { _modal3DViewer.dispose(); } catch (_) {}
                _modal3DViewer = null;
            }
            existing.remove();
        }
        if (_modal3DEscHandler) {
            document.removeEventListener('keydown', _modal3DEscHandler);
            _modal3DEscHandler = null;
        }

        var fname = _assetFilename(ref);
        var modal = document.createElement('div');
        modal.id = 'at-3d-modal';
        modal.className = 'at-3d-modal';
        modal.innerHTML =
            '<div class="at-3d-modal-dialog">' +
            '  <div class="at-3d-modal-hdr">' +
            '    <div class="at-3d-modal-title"><i class="fas fa-cube"></i><span>' + _esc(fname) + '</span></div>' +
            '    <div class="at-3d-modal-hdr-actions">' +
            '      <a class="at-3d-modal-dl" href="' + _esc(ref.url + '?download=1') + '" download="' + _esc(fname) + '">' +
            '        <i class="fas fa-download"></i> Download .glb' +
            '      </a>' +
            '      <button type="button" class="at-3d-modal-close" title="Close (Esc)"><i class="fas fa-xmark"></i></button>' +
            '    </div>' +
            '  </div>' +
            '  <div class="at-3d-modal-stage">' +
            '    <div class="at-3d-modal-canvas"></div>' +
            '    <div class="at-viewer3d-status">Loading 3D model…</div>' +
            '  </div>' +
            '  <div class="at-3d-modal-bar">' +
            '    <label>Lighting ' +
            '      <select data-m3d-light>' +
            '        <option value="studio">Studio</option>' +
            '        <option value="dramatic">Dramatic</option>' +
            '        <option value="outdoor">Outdoor</option>' +
            '        <option value="none">Flat</option>' +
            '      </select>' +
            '    </label>' +
            '    <label>Shading ' +
            '      <select data-m3d-shade>' +
            '        <option value="normal">Solid</option>' +
            '        <option value="solid-wire">Solid + Wire</option>' +
            '        <option value="wireframe">Wireframe</option>' +
            '      </select>' +
            '    </label>' +
            '    <label>Exposure <input type="range" min="0.4" max="2.2" step="0.05" value="1.0" data-m3d-exp></label>' +
            '    <button type="button" class="at-v3d-btn active" data-m3d-floor>Floor</button>' +
            '    <button type="button" class="at-v3d-btn" data-m3d-spin>Spin</button>' +
            '    <button type="button" class="at-v3d-btn" data-m3d-reset>Reset View</button>' +
            '  </div>' +
            '</div>';
        document.body.appendChild(modal);

        function _close() {
            if (_modal3DEscHandler) {
                document.removeEventListener('keydown', _modal3DEscHandler);
                _modal3DEscHandler = null;
            }
            if (_modal3DViewer) {
                try { _modal3DViewer.dispose(); } catch (_) {}
                _modal3DViewer = null;
            }
            modal.remove();
        }
        _modal3DEscHandler = function (e) { if (e.key === 'Escape') _close(); };
        document.addEventListener('keydown', _modal3DEscHandler);
        modal.querySelector('.at-3d-modal-close').addEventListener('click', _close);
        modal.addEventListener('click', function (e) { if (e.target === modal) _close(); });

        var canvasHost = modal.querySelector('.at-3d-modal-canvas');
        var statusEl = modal.querySelector('.at-viewer3d-status');
        var lightSel = modal.querySelector('[data-m3d-light]');
        var shadeSel = modal.querySelector('[data-m3d-shade]');
        var expRange = modal.querySelector('[data-m3d-exp]');
        var floorBtn = modal.querySelector('[data-m3d-floor]');
        var spinBtn  = modal.querySelector('[data-m3d-spin]');
        var resetBtn = modal.querySelector('[data-m3d-reset]');
        var floorOn  = true;
        var spinOn   = false;

        _getThreeDViewerClass().then(function (ThreeDViewer) {
            if (!modal.isConnected) return;
            var viewer = new ThreeDViewer(canvasHost, { compact: false, stopPropagation: false, autoRotate: false });
            _modal3DViewer = viewer;
            canvasHost.addEventListener('viewer-loaded', function () {
                if (statusEl) statusEl.style.display = 'none';
            });
            canvasHost.addEventListener('viewer-error', function () {
                if (statusEl) {
                    statusEl.textContent = 'Failed to load 3D model.';
                    statusEl.classList.add('is-error');
                }
            });
            lightSel.addEventListener('change', function () { viewer.setLightingPreset(lightSel.value); });
            shadeSel.addEventListener('change', function () { viewer.setShadingMode(shadeSel.value); });
            expRange.addEventListener('input', function () { viewer.setLightIntensity(expRange.value); });
            floorBtn.addEventListener('click', function () {
                floorOn = !floorOn;
                floorBtn.classList.toggle('active', floorOn);
                viewer.toggleFloor(floorOn);
            });
            spinBtn.addEventListener('click', function () {
                spinOn = !spinOn;
                spinBtn.classList.toggle('active', spinOn);
                viewer.setAutoRotate(spinOn);
            });
            resetBtn.addEventListener('click', function () { viewer.resetCamera(); });
            viewer.loadModel(ref.url).catch(function () {});
        }).catch(function (err) {
            if (statusEl) {
                statusEl.textContent = '3D viewer unavailable: ' + err.message;
                statusEl.classList.add('is-error');
            }
        });
    }

    function _renderViewer3DCard(nodeId, nd, val) {
        var wrap = _e.canvasInner && _e.canvasInner.querySelector('[data-node-result="' + nodeId + '"]');
        var body = wrap && wrap.querySelector('[data-node-result-body="' + nodeId + '"]');
        if (!wrap || !body) return;

        var ref = _firstAssetRef(val);
        if (!ref || !ref.url) {
            _disposeInline3DViewer(nodeId);
            _showDisplayOutput(nodeId, val);
            return;
        }

        _disposeInline3DViewer(nodeId);
        var fname = _assetFilename(ref);
        var props = (nd && nd.properties) || {};
        var lights = ['studio', 'dramatic', 'outdoor', 'none'];
        var shades = ['normal', 'solid-wire', 'wireframe'];
        var curLight = lights.indexOf(props.lighting || 'studio') >= 0 ? (props.lighting || 'studio') : 'studio';
        var curShade = shades.indexOf(props.shading || 'normal') >= 0 ? (props.shading || 'normal') : 'normal';
        var autoRotate = !!props.auto_rotate;

        body.innerHTML = '';
        var card = document.createElement('div');
        card.className = 'at-viewer3d-wrap';
        card.innerHTML =
            '<div class="at-viewer3d-host">' +
            '  <div class="at-viewer3d-status">Loading 3D preview…</div>' +
            '</div>' +
            '<div class="at-viewer3d-bar">' +
            '  <button type="button" class="at-v3d-btn" data-v3d-light title="Cycle lighting preset"><i class="fas fa-sun"></i> <span>' + _esc(curLight) + '</span></button>' +
            '  <button type="button" class="at-v3d-btn" data-v3d-shade title="Cycle shading mode"><i class="fas fa-border-all"></i> <span>' + _esc(curShade === 'normal' ? 'solid' : curShade) + '</span></button>' +
            '  <button type="button" class="at-v3d-btn" data-v3d-reset title="Reset camera"><i class="fas fa-crosshairs"></i></button>' +
            '  <button type="button" class="at-v3d-btn" data-v3d-expand title="Open full 3D viewer"><i class="fas fa-expand"></i></button>' +
            '  <a class="at-v3d-btn at-v3d-dl" href="' + _esc(ref.url + '?download=1') + '" download="' + _esc(fname) + '" title="Download ' + _esc(fname) + '"><i class="fas fa-download"></i> .glb</a>' +
            '</div>';
        body.appendChild(card);
        wrap.style.display = '';

        var hostEl = card.querySelector('.at-viewer3d-host');
        var statusEl = card.querySelector('.at-viewer3d-status');
        var barEl = card.querySelector('.at-viewer3d-bar');
        var nodeEl = _e.canvasInner && _e.canvasInner.querySelector('.at-node[data-node-id="' + nodeId + '"]');
        if (nodeEl) {
            nodeEl.dataset.loadedMeshUrl = ref.url;
            nodeEl.dataset.inline3dActive = '1';
        }
        ['mousedown', 'pointerdown', 'wheel'].forEach(function (ev) {
            hostEl.addEventListener(ev, function (e) { e.stopPropagation(); });
            barEl.addEventListener(ev, function (e) { e.stopPropagation(); });
        });

        _getThreeDViewerClass().then(function (ThreeDViewer) {
            if (!hostEl.isConnected) return;
            _disposeInline3DViewer(nodeId);
            var viewer = new ThreeDViewer(hostEl, { compact: true, stopPropagation: true, autoRotate: autoRotate });
            _inline3DViewers[nodeId] = viewer;
            _applyViewerPreset(viewer, curLight, curShade);

            hostEl.addEventListener('viewer-loaded', function () {
                if (statusEl) statusEl.style.display = 'none';
                viewer.onResize();
            });
            hostEl.addEventListener('viewer-error', function () {
                if (statusEl) {
                    statusEl.textContent = 'Could not load GLB';
                    statusEl.classList.add('is-error');
                }
            });

            var lightBtn = barEl.querySelector('[data-v3d-light]');
            var shadeBtn = barEl.querySelector('[data-v3d-shade]');
            lightBtn.addEventListener('click', function (e) {
                e.stopPropagation();
                curLight = lights[(lights.indexOf(curLight) + 1) % lights.length];
                lightBtn.querySelector('span').textContent = curLight;
                viewer.setLightingPreset(curLight);
            });
            shadeBtn.addEventListener('click', function (e) {
                e.stopPropagation();
                curShade = shades[(shades.indexOf(curShade) + 1) % shades.length];
                shadeBtn.querySelector('span').textContent = curShade === 'normal' ? 'solid' : curShade;
                viewer.setShadingMode(curShade);
            });
            barEl.querySelector('[data-v3d-reset]').addEventListener('click', function (e) {
                e.stopPropagation();
                viewer.resetCamera();
            });
            barEl.querySelector('[data-v3d-expand]').addEventListener('click', function (e) {
                e.stopPropagation();
                _open3DViewerModal(ref);
            });

            requestAnimationFrame(function () { viewer.onResize(); });
            viewer.loadModel(ref.url).catch(function () {});
        }).catch(function (err) {
            if (statusEl) {
                statusEl.textContent = '3D viewer error: ' + err.message;
                statusEl.classList.add('is-error');
            }
        });
    }

    function _renderMediaPreviewCard(nodeId, nd, val) {
        var wrap = _e.canvasInner && _e.canvasInner.querySelector('[data-node-result="' + nodeId + '"]');
        var body = wrap && wrap.querySelector('[data-node-result-body="' + nodeId + '"]');
        var nodeEl = _e.canvasInner && _e.canvasInner.querySelector('.at-node[data-node-id="' + nodeId + '"]');
        if (!wrap || !body) return;

        _lastPreviewValues[nodeId] = val;
        var props = (nd && nd.properties) || {};
        var fullRes = !!props.full_res;
        var inline3d = props.inline_3d !== false;
        if (nodeEl) nodeEl.classList.toggle('at-node-fullres', fullRes);

        var ref = _firstAssetRef(val);
        var fname = ref ? _assetFilename(ref) : '';
        var isMesh = Boolean(ref && (ref.kind === 'mesh' || /\.(glb|gltf)$/i.test(fname)));
        var dataImgUri = (!ref && typeof val === 'string' && val.startsWith('data:image/')) ? val : '';
        var isImage = Boolean(
            dataImgUri ||
            (ref && (ref.kind === 'image' || /\.(png|jpe?g|webp|gif|bmp)$/i.test(fname)))
        );

        if (isMesh && ref && ref.url) {
            // Skip redundant WebGL reload when same mesh URL is already active inline
            if (inline3d && nodeEl && nodeEl.dataset.loadedMeshUrl === ref.url &&
                nodeEl.dataset.inline3dActive === '1' && _inline3DViewers[nodeId]) {
                _setNodeFullRes(nodeId, fullRes);
                wrap.style.display = '';
                return;
            }
            _disposeInline3DViewer(nodeId);
            if (!inline3d) {
                body.innerHTML = '';
                var previewWrap = document.createElement('div');
                previewWrap.className = 'at-preview-wrap';
                previewWrap.appendChild(_assetPreviewEl(ref));
                var bar = document.createElement('div');
                bar.className = 'at-preview-bar';
                bar.innerHTML =
                    '<button type="button" class="at-v3d-btn" data-toggle-inline3d="' + _esc(nodeId) + '" title="Enable inline 3D viewport inside node">' +
                    '  <i class="fas fa-cube"></i> <span>Inline 3D</span>' +
                    '</button>' +
                    '<button type="button" class="at-v3d-btn' + (fullRes ? ' active' : '') + '" data-toggle-fullres="' + _esc(nodeId) + '" title="Toggle full-resolution card">' +
                    '  <i class="fas fa-expand-alt"></i> <span>' + (fullRes ? 'Compact' : 'Full Res') + '</span>' +
                    '</button>';
                ['mousedown', 'pointerdown'].forEach(function (ev) {
                    bar.addEventListener(ev, function (e) { e.stopPropagation(); });
                });
                previewWrap.appendChild(bar);
                body.appendChild(previewWrap);
                wrap.style.display = '';
                return;
            }

            // Inline interactive Three.js PBR viewport inside Preview node
            var lights = ['studio', 'dramatic', 'outdoor', 'none'];
            var shades = ['normal', 'solid-wire', 'wireframe'];
            var curLight = lights.indexOf(props.lighting || 'studio') >= 0 ? (props.lighting || 'studio') : 'studio';
            var curShade = shades.indexOf(props.shading || 'normal') >= 0 ? (props.shading || 'normal') : 'normal';
            var autoRotate = !!props.auto_rotate;

            body.innerHTML = '';
            var card = document.createElement('div');
            card.className = 'at-viewer3d-wrap at-preview-wrap';
            card.innerHTML =
                '<div class="at-viewer3d-host">' +
                '  <div class="at-viewer3d-status">Loading 3D preview…</div>' +
                '</div>' +
                '<div class="at-viewer3d-bar">' +
                '  <button type="button" class="at-v3d-btn active" data-toggle-inline3d="' + _esc(nodeId) + '" title="Toggle inline 3D viewport"><i class="fas fa-cube"></i> <span>Inline 3D</span></button>' +
                '  <button type="button" class="at-v3d-btn' + (fullRes ? ' active' : '') + '" data-toggle-fullres="' + _esc(nodeId) + '" title="Toggle large inline viewport"><i class="fas fa-expand-alt"></i> <span>' + (fullRes ? 'Compact' : 'Full Res') + '</span></button>' +
                '  <button type="button" class="at-v3d-btn" data-v3d-light title="Cycle lighting preset"><i class="fas fa-sun"></i> <span>' + _esc(curLight) + '</span></button>' +
                '  <button type="button" class="at-v3d-btn" data-v3d-shade title="Cycle shading mode"><i class="fas fa-border-all"></i> <span>' + _esc(curShade === 'normal' ? 'solid' : curShade) + '</span></button>' +
                '  <button type="button" class="at-v3d-btn" data-v3d-reset title="Reset camera"><i class="fas fa-crosshairs"></i></button>' +
                '  <button type="button" class="at-v3d-btn" data-v3d-expand title="Pop out modal 3D viewer"><i class="fas fa-up-right-from-square"></i></button>' +
                '  <a class="at-v3d-btn at-v3d-dl" href="' + _esc(ref.url + '?download=1') + '" download="' + _esc(fname) + '" title="Download ' + _esc(fname) + '"><i class="fas fa-download"></i> .glb</a>' +
                '</div>';
            body.appendChild(card);
            wrap.style.display = '';

            var hostEl = card.querySelector('.at-viewer3d-host');
            var statusEl = card.querySelector('.at-viewer3d-status');
            var barEl = card.querySelector('.at-viewer3d-bar');
            if (nodeEl) {
                nodeEl.dataset.loadedMeshUrl = ref.url;
                nodeEl.dataset.inline3dActive = '1';
            }
            ['mousedown', 'pointerdown', 'wheel'].forEach(function (ev) {
                hostEl.addEventListener(ev, function (e) { e.stopPropagation(); });
                barEl.addEventListener(ev, function (e) { e.stopPropagation(); });
            });

            _getThreeDViewerClass().then(function (ThreeDViewer) {
                if (!hostEl.isConnected) return;
                _disposeInline3DViewer(nodeId);
                if (nodeEl) {
                    nodeEl.dataset.loadedMeshUrl = ref.url;
                    nodeEl.dataset.inline3dActive = '1';
                }
                var viewer = new ThreeDViewer(hostEl, { compact: true, stopPropagation: true, autoRotate: autoRotate });
                _inline3DViewers[nodeId] = viewer;
                _applyViewerPreset(viewer, curLight, curShade);

                hostEl.addEventListener('viewer-loaded', function () {
                    if (statusEl) statusEl.style.display = 'none';
                    viewer.onResize();
                });
                hostEl.addEventListener('viewer-error', function () {
                    if (statusEl) {
                        statusEl.textContent = 'Could not load GLB';
                        statusEl.classList.add('is-error');
                    }
                });

                var lightBtn = barEl.querySelector('[data-v3d-light]');
                var shadeBtn = barEl.querySelector('[data-v3d-shade]');
                lightBtn.addEventListener('click', function (e) {
                    e.stopPropagation();
                    curLight = lights[(lights.indexOf(curLight) + 1) % lights.length];
                    lightBtn.querySelector('span').textContent = curLight;
                    viewer.setLightingPreset(curLight);
                });
                shadeBtn.addEventListener('click', function (e) {
                    e.stopPropagation();
                    curShade = shades[(shades.indexOf(curShade) + 1) % shades.length];
                    shadeBtn.querySelector('span').textContent = curShade === 'normal' ? 'solid' : curShade;
                    viewer.setShadingMode(curShade);
                });
                barEl.querySelector('[data-v3d-reset]').addEventListener('click', function (e) {
                    e.stopPropagation();
                    viewer.resetCamera();
                });
                barEl.querySelector('[data-v3d-expand]').addEventListener('click', function (e) {
                    e.stopPropagation();
                    _open3DViewerModal(ref);
                });

                requestAnimationFrame(function () { viewer.onResize(); });
                viewer.loadModel(ref.url).catch(function () {});
            }).catch(function (err) {
                if (statusEl) {
                    statusEl.textContent = '3D viewer error: ' + err.message;
                    statusEl.classList.add('is-error');
                }
            });
            return;
        }

        _disposeInline3DViewer(nodeId);
        if (isImage) {
            var imgSrc = dataImgUri || (ref && ref.url) || '';
            body.innerHTML = '';
            var pWrap = document.createElement('div');
            pWrap.className = 'at-preview-wrap';
            var stage = document.createElement('div');
            stage.className = 'at-preview-stage';
            var imgEl = document.createElement('img');
            imgEl.className = 'at-node-result-img';
            imgEl.src = imgSrc;
            imgEl.alt = fname || 'Preview';
            var dimEl = document.createElement('span');
            dimEl.className = 'at-preview-dim';
            dimEl.textContent = '…';
            imgEl.addEventListener('load', function () {
                if (imgEl.naturalWidth && imgEl.naturalHeight) {
                    dimEl.textContent = imgEl.naturalWidth + '×' + imgEl.naturalHeight;
                }
                requestAnimationFrame(_renderConns);
            });
            stage.appendChild(imgEl);
            pWrap.appendChild(stage);

            var imgBar = document.createElement('div');
            imgBar.className = 'at-preview-bar';
            imgBar.appendChild(dimEl);
            var fullBtn = document.createElement('button');
            fullBtn.type = 'button';
            fullBtn.className = 'at-v3d-btn' + (fullRes ? ' active' : '');
            fullBtn.dataset.toggleFullres = nodeId;
            fullBtn.title = 'Toggle full-resolution inline view';
            fullBtn.innerHTML = '<i class="fas fa-expand-alt"></i> <span>' + (fullRes ? 'Compact' : 'Full Res') + '</span>';
            imgBar.appendChild(fullBtn);

            if (ref && ref.url) {
                var openLink = document.createElement('a');
                openLink.className = 'at-v3d-btn at-v3d-dl';
                openLink.href = ref.url;
                openLink.target = '_blank';
                openLink.rel = 'noopener';
                openLink.title = 'Open image in new tab';
                openLink.innerHTML = '<i class="fas fa-up-right-from-square"></i> Open';
                imgBar.appendChild(openLink);
            }
            ['mousedown', 'pointerdown'].forEach(function (ev) {
                imgBar.addEventListener(ev, function (e) { e.stopPropagation(); });
            });
            pWrap.appendChild(imgBar);
            body.appendChild(pWrap);
            wrap.style.display = '';
            return;
        }

        _showDisplayOutput(nodeId, val);
    }

    function _assetPreviewEl(ref) {
        var wrap = document.createElement('div');
        wrap.className = 'at-asset-preview at-asset-' + ref.kind;
        var fname = _assetFilename(ref);
        if (ref.kind === 'image') {
            var img = document.createElement('img');
            img.className = 'at-node-result-img';
            img.src = ref.url;
            img.alt = fname;
            wrap.appendChild(img);
        } else if (ref.kind === 'audio') {
            var au = document.createElement('audio');
            au.controls = true;
            au.src = ref.url;
            au.style.width = '100%';
            wrap.appendChild(au);
        }

        var isDownloadable = (ref.kind === 'mesh' || ref.kind === 'file');
        var chip = document.createElement('a');
        chip.className = 'at-asset-chip';
        chip.href = isDownloadable ? (ref.url + '?download=1') : ref.url;
        if (isDownloadable) {
            chip.setAttribute('download', fname);
        } else {
            chip.target = '_blank';
            chip.rel = 'noopener';
        }
        chip.title = (isDownloadable ? 'Download ' : 'Open ') + fname + ' (' + ref.id + ')';
        chip.innerHTML = '<i class="fas ' + (_ASSET_ICONS[ref.kind] || 'fa-file') + '"></i>' +
            '<span>' + _esc(fname) + '</span>' +
            '<em>' + _esc(isDownloadable ? 'download' : ref.kind) + '</em>';
        chip.addEventListener('mousedown', function (e) { e.stopPropagation(); });

        if (ref.kind === 'mesh') {
            var actions = document.createElement('div');
            actions.className = 'at-asset-actions';
            var viewBtn = document.createElement('button');
            viewBtn.type = 'button';
            viewBtn.className = 'at-asset-3d-btn';
            viewBtn.innerHTML = '<i class="fas fa-cube"></i> View 3D';
            viewBtn.title = 'Inspect ' + fname + ' in 3D viewer';
            viewBtn.addEventListener('mousedown', function (e) { e.stopPropagation(); });
            viewBtn.addEventListener('click', function (e) {
                e.stopPropagation();
                _open3DViewerModal(ref);
            });
            actions.appendChild(viewBtn);
            actions.appendChild(chip);
            wrap.appendChild(actions);
        } else {
            wrap.appendChild(chip);
        }
        return wrap;
    }

    /** What to show on the card of a model / asset / flow node after it ran. */
    function _nodeCardSummary(nd, outs) {
        var ports = ['mesh', 'image', 'asset', 'pass', 'out', 'texture', 'fail', 'all', 'results'];
        var ref = null;
        for (var i = 0; i < ports.length && !ref; i++) ref = _firstAssetRef(outs[ports[i]]);
        var text = '';
        if (nd.type === 'quality.verify' && outs.passed !== undefined && outs.passed !== null) {
            text = (outs.passed ? 'PASS' : 'FAIL') +
                   (outs.score !== null && outs.score !== undefined ? '  score ' + outs.score : '') +
                   (outs.feedback ? '\n' + outs.feedback : '');
        } else if (nd.type === 'mesh.inspect' && outs.summary) {
            text = String(outs.summary);
        } else if (nd.type === 'flow.retry_until' && outs.attempts !== undefined && outs.attempts !== null) {
            text = (outs.passed ? 'Passed' : 'Did not pass') + ' after ' + outs.attempts + ' attempt(s)' +
                   (outs.feedback ? '\n' + outs.feedback : '');
        } else if (nd.type === 'flow.for_each' && outs.count !== undefined && outs.count !== null) {
            text = outs.count + ' run(s) succeeded' + (outs.errors ? '\n' + outs.errors : '');
        } else if (nd.type === 'asset.export' && outs.path) {
            text = 'Exported to ' + outs.path;
        } else if (!ref && outs.text) {
            text = String(outs.text);
        } else if (!ref && typeof outs.out === 'string') {
            text = outs.out;
        }
        return { ref: ref, text: text };
    }

    function _showNodeCardSummary(nodeId, nd, outs) {
        var wrap = _e.canvasInner && _e.canvasInner.querySelector('[data-node-result="' + nodeId + '"]');
        var body = wrap && wrap.querySelector('[data-node-result-body="' + nodeId + '"]');
        if (!wrap || !body) return;
        var s = _nodeCardSummary(nd, outs);
        if (!s.ref && !s.text) return;
        body.innerHTML = '';
        if (s.ref) body.appendChild(_assetPreviewEl(s.ref));
        if (s.text) {
            var t = document.createElement('div');
            t.className = 'at-asset-note';
            t.textContent = s.text.length > 600 ? s.text.slice(0, 600) + ' …' : s.text;
            body.appendChild(t);
        }
        wrap.style.display = '';
    }

    /**
     * Stream execution for a single trigger (or null = no trigger_id).
     * Applies node states and log entries live as they arrive.
     * Returns the final result object from the 'done' event (for the caller to accumulate / apply).
     *
     * @param {string|null} triggerId  - trigger node id, or null for no-trigger run
     * @param {Set|null}    allowedIds - when provided, node_status events for nodes NOT in
     *                                   this set are ignored (prevents sibling-chain wipes)
     */
    async function _streamOneTrigger(triggerId, allowedIds) {
        const reqBody = {};
        if (triggerId) reqBody.trigger_id = triggerId;

        const r = await fetch('/api/automate/workflows/' + _active.id + '/run-stream', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(reqBody),
        });

        if (!r.ok) throw new Error('Server error ' + r.status);

        const reader  = r.body.getReader();
        const decoder = new TextDecoder();
        let   buf     = '';
        let   resultData = null;

        outer: while (true) {
            const { value, done } = await reader.read();
            if (done) break;

            buf += decoder.decode(value, { stream: true });
            const lines = buf.split('\n');
            buf = lines.pop();

            for (const line of lines) {
                if (!line.startsWith('data: ')) continue;
                let ev;
                try { ev = JSON.parse(line.slice(6)); } catch (_) { continue; }

                if (ev.type === 'run_started') {
                    _activeRunId = ev.run_id;
                    if (_runCancelled) _stopActiveRun();   // Stop was pressed before the id arrived
                } else if (ev.type === 'node_status') {
                    // Ignore status events for nodes outside this run's chain —
                    // they could be "skipped" events for sibling-chain nodes that
                    // would otherwise wipe those nodes' visual state and display output.
                    if (!allowedIds || allowedIds.has(ev.node_id)) {
                        _setNodeExecState(ev.node_id, ev.status, ev.duration_ms);
                        if (ev.status === 'paused') {
                            _setExecPanelPaused();
                            _renderPauseGateBar(ev.node_id, ev.run_id || _activeRunId, ev.message, ev.preview);
                        } else {
                            _clearPauseGateBar(ev.node_id);
                            if (ev.status === 'running') _setExecPanelRunningStatus();
                            if (ev.status === 'done' && ev.outputs) {
                                if (!_lastExecData) {
                                    _lastExecData = { node_status: {}, node_outputs: {}, node_errors: {} };
                                }
                                _lastExecData.node_status[ev.node_id] = 'done';
                                _lastExecData.node_outputs[ev.node_id] = ev.outputs;
                                var liveNd = _active && _active.nodes.find(function (n) { return n.id === ev.node_id; });
                                if (liveNd) _applySingleNodeOutput(ev.node_id, liveNd, ev.outputs);
                                _renderConns();
                            }
                        }
                    }
                } else if (ev.type === 'log') {
                    _appendExecLogEntry(ev);
                } else if (ev.type === 'done') {
                    resultData = ev.result;
                    break outer;
                }
            }
        }

        return resultData;
    }

    /** Open the execution log panel immediately showing a "Running…" status. */
    function _setExecPanelRunningStatus() {
        var statusEl = document.getElementById('at-exec-panel-status');
        var textEl   = document.getElementById('at-exec-status-text');
        if (!statusEl) return;
        statusEl.className = 'at-exec-panel-status running';
        var icon = statusEl.querySelector('i');
        if (icon) icon.className = 'fas fa-spinner fa-spin';
        if (textEl) textEl.textContent = 'Running…';
    }

    function _setExecPanelPaused() {
        var panel    = document.getElementById('at-exec-panel');
        var statusEl = document.getElementById('at-exec-panel-status');
        var textEl   = document.getElementById('at-exec-status-text');
        if (!statusEl) return;
        statusEl.className = 'at-exec-panel-status paused';
        var icon = statusEl.querySelector('i');
        if (icon) icon.className = 'fas fa-pause-circle';
        if (textEl) textEl.textContent = 'Paused — review & Continue or Stop';
        if (panel) panel.classList.add('at-open');
    }

    function _openExecPanelRunning() {
        var panel   = document.getElementById('at-exec-panel');
        var logView = document.getElementById('at-exec-log-view');
        if (!panel) return;
        _setExecPanelRunningStatus();
        if (logView) logView.innerHTML = '';
        panel.classList.add('at-open');
    }

    /** Append a single log entry to the live execution log panel. */
    function _appendExecLogEntry(entry) {
        var logView = document.getElementById('at-exec-log-view');
        if (!logView) return;
        var row = document.createElement('div');
        row.className = 'at-exec-log-entry ' + (entry.level || 'info');
        row.innerHTML =
            '<span class="at-exec-log-ts">'  + _esc(entry.ts  || '') + '</span>' +
            '<span class="at-exec-log-msg">' + _esc(entry.msg || '') + '</span>';
        logView.appendChild(row);
        logView.scrollTop = logView.scrollHeight;
    }

    /**
     * Clear execution state badges/classes from canvas nodes.
     * @param {Set|null} restrictToIds  When provided, only clear nodes whose id is in the set.
     *                                  Pass null (default) to clear all nodes (full reset).
     */
    function _clearExecState(restrictToIds) {
        if (!_e.canvasInner) return;
        _e.canvasInner.querySelectorAll('.at-node').forEach(function (el) {
            if (restrictToIds && !restrictToIds.has(el.dataset.nodeId)) return;
            el.classList.remove('at-exec-running', 'at-exec-paused', 'at-exec-done', 'at-exec-error', 'at-exec-skipped', 'at-exec-pending');
            var badge = el.querySelector('.at-node-exec-badge');
            if (badge) badge.remove();
            var errBar = el.querySelector('.at-node-error-bar');
            if (errBar) errBar.remove();
            _clearPauseGateBar(el.dataset.nodeId);
        });
    }

    function _setNodeExecState(nodeId, state, durationMs) {
        var el = _e.canvasInner && _e.canvasInner.querySelector('[data-node-id="' + nodeId + '"].at-node');
        if (!el) return;
        el.classList.remove('at-exec-pending', 'at-exec-running', 'at-exec-paused', 'at-exec-done', 'at-exec-error', 'at-exec-skipped');
        el.classList.add('at-exec-' + state);

        var hdr = el.querySelector('.at-node-hdr');
        if (hdr) {
            var oldBadge = hdr.querySelector('.at-node-exec-badge');
            if (oldBadge) oldBadge.remove();

            if (state === 'running' || state === 'paused' || state === 'done' || state === 'error' || state === 'skipped') {
                var badge = document.createElement('span');
                badge.className = 'at-node-exec-badge ' + state;
                var timeStr = (durationMs !== undefined && durationMs !== null)
                    ? (durationMs < 1000 ? Math.round(durationMs) + 'ms' : (durationMs / 1000).toFixed(2) + 's')
                    : '';
                if (state === 'running') {
                    badge.innerHTML = '<i class="fas fa-spinner fa-spin"></i>';
                } else if (state === 'paused') {
                    badge.textContent = '⏸ Paused';
                } else if (state === 'done') {
                    badge.textContent = timeStr ? '✓ ' + timeStr : '✓';
                } else if (state === 'error') {
                    badge.textContent = timeStr ? '✗ ' + timeStr : '✗';
                } else if (state === 'skipped') {
                    badge.textContent = '—';
                }
                var del = hdr.querySelector('[data-del-node]');
                if (del) hdr.insertBefore(badge, del);
                else hdr.appendChild(badge);
            }
        }
    }

    function _applySingleNodeOutput(nodeId, nd, outs) {
        if (!nd || !outs) return;
        if (nd.type.startsWith('ai.') && outs.out) {
            _updateAINodeResult(nodeId, _to_str(outs.out), true);
        }
        // Image generation: show the picture itself, not just its file path
        if (nd.type === 'ai.generate_image' && _isAssetRef(outs.image)) {
            _showDisplayOutput(nodeId, outs.image);
        }
        // Model / asset / flow nodes: asset preview and a short summary on the card
        if (_ASSET_NODE_RE.test(nd.type)) {
            _showNodeCardSummary(nodeId, nd, outs);
        }
        if (nd.type === 'output.display') {
            var val = outs._display !== undefined ? outs._display : outs.out;
            _showDisplayOutput(nodeId, val);
        }
        if (nd.type === 'output.preview') {
            var pVal = outs._preview !== undefined ? outs._preview : (outs.out !== undefined ? outs.out : outs._display);
            _renderMediaPreviewCard(nodeId, nd, pVal);
        }
        if (nd.type === 'output.viewer_3d') {
            var vVal = outs._viewer_3d !== undefined ? outs._viewer_3d : (outs.mesh !== undefined ? outs.mesh : outs._display);
            _renderViewer3DCard(nodeId, nd, vVal);
        }
        // Screenshot / camera_capture — show image preview on the node card
        if ((nd.type === 'action.screenshot' || nd.type === 'action.camera_capture') && outs.image) {
            _showDisplayOutput(nodeId, outs.image);
        }
    }

    /**
     * Apply execution results to the canvas and exec-panel.
     *
     * @param {object}   data       - result object from the backend
     * @param {Set|null} allowedIds - when provided, only update nodes whose id is in this set.
     *                                Pass null to update all nodes (accumulated multi-trigger call).
     */
    function _applyExecResults(data, allowedIds) {
        _lastExecData = data; // persist for inspector Results view

        var statuses  = data.node_status    || {};
        var outputs   = data.node_outputs   || {};
        var errors    = data.node_errors    || {};
        var durations = data.node_durations || {};

        // Apply per-node states + outputs
        Object.keys(statuses).forEach(function (nodeId) {
            // Skip nodes that belong to sibling chains — don't disturb their state.
            if (allowedIds && !allowedIds.has(nodeId)) return;
            var status = statuses[nodeId];
            var dMs = durations[nodeId];
            _setNodeExecState(nodeId, status, dMs);

            var el = _e.canvasInner && _e.canvasInner.querySelector('[data-node-id="' + nodeId + '"].at-node');
            if (!el) return;

            // Remove old error bar
            var oldErr = el.querySelector('.at-node-error-bar');
            if (oldErr) oldErr.remove();

            // Show error bar
            if (status === 'error' && errors[nodeId]) {
                var errBar = document.createElement('div');
                errBar.className = 'at-node-error-bar';
                errBar.innerHTML = '<i class="fas fa-triangle-exclamation"></i>' +
                    '<span>' + _esc(errors[nodeId]) + '</span>';
                el.appendChild(errBar);
            }

            // Show output on AI / display / preview nodes
            var nd = _active && _active.nodes.find(function (n) { return n.id === nodeId; });
            if (!nd) return;
            var outs = outputs[nodeId] || {};
            _applySingleNodeOutput(nodeId, nd, outs);
        });

        // Re-render connections so data flow pulses appear on all wires that carried data!
        _renderConns();

        // Render execution log panel (log only — outputs live in inspector)
        _renderExecPanel(data);

        // Refresh the Results page if it is currently open
        if (_sidebarPage === 'results') {
            _renderResults();
        } else {
            // Show new-results indicator dot on the Results nav item
            if (_e.navResultsDot) _e.navResultsDot.style.display = '';
        }
    }

    function _to_str(val) {
        if (val === null || val === undefined) return '';
        if (typeof val === 'string') return val;
        if (typeof val === 'object') return JSON.stringify(val, null, 2);
        return String(val);
    }

    function _showDisplayOutput(nodeId, val) {
        // Display nodes reuse the result panel mechanism
        var wrap = _e.canvasInner && _e.canvasInner.querySelector('[data-node-result="' + nodeId + '"]');
        var body = wrap && wrap.querySelector('[data-node-result-body="' + nodeId + '"]');
        if (!wrap || !body) return;
        var assetRefs = _isAssetRef(val) ? [val]
                      : (Array.isArray(val) ? val.filter(_isAssetRef) : []);
        if (assetRefs.length) {
            // Asset(s) from a model node: image / audio preview, or a chip linking to the file
            body.innerHTML = '';
            assetRefs.slice(0, 12).forEach(function (ref) { body.appendChild(_assetPreviewEl(ref)); });
            wrap.style.display = '';
            return;
        }
        var str = _to_str(val);
        if (str && str.startsWith('data:image/')) {
            // Image data URI — render as a preview image
            body.innerHTML = '';
            var img = document.createElement('img');
            img.className = 'at-node-result-img';
            img.src = str;
            img.alt = 'Preview';
            body.appendChild(img);
        } else {
            body.textContent = str;
        }
        wrap.style.display = '';
    }

    // Execution log panel

    function _renderExecPanel(data) {
        var panel    = document.getElementById('at-exec-panel');
        var logView  = document.getElementById('at-exec-log-view');
        var statusEl = document.getElementById('at-exec-panel-status');
        var textEl   = document.getElementById('at-exec-status-text');
        if (!panel) return;

        // Status header
        var ok = data.ok !== false;
        var errCount  = Object.keys(data.node_errors  || {}).length;
        var doneCount = Object.values(data.node_status || {}).filter(function (s) { return s === 'done'; }).length;
        statusEl.className = 'at-exec-panel-status ' + (ok ? 'ok' : 'error');
        statusEl.querySelector('i').className = ok ? 'fas fa-circle-check' : 'fas fa-circle-xmark';
        textEl.textContent = ok
            ? doneCount + ' node' + (doneCount !== 1 ? 's' : '') + ' completed'
            : doneCount + ' done, ' + errCount + ' error' + (errCount !== 1 ? 's' : '');

        // Log
        var log = data.log || [];
        logView.innerHTML = '';
        log.forEach(function (entry) {
            var row = document.createElement('div');
            row.className = 'at-exec-log-entry ' + (entry.level || 'info');
            row.innerHTML =
                '<span class="at-exec-log-ts">' + _esc(entry.ts || '') + '</span>' +
                '<span class="at-exec-log-msg">' + _esc(entry.msg || '') + '</span>';
            logView.appendChild(row);
        });
        logView.scrollTop = logView.scrollHeight;

        // Open panel
        panel.classList.add('at-open');
    }

    //  Workflow list

    function _relativeTime(iso) {
        if (!iso) return '';
        try {
            const diff = Date.now() - new Date(iso).getTime();
            const s  = Math.floor(diff / 1000);
            const m  = Math.floor(s  / 60);
            const h  = Math.floor(m  / 60);
            const d  = Math.floor(h  / 24);
            if (s  < 60)  return 'just now';
            if (m  < 60)  return m  + ' min ago';
            if (h  < 24)  return h  + ' hr ago';
            if (d  < 7)   return d  + ' day' + (d  > 1 ? 's' : '') + ' ago';
            return new Date(iso).toLocaleDateString();
        } catch (_) { return ''; }
    }

    function _renderWfList() {
        const list = _e.wfList;
        // Remove existing items (keep empty placeholder)
        Array.from(list.children).forEach(function (c) {
            if (c !== _e.wfEmpty) c.remove();
        });

        // Filter workflows by search query and category
        const q = (_wfSearchQuery || '').toLowerCase().trim();
        const filtered = _workflows.filter(function (wf) {
            const matchesQuery = !q || (wf.name && wf.name.toLowerCase().includes(q));
            const isActive = !!wf.active;
            if (!matchesQuery) return false;
            if (_wfFilter === 'active') return isActive;
            if (_wfFilter === 'draft') return !isActive;
            return true;
        });

        if (filtered.length === 0) {
            _e.wfEmpty.style.display = '';
            var emptySpan = _e.wfEmpty.querySelector('span');
            if (emptySpan) emptySpan.textContent = _workflows.length === 0 ? 'No workflows yet' : 'No matching workflows';
            return;
        }
        _e.wfEmpty.style.display = 'none';

        filtered.forEach(function (wf) {
            const item = document.createElement('div');
            item.className = 'at-wf-item' + (_active && _active.id === wf.id ? ' active' : '');
            item.dataset.wfId = wf.id;
            const nodeCount = wf.node_count || 0;
            const meta = nodeCount + ' node' + (nodeCount !== 1 ? 's' : '') +
                         (wf.updated ? ' · ' + _relativeTime(wf.updated) : '');
            const isActive = !!wf.active;

            item.innerHTML =
                '<div class="at-wf-item-icon" style="' + (isActive ? 'color:#10b981;background:rgba(16,185,129,0.12);' : '') + '">' +
                    '<i class="fas fa-bolt"></i>' +
                '</div>' +
                '<div class="at-wf-item-info">' +
                    '<div style="display:flex;align-items:center;gap:6px;">' +
                        '<span class="at-wf-item-name">' + _esc(wf.name) + '</span>' +
                        '<span class="at-wf-item-status-pill ' + (isActive ? 'active' : 'draft') + '" data-toggle-active="' + wf.id + '" title="Click to toggle active">' +
                            (isActive ? 'Active' : 'Draft') +
                        '</span>' +
                    '</div>' +
                    '<span class="at-wf-item-meta">' + _esc(meta) + '</span>' +
                '</div>' +
                '<div class="at-wf-item-actions">' +
                    '<button class="at-wf-item-action-btn" data-run-wfid="' + wf.id + '" title="Run workflow">' +
                        '<i class="fas fa-play"></i>' +
                    '</button>' +
                    '<button class="at-wf-item-action-btn" data-duplicate-wfid="' + wf.id + '" title="Duplicate workflow">' +
                        '<i class="fas fa-copy"></i>' +
                    '</button>' +
                    '<button class="at-wf-item-action-btn danger" data-delete-wfid="' + wf.id + '" title="Delete workflow">' +
                        '<i class="fas fa-trash"></i>' +
                    '</button>' +
                '</div>';

            item.addEventListener('click', function (e) {
                const toggleBtn = e.target.closest('[data-toggle-active]');
                if (toggleBtn) {
                    e.stopPropagation();
                    _apiToggleActiveWorkflow(toggleBtn.dataset.toggleActive);
                    return;
                }
                const runBtn = e.target.closest('[data-run-wfid]');
                if (runBtn) {
                    e.stopPropagation();
                    const wfid = runBtn.dataset.runWfid;
                    if (!_active || _active.id !== wfid) {
                        _openWorkflow(wfid).then(function () { _apiRunWorkflow(); });
                    } else {
                        _apiRunWorkflow();
                    }
                    return;
                }
                const dupBtn = e.target.closest('[data-duplicate-wfid]');
                if (dupBtn) {
                    e.stopPropagation();
                    _apiDuplicateWorkflow(dupBtn.dataset.duplicateWfid);
                    return;
                }
                const delBtn = e.target.closest('[data-delete-wfid]');
                if (delBtn) {
                    e.stopPropagation();
                    _apiDeleteWorkflowById(delBtn.dataset.deleteWfid, wf.name);
                    return;
                }
                _openWorkflow(wf.id);
            });
            list.insertBefore(item, _e.wfEmpty);
        });

        _updateActiveWorkflowsUI();
    }

    function _updateActiveWorkflowsUI() {
        const activeWorkflows = _workflows.filter(function (w) { return !!w.active; });
        const count = activeWorkflows.length;

        if (_e.activeWfCount) {
            _e.activeWfCount.textContent = count + ' Active';
        }
        if (_e.activeWfWrap) {
            _e.activeWfWrap.style.display = count > 0 ? 'block' : 'none';
        }

        if (_e.activeWfDropdownList) {
            _e.activeWfDropdownList.innerHTML = '';
            if (activeWorkflows.length === 0) {
                _e.activeWfDropdownList.innerHTML = '<div style="padding:1rem;text-align:center;color:#64748b;font-size:0.75rem;">No active workflows</div>';
            } else {
                activeWorkflows.forEach(function (w) {
                    const row = document.createElement('div');
                    row.className = 'at-active-wf-dropdown-item' + (_active && _active.id === w.id ? ' current' : '');
                    row.innerHTML =
                        '<span style="display:flex;align-items:center;gap:6px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;">' +
                            '<span style="width:6px;height:6px;border-radius:50%;background:#10b981;flex-shrink:0;"></span>' +
                            _esc(w.name) +
                        '</span>' +
                        '<span style="font-size:0.68rem;color:#64748b;flex-shrink:0;">' + (w.node_count || 0) + ' nodes</span>';
                    row.addEventListener('click', function () {
                        _closeActiveDropdown();
                        _openWorkflow(w.id);
                    });
                    _e.activeWfDropdownList.appendChild(row);
                });
            }
        }

        if (_e.wfActivePill) {
            if (_active) {
                _e.wfActivePill.style.display = 'inline-flex';
                const isCurrentActive = !!_active.active;
                _e.wfActivePill.classList.toggle('active', isCurrentActive);
                if (_e.wfActiveText) {
                    _e.wfActiveText.textContent = isCurrentActive ? 'Active' : 'Draft';
                }
            } else {
                _e.wfActivePill.style.display = 'none';
            }
        }
    }

    function _closeActiveDropdown() {
        if (_e.activeWfDropdown) _e.activeWfDropdown.style.display = 'none';
    }

    function _openWorkflow(id) {
        // Clicking the already-open workflow just returns to inspector — no reload
        if (_active && _active.id === id) {
            _showInspector();
            return;
        }

        // Auto-save current workflow before switching away
        var savePromise = (_dirty && _active)
            ? _apiSaveWorkflow().catch(function (e) { console.error('[Automate] Auto-save failed:', e); })
            : Promise.resolve();

        savePromise.then(function () {
            return _apiGetWorkflow(id);
        }).then(function (wf) {
            _active        = wf;
            _clearHistory();
            _dirty         = false;
            _placeOffset   = wf.nodes.length;
            _selTriggerId  = null;   // reset trigger selection for new workflow
            if (_e.triggerDropLabel) _e.triggerDropLabel.textContent = 'All';
            // Restore saved viewport, or default to origin
            var vp = wf.viewport;
            _view.x     = (vp && isFinite(vp.x))     ? vp.x     : 0;
            _view.y     = (vp && isFinite(vp.y))     ? vp.y     : 0;
            _view.scale = (vp && isFinite(vp.scale) && vp.scale > 0) ? vp.scale : 1;
            _showCanvas();
            _renderCanvas();
            _applyTransform();
            _updateToolbar();
            _renderWfList();
            _updatePubvarsCount();
            _showInspector();
            _closeProps(); // reset to "click a node to inspect"
        }).catch(function (e) {
            _toast('Failed to open workflow.', true);
            console.error('[Automate]', e);
        });
    }

    //  Canvas visibility

    function _showCanvas() {
        _e.canvasEmpty.style.display    = 'none';
        _e.canvasInner.style.display    = '';
        if (_e.interfaceWrap) _e.interfaceWrap.style.display = 'none';
        if (_e.viewGraph) {
            _e.viewGraph.classList.add('active');
            _e.viewInterface.classList.remove('active');
        }
        _e.wfLabel.textContent          = _active ? _active.name : '';
        _e.wfRenameBtn.style.display    = _active ? '' : 'none';
    }

    function _showEmpty() {
        _e.canvasEmpty.style.display    = '';
        _e.canvasInner.style.display    = 'none';
        if (_e.interfaceWrap) _e.interfaceWrap.style.display = 'none';
        _e.wfLabel.textContent          = 'No workflow selected';
        _e.wfRenameBtn.style.display    = 'none';
        _showExplorer();
    }

    // Graph vs Interface view toggling
    function _switchView(view) {
        if (!_active) return;
        if (view === 'graph') {
            _e.viewGraph.classList.add('active');
            _e.viewInterface.classList.remove('active');
            _e.canvasInner.style.display = '';
            _e.interfaceWrap.style.display = 'none';
        } else if (view === 'interface') {
            _e.viewGraph.classList.remove('active');
            _e.viewInterface.classList.add('active');
            _e.canvasInner.style.display = 'none';
            _e.interfaceWrap.style.display = '';
            _renderCustomInterface();
        }
    }

    var _interfaceValues = {}; // local cache of text inputs, numbers, toggles, keyed by node id

    function _renderCustomInterface() {
        _e.interfaceContainer.innerHTML = '';
        if (!_active) return;

        const uiNodes = _active.nodes.filter(n => n.type.startsWith('ui.'));
        if (uiNodes.length === 0) {
            _e.interfaceContainer.innerHTML = `
                <div style="grid-column: span 12; text-align: center; color: #64748b; padding: 4rem 2rem;">
                    <i class="fas fa-desktop" style="font-size: 3rem; margin-bottom: 1rem; opacity: 0.3;"></i>
                    <h3>No UI Nodes designed</h3>
                    <p style="margin-top: 0.5rem; font-size: 0.85rem;">Drag ui.* nodes (ui.button, ui.input_text, ui.display_text) onto the graph in Graph View to build a custom interface.</p>
                </div>
            `;
            return;
        }

        // Separate plates and widget nodes
        const plates = uiNodes.filter(n => n.type === 'ui.plate');
        const widgets = uiNodes.filter(n => n.type !== 'ui.plate');

        // Group widgets by plate_id
        const groups = {};
        const unparented = [];

        widgets.forEach(n => {
            const props = n.properties || {};
            const plateId = props.plate_id;
            if (plateId && plates.some(p => p.id === plateId)) {
                if (!groups[plateId]) groups[plateId] = [];
                groups[plateId].push(n);
            } else {
                unparented.push(n);
            }
        });

        // Sort plates by ui_order
        plates.sort((a, b) => {
            const oA = parseFloat((a.properties || {}).ui_order) || 0;
            const oB = parseFloat((b.properties || {}).ui_order) || 0;
            return oA - oB;
        });

        // Render card for each plate
        plates.forEach(p => {
            const props = p.properties || {};
            const cardWidgets = groups[p.id] || [];

            // Sort card widgets by ui_order
            cardWidgets.sort((a, b) => {
                const oA = parseFloat((a.properties || {}).ui_order) || 0;
                const oB = parseFloat((b.properties || {}).ui_order) || 0;
                return oA - oB;
            });

            // If there are no widgets in this plate, we can still render the empty card placeholder
            _renderCardContainer(props, p.id, cardWidgets);
        });

        // Render unparented widgets in a default card
        if (unparented.length > 0) {
            unparented.sort((a, b) => {
                const oA = parseFloat((a.properties || {}).ui_order) || 0;
                const oB = parseFloat((b.properties || {}).ui_order) || 0;
                return oA - oB;
            });
            _renderCardContainer({
                label: 'General',
                ui_width: '100',
                background: 'Glassmorphism',
                effect: 'Shadow',
                border_style: 'Solid'
            }, 'unparented', unparented);
        }
    }

    function _renderCardContainer(props, cardId, cardWidgets) {
        // Background style mapping
        let bgStyle = 'rgba(30, 41, 59, 0.4)';
        let backdrop = 'blur(12px)';
        let borderStyle = '1px solid rgba(255, 255, 255, 0.08)';
        let headerColor = '#38bdf8';
        
        const bgType = (props.background || 'Glassmorphism');
        if (bgType === 'Dark Slate') {
            bgStyle = 'rgba(15, 23, 42, 0.95)';
            backdrop = 'none';
            borderStyle = '1px solid rgba(255, 255, 255, 0.05)';
            headerColor = '#94a3b8';
        } else if (bgType === 'Deep Slate') {
            bgStyle = 'rgba(30, 41, 59, 0.95)';
            backdrop = 'none';
            borderStyle = '1px solid rgba(255, 255, 255, 0.1)';
            headerColor = '#38bdf8';
        } else if (bgType === 'Deep Teal') {
            bgStyle = 'rgba(13, 27, 30, 0.9)';
            backdrop = 'blur(8px)';
            borderStyle = '1px solid rgba(4, 120, 87, 0.3)';
            headerColor = '#34d399';
        } else if (bgType === 'Midnight Gradient') {
            bgStyle = 'linear-gradient(135deg, rgba(15,23,42,0.9) 0%, rgba(88,28,135,0.2) 100%)';
            backdrop = 'blur(12px)';
            borderStyle = '1px solid rgba(168,85,247,0.2)';
            headerColor = '#c084fc';
        } else if (bgType === 'Neon Dusk') {
            bgStyle = 'linear-gradient(135deg, rgba(24,24,37,0.95) 0%, rgba(225,29,72,0.15) 100%)';
            backdrop = 'blur(12px)';
            borderStyle = '1px solid rgba(244,63,94,0.3)';
            headerColor = '#fb7185';
        }
        
        // Border style
        const borderType = props.border_style || 'Solid';
        if (borderType === 'Dashed') {
            borderStyle = borderStyle.replace('solid', 'dashed');
        } else if (borderType === 'None') {
            borderStyle = 'none';
        }
        
        // Effects
        let shadowStyle = '0 8px 32px rgba(0, 0, 0, 0.3)';
        const effectType = props.effect || 'Shadow';
        if (effectType === 'Glow') {
            shadowStyle = '0 8px 32px rgba(0, 0, 0, 0.3), 0 0 20px rgba(99, 102, 241, 0.15)';
        } else if (effectType === 'None') {
            shadowStyle = 'none';
        }

        // Create card
        const card = document.createElement('div');
        card.className = 'at-ui-card';
        
        const cardWidth = props.ui_width || '100';
        if (cardWidth === '25') {
            card.style.gridColumn = 'span 3';
        } else if (cardWidth === '33') {
            card.style.gridColumn = 'span 4';
        } else if (cardWidth === '50') {
            card.style.gridColumn = 'span 6';
        } else {
            card.style.gridColumn = 'span 12';
        }

        card.style.background = bgStyle;
        card.style.backdropFilter = backdrop;
        card.style.webkitBackdropFilter = backdrop;
        card.style.border = borderStyle;
        card.style.borderRadius = '12px';
        card.style.padding = '1.5rem';
        card.style.boxShadow = shadowStyle;
        card.style.display = 'flex';
        card.style.flexDirection = 'column';
        card.style.gap = '1.25rem';
        
        if (props.custom_css) {
            const styleBlock = document.createElement('style');
            styleBlock.textContent = props.custom_css;
            card.appendChild(styleBlock);
        }

        // Card Header
        const cardHdr = document.createElement('h3');
        cardHdr.style.fontSize = '0.95rem';
        cardHdr.style.fontWeight = '700';
        cardHdr.style.letterSpacing = '0.04em';
        cardHdr.style.textTransform = 'uppercase';
        cardHdr.style.color = headerColor;
        cardHdr.style.borderBottom = '1px solid rgba(255, 255, 255, 0.06)';
        cardHdr.style.paddingBottom = '0.5rem';
        cardHdr.textContent = props.label || 'Dashboard Card';
        card.appendChild(cardHdr);

        // Row Container (flex wrap with gap)
        const row = document.createElement('div');
        row.style.display = 'flex';
        row.style.flexWrap = 'wrap';
        row.style.gap = '1rem';
        card.appendChild(row);

        if (cardWidgets.length === 0) {
            const emptyHint = document.createElement('div');
            emptyHint.style.fontSize = '0.78rem';
            emptyHint.style.color = '#475569';
            emptyHint.style.fontStyle = 'italic';
            emptyHint.textContent = 'Drag interface nodes onto this plate to place them here.';
            row.appendChild(emptyHint);
        }

        cardWidgets.forEach(n => {
            const wProps = n.properties || {};
            const widthPercent = wProps.ui_width || '100';
            const elWrap = document.createElement('div');
            elWrap.style.flex = '1 1 calc(' + widthPercent + '% - 1rem)';
            elWrap.style.minWidth = widthPercent === '100' ? '100%' : '200px';
            elWrap.style.display = 'flex';
            elWrap.style.flexDirection = 'column';
            elWrap.style.gap = '0.35rem';

            const labelText = wProps.label || n.label || '';

            if (n.type === 'ui.input_text') {
                const label = document.createElement('label');
                label.style.fontSize = '0.78rem';
                label.style.fontWeight = '500';
                label.style.color = '#94a3b8';
                label.textContent = labelText;
                elWrap.appendChild(label);

                let input;
                const savedVal = _interfaceValues[n.id] !== undefined ? _interfaceValues[n.id] : (wProps.value || '');
                _interfaceValues[n.id] = savedVal;

                if (wProps.multiline) {
                    input = document.createElement('textarea');
                    input.rows = 4;
                    input.style.resize = 'vertical';
                } else {
                    input = document.createElement('input');
                    input.type = 'text';
                }
                input.id = 'input_' + n.id;
                input.placeholder = wProps.placeholder || 'Type here...';
                input.value = savedVal;
                input.style.background = '#0f172a';
                input.style.border = '1px solid #334155';
                input.style.borderRadius = '6px';
                input.style.color = '#e2e8f0';
                input.style.padding = '0.5rem';
                input.style.fontSize = '0.8rem';
                input.style.outline = 'none';
                input.addEventListener('input', e => {
                    _interfaceValues[n.id] = e.target.value;
                });
                input.addEventListener('focus', () => { input.style.borderColor = '#06b6d4'; });
                input.addEventListener('blur', () => { input.style.borderColor = '#334155'; });
                elWrap.appendChild(input);

            } else if (n.type === 'ui.input_number') {
                const label = document.createElement('label');
                label.style.fontSize = '0.78rem';
                label.style.fontWeight = '500';
                label.style.color = '#94a3b8';
                label.textContent = labelText;
                elWrap.appendChild(label);

                const savedVal = _interfaceValues[n.id] !== undefined ? _interfaceValues[n.id] : (wProps.value ?? 0);
                _interfaceValues[n.id] = savedVal;

                const input = document.createElement('input');
                input.id = 'input_' + n.id;
                input.type = 'number';
                input.value = savedVal;
                if (wProps.min !== undefined && wProps.min !== '') input.min = wProps.min;
                if (wProps.max !== undefined && wProps.max !== '') input.max = wProps.max;
                if (wProps.step !== undefined) input.step = wProps.step;
                input.style.background = '#0f172a';
                input.style.border = '1px solid #334155';
                input.style.borderRadius = '6px';
                input.style.color = '#e2e8f0';
                input.style.padding = '0.5rem';
                input.style.fontSize = '0.8rem';
                input.style.outline = 'none';
                input.addEventListener('input', e => {
                    _interfaceValues[n.id] = parseFloat(e.target.value) || 0;
                });
                input.addEventListener('focus', () => { input.style.borderColor = '#06b6d4'; });
                input.addEventListener('blur', () => { input.style.borderColor = '#334155'; });
                elWrap.appendChild(input);

            } else if (n.type === 'ui.input_toggle') {
                const savedVal = _interfaceValues[n.id] !== undefined ? _interfaceValues[n.id] : !!wProps.value;
                _interfaceValues[n.id] = savedVal;

                const label = document.createElement('label');
                label.style.fontSize = '0.78rem';
                label.style.fontWeight = '500';
                label.style.color = '#94a3b8';
                label.style.display = 'flex';
                label.style.alignItems = 'center';
                label.style.gap = '0.5rem';
                label.style.cursor = 'pointer';

                const input = document.createElement('input');
                input.id = 'input_' + n.id;
                input.type = 'checkbox';
                input.checked = savedVal;
                input.style.accentColor = '#06b6d4';
                input.addEventListener('change', e => {
                    _interfaceValues[n.id] = e.target.checked;
                });

                label.appendChild(input);
                const spanText = document.createElement('span');
                spanText.textContent = labelText;
                label.appendChild(spanText);
                elWrap.appendChild(label);

            } else if (n.type === 'ui.button') {
                const btn = document.createElement('button');
                btn.id = 'btn_' + n.id;
                btn.dataset.nodeId = n.id;
                btn.style.marginTop = '0.5rem';
                btn.style.padding = '0.55rem 1rem';
                btn.style.borderRadius = '6px';
                btn.style.fontSize = '0.85rem';
                btn.style.fontWeight = '700';
                btn.style.cursor = 'pointer';
                btn.style.transition = 'all 0.15s';
                btn.style.display = 'flex';
                btn.style.alignItems = 'center';
                btn.style.justifyContent = 'center';
                btn.style.gap = '0.5rem';

                if (wProps.style === 'secondary') {
                    btn.style.background = 'transparent';
                    btn.style.border = '1px solid #475569';
                    btn.style.color = '#e2e8f0';
                    btn.addEventListener('mouseenter', () => { btn.style.background = 'rgba(255,255,255,0.04)'; });
                    btn.addEventListener('mouseleave', () => { btn.style.background = 'transparent'; });
                } else {
                    btn.style.background = '#06b6d4';
                    btn.style.border = 'none';
                    btn.style.color = '#0f172a';
                    btn.addEventListener('mouseenter', () => { btn.style.background = '#22d3ee'; });
                    btn.addEventListener('mouseleave', () => { btn.style.background = '#06b6d4'; });
                }

                btn.innerHTML = `<i class="fas fa-play" style="font-size: 0.75rem;"></i><span>${_esc(labelText)}</span>`;
                btn.addEventListener('click', () => {
                    _runInterfaceWorkflow(n.id, btn);
                });
                elWrap.appendChild(btn);

            } else if (n.type === 'ui.display_text') {
                const label = document.createElement('label');
                label.style.fontSize = '0.78rem';
                label.style.fontWeight = '500';
                label.style.color = '#94a3b8';
                label.textContent = labelText;
                elWrap.appendChild(label);

                const box = document.createElement('div');
                box.id = 'disp_' + n.id;
                box.style.background = '#0f172a';
                box.style.border = '1px solid #334155';
                box.style.borderRadius = '6px';
                box.style.padding = '0.65rem';
                box.style.fontSize = '0.8rem';
                box.style.minHeight = '60px';
                box.style.color = '#cbd5e1';
                box.style.overflowY = 'auto';
                box.style.whiteSpace = 'pre-wrap';
                box.style.wordBreak = 'break-word';

                const currentOutput = (n.output_data && n.output_data._display) || '';
                if (currentOutput) {
                    box.innerHTML = wProps.markdown ? _renderMarkdown(currentOutput) : _esc(currentOutput);
                } else {
                    box.innerHTML = '<span style="color:#475569;font-style:italic;">No output yet</span>';
                }
                elWrap.appendChild(box);

            } else if (n.type === 'ui.display_image') {
                const label = document.createElement('label');
                label.style.fontSize = '0.78rem';
                label.style.fontWeight = '500';
                label.style.color = '#94a3b8';
                label.textContent = labelText;
                elWrap.appendChild(label);

                const box = document.createElement('div');
                box.id = 'disp_' + n.id;
                box.style.background = '#0f172a';
                box.style.border = '1px solid #334155';
                box.style.borderRadius = '6px';
                box.style.padding = '0.5rem';
                box.style.display = 'flex';
                box.style.alignItems = 'center';
                box.style.justifyContent = 'center';
                box.style.overflow = 'hidden';
                box.style.minHeight = '120px';

                const currentOutput = (n.output_data && n.output_data._display_image) || '';
                if (currentOutput) {
                    const img = document.createElement('img');
                    img.src = currentOutput;
                    img.style.maxWidth = '100%';
                    if (wProps.aspect_ratio === '16/9') {
                        img.style.aspectRatio = '16/9';
                        img.style.objectFit = 'cover';
                    } else if (wProps.aspect_ratio === '1/1') {
                        img.style.aspectRatio = '1/1';
                        img.style.objectFit = 'cover';
                    } else {
                        img.style.aspectRatio = 'auto';
                    }
                    box.appendChild(img);
                } else {
                    box.innerHTML = '<span style="color:#475569;font-style:italic;">No image loaded</span>';
                }
                elWrap.appendChild(box);

            } else if (n.type === 'ui.custom_html') {
                const label = document.createElement('label');
                label.style.fontSize = '0.78rem';
                label.style.fontWeight = '500';
                label.style.color = '#94a3b8';
                label.textContent = labelText;
                elWrap.appendChild(label);

                const box = document.createElement('div');
                box.id = 'disp_' + n.id;
                box.dataset.displayNid = n.id;
                box.style.position = 'relative';

                if (wProps.css) {
                    const styleEl = document.createElement('style');
                    styleEl.textContent = wProps.css;
                    box.appendChild(styleEl);
                }

                const htmlWrapper = document.createElement('div');
                
                const currentOutput = (n.output_data && n.output_data._display_html) || '';
                let finalHtml = wProps.html || '';
                htmlWrapper.innerHTML = finalHtml;
                box.appendChild(htmlWrapper);

                // Populate output tags initially if we have output data
                if (currentOutput) {
                    htmlWrapper.querySelectorAll('.at-html-value').forEach(el => {
                        el.innerHTML = currentOutput;
                    });
                    htmlWrapper.querySelectorAll('.at-text-value').forEach(el => {
                        el.textContent = currentOutput;
                    });
                }

                elWrap.appendChild(box);

                if (wProps.js) {
                    try {
                        const helpers = {
                            getVariable: (name) => {
                                const inputNode = _active.nodes.find(node => 
                                    node.type.startsWith('ui.input_') && 
                                    ((node.properties && node.properties.name === name) || node.id === name)
                                );
                                if (!inputNode) return undefined;
                                return _interfaceValues[inputNode.id] !== undefined ? _interfaceValues[inputNode.id] : ((inputNode.properties || {}).value || '');
                            },
                            setVariable: (name, value) => {
                                const inputNode = _active.nodes.find(node => 
                                    node.type.startsWith('ui.input_') && 
                                    ((node.properties && node.properties.name === name) || node.id === name)
                                );
                                if (!inputNode) return;
                                _interfaceValues[inputNode.id] = value;
                                const inputEl = _e.interfaceContainer.querySelector('#input_' + inputNode.id);
                                if (inputEl) {
                                    if (inputEl.type === 'checkbox') {
                                        inputEl.checked = !!value;
                                    } else {
                                        inputEl.value = value;
                                    }
                                    inputEl.dispatchEvent(new Event('change'));
                                }
                            },
                            trigger: (btnIdOrLabel) => {
                                const btnNode = _active.nodes.find(node => 
                                    node.type === 'ui.button' && 
                                    (node.id === btnIdOrLabel || (node.properties && node.properties.label === btnIdOrLabel))
                                );
                                if (!btnNode) return;
                                const btnEl = _e.interfaceContainer.querySelector('button[data-node-id="' + btnNode.id + '"]');
                                _runInterfaceWorkflow(btnNode.id, btnEl || document.createElement('button'));
                            }
                        };
                        const userFn = new Function('element', 'helpers', wProps.js);
                        userFn.call(box, box, helpers);
                    } catch (err) {
                        console.error('Error running custom JS for node ' + n.id + ':', err);
                    }
                }
            }

            row.appendChild(elWrap);
        });

        _e.interfaceContainer.appendChild(card);
    }

    async function _runInterfaceWorkflow(buttonNodeId, btnElement) {
        if (!_active) return;
        btnElement.disabled = true;
        const origHtml = btnElement.innerHTML;

        btnElement.style.opacity = '0.6';
        btnElement.innerHTML = `<i class="fas fa-spinner fa-spin" style="font-size: 0.75rem;"></i><span>Running…</span>`;

        // Gather all variables (mapped by name AND node ID)
        const vars = {};
        _active.nodes.forEach(n => {
            if (n.type.startsWith('ui.input_')) {
                const val = _interfaceValues[n.id] !== undefined ? _interfaceValues[n.id] : ((n.properties || {}).value || '');
                vars[n.id] = val;
                if (n.properties && n.properties.name) {
                    vars[n.properties.name] = val;
                }
            }
        });

        // Clear output display elements in GUI
        _active.nodes.forEach(n => {
            if (n.type.startsWith('ui.display_')) {
                const box = _$('disp_' + n.id);
                if (box) {
                    box.innerHTML = `<div style="display:flex;align-items:center;gap:6px;color:#06b6d4;font-size:0.75rem;"><i class="fas fa-spinner fa-spin"></i> Running…</div>`;
                }
            } else if (n.type === 'ui.custom_html') {
                const box = _$('disp_' + n.id);
                if (box) {
                    box.querySelectorAll('.at-html-value').forEach(el => {
                        el.innerHTML = `<i class="fas fa-spinner fa-spin"></i> Running…`;
                    });
                    box.querySelectorAll('.at-text-value').forEach(el => {
                        el.textContent = `Running…`;
                    });
                }
            }
        });

        try {
            const r = await fetch('/api/automate/workflows/' + _active.id + '/run-stream', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({
                    trigger_id: buttonNodeId,
                    variables: vars
                }),
            });

            if (!r.ok) throw new Error('Server error ' + r.status);

            const reader = r.body.getReader();
            const decoder = new TextDecoder();
            let buf = '';

            while (true) {
                const { value, done } = await reader.read();
                if (done) break;

                buf += decoder.decode(value, { stream: true });
                const lines = buf.split('\n');
                buf = lines.pop();

                for (const line of lines) {
                    if (!line.startsWith('data: ')) continue;
                    let ev;
                    try { ev = JSON.parse(line.slice(6)); } catch (_) { continue; }

                    if (ev.type === 'node_status') {
                        // Store output data on active node definition so it persists when returning to graph view
                        const activeNode = _active.nodes.find(n => n.id === ev.node_id);
                        if (activeNode) {
                            activeNode.output_data = ev.outputs || {};
                        }

                        if (ev.status === 'done' && ev.outputs) {
                            if (ev.outputs._display !== undefined) {
                                const box = _$('disp_' + ev.node_id);
                                if (box) {
                                    const dispNode = _active.nodes.find(n => n.id === ev.node_id);
                                    const renderMd = dispNode && (dispNode.properties || {}).markdown;
                                    box.innerHTML = renderMd ? _renderMarkdown(ev.outputs._display) : _esc(ev.outputs._display);
                                }
                            }
                            if (ev.outputs._display_image !== undefined) {
                                const box = _$('disp_' + ev.node_id);
                                if (box) {
                                    const dispNode = _active.nodes.find(n => n.id === ev.node_id);
                                    const ratio = dispNode && (dispNode.properties || {}).aspect_ratio;
                                    box.innerHTML = '';
                                    if (ev.outputs._display_image) {
                                        const img = document.createElement('img');
                                        img.src = ev.outputs._display_image;
                                        img.style.maxWidth = '100%';
                                        if (ratio === '16/9') {
                                            img.style.aspectRatio = '16/9';
                                            img.style.objectFit = 'cover';
                                        } else if (ratio === '1/1') {
                                            img.style.aspectRatio = '1/1';
                                            img.style.objectFit = 'cover';
                                        } else {
                                            img.style.aspectRatio = 'auto';
                                        }
                                        box.appendChild(img);
                                    } else {
                                        box.innerHTML = '<span style="color:#475569;font-style:italic;">No image loaded</span>';
                                    }
                                }
                            }
                            if (ev.outputs._display_html !== undefined) {
                                const box = _$('disp_' + ev.node_id);
                                if (box) {
                                    // Update elements with class 'at-html-value'
                                    box.querySelectorAll('.at-html-value').forEach(el => {
                                        el.innerHTML = ev.outputs._display_html;
                                    });
                                    // Update elements with class 'at-text-value'
                                    box.querySelectorAll('.at-text-value').forEach(el => {
                                        el.textContent = ev.outputs._display_html;
                                    });
                                    // Dispatch custom update event
                                    box.dispatchEvent(new CustomEvent('update', { detail: { value: ev.outputs._display_html } }));
                                }
                            }
                        } else if (ev.status === 'error') {
                            const box = _$('disp_' + ev.node_id);
                            if (box) {
                                box.innerHTML = `<span style="color:#f87171;"><i class="fas fa-circle-exclamation"></i> Error: ${_esc(ev.error || 'Execution failed')}</span>`;
                            }
                        }
                    }
                }
            }
        } catch (err) {
            console.error('[Automate] Custom UI run failed:', err);
            _toast('Execution failed: ' + err.message, true);
        } finally {
            btnElement.disabled = false;
            btnElement.style.opacity = '1';
            btnElement.innerHTML = origHtml;
            
            // Redraw display/html boxes that are still marked as "Running..." to idle empty state
            _active.nodes.forEach(n => {
                if (n.type.startsWith('ui.display_')) {
                    const box = _$('disp_' + n.id);
                    if (box && box.textContent.includes('Running…')) {
                        if (n.type === 'ui.display_text') {
                            box.innerHTML = '<span style="color:#475569;font-style:italic;">No output yet</span>';
                        } else {
                            box.innerHTML = '<span style="color:#475569;font-style:italic;">No image loaded</span>';
                        }
                    }
                } else if (n.type === 'ui.custom_html') {
                    const box = _$('disp_' + n.id);
                    if (box) {
                        box.querySelectorAll('.at-html-value').forEach(el => {
                            if (el.textContent.includes('Running…')) {
                                el.innerHTML = '<span style="color:#475569;font-style:italic;">No output yet</span>';
                            }
                        });
                        box.querySelectorAll('.at-text-value').forEach(el => {
                            if (el.textContent.includes('Running…')) {
                                el.textContent = 'No output yet';
                            }
                        });
                    }
                }
            });
        }
    }

    function _renderMarkdown(text) {
        if (typeof marked !== 'undefined' && marked.parse) {
            try { return marked.parse(text); } catch (_) {}
        }
        return _esc(text).replace(/\n/g, '<br>');
    }

    // Unified sidebar navigation

    function _showPage(name) {
        _sidebarPage = name;
        var meta = _NAV_META[name] || _NAV_META.workflows;

        // Update the nav button label + icon
        if (_e.navIcon)  _e.navIcon.className  = 'fas ' + meta.icon + ' at-nav-icon';
        if (_e.navLabel) _e.navLabel.textContent = meta.label;

        // Close the dropdown
        if (_e.sidebarNav) _e.sidebarNav.classList.remove('at-nav-open');

        // Mark active nav item
        if (_e.sidebarNavMenu) {
            _e.sidebarNavMenu.querySelectorAll('.at-sidebar-nav-item').forEach(function (btn) {
                btn.classList.toggle('at-nav-active', btn.dataset.nav === name);
            });
        }

        // Panel visibility
        if (_e.explorer)  _e.explorer.style.display  = name === 'workflows' ? '' : 'none';
        if (_e.inspector) _e.inspector.style.display = (name === 'inspector' || name === 'results') ? '' : 'none';
        if (_e.pubvars)   _e.pubvars.style.display   = name === 'pubvars' ? '' : 'none';

        // Render content
        if (name === 'results') {
            _renderResults();
        } else if (name === 'pubvars') {
            _renderPubVars();
        }
    }

    // Shortcuts used by the rest of the code
    function _showExplorer() { _showPage('workflows'); }
    function _showInspector() { _showPage('inspector'); }

    //  Canvas / node rendering

    function _renderCanvas() {
        _disposeAll3DViewers();
        // Remove old node elements (keep SVG)
        Array.from(_e.canvasInner.children).forEach(function (c) {
            if (c !== _e.svg) c.remove();
        });
        if (!_active) return;
        
        // Render ui.plate nodes first so they sit in the background of other nodes
        _active.nodes.forEach(function (n) {
            if (n.type === 'ui.plate') _renderNode(n);
        });
        _active.nodes.forEach(function (n) {
            if (n.type !== 'ui.plate') _renderNode(n);
        });
        
        // Defer connections & minimap one frame so nodes have layout
        requestAnimationFrame(function () {
            _renderConns();
            _renderMiniMap();
            _validateWorkflowHealth();
        });
        // Refresh the trigger dropdown to match current node list
        _renderTriggerDropdown();
    }

    function _renderNode(nd) {
        const td = _typeDef(nd.type);
        const color   = td.color || '#64748b';
        const colorBg = color + '20';

        const el = document.createElement('div');
        el.dataset.nodeId = nd.id;
        el.style.left   = nd.x + 'px';
        el.style.top    = nd.y + 'px';

        if (nd.type === 'ui.plate') {
            const props = nd.properties || {};
            const pw = parseFloat(props.plate_width) || 500;
            const ph = parseFloat(props.plate_height) || 380;
            el.className = 'at-node at-node-plate' + (_selNodeIds.has(nd.id) ? ' at-selected' : '');
            el.style.width = pw + 'px';
            el.style.height = ph + 'px';
            el.style.zIndex = '1';
            
            const title = _esc(props.label || 'Dashboard Card');
            const bg = _esc(props.background || 'Glassmorphism');
            
            el.innerHTML = 
                '<div class="at-node-plate-hdr">' +
                '  <i class="fas fa-table-cells-large" style="margin-right:0.4rem;color:#6366f1;"></i>' +
                '  <span class="at-node-plate-title">' + title + '</span>' +
                '  <span class="at-node-plate-bg" style="font-size:0.65rem;color:#64748b;margin-left:auto;">' + bg + '</span>' +
                '</div>' +
                '<div class="at-node-plate-body" style="flex:1;"></div>' +
                '<div class="at-node-plate-del-wrap" style="position:absolute;top:10px;right:10px;z-index:10;">' +
                '  <button class="at-node-del" data-del-node="' + nd.id + '" title="Delete Plate">' +
                '    <i class="fas fa-xmark"></i>' +
                '  </button>' +
                '</div>' +
                '<div class="at-plate-resizer at-plate-resizer-e" data-resize-plate="' + nd.id + '" data-handle="e" title="Drag to resize width"></div>' +
                '<div class="at-plate-resizer at-plate-resizer-s" data-resize-plate="' + nd.id + '" data-handle="s" title="Drag to resize height"></div>' +
                '<div class="at-plate-resizer at-plate-resizer-se" data-resize-plate="' + nd.id + '" data-handle="se" title="Drag to resize plate">' +
                '  <svg width="10" height="10" viewBox="0 0 10 10" fill="none"><path d="M9 1L1 9M9 5L5 9M9 9L9 9" stroke="currentColor" stroke-width="1.5" stroke-linecap="round"/></svg>' +
                '</div>';
            
            _e.canvasInner.insertBefore(el, _e.svg);
            return;
        }

        el.className    = 'at-node' +
            (nd.properties && nd.properties.plate_id ? ' at-node-snapped' : '') +
            (_selNodeIds.has(nd.id) ? ' at-selected' : '');

        const inputsHtml = (td.inputs || []).map(function (p) {
            return (
                '<div class="at-port-row at-input" data-node-id="' + nd.id +
                '" data-port="' + p.name + '" data-port-type="input">' +
                '<div class="at-port at-input"></div>' +
                '<span class="at-port-label">' + _esc(p.label) + '</span>' +
                '</div>'
            );
        }).join('');

        const outputsHtml = (td.outputs || []).map(function (p) {
            return (
                '<div class="at-port-row at-output" data-node-id="' + nd.id +
                '" data-port="' + p.name + '" data-port-type="output">' +
                '<span class="at-port-label">' + _esc(p.label) + '</span>' +
                '<div class="at-port at-output"></div>' +
                '</div>'
            );
        }).join('');

        const isAI        = nd.type.startsWith('ai.');
        const isDisplay   = nd.type === 'output.display';
        const isPreview   = nd.type === 'output.preview';
        const isViewer3D  = nd.type === 'output.viewer_3d';
        const isPause     = nd.type === 'flow.pause';
        const isCapture   = nd.type === 'action.screenshot' || nd.type === 'action.camera_capture';
        const isSchedule  = nd.type === 'trigger.schedule';
        const isTextInput = nd.type === 'input.text' || nd.type === 'input.number' || nd.type === 'input.list';
        const isGlobal    = nd.type && nd.type.startsWith('global.');
        const isTrigger   = nd.type.startsWith('trigger.');
        const isAssetNode = _ASSET_NODE_RE.test(nd.type);   // model / asset / flow nodes
        const showResult  = (isAI && nd.properties['show_result'] !== false) || isDisplay || isPreview || isViewer3D;
        const isFullRes   = !!(nd.properties && nd.properties['full_res']);

        if (isViewer3D) el.classList.add('at-node-viewer3d');
        if (isPreview)  el.classList.add('at-node-preview');
        if (isFullRes)  el.classList.add('at-node-fullres');

        // AI extra bar: model badge + test button
        const aiBarHtml = isAI
            ? '<div class="at-node-ai-bar">' +
              '  <span class="at-node-model-badge" data-model-badge="' + nd.id + '">' +
                   _esc(nd.properties['model'] || 'no model') +
              '  </span>' +
              '  <button class="at-node-test-btn" data-test-node="' + nd.id + '" title="Test this node">' +
              '    <i class="fas fa-bolt"></i> Test' +
              '  </button>' +
              '</div>'
            : '';

        const hdrTitle = isCapture ? 'Preview' : (isPreview ? 'Media Preview' : (isViewer3D ? '3D Viewer' : 'Result'));
        const hdrIcon  = (isCapture || isPreview) ? 'eye' : ((isAssetNode || isViewer3D) ? 'cube' : 'sparkles');
        const resultHtml = (isAI || isDisplay || isPreview || isViewer3D || isCapture || isAssetNode)
            ? '<div class="at-node-result" data-node-result="' + nd.id + '" style="display:none">' +
              '  <div class="at-node-result-hdr">' +
              '    <span><i class="fas fa-' + hdrIcon + '"></i> ' + hdrTitle + '</span>' +
              '    <div class="at-node-result-hdr-actions">' +
              '      <button type="button" class="at-node-result-expand' + (isFullRes ? ' active' : '') + '" data-toggle-fullres="' + nd.id + '" title="Toggle full-resolution inline view"><i class="fas fa-expand-alt"></i></button>' +
              '      <button type="button" class="at-node-result-close" data-close-result="' + nd.id + '">✕</button>' +
              '    </div>' +
              '  </div>' +
              '  <div class="at-node-result-body" data-node-result-body="' + nd.id + '"></div>' +
              '</div>'
            : '';

        const pauseHtml = (function () {
            if (!isPause) return '';
            const enabled = !nd.properties || nd.properties.enabled !== false;
            return '<div class="at-pause-strip ' + (enabled ? 'at-pause-on' : 'at-pause-off') + '" data-pause-strip="' + nd.id + '">' +
                   '  <span class="at-pause-state-badge" data-pause-label>' + (enabled ? 'PAUSE ON' : 'BYPASS') + '</span>' +
                   '  <label class="at-prop-toggle at-pause-quick-toggle" title="Toggle pause gate ON / OFF">' +
                   '    <input type="checkbox" data-pause-toggle="' + nd.id + '"' + (enabled ? ' checked' : '') + '>' +
                   '    <span class="at-prop-toggle-pill"></span>' +
                   '  </label>' +
                   '</div>' +
                   '<div class="at-pause-gate-slot" data-pause-slot="' + nd.id + '"></div>';
        }());

        // Compact schedule list — shown on the node card for schedule nodes
        const schedHtml = isSchedule ? _buildScheduleCardHtml(nd) : '';

        // Value preview strip — shown on text / number / list input nodes
        const valuePreviewHtml = (function () {
            if (!isTextInput) return '';
            // Pick the right property key for each input type
            // input.text and input.number both use 'value'; input.list uses 'items'
            const propKey = nd.type === 'input.list' ? 'items' : 'value';
            const raw   = String(nd.properties[propKey] !== undefined ? nd.properties[propKey] : '');
            const empty = !raw.trim();
            // Clip very long strings before putting them in the DOM
            const display = raw.length > 240 ? raw.slice(0, 240) : raw;
            return '<div class="at-node-value-preview' + (empty ? ' at-preview-empty' : '') +
                   '" data-value-preview="' + nd.id + '">' +
                   (empty ? 'No text set…' : _esc(display)) +
                   '</div>';
        }());

        // Global strip — shown on all global.* nodes (always public/exposed)
        const globalHtml = (function () {
            if (!isGlobal) return '';
            var paramName = nd.properties['name'] || 'param';
            var nodeKind  = nd.type.replace('global.', ''); // "text", "number", "database", …
            var rawVal    = nd.properties['value'];
            var defVal    = (rawVal !== undefined && rawVal !== null) ? String(rawVal) : '';
            // For toggle show true/false rather than blank
            if (nd.type === 'global.toggle') defVal = rawVal ? 'true' : 'false';
            var preview   = defVal.length > 30 ? defVal.slice(0, 30) + '…' : (defVal || '(default)');
            return '<div class="at-node-var-strip" data-var-strip="' + nd.id + '">' +
                   '<span class="at-var-badge at-var-badge-global" title="Exposed via API">GLOBAL</span>' +
                   '<span class="at-var-name">$' + _esc(paramName) + '</span>' +
                   '<span class="at-var-type">' + _esc(nodeKind) + '</span>' +
                   '<span class="at-var-default">' + _esc(preview) + '</span>' +
                   '</div>';
        }());

        // Trigger name strip — shown on trigger.* nodes when a name is set
        const trigNameHtml = (function () {
            if (!isTrigger) return '';
            var tName = (nd.properties && nd.properties['name'])
                ? nd.properties['name'].trim() : '';
            return '<div class="at-node-trig-name" data-trig-name="' + nd.id + '"' +
                   (tName ? '' : ' style="display:none"') + '>' +
                   '<i class="fas fa-tag"></i>' +
                   '<span>' + _esc(tName) + '</span>' +
                   '</div>';
        }());

        el.innerHTML =
            '<div class="at-node-hdr">' +
            '  <div class="at-node-icon" style="background:' + colorBg + ';color:' + color + '">' +
            '    <i class="fas ' + (td.icon || 'fa-cube') + '"></i>' +
            '  </div>' +
            '  <span class="at-node-label">' + _esc(nd.label || td.label) + '</span>' +
            '  <button class="at-node-del" data-del-node="' + nd.id + '" title="Delete node">' +
            '    <i class="fas fa-xmark"></i>' +
            '  </button>' +
            '</div>' +
            '<div class="at-node-ports">' +
            '  <div class="at-node-inputs">'  + inputsHtml  + '</div>' +
            '  <div class="at-node-outputs">' + outputsHtml + '</div>' +
            '</div>' +
            schedHtml +
            valuePreviewHtml +
            globalHtml +
            trigNameHtml +
            pauseHtml +
            aiBarHtml +
            resultHtml;

        _e.canvasInner.insertBefore(el, _e.svg);
    }

    function _typeDef(typeStr) {
        return _nodeTypes.find(function (t) { return t.type === typeStr; }) ||
               { label: typeStr, icon: 'fa-cube', color: '#64748b', inputs: [], outputs: [], properties: [] };
    }

    //  Connection rendering (SVG)

    function _renderConns() {
        // Remove existing connection paths (keep defs and temp line)
        Array.from(_e.svg.children).forEach(function (c) {
            if (c.tagName !== 'defs' && !c.classList.contains('at-conn-temp')) c.remove();
        });
        if (!_active) return;

        // Build a quick node-id → type map for global connection detection
        var _nodeTypeMap = {};
        (_active.nodes || []).forEach(function (n) { _nodeTypeMap[n.id] = n.type || ''; });

        _active.connections.forEach(function (conn) {
            var isTriggerConn = (conn.targetPort === '__trigger__');
            var isGlobalConn  = (_nodeTypeMap[conn.sourceNodeId] || '').startsWith('global.');
            var src = _portPos(conn.sourceNodeId, conn.sourcePort, 'output');
            var tgt = isTriggerConn
                ? _nodeCenterLeftPos(conn.targetNodeId)
                : _portPos(conn.targetNodeId, conn.targetPort, 'input');
            if (!src || !tgt) return;

            var isSelected = (conn.id === _selConnId);

            // Check if this connection had live data flowing through it
            var hasFlow = false;
            var flowValue = null;
            if (_lastExecData && _lastExecData.node_outputs) {
                var srcOutputs = _lastExecData.node_outputs[conn.sourceNodeId];
                if (srcOutputs) {
                    if (isTriggerConn) {
                        hasFlow = true;
                    } else if (srcOutputs[conn.sourcePort] !== undefined) {
                        hasFlow = true;
                        flowValue = srcOutputs[conn.sourcePort];
                    }
                }
            }

            const path = document.createElementNS('http://www.w3.org/2000/svg', 'path');
            path.setAttribute('class',
                'at-conn' +
                (isTriggerConn ? ' at-conn-trigger' : '') +
                (isGlobalConn  ? ' at-conn-global'  : '') +
                (hasFlow       ? ' at-conn-flow'    : '') +
                (isSelected    ? ' at-conn-selected' : ''));
            path.setAttribute('d', _bezier(src.x, src.y, tgt.x, tgt.y));
            path.dataset.connId = conn.id;
            if (flowValue !== null && flowValue !== undefined) {
                var valStr = typeof flowValue === 'object' ? JSON.stringify(flowValue) : String(flowValue);
                path.dataset.flowValue = valStr;
            }
            _e.svg.appendChild(path);
        });

        // Update connected-port markers
        _updatePortMarkers();
    }

    function _showWireFlowTooltip(valStr, mx, my) {
        let pill = document.getElementById('at-wire-flow-pill');
        if (!pill) {
            pill = document.createElement('div');
            pill.id = 'at-wire-flow-pill';
            pill.className = 'at-flow-pill';
            document.body.appendChild(pill);
        }
        var display = valStr.length > 55 ? valStr.slice(0, 52) + '…' : valStr;
        pill.innerHTML = '<i class="fas fa-arrow-right"></i><span>' + _esc(display) + '</span>';
        pill.style.display = 'flex';
        pill.style.left = (mx + 12) + 'px';
        pill.style.top  = (my - 28) + 'px';
    }

    function _hideWireFlowTooltip() {
        const pill = document.getElementById('at-wire-flow-pill');
        if (pill) pill.style.display = 'none';
    }

    /**
     * Canvas-inner coordinates of the left-edge centre of a node.
     * Used as the target point for trigger connections (no specific input port).
     */
    function _nodeCenterLeftPos(nodeId) {
        var el = _e.canvasInner.querySelector('[data-node-id="' + nodeId + '"].at-node');
        if (!el) return null;
        var eRect = el.getBoundingClientRect();
        var iRect = _e.canvasInner.getBoundingClientRect();
        return {
            x: (eRect.left - iRect.left) / _view.scale,
            y: (eRect.top + eRect.height / 2 - iRect.top) / _view.scale,
        };
    }

    /** Get canvas-inner coordinates of a port dot. */
    function _portPos(nodeId, portName, portType) {
        const row = _e.canvasInner.querySelector(
            '[data-node-id="' + nodeId + '"][data-port="' + portName + '"][data-port-type="' + portType + '"]'
        );
        if (!row) return null;
        const dot = row.querySelector('.at-port');
        if (!dot) return null;

        const dRect = dot.getBoundingClientRect();
        const iRect = _e.canvasInner.getBoundingClientRect();
        return {
            x: (dRect.left + dRect.width  / 2 - iRect.left) / _view.scale,
            y: (dRect.top  + dRect.height / 2 - iRect.top)  / _view.scale,
        };
    }

    function _bezier(sx, sy, tx, ty) {
        const dx = tx - sx;
        const cp = Math.max(BEZIER_MIN_CP, Math.abs(dx) * 0.45);
        return 'M ' + sx + ' ' + sy +
               ' C ' + (sx + cp) + ' ' + sy + ',' +
                       (tx - cp) + ' ' + ty + ',' +
                       tx + ' ' + ty;
    }

    /**
     * Colour input port dots based on their state:
     *   green  (.at-port-wired)  — an active wire is providing the value
     *   blue   (.at-port-valued) — no wire, but property is configured
     *   grey   (default)         — no wire and no property value
     *
     * Output port dots keep the existing .at-connected marker (grey fill).
     */
    function _updatePortMarkers() {
        if (!_active) return;

        // Reset all states
        _e.canvasInner.querySelectorAll('.at-port').forEach(function (p) {
            p.classList.remove('at-connected', 'at-port-wired', 'at-port-valued');
        });

        // Build a set of wired input port keys ("nodeId:portName")
        var wiredInputs = new Set();
        _active.connections.forEach(function (conn) {
            // Output port: mark source dot with the classic "connected" indicator
            var srcRow = _e.canvasInner.querySelector(
                '[data-node-id="' + conn.sourceNodeId +
                '"][data-port="' + conn.sourcePort + '"][data-port-type="output"]'
            );
            if (srcRow) { var d = srcRow.querySelector('.at-port'); if (d) d.classList.add('at-connected'); }

            // '__trigger__' wires target the node body — no input port dot to update
            if (conn.targetPort !== '__trigger__') {
                wiredInputs.add(conn.targetNodeId + ':' + conn.targetPort);
            }
        });

        // Colour every input port dot
        _e.canvasInner.querySelectorAll('.at-port-row.at-input').forEach(function (row) {
            var nodeId = row.dataset.nodeId;
            var port   = row.dataset.port;
            var dot    = row.querySelector('.at-port');
            if (!dot) return;

            if (wiredInputs.has(nodeId + ':' + port)) {
                // GREEN — live wire
                dot.classList.add('at-port-wired');
            } else {
                // BLUE — property has a non-empty, non-default value configured
                var nd  = _active.nodes.find(function (n) { return n.id === nodeId; });
                var val = nd && nd.properties[port];
                var hasVal = val !== undefined && val !== null && val !== '' &&
                             !(Array.isArray(val) && val.length === 0);
                if (hasVal) dot.classList.add('at-port-valued');
            }
        });
    }

    //  Palette

    function _renderPalette(filter) {
        const list = _e.paletteList;
        list.innerHTML = '';
        const q = filter ? filter.toLowerCase() : '';

        // Group by category
        const cats = {};
        _nodeTypes.forEach(function (t) {
            if (q && t.label.toLowerCase().indexOf(q) === -1) return;
            const cat = t.category || 'Other';
            if (!cats[cat]) cats[cat] = [];
            cats[cat].push(t);
        });

        Object.keys(cats).forEach(function (cat) {
            if (cats[cat].length === 0) return;

            const label = document.createElement('div');
            label.className   = 'at-palette-cat';
            label.textContent = cat;
            list.appendChild(label);

            cats[cat].forEach(function (t) {
                const color = t.color || '#64748b';
                const item  = document.createElement('div');
                item.className = 'at-palette-item';
                item.title     = t.label;
                item.innerHTML =
                    '<div class="at-palette-icon" style="background:' + color + '20;color:' + color + '">' +
                    '  <i class="fas ' + (t.icon || 'fa-cube') + '"></i>' +
                    '</div>' +
                    '<span class="at-palette-name">' + _esc(t.label) + '</span>';
                item.addEventListener('click', function () { _addNode(t.type); });
                list.appendChild(item);
            });
        });

        if (list.children.length === 0) {
            list.innerHTML = '<div style="padding:1rem 0.5rem;font-size:0.75rem;color:var(--text-muted,#64748b)">No nodes match.</div>';
        }
    }

    //  Spotlight Quick-Add Modal

    function _openSpotlight(screenX, screenY) {
        if (!_active) {
            _toast('Open or create a workflow first.');
            return;
        }
        if (!_e.spotlightOverlay) return;

        const rect = _e.canvas.getBoundingClientRect();
        let targetScreenX = screenX;
        let targetScreenY = screenY;

        if (targetScreenX === undefined || targetScreenY === undefined || targetScreenX === null || targetScreenY === null) {
            if (_lastMouseX !== null && _lastMouseY !== null) {
                targetScreenX = _lastMouseX;
                targetScreenY = _lastMouseY;
            } else {
                targetScreenX = rect.left + rect.width / 2;
                targetScreenY = rect.top + rect.height / 2;
            }
        }

        const canvasX = Math.round(((targetScreenX - rect.left - _view.x) / _view.scale - NODE_WIDTH / 2) / 20) * 20;
        const canvasY = Math.round(((targetScreenY - rect.top - _view.y) / _view.scale - 40) / 20) * 20;
        _spotlightSpawnCoords = { canvasX, canvasY };

        // Position contextual popover directly at cursor, clamped inside viewport
        const popW = 430;
        const popH = 440;
        const pad  = 16;
        let posX = targetScreenX + 8;
        let posY = targetScreenY + 8;

        if (posX + popW > window.innerWidth - pad) {
            posX = Math.max(pad, targetScreenX - popW - 8);
        }
        if (posY + popH > window.innerHeight - pad) {
            posY = Math.max(pad, targetScreenY - popH - 8);
        }

        if (_e.spotlightModal) {
            _e.spotlightModal.style.left = Math.round(posX) + 'px';
            _e.spotlightModal.style.top  = Math.round(posY) + 'px';
        }

        _e.spotlightOverlay.style.display = 'block';
        _currentSpotlightCat = 'all';
        if (_e.spotlightCats) {
            _e.spotlightCats.querySelectorAll('.at-spotlight-cat').forEach(function (c) {
                c.classList.toggle('active', c.dataset.cat === 'all');
            });
        }
        if (_e.spotlightInput) {
            _e.spotlightInput.value = '';
            _e.spotlightInput.focus();
        }
        _spotlightActiveIndex = 0;
        _renderSpotlightList('', 'all');
    }

    function _closeSpotlight() {
        if (!_e.spotlightOverlay) return;
        _e.spotlightOverlay.style.display = 'none';
        _spotlightSpawnCoords = null;
    }

    function _renderSpotlightList(query, category) {
        if (!_e.spotlightList) return;
        _e.spotlightList.innerHTML = '';
        const q = (query || '').toLowerCase().trim();
        const catFilter = category || _currentSpotlightCat || 'all';

        _spotlightItems = _nodeTypes.filter(function (t) {
            const matchesCat = (catFilter === 'all') ||
                (t.category && t.category.toLowerCase().indexOf(catFilter.toLowerCase()) !== -1) ||
                (t.type && t.type.toLowerCase().startsWith(catFilter.toLowerCase() + '.'));
            if (!matchesCat) return false;

            if (!q) return true;
            const inLabel = t.label && t.label.toLowerCase().indexOf(q) !== -1;
            const inType  = t.type && t.type.toLowerCase().indexOf(q) !== -1;
            const inCat   = t.category && t.category.toLowerCase().indexOf(q) !== -1;
            const inDesc  = t.description && t.description.toLowerCase().indexOf(q) !== -1;
            return inLabel || inType || inCat || inDesc;
        });

        if (_e.spotlightCount) {
            _e.spotlightCount.textContent = _spotlightItems.length + ' node' + (_spotlightItems.length !== 1 ? 's' : '');
        }

        if (_spotlightItems.length === 0) {
            _e.spotlightList.innerHTML = '<div style="padding:2.2rem 1rem;text-align:center;color:#64748b;font-size:0.85rem;"><i class="fas fa-search" style="margin-bottom:0.5rem;display:block;opacity:0.4;font-size:1.6rem;"></i>No nodes matching "' + _esc(q) + '"</div>';
            return;
        }

        if (_spotlightActiveIndex >= _spotlightItems.length) {
            _spotlightActiveIndex = 0;
        }

        _spotlightItems.forEach(function (t, idx) {
            const item = document.createElement('div');
            item.className = 'at-spotlight-item' + (idx === _spotlightActiveIndex ? ' active' : '');
            const color = t.color || '#38bdf8';
            const icon  = t.icon  || 'fa-bolt';
            const catName = t.category || 'General';

            item.innerHTML =
                '<div class="at-spotlight-icon" style="background:' + color + '22;color:' + color + ';">' +
                '  <i class="fas ' + icon + '"></i>' +
                '</div>' +
                '<div class="at-spotlight-item-body">' +
                '  <div class="at-spotlight-item-title-row">' +
                '    <span class="at-spotlight-item-name">' + _esc(t.label) + '</span>' +
                '    <span class="at-spotlight-item-cat" style="background:' + color + '18;color:' + color + ';">' + _esc(catName) + '</span>' +
                '  </div>' +
                '  <span class="at-spotlight-item-desc">' + _esc(t.description || t.type) + '</span>' +
                '</div>';

            item.addEventListener('mouseenter', function () {
                _spotlightActiveIndex = idx;
                _updateSpotlightActiveItem();
            });

            item.addEventListener('click', function () {
                _insertFromSpotlight(t.type);
            });

            _e.spotlightList.appendChild(item);
        });

        _scrollSpotlightActiveIntoView();
    }

    function _updateSpotlightActiveItem() {
        if (!_e.spotlightList) return;
        const items = _e.spotlightList.querySelectorAll('.at-spotlight-item');
        items.forEach(function (el, idx) {
            el.classList.toggle('active', idx === _spotlightActiveIndex);
        });
        _scrollSpotlightActiveIntoView();
    }

    function _scrollSpotlightActiveIntoView() {
        if (!_e.spotlightList) return;
        const activeEl = _e.spotlightList.querySelector('.at-spotlight-item.active');
        if (activeEl) {
            activeEl.scrollIntoView({ block: 'nearest' });
        }
    }

    function _insertFromSpotlight(typeStr) {
        if (!typeStr) return;
        const coords = _spotlightSpawnCoords;
        _closeSpotlight();
        if (coords) {
            _addNode(typeStr, coords.canvasX, coords.canvasY);
        } else {
            _addNode(typeStr);
        }
    }

    // =========================================================================
    // Mini-Map Navigator (Item 5)
    // =========================================================================

    function _toggleMinimap(forceState) {
        if (!_e.minimap) return;
        if (typeof forceState === 'boolean') {
            _minimapCollapsed = !forceState;
        } else {
            _minimapCollapsed = !_minimapCollapsed;
        }
        _e.minimap.classList.toggle('collapsed', _minimapCollapsed);
        if (_e.minimapToggle) {
            _e.minimapToggle.innerHTML = _minimapCollapsed
                ? '<i class="fas fa-chevron-up"></i>'
                : '<i class="fas fa-chevron-down"></i>';
        }
        if (!_minimapCollapsed) {
            _renderMiniMap();
        }
    }

    function _renderMiniMap() {
        if (!_e.minimap || !_e.minimapCanvas || !_active || _minimapCollapsed) return;
        const canvas = _e.minimapCanvas;
        const ctx = canvas.getContext('2d');
        const cWidth = canvas.width;
        const cHeight = canvas.height;

        ctx.clearRect(0, 0, cWidth, cHeight);

        if (!_active.nodes || _active.nodes.length === 0) {
            if (_e.minimapViewport) _e.minimapViewport.style.display = 'none';
            ctx.fillStyle = '#080b11';
            ctx.fillRect(0, 0, cWidth, cHeight);
            return;
        }

        const canvasRect = _e.canvas.getBoundingClientRect();
        const vLeft   = -_view.x / _view.scale;
        const vTop    = -_view.y / _view.scale;
        const vRight  = vLeft + canvasRect.width / _view.scale;
        const vBottom = vTop + canvasRect.height / _view.scale;

        let minX = vLeft, minY = vTop, maxX = vRight, maxY = vBottom;

        _active.nodes.forEach(function (nd) {
            const nw = (nd.type === 'ui.plate') ? (parseFloat((nd.properties || {}).plate_width) || 500) : NODE_WIDTH;
            const nh = (nd.type === 'ui.plate') ? (parseFloat((nd.properties || {}).plate_height) || 380) : 100;
            minX = Math.min(minX, nd.x);
            minY = Math.min(minY, nd.y);
            maxX = Math.max(maxX, nd.x + nw);
            maxY = Math.max(maxY, nd.y + nh);
        });

        // Add 20% margin around world bounds
        const padX = Math.max(160, (maxX - minX) * 0.15);
        const padY = Math.max(120, (maxY - minY) * 0.15);
        minX -= padX;
        minY -= padY;
        maxX += padX;
        maxY += padY;

        const worldW = maxX - minX;
        const worldH = maxY - minY;

        const scaleX = cWidth / worldW;
        const scaleY = cHeight / worldH;
        const mScale = Math.min(scaleX, scaleY);

        // Center within mini-map canvas
        const offsetX = (cWidth - worldW * mScale) / 2;
        const offsetY = (cHeight - worldH * mScale) / 2;

        _minimapBounds = {
            minX: minX, minY: minY,
            maxX: maxX, maxY: maxY,
            scale: mScale,
            offsetX: offsetX, offsetY: offsetY
        };

        // Dark background
        ctx.fillStyle = '#080b11';
        ctx.fillRect(0, 0, cWidth, cHeight);

        // Connections on minimap
        if (_active.connections && _active.connections.length > 0) {
            ctx.lineWidth = 1;
            ctx.strokeStyle = 'rgba(148, 163, 184, 0.28)';
            _active.connections.forEach(function (conn) {
                const srcNode = _active.nodes.find(function (n) { return n.id === conn.sourceNodeId; });
                const tgtNode = _active.nodes.find(function (n) { return n.id === conn.targetNodeId; });
                if (srcNode && tgtNode) {
                    const sx = (srcNode.x + NODE_WIDTH - minX) * mScale + offsetX;
                    const sy = (srcNode.y + 36 - minY) * mScale + offsetY;
                    const tx = (tgtNode.x - minX) * mScale + offsetX;
                    const ty = (tgtNode.y + 36 - minY) * mScale + offsetY;
                    ctx.beginPath();
                    ctx.moveTo(sx, sy);
                    ctx.lineTo(tx, ty);
                    ctx.stroke();
                }
            });
        }

        // Nodes on minimap
        _active.nodes.forEach(function (nd) {
            const isPlate = (nd.type === 'ui.plate');
            const nw = isPlate ? (parseFloat((nd.properties || {}).plate_width) || 500) : NODE_WIDTH;
            const nh = isPlate ? (parseFloat((nd.properties || {}).plate_height) || 380) : 100;
            const nx = (nd.x - minX) * mScale + offsetX;
            const ny = (nd.y - minY) * mScale + offsetY;
            const mw = Math.max(3, nw * mScale);
            const mh = Math.max(3, nh * mScale);

            const td = _typeDef(nd.type);
            const color = td.color || '#38bdf8';

            if (isPlate) {
                ctx.fillStyle = 'rgba(255, 255, 255, 0.04)';
                ctx.strokeStyle = 'rgba(255, 255, 255, 0.15)';
                ctx.lineWidth = 1;
                ctx.fillRect(nx, ny, mw, mh);
                ctx.strokeRect(nx, ny, mw, mh);
            } else {
                ctx.fillStyle = color;
                ctx.fillRect(nx, ny, mw, mh);

                if (_selNodeIds && _selNodeIds.has(nd.id)) {
                    ctx.strokeStyle = '#ffffff';
                    ctx.lineWidth = 1.5;
                    ctx.strokeRect(nx - 1, ny - 1, mw + 2, mh + 2);
                }
            }
        });

        // Viewport lens
        if (_e.minimapViewport) {
            const vx = (vLeft - minX) * mScale + offsetX;
            const vy = (vTop - minY) * mScale + offsetY;
            const vw = (vRight - vLeft) * mScale;
            const vh = (vBottom - vTop) * mScale;

            _e.minimapViewport.style.display = 'block';
            _e.minimapViewport.style.left   = Math.round(vx) + 'px';
            _e.minimapViewport.style.top    = Math.round(vy) + 'px';
            _e.minimapViewport.style.width  = Math.max(10, Math.round(vw)) + 'px';
            _e.minimapViewport.style.height = Math.max(10, Math.round(vh)) + 'px';
        }
    }

    function _panFromMiniMap(clickX, clickY) {
        if (!_minimapBounds || !_active) return;
        const rect = _e.canvas.getBoundingClientRect();
        const worldX = (clickX - _minimapBounds.offsetX) / _minimapBounds.scale + _minimapBounds.minX;
        const worldY = (clickY - _minimapBounds.offsetY) / _minimapBounds.scale + _minimapBounds.minY;

        _view.x = -(worldX * _view.scale) + rect.width / 2;
        _view.y = -(worldY * _view.scale) + rect.height / 2;
        _applyTransform();
    }

    // =========================================================================
    // Workflow Health Validator (Item 5)
    // =========================================================================

    function _validateWorkflowHealth() {
        if (!_active) {
            if (_e.btnHealth) {
                _e.btnHealth.disabled = true;
                _e.btnHealth.className = 'at-health-btn healthy';
                if (_e.healthText) _e.healthText.textContent = 'Healthy';
            }
            return null;
        }

        const nodes = _active.nodes || [];
        const conns = _active.connections || [];
        const issues = [];

        const nodeMap = new Map();
        nodes.forEach(function (n) { nodeMap.set(n.id, n); });

        // 1. Broken Connections (source or target node doesn't exist)
        conns.forEach(function (c) {
            const hasSrc = nodeMap.has(c.sourceNodeId);
            const hasTgt = nodeMap.has(c.targetNodeId);
            if (!hasSrc || !hasTgt) {
                issues.push({
                    severity: 'critical',
                    title: 'Broken Wire Connection',
                    msg: 'Wire points to a non-existent node (' + (!hasSrc ? c.sourceNodeId : c.targetNodeId) + ').',
                    nodeId: hasSrc ? c.sourceNodeId : (hasTgt ? c.targetNodeId : null)
                });
            }
        });

        // 2. AI Nodes Missing Model
        nodes.forEach(function (n) {
            if (n.type && n.type.startsWith('ai.')) {
                const model = (n.properties || {}).model;
                if (!model || !String(model).trim()) {
                    issues.push({
                        severity: 'critical',
                        title: 'Missing AI Model',
                        msg: 'AI node "' + (n.label || n.type) + '" has no model selected.',
                        nodeId: n.id,
                        propKey: 'model'
                    });
                }
            }
        });

        // 3. Cyclic Data Dependencies (Deadlock detector)
        const adj = new Map();
        nodes.forEach(function (n) { adj.set(n.id, []); });
        conns.forEach(function (c) {
            if (c.targetPort !== '__trigger__' && adj.has(c.sourceNodeId) && adj.has(c.targetNodeId)) {
                adj.get(c.sourceNodeId).push(c.targetNodeId);
            }
        });
        const visited = new Set();
        const recStack = new Set();
        let hasCycle = false;
        let cycleNodeId = null;

        function checkCycle(nid) {
            visited.add(nid);
            recStack.add(nid);
            const neighbors = adj.get(nid) || [];
            for (let i = 0; i < neighbors.length; i++) {
                const neighbor = neighbors[i];
                if (!visited.has(neighbor)) {
                    if (checkCycle(neighbor)) return true;
                } else if (recStack.has(neighbor)) {
                    cycleNodeId = neighbor;
                    return true;
                }
            }
            recStack.delete(nid);
            return false;
        }

        nodes.forEach(function (n) {
            if (!visited.has(n.id) && !hasCycle) {
                if (checkCycle(n.id)) {
                    hasCycle = true;
                }
            }
        });

        if (hasCycle) {
            issues.push({
                severity: 'critical',
                title: 'Data Flow Cycle Detected',
                msg: 'There is a circular dependency wire loop that will cause an execution deadlock.',
                nodeId: cycleNodeId
            });
        }

        // 4. Disconnected Triggers (Trigger with no outputs)
        nodes.forEach(function (n) {
            if (n.type && n.type.startsWith('trigger.')) {
                const hasOutConn = conns.some(function (c) { return c.sourceNodeId === n.id; });
                if (!hasOutConn) {
                    issues.push({
                        severity: 'warning',
                        title: 'Unconnected Trigger',
                        msg: 'Trigger "' + (n.label || n.type) + '" has no outgoing connections and will not execute anything.',
                        nodeId: n.id
                    });
                }
            }
        });

        // 5. Orphan Processing Nodes (excluding ui.plate and display)
        nodes.forEach(function (n) {
            if (n.type === 'ui.plate') return;
            const hasIn = conns.some(function (c) { return c.targetNodeId === n.id; });
            const hasOut = conns.some(function (c) { return c.sourceNodeId === n.id; });
            if (!hasIn && !hasOut && !n.type.startsWith('trigger.')) {
                issues.push({
                    severity: 'warning',
                    title: 'Orphan Node',
                    msg: '"' + (n.label || n.type) + '" is completely isolated with no wires attached.',
                    nodeId: n.id
                });
            }
        });

        // 6. Common configuration issues
        nodes.forEach(function (n) {
            const props = n.properties || {};
            if (n.type === 'action.http') {
                if (!props.url || !String(props.url).trim()) {
                    issues.push({
                        severity: 'warning',
                        title: 'Empty HTTP URL',
                        msg: 'HTTP Request node has no URL destination configured.',
                        nodeId: n.id,
                        propKey: 'url'
                    });
                }
            } else if (n.type === 'action.file_write' || n.type === 'action.file_read') {
                if (!props.path || !String(props.path).trim()) {
                    issues.push({
                        severity: 'warning',
                        title: 'Empty File Path',
                        msg: 'File operation node has no file path configured.',
                        nodeId: n.id,
                        propKey: 'path'
                    });
                }
            }
        });

        const criticalCount = issues.filter(function (i) { return i.severity === 'critical'; }).length;
        const warningCount  = issues.filter(function (i) { return i.severity === 'warning'; }).length;

        let score = 100;
        score -= criticalCount * 30;
        score -= warningCount * 10;
        score = Math.max(0, Math.min(100, score));

        let overallStatus = 'healthy';
        if (criticalCount > 0) overallStatus = 'critical';
        else if (warningCount > 0) overallStatus = 'warning';

        const report = {
            score: score,
            status: overallStatus,
            criticalCount: criticalCount,
            warningCount: warningCount,
            issues: issues
        };
        _lastHealthReport = report;

        if (_e.btnHealth) {
            _e.btnHealth.disabled = false;
            _e.btnHealth.className = 'at-health-btn ' + overallStatus;
            if (_e.healthText) {
                if (overallStatus === 'healthy') _e.healthText.textContent = '100% Healthy';
                else if (overallStatus === 'critical') _e.healthText.textContent = criticalCount + ' Error' + (criticalCount > 1 ? 's' : '');
                else _e.healthText.textContent = warningCount + ' Warning' + (warningCount > 1 ? 's' : '');
            }
        }

        return report;
    }

    function _openHealthModal() {
        const report = _validateWorkflowHealth();
        if (!report || !_e.healthOverlay) return;

        if (_e.healthScoreCard) {
            _e.healthScoreCard.className = 'at-health-score-card ' + report.status;
        }
        if (_e.healthScoreCircle) {
            _e.healthScoreCircle.textContent = report.score + '%';
        }
        if (_e.healthScoreTitle) {
            _e.healthScoreTitle.textContent =
                report.status === 'healthy' ? 'Ready to Execute' :
                report.status === 'critical' ? report.criticalCount + ' Critical Error(s) Found' :
                report.warningCount + ' Warning(s) Found';
        }
        if (_e.healthScoreDesc) {
            _e.healthScoreDesc.textContent =
                report.status === 'healthy' ? 'All graph connections, triggers, and configurations are valid.' :
                report.status === 'critical' ? 'Fix critical errors to ensure workflow executes without failure.' :
                'Your workflow can run, but some nodes may not produce the expected results.';
        }

        if (_e.healthIssuesList) {
            _e.healthIssuesList.innerHTML = '';
            if (report.issues.length === 0) {
                _e.healthIssuesList.innerHTML =
                    '<div style="text-align:center;padding:2.2rem 1rem;color:#64748b;font-size:0.8rem;">' +
                        '<i class="fas fa-check-circle" style="color:#10b981;font-size:1.8rem;display:block;margin-bottom:0.5rem;"></i>' +
                        'No issues found in this workflow!' +
                    '</div>';
            } else {
                report.issues.forEach(function (issue) {
                    const row = document.createElement('div');
                    row.className = 'at-health-issue-item ' + issue.severity;
                    const node = issue.nodeId && _active ? _active.nodes.find(function (n) { return n.id === issue.nodeId; }) : null;
                    const nodeName = node ? (node.label || node.type) : 'Graph Structure';

                    row.innerHTML =
                        '<div class="at-health-issue-content">' +
                            '<div class="at-health-issue-header">' +
                                '<span class="at-health-issue-badge ' + issue.severity + '">' + issue.severity + '</span>' +
                                '<span class="at-health-issue-node">' + _esc(nodeName) + '</span>' +
                            '</div>' +
                            '<span class="at-health-issue-msg">' + _esc(issue.msg) + '</span>' +
                        '</div>' +
                        (issue.nodeId ? '<div class="at-health-issue-action"><i class="fas fa-crosshairs"></i> Locate</div>' : '');

                    if (issue.nodeId) {
                        row.addEventListener('click', function () {
                            _closeHealthModal();
                            _locateAndFocusNode(issue.nodeId, issue.propKey);
                        });
                    }
                    _e.healthIssuesList.appendChild(row);
                });
            }
        }

        _e.healthOverlay.style.display = 'flex';
    }

    function _closeHealthModal() {
        if (_e.healthOverlay) _e.healthOverlay.style.display = 'none';
    }

    function _locateAndFocusNode(nodeId, propKey) {
        if (!_active) return;
        const target = _active.nodes.find(function (n) { return n.id === nodeId; });
        if (!target) return;

        _selectNode(nodeId, false);

        const rect = _e.canvas.getBoundingClientRect();
        _view.x = -(target.x * _view.scale) + rect.width / 2 - (NODE_WIDTH * _view.scale) / 2;
        _view.y = -(target.y * _view.scale) + rect.height / 2 - 40;
        _applyTransform();

        const el = _e.canvasInner.querySelector('[data-node-id="' + nodeId + '"].at-node');
        if (el) {
            el.classList.add('at-exec-running');
            setTimeout(function () { el.classList.remove('at-exec-running'); }, 1800);
        }

        _openProps(nodeId);
    }

    //  Node management

    function _addNode(typeStr, customX, customY) {
        if (!_active) { _toast('Open or create a workflow first.'); return; }
        const td = _typeDef(typeStr);
        _recordHistory('Add ' + (td.label || typeStr));

        let x, y;
        if (customX !== undefined && customY !== undefined) {
            x = Math.round(customX / 20) * 20;
            y = Math.round(customY / 20) * 20;
        } else {
            // Place at centre of current viewport with slight stagger
            const rect  = _e.canvas.getBoundingClientRect();
            const stagger = (_placeOffset % 10) * 30;
            x = Math.round((rect.width  / 2 - _view.x) / _view.scale - NODE_WIDTH  / 2 + stagger);
            y = Math.round((rect.height / 2 - _view.y) / _view.scale - NODE_H_EST  / 2 + stagger);
            _placeOffset++;
        }

        const nd = {
            id:         'n_' + Date.now() + '_' + (Math.random() * 9999 | 0),
            type:       typeStr,
            label:      td.label,
            x:          x,
            y:          y,
            properties: {},
        };
        // Apply defaults from type definition
        (td.properties || []).forEach(function (p) {
            if (p.default !== undefined) nd.properties[p.key] = p.default;
        });

        _active.nodes.push(nd);
        _renderNode(nd);
        _markDirty();
        _selectNode(nd.id);
    }

    function _deleteNode(nodeId) {
        if (!_active) return;
        const targetNode = _active.nodes.find(function (n) { return n.id === nodeId; });
        const lbl = targetNode ? (targetNode.label || targetNode.type) : 'Node';
        _recordHistory('Delete ' + lbl);
        _active.nodes.forEach(function (n) {
            if (n.properties && n.properties.plate_id === nodeId) {
                n.properties.plate_id = null;
            }
        });
        _active.nodes       = _active.nodes.filter(function (n) { return n.id !== nodeId; });
        _active.connections = _active.connections.filter(function (c) {
            return c.sourceNodeId !== nodeId && c.targetNodeId !== nodeId;
        });
        _disposeInline3DViewer(nodeId);
        const el = _e.canvasInner.querySelector('[data-node-id="' + nodeId + '"].at-node');
        if (el) el.remove();
        if (_selNodeId === nodeId) { _selNodeId = null; _closeProps(); }
        _renderConns();
        _markDirty();
    }

    function _raiseNodeZIndex(el, isPlate) {
        if (isPlate) {
            _zTopPlates++;
            if (_zTopPlates >= 25) {
                _zTopPlates = 2;
                _active.nodes.forEach(function (n) {
                    if (n.type === 'ui.plate') {
                        const pEl = _e.canvasInner.querySelector('[data-node-id="' + n.id + '"].at-node');
                        if (pEl) pEl.style.zIndex = 2;
                    }
                });
                _zTopPlates = 3;
            }
            el.style.zIndex = _zTopPlates;
        } else {
            _zTopNormal++;
            if (_zTopNormal >= 100) {
                _zTopNormal = 50;
                _active.nodes.forEach(function (n) {
                    if (n.type !== 'ui.plate') {
                        const nEl = _e.canvasInner.querySelector('[data-node-id="' + n.id + '"].at-node');
                        if (nEl) nEl.style.zIndex = 50;
                    }
                });
                _zTopNormal = 51;
            }
            el.style.zIndex = _zTopNormal;
        }
    }

    //  Selection

    function _updateMultiSelectUI() {
        if (!_e.msRibbon) return;
        if (_selNodeIds.size > 1) {
            if (_e.msCountText) {
                _e.msCountText.textContent = _selNodeIds.size + ' selected';
            }
            _e.msRibbon.style.display = 'flex';
        } else {
            _e.msRibbon.style.display = 'none';
        }
    }

    function _hideMultiSelectRibbon() {
        if (_e.msRibbon) _e.msRibbon.style.display = 'none';
    }

    function _renderMultiSelectInspector() {
        if (!_e.inspectorBody) return;
        if (_e.inspectorIcon) {
            _e.inspectorIcon.style.background = 'rgba(56,189,248,0.15)';
            _e.inspectorIcon.style.color      = '#38bdf8';
            _e.inspectorIcon.innerHTML        = '<i class="fas fa-layer-group"></i>';
        }
        if (_e.inspectorTitle) {
            _e.inspectorTitle.textContent = 'Multi-Selection (' + _selNodeIds.size + ')';
        }
        if (_e.inspectorClose) _e.inspectorClose.style.display = '';

        _e.inspectorBody.innerHTML = '';
        var wrap = document.createElement('div');
        wrap.style.cssText = 'padding:1rem;display:flex;flex-direction:column;gap:0.9rem;';

        var info = document.createElement('div');
        info.style.cssText = 'font-size:0.8rem;color:var(--text-muted,#94a3b8);line-height:1.4;';
        info.textContent = _selNodeIds.size + ' nodes selected. Use the floating ribbon or shortcuts to group, align, duplicate, or delete in batch.';
        wrap.appendChild(info);

        // Group button
        var grpBtn = document.createElement('button');
        grpBtn.className = 'at-btn at-btn-accent';
        grpBtn.style.cssText = 'width:100%;justify-content:center;padding:7px;font-size:0.8rem;';
        grpBtn.innerHTML = '<i class="fas fa-table-cells-large"></i><span>Group into Plate (Ctrl+G)</span>';
        grpBtn.addEventListener('click', _groupSelectedNodes);
        wrap.appendChild(grpBtn);

        // Duplicate button
        var dupBtn = document.createElement('button');
        dupBtn.className = 'at-btn at-btn-ghost';
        dupBtn.style.cssText = 'width:100%;justify-content:center;padding:7px;font-size:0.8rem;';
        dupBtn.innerHTML = '<i class="fas fa-copy"></i><span>Duplicate (Ctrl+D)</span>';
        dupBtn.addEventListener('click', _duplicateSelectedNodes);
        wrap.appendChild(dupBtn);

        // Delete button
        var delBtn = document.createElement('button');
        delBtn.className = 'at-btn at-btn-ghost at-btn-danger';
        delBtn.style.cssText = 'width:100%;justify-content:center;padding:7px;font-size:0.8rem;';
        delBtn.innerHTML = '<i class="fas fa-trash"></i><span>Delete All Selected (Del)</span>';
        delBtn.addEventListener('click', _deleteSelectedNodes);
        wrap.appendChild(delBtn);

        _e.inspectorBody.appendChild(wrap);
        _showInspector();
    }

    function _selectNode(nodeId, isMulti) {
        if (!isMulti) {
            _deselectAll(false);
            _selNodeIds.add(nodeId);
            _selNodeId = nodeId;
        } else {
            if (_selNodeIds.has(nodeId)) {
                _selNodeIds.delete(nodeId);
                const unselectEl = _e.canvasInner.querySelector('[data-node-id="' + nodeId + '"].at-node');
                if (unselectEl) unselectEl.classList.remove('at-selected');
                _selNodeId = _selNodeIds.size > 0 ? Array.from(_selNodeIds)[_selNodeIds.size - 1] : null;
                if (!_selNodeId) {
                    _deselectAll();
                    return;
                }
            } else {
                _selNodeIds.add(nodeId);
                _selNodeId = nodeId;
            }
        }

        _selNodeIds.forEach(function (id) {
            const el = _e.canvasInner.querySelector('[data-node-id="' + id + '"].at-node');
            if (el) {
                el.classList.add('at-selected');
                const targetNd = _active && _active.nodes.find(function (n) { return n.id === id; });
                if (targetNd) {
                    _raiseNodeZIndex(el, targetNd.type === 'ui.plate');
                }
            }
        });

        _updateMultiSelectUI();

        if (_selNodeIds.size > 1) {
            _renderMultiSelectInspector();
            return;
        }

        // Highlight the reachable chain when a trigger node is selected
        var nd = _active && _active.nodes.find(function (n) { return n.id === nodeId; });
        if (nd && nd.type && nd.type.startsWith('trigger.')) {
            _applyTriggerHighlight(nodeId);
        }
        // Highlight directly connected nodes when a global node is selected
        if (nd && nd.type && nd.type.startsWith('global.')) {
            _applyGlobalHighlight(nodeId);
        }

        // Smart nav: when on Global Variables page, only switch to Inspector
        // for non-global nodes. Global nodes are edited inline on this page.
        if (_sidebarPage === 'pubvars') {
            var clickedNd = _active && _active.nodes.find(function (n) { return n.id === nodeId; });
            if (clickedNd && clickedNd.type && clickedNd.type.startsWith('global.')) {
                // Stay on pubvars — highlight the matching card and scroll to it
                _highlightPubvarCard(nodeId);
                return;
            }
            // Non-global node: fall through to Inspector
        }

        _openProps(nodeId);
    }

    function _highlightPubvarCard(nodeId) {
        if (!_e.pubvarsBody) return;
        _e.pubvarsBody.querySelectorAll('.at-pubvar-card').forEach(function (c) {
            c.classList.toggle('at-pubvar-selected', c.dataset.pubvarId === nodeId);
        });
        var sel = _e.pubvarsBody.querySelector('[data-pubvar-id="' + nodeId + '"]');
        if (sel) sel.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
    }

    // Trigger selector dropdown

    function _closeTriggerDrop() {
        if (_e.triggerDrop) _e.triggerDrop.classList.remove('at-drop-open');
    }

    function _renderTriggerDropdown() {
        if (!_e.triggerDropMenu) return;
        _e.triggerDropMenu.innerHTML = '';

        // "All triggers" option
        var allBtn = document.createElement('button');
        allBtn.className = 'at-trigger-drop-item' + (_selTriggerId === null ? ' at-trig-active' : '');
        allBtn.innerHTML = '<i class="fas fa-bolt"></i><span>All triggers</span>';
        allBtn.addEventListener('click', function () {
            _selTriggerId = null;
            if (_e.triggerDropLabel) _e.triggerDropLabel.textContent = 'All';
            _closeTriggerDrop();
            _renderTriggerDropdown();
        });
        _e.triggerDropMenu.appendChild(allBtn);

        if (!_active || !_active.nodes) return;

        var triggers = _active.nodes.filter(function (n) {
            return n.type && n.type.startsWith('trigger.');
        });

        if (triggers.length > 0) {
            var sep = document.createElement('div');
            sep.className = 'at-trigger-drop-sep';
            _e.triggerDropMenu.appendChild(sep);
        }

        triggers.forEach(function (nd) {
            var name = (nd.properties && nd.properties['name'])
                ? nd.properties['name'].trim() : '';
            var td = _typeDef(nd.type);
            var displayName = name || td.label;

            var btn = document.createElement('button');
            btn.className = 'at-trigger-drop-item' + (_selTriggerId === nd.id ? ' at-trig-active' : '');
            btn.innerHTML = '<i class="fas ' + (td.icon || 'fa-bolt') + '"></i><span>' + _esc(displayName) + '</span>';
            btn.addEventListener('click', function () {
                _selTriggerId = nd.id;
                if (_e.triggerDropLabel) _e.triggerDropLabel.textContent = displayName;
                _closeTriggerDrop();
                _renderTriggerDropdown();
            });
            _e.triggerDropMenu.appendChild(btn);
        });

        // If the previously selected trigger no longer exists, reset to All
        if (_selTriggerId !== null) {
            var stillExists = _active.nodes.some(function (n) { return n.id === _selTriggerId; });
            if (!stillExists) {
                _selTriggerId = null;
                if (_e.triggerDropLabel) _e.triggerDropLabel.textContent = 'All';
            }
        }
    }

    function _selectConn(connId) {
        _deselectAll(false);
        _selConnId = connId;
        _renderConns();
    }

    function _deselectAll(closeProps) {
        _selNodeId = null;
        _selNodeIds.clear();
        _selConnId = null;
        _clearTriggerHighlight();
        _clearGlobalHighlight();
        _e.canvasInner.querySelectorAll('.at-node.at-selected').forEach(function (n) {
            n.classList.remove('at-selected');
        });
        _renderConns();
        _updateMultiSelectUI();
        if (closeProps !== false) _closeProps();
    }

    //  Multi-Selection & Grouping Operations

    function _selectAllNodes() {
        if (!_active || !_active.nodes || _active.nodes.length === 0) return;
        _selNodeIds.clear();
        _active.nodes.forEach(function (n) {
            _selNodeIds.add(n.id);
            const el = _e.canvasInner.querySelector('[data-node-id="' + n.id + '"].at-node');
            if (el) el.classList.add('at-selected');
        });
        _selNodeId = _active.nodes[_active.nodes.length - 1].id;
        _updateMultiSelectUI();
        _renderMultiSelectInspector();
    }

    function _groupSelectedNodes() {
        if (!_active || _selNodeIds.size === 0) return;
        const selectedNodes = _active.nodes.filter(function (n) {
            return _selNodeIds.has(n.id) && n.type !== 'ui.plate';
        });
        if (selectedNodes.length === 0) {
            _toast('Select at least one standard node to group.', true);
            return;
        }

        let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
        selectedNodes.forEach(function (n) {
            minX = Math.min(minX, n.x);
            minY = Math.min(minY, n.y);
            maxX = Math.max(maxX, n.x + NODE_WIDTH);
            maxY = Math.max(maxY, n.y + 110);
        });

        const padLeft = 30, padTop = 60, padRight = 30, padBottom = 30;
        const plateX = Math.round((minX - padLeft) / 20) * 20;
        const plateY = Math.round((minY - padTop) / 20) * 20;
        const plateW = Math.max(300, Math.round((maxX - minX + padLeft + padRight) / 20) * 20);
        const plateH = Math.max(200, Math.round((maxY - minY + padTop + padBottom) / 20) * 20);

        const plateCount = _active.nodes.filter(function (n) { return n.type === 'ui.plate'; }).length + 1;
        const plateName = 'Group ' + plateCount;

        _recordHistory('Group Nodes into Plate');

        const plateId = 'n_plate_' + Date.now();
        const plateNode = {
            id: plateId,
            type: 'ui.plate',
            label: plateName,
            x: plateX,
            y: plateY,
            properties: {
                label: plateName,
                plate_width: plateW,
                plate_height: plateH,
                background: 'Glassmorphism'
            }
        };

        // Insert plate before nodes so it renders behind them
        _active.nodes.unshift(plateNode);
        selectedNodes.forEach(function (n) {
            if (!n.properties) n.properties = {};
            n.properties.plate_id = plateId;
        });

        _renderCanvas();
        _selectNode(plateId, false);
        _markDirty();
        _toast('Grouped ' + selectedNodes.length + ' node(s) into plate');
    }

    function _ungroupSelected() {
        if (!_active || _selNodeIds.size === 0) return;
        _recordHistory('Ungroup Nodes');

        let ungroupCount = 0;
        const platesToRemove = new Set();

        _selNodeIds.forEach(function (id) {
            const nd = _active.nodes.find(function (n) { return n.id === id; });
            if (!nd) return;
            if (nd.type === 'ui.plate') {
                platesToRemove.add(nd.id);
                _active.nodes.forEach(function (child) {
                    if (child.properties && child.properties.plate_id === nd.id) {
                        child.properties.plate_id = null;
                        ungroupCount++;
                    }
                });
            } else if (nd.properties && nd.properties.plate_id) {
                nd.properties.plate_id = null;
                ungroupCount++;
            }
        });

        if (platesToRemove.size > 0) {
            _active.nodes = _active.nodes.filter(function (n) { return !platesToRemove.has(n.id); });
        }

        _renderCanvas();
        _deselectAll();
        _markDirty();
        _toast('Ungrouped ' + (ungroupCount + platesToRemove.size) + ' item(s)');
    }

    /** Keep node plate memberships synced with physical position on the canvas. */
    function _syncNodePlateMemberships(movedNodeIds) {
        if (!_active || !_active.nodes || !movedNodeIds || movedNodeIds.length === 0) return;
        const plates = _active.nodes.filter(function (n) { return n.type === 'ui.plate'; });

        movedNodeIds.forEach(function (id) {
            const nd = _active.nodes.find(function (n) { return n.id === id; });
            if (!nd || nd.type === 'ui.plate') return;

            const el = _e.canvasInner.querySelector('[data-node-id="' + nd.id + '"].at-node');
            const nw = el ? (el.offsetWidth || NODE_WIDTH) : NODE_WIDTH;
            const nh = el ? (el.offsetHeight || 100) : 100;
            const cx = nd.x + nw / 2;
            const cy = nd.y + nh / 2;

            // Check current plate if assigned
            const currentPlateId = nd.properties && nd.properties.plate_id;
            let currentPlate = currentPlateId ? plates.find(function (p) { return p.id === currentPlateId; }) : null;
            let stillInCurrent = false;

            if (currentPlate) {
                const pw = parseFloat((currentPlate.properties || {}).plate_width) || 500;
                const ph = parseFloat((currentPlate.properties || {}).plate_height) || 380;
                if (cx >= currentPlate.x && cx <= currentPlate.x + pw && cy >= currentPlate.y && cy <= currentPlate.y + ph) {
                    stillInCurrent = true;
                }
            }

            if (currentPlate && !stillInCurrent) {
                // Moved outside its group! Detach from group
                nd.properties.plate_id = null;
                if (el) el.classList.remove('at-node-snapped');
            }

            // If not in current plate, check if it was moved into another plate
            if (!stillInCurrent && plates.length > 0) {
                const targetPlate = plates.find(function (p) {
                    const pw = parseFloat((p.properties || {}).plate_width) || 500;
                    const ph = parseFloat((p.properties || {}).plate_height) || 380;
                    return cx >= p.x && cx <= p.x + pw && cy >= p.y && cy <= p.y + ph;
                });
                if (targetPlate) {
                    if (!nd.properties) nd.properties = {};
                    nd.properties.plate_id = targetPlate.id;
                    if (el) el.classList.add('at-node-snapped');
                }
            }
        });
    }

    function _duplicateSelectedNodes() {
        if (!_active || _selNodeIds.size === 0) return;
        _recordHistory('Duplicate ' + _selNodeIds.size + ' Nodes');

        const idMap = {};
        const newNodes = [];

        _selNodeIds.forEach(function (id) {
            const orig = _active.nodes.find(function (n) { return n.id === id; });
            if (!orig) return;
            const newId = 'n_' + Date.now() + '_' + Math.floor(Math.random() * 9999);
            idMap[orig.id] = newId;

            const clone = JSON.parse(JSON.stringify(orig));
            clone.id = newId;
            clone.x = orig.x + 40;
            clone.y = orig.y + 40;
            newNodes.push(clone);
        });

        // Remap child plate_ids
        newNodes.forEach(function (n) {
            if (n.properties && n.properties.plate_id && idMap[n.properties.plate_id]) {
                n.properties.plate_id = idMap[n.properties.plate_id];
            }
        });

        // Duplicate internal connections between selected nodes
        const newConns = [];
        _active.connections.forEach(function (conn) {
            if (idMap[conn.sourceNodeId] && idMap[conn.targetNodeId]) {
                const cloneConn = JSON.parse(JSON.stringify(conn));
                cloneConn.id = 'c_' + Date.now() + '_' + Math.floor(Math.random() * 9999);
                cloneConn.sourceNodeId = idMap[conn.sourceNodeId];
                cloneConn.targetNodeId = idMap[conn.targetNodeId];
                newConns.push(cloneConn);
            }
        });

        newNodes.forEach(function (n) { _active.nodes.push(n); });
        newConns.forEach(function (c) { _active.connections.push(c); });

        _renderCanvas();

        _selNodeIds.clear();
        newNodes.forEach(function (n) { _selNodeIds.add(n.id); });
        _selNodeId = newNodes.length > 0 ? newNodes[newNodes.length - 1].id : null;
        _selNodeIds.forEach(function (id) {
            const el = _e.canvasInner.querySelector('[data-node-id="' + id + '"].at-node');
            if (el) el.classList.add('at-selected');
        });
        _updateMultiSelectUI();
        _markDirty();
        _toast('Duplicated ' + newNodes.length + ' node(s)');
    }

    function _deleteSelectedNodes() {
        if (!_active || _selNodeIds.size === 0) return;
        const count = _selNodeIds.size;
        _recordHistory('Delete ' + count + ' Nodes');

        _selNodeIds.forEach(function (id) {
            _active.nodes.forEach(function (n) {
                if (n.properties && n.properties.plate_id === id) {
                    n.properties.plate_id = null;
                }
            });
            _active.nodes = _active.nodes.filter(function (n) { return n.id !== id; });
            _active.connections = _active.connections.filter(function (c) {
                return c.sourceNodeId !== id && c.targetNodeId !== id;
            });
            const el = _e.canvasInner.querySelector('[data-node-id="' + id + '"].at-node');
            if (el) el.remove();
        });

        _selNodeIds.clear();
        _selNodeId = null;
        _closeProps();
        _renderConns();
        _updateMultiSelectUI();
        _markDirty();
        _toast('Deleted ' + count + ' node(s)');
    }

    function _alignNodes(direction) {
        if (!_active || _selNodeIds.size < 2) return;
        const selectedNodes = _active.nodes.filter(function (n) { return _selNodeIds.has(n.id); });
        if (selectedNodes.length < 2) return;

        if (direction === 'left') {
            _recordHistory('Align Left');
            const minX = Math.min.apply(null, selectedNodes.map(function (n) { return n.x; }));
            selectedNodes.forEach(function (n) { n.x = minX; });
        } else if (direction === 'top') {
            _recordHistory('Align Top');
            const minY = Math.min.apply(null, selectedNodes.map(function (n) { return n.y; }));
            selectedNodes.forEach(function (n) { n.y = minY; });
        } else if (direction === 'dist-h') {
            _recordHistory('Distribute Horizontally');
            selectedNodes.sort(function (a, b) { return a.x - b.x; });
            const first = selectedNodes[0].x;
            const last = selectedNodes[selectedNodes.length - 1].x;
            const step = (last - first) / (selectedNodes.length - 1);
            selectedNodes.forEach(function (n, idx) {
                n.x = Math.round((first + step * idx) / 20) * 20;
            });
        } else if (direction === 'dist-v') {
            _recordHistory('Distribute Vertically');
            selectedNodes.sort(function (a, b) { return a.y - b.y; });
            const first = selectedNodes[0].y;
            const last = selectedNodes[selectedNodes.length - 1].y;
            const step = (last - first) / (selectedNodes.length - 1);
            selectedNodes.forEach(function (n, idx) {
                n.y = Math.round((first + step * idx) / 20) * 20;
            });
        }

        _renderCanvas();
        _selNodeIds.forEach(function (id) {
            const el = _e.canvasInner.querySelector('[data-node-id="' + id + '"].at-node');
            if (el) el.classList.add('at-selected');
        });
        _updateMultiSelectUI();
        _markDirty();
    }

    //  Properties panel

    /** Returns true if an active connection is feeding into the given input port. */
    function _isPortWired(nodeId, portKey) {
        return !!(_active && _active.connections.some(function (c) {
            return c.targetNodeId === nodeId && c.targetPort === portKey;
        }));
    }

    function _openProps(nodeId) {
        if (!_active) return;
        const nd = _active.nodes.find(function (n) { return n.id === nodeId; });
        if (!nd) return;
        const td = _typeDef(nd.type);

        // Track page state
        _nodeSelected = true;

        // Make sure inspector panel is visible
        _showInspector();

        // Update inspector header
        const color = td.color || '#64748b';
        _e.inspectorIcon.style.background = color + '20';
        _e.inspectorIcon.style.color      = color;
        _e.inspectorIcon.innerHTML        = '<i class="fas ' + (td.icon || 'fa-cube') + '"></i>';
        _e.inspectorTitle.textContent     = nd.label || td.label;
        _e.inspectorClose.style.display   = '';

        // Clear body (this removes inspectorNone from DOM — that's intentional)
        _e.inspectorBody.innerHTML = '';

        if (!td.properties || td.properties.length === 0) {
            _e.inspectorBody.innerHTML = '<span class="at-props-none">No configurable properties.</span>';
            return;
        }

        td.properties.forEach(function (prop) {
            const val = nd.properties[prop.key] !== undefined
                ? nd.properties[prop.key]
                : (prop.default !== undefined ? prop.default : '');

            const field = document.createElement('div');
            field.className = 'at-prop-field';

            let inputEl;

            if (prop.type === 'model_select') {
                // Async-populated model selector
                inputEl = document.createElement('select');
                inputEl.className = 'at-prop-select at-prop-model-select';
                const loadingOpt = document.createElement('option');
                loadingOpt.value = '';
                loadingOpt.textContent = 'Loading models…';
                inputEl.appendChild(loadingOpt);

                // Async-populate
                _apiFetchModels(prop.source).then(function (models) {
                    inputEl.innerHTML = '';
                    const blank = document.createElement('option');
                    blank.value = '';
                    blank.textContent = prop.placeholder || 'Select model…';
                    inputEl.appendChild(blank);
                    models.forEach(function (m) {
                        const o = document.createElement('option');
                        o.value = m.id;
                        o.textContent = m.label;
                        o.title = m.description || '';
                        o.selected = (m.id === String(val));
                        inputEl.appendChild(o);
                    });
                    // If current val not in list, keep blank selected
                    if (val && !models.find(function (m) { return m.id === val; })) {
                        const miss = document.createElement('option');
                        miss.value = String(val);
                        miss.textContent = String(val) + ' (not found)';
                        miss.selected = true;
                        inputEl.appendChild(miss);
                    }
                });

            } else if (prop.type === 'aethviondb_db') {
                // Async-populated database selector
                inputEl = document.createElement('select');
                inputEl.className = 'at-prop-select at-prop-db-select';
                inputEl.dataset.dbSelect = '1';
                const dbLoading = document.createElement('option');
                dbLoading.value = String(val || 'default');
                dbLoading.textContent = 'Loading databases…';
                inputEl.appendChild(dbLoading);

                _apiFetchAethvionDBs().then(function (dbs) {
                    inputEl.innerHTML = '';
                    dbs.forEach(function (db) {
                        const o = document.createElement('option');
                        o.value = db;
                        o.textContent = db;
                        o.selected = (db === String(val || 'default'));
                        inputEl.appendChild(o);
                    });
                    // Preserve current value even if not in registry
                    if (val && !dbs.includes(String(val))) {
                        const o = document.createElement('option');
                        o.value = String(val);
                        o.textContent = String(val) + ' (not in registry)';
                        o.selected = true;
                        inputEl.insertBefore(o, inputEl.firstChild);
                    }
                });

            } else if (prop.type === 'aethviondb_snap') {
                // Async-populated snapshot selector — depends on the database property
                inputEl = document.createElement('select');
                inputEl.className = 'at-prop-select at-prop-snap-select';
                inputEl.dataset.snapSelect = '1';
                inputEl.dataset.dbKey = prop.db_key || 'database';

                const snapBlank = document.createElement('option');
                snapBlank.value = '';
                snapBlank.textContent = prop.placeholder || '(most recent)';
                snapBlank.selected = !val;
                inputEl.appendChild(snapBlank);

                var snapDbVal = String(nd.properties[prop.db_key || 'database'] || 'default');
                _apiFetchAethvionSnaps(snapDbVal).then(function (snaps) {
                    // Keep the blank "(most recent)" option at the top
                    while (inputEl.options.length > 1) inputEl.remove(1);
                    snaps.forEach(function (sn) {
                        const o = document.createElement('option');
                        o.value = sn;
                        o.textContent = sn;
                        o.selected = (sn === String(val));
                        inputEl.appendChild(o);
                    });
                });

            } else if (prop.type === 'companion_select') {
                // Async-populated companion selector
                inputEl = document.createElement('select');
                inputEl.className = 'at-prop-select at-prop-companion-select';
                const compLoading = document.createElement('option');
                compLoading.value = '';
                compLoading.textContent = 'Loading companions…';
                inputEl.appendChild(compLoading);

                _apiFetchCompanions().then(function (companions) {
                    inputEl.innerHTML = '';
                    const blank = document.createElement('option');
                    blank.value = '';
                    blank.textContent = prop.placeholder || 'Select companion…';
                    inputEl.appendChild(blank);
                    companions.forEach(function (c) {
                        const o = document.createElement('option');
                        o.value = c.id;
                        o.textContent = c.label;
                        o.selected = (c.id === String(val));
                        inputEl.appendChild(o);
                    });
                    if (val && !companions.find(function (c) { return c.id === val; })) {
                        const miss = document.createElement('option');
                        miss.value = String(val);
                        miss.textContent = String(val) + ' (not found)';
                        miss.selected = true;
                        inputEl.appendChild(miss);
                    }
                });

            } else if (prop.type === 'toggle') {
                // Checkbox toggle rendered as a pill
                const wrapper = document.createElement('label');
                wrapper.className = 'at-prop-toggle';
                const check = document.createElement('input');
                check.type    = 'checkbox';
                check.checked = val === true || val === 'true' || val === 1;
                check.dataset.propKey = prop.key;
                check.addEventListener('change', function () {
                    _recordHistory('Toggle ' + prop.label);
                    nd.properties[prop.key] = check.checked;
                    _markDirty();
                    // Update show_result live on node
                    if (prop.key === 'show_result') {
                        _updateAINodeResult(nd.id, null, check.checked);
                    } else if (prop.key === 'full_res') {
                        _setNodeFullRes(nd.id, check.checked);
                    } else if (prop.key === 'inline_3d' && nd.type === 'output.preview' && _lastPreviewValues[nd.id] !== undefined) {
                        _renderMediaPreviewCard(nd.id, nd, _lastPreviewValues[nd.id]);
                    } else if (prop.key === 'enabled' && nd.type === 'flow.pause') {
                        _syncPauseStrip(nd.id, check.checked);
                    }
                });
                const pill = document.createElement('span');
                pill.className = 'at-prop-toggle-pill';
                wrapper.appendChild(check);
                wrapper.appendChild(pill);
                field.innerHTML = '<span class="at-prop-label">' + _esc(prop.label) + '</span>';
                field.appendChild(wrapper);
                _e.inspectorBody.appendChild(field);
                return; // handled fully above

            } else if (prop.type === 'schedule_list') {
                // Rich schedule editor — build and append, then return early
                // Give label full width so it doesn't share a row with the editor
                const lbl = document.createElement('span');
                lbl.className = 'at-prop-label';
                lbl.style.flex = '0 0 100%';
                lbl.textContent = prop.label;
                _e.inspectorBody.appendChild(lbl);
                _e.inspectorBody.appendChild(_buildSchedEditor(nd));
                return; // handled fully above

            } else if (prop.type === 'select') {
                inputEl = document.createElement('select');
                inputEl.className = 'at-prop-select';
                inputEl.addEventListener('change', function () {
                    _recordHistory('Change ' + prop.label);
                });
                (prop.options || []).forEach(function (opt) {
                    const o = document.createElement('option');
                    if (opt && typeof opt === 'object') {
                        o.value       = String(opt.value);
                        o.textContent = opt.label || opt.value;
                        o.selected    = (String(opt.value) === String(val));
                    } else {
                        o.value       = String(opt);
                        o.textContent = String(opt);
                        o.selected    = (String(opt) === String(val));
                    }
                    inputEl.appendChild(o);
                });
            } else if (prop.type === 'textarea' || prop.type === 'code') {
                inputEl = document.createElement('textarea');
                inputEl.className   = 'at-prop-textarea';
                inputEl.placeholder = prop.placeholder || '';
                inputEl.value       = String(val);
            } else {
                inputEl = document.createElement('input');
                inputEl.className   = 'at-prop-input';
                inputEl.type        = prop.type === 'number' ? 'number'
                                    : prop.type === 'password' ? 'password'
                                    : 'text';
                inputEl.placeholder = prop.placeholder || '';
                inputEl.value       = String(val);
            }

            inputEl.dataset.propKey = prop.key;
            inputEl.addEventListener('focus', function () {
                _prePropSnapshot = {
                    nodes: JSON.parse(JSON.stringify(_active.nodes || [])),
                    connections: JSON.parse(JSON.stringify(_active.connections || [])),
                    selNodeId: nd.id,
                    selConnId: _selConnId,
                    description: 'Edit ' + (prop.label || prop.key)
                };
            });
            inputEl.addEventListener('change', function () {
                if (_prePropSnapshot && !_isHistoryAction) {
                    _undoStack.push(_prePropSnapshot);
                    if (_undoStack.length > MAX_HISTORY) _undoStack.shift();
                    _redoStack = [];
                    _updateUndoRedoUI();
                }
                _prePropSnapshot = null;
            });
            inputEl.addEventListener('input', function () {
                const newVal = prop.type === 'number'
                    ? parseFloat(inputEl.value) || 0
                    : inputEl.value;
                nd.properties[prop.key] = newVal;
                _markDirty();
                // Live-update the model badge on the node card
                if (prop.key === 'model') {
                    const badge = _e.canvasInner.querySelector('[data-model-badge="' + nd.id + '"]');
                    if (badge) badge.textContent = newVal || 'no model';
                }
                // Live-update the value preview on input nodes (only for the relevant property key)
                if (nd.type === 'input.text' || nd.type === 'input.number' || nd.type === 'input.list') {
                    const previewKey = nd.type === 'input.list' ? 'items' : 'value';
                    if (prop.key === previewKey) {
                        const preview = _e.canvasInner.querySelector('[data-value-preview="' + nd.id + '"]');
                        if (preview) {
                            const str   = String(newVal !== undefined ? newVal : '');
                            const empty = !str.trim();
                            const display = str.length > 240 ? str.slice(0, 240) : str;
                            preview.textContent = empty ? 'No text set…' : display;
                            preview.classList.toggle('at-preview-empty', empty);
                        }
                    }
                }
                // Live-update the global strip on global.* nodes
                if (nd.type && nd.type.startsWith('global.') &&
                    (prop.key === 'name' || prop.key === 'value')) {
                    var strip = _e.canvasInner.querySelector('[data-var-strip="' + nd.id + '"]');
                    if (strip) {
                        var gName    = nd.properties['name']  || 'param';
                        var gKind    = nd.type.replace('global.', '');
                        var gDef     = String(nd.properties['value'] !== undefined ? nd.properties['value'] : '');
                        if (nd.type === 'global.toggle') gDef = nd.properties['value'] ? 'true' : 'false';
                        var gPreview = gDef.length > 30 ? gDef.slice(0, 30) + '…' : (gDef || '(default)');
                        strip.innerHTML =
                            '<span class="at-var-badge at-var-badge-global">GLOBAL</span>' +
                            '<span class="at-var-name">' + _esc(gName) + '</span>' +
                            '<span class="at-var-type">' + _esc(gKind) + '</span>' +
                            '<span class="at-var-default">' + _esc(gPreview) + '</span>';
                    }
                }
                // Live-update trigger name strip and dropdown label
                if (nd.type && nd.type.startsWith('trigger.') && prop.key === 'name') {
                    var trigEl = _e.canvasInner.querySelector('[data-trig-name="' + nd.id + '"]');
                    if (trigEl) {
                        var tName = (nd.properties['name'] || '').trim();
                        trigEl.style.display = tName ? '' : 'none';
                        trigEl.innerHTML = tName
                            ? '<i class="fas fa-tag"></i><span>' + _esc(tName) + '</span>'
                            : '';
                    }
                    // Refresh dropdown and update its label if this trigger is selected
                    _renderTriggerDropdown();
                    if (_selTriggerId === nd.id && _e.triggerDropLabel) {
                        var td2 = _typeDef(nd.type);
                        _e.triggerDropLabel.textContent = (nd.properties['name'] || '').trim() || td2.label;
                    }
                }
                // When database changes, refresh any snapshot selector in the same inspector
                if (prop.type === 'aethviondb_db') {
                    const snapSel = _e.inspectorBody.querySelector('[data-snap-select]');
                    if (snapSel) {
                        snapSel.innerHTML = '';
                        const lo = document.createElement('option');
                        lo.value = ''; lo.textContent = 'Loading…';
                        snapSel.appendChild(lo);
                        _apiFetchAethvionSnaps(newVal).then(function (snaps) {
                            snapSel.innerHTML = '';
                            const bl = document.createElement('option');
                            bl.value = ''; bl.textContent = '(most recent)'; bl.selected = true;
                            snapSel.appendChild(bl);
                            snaps.forEach(function (sn) {
                                const o = document.createElement('option');
                                o.value = sn; o.textContent = sn;
                                snapSel.appendChild(o);
                            });
                            // Clear saved snapshot value since db changed
                            const sk = snapSel.dataset.propKey;
                            if (sk) { nd.properties[sk] = ''; _markDirty(); }
                        });
                    }
                }
                // When plate width/height or label changes in inspector, update the plate card in real time
                if (nd.type === 'ui.plate') {
                    const pEl = _e.canvasInner.querySelector('[data-node-id="' + nd.id + '"].at-node');
                    if (pEl) {
                        if (prop.key === 'plate_width') pEl.style.width = Math.max(200, parseFloat(newVal) || 200) + 'px';
                        if (prop.key === 'plate_height') pEl.style.height = Math.max(140, parseFloat(newVal) || 140) + 'px';
                        if (prop.key === 'label') {
                            const titleEl = pEl.querySelector('.at-node-plate-title');
                            if (titleEl) titleEl.textContent = newVal || 'Dashboard Card';
                        }
                    }
                    _renderMinimap();
                }
                // Refresh port dot colours so the blue "has value" state updates live
                _updatePortMarkers();
            });

            field.innerHTML = '<span class="at-prop-label">' + _esc(prop.label) + '</span>';

            // Path picker button
            if (prop.picker === 'file' || prop.picker === 'folder') {
                var pathRow = document.createElement('div');
                pathRow.className = 'at-prop-path-row';
                pathRow.appendChild(inputEl);

                var browseBtn = document.createElement('button');
                browseBtn.className = 'at-btn at-prop-browse-btn';
                browseBtn.title     = prop.picker === 'folder' ? 'Browse for folder…' : 'Browse for file…';
                browseBtn.innerHTML = prop.picker === 'folder'
                    ? '<i class="fas fa-folder-open"></i>'
                    : '<i class="fas fa-file-arrow-up"></i>';

                (function (inp, mode) {
                    browseBtn.addEventListener('click', function () {
                        browseBtn.disabled = true;
                        fetch('/api/automate/pick?mode=' + mode + '&initial=' + encodeURIComponent(inp.value || ''))
                            .then(function (r) { return r.json(); })
                            .then(function (data) {
                                if (!data.cancelled && data.path) {
                                    inp.value = data.path;
                                    inp.dispatchEvent(new Event('input'));
                                }
                            })
                            .catch(function (e) { console.error('[Automate] pick error:', e); })
                            .finally(function () { browseBtn.disabled = false; });
                    });
                })(inputEl, prop.picker);

                pathRow.appendChild(browseBtn);
                field.appendChild(pathRow);
            } else {
                field.appendChild(inputEl);
            }

            // If a wire is currently connected to the matching input port, show an
            // "overridden by connection" badge and dim the field (value is kept as
            // fallback for when the wire is disconnected).
            if (_isPortWired(nd.id, prop.key)) {
                inputEl.classList.add('at-prop-overridden');
                var overBadge = document.createElement('div');
                overBadge.className = 'at-prop-overridden-badge';
                overBadge.innerHTML =
                    '<i class="fas fa-plug-circle-check"></i>' +
                    'Connected — wired value used at runtime';
                field.appendChild(overBadge);
            }

            _e.inspectorBody.appendChild(field);
        });

        // Add "Test Node" button at bottom of props for AI nodes
        if (nd.type.startsWith('ai.')) {
            const sep = document.createElement('div');
            sep.className = 'at-prop-sep';
            _e.inspectorBody.appendChild(sep);

            const testRow = document.createElement('div');
            testRow.className = 'at-prop-test-row';
            testRow.innerHTML =
                '<div class="at-prop-test-input-wrap">' +
                '  <input type="text" class="at-prop-input at-prop-test-input" ' +
                '    id="at-prop-test-input-' + nd.id + '" placeholder="Test input (optional)…">' +
                '</div>' +
                '<button class="at-btn at-btn-accent at-prop-test-btn" data-prop-test-node="' + nd.id + '">' +
                '  <i class="fas fa-bolt"></i> Test Node' +
                '</button>';
            _e.inspectorBody.appendChild(testRow);
        }
    }

    function _closeProps() {
        // Reset inspector to "no node selected" state — keep the panel visible
        _nodeSelected = false;
        _e.inspectorBody.innerHTML = '';
        _e.inspectorBody.appendChild(_e.inspectorNone);
        _e.inspectorClose.style.display   = 'none';
        _e.inspectorTitle.textContent     = 'Inspector';
        _e.inspectorIcon.style.background = 'rgba(100,116,139,0.15)';
        _e.inspectorIcon.style.color      = 'var(--text-muted,#64748b)';
        _e.inspectorIcon.innerHTML        = '<i class="fas fa-arrow-pointer"></i>';
    }

    //  Inspector Results view

    // Called by _showPage('results') — renders results into the shared inspector panel
    function _renderResults() {
        // Update inspector header for results mode
        _e.inspectorIcon.style.background = 'rgba(34,211,238,0.12)';
        _e.inspectorIcon.style.color      = '#22d3ee';
        _e.inspectorIcon.innerHTML        = '<i class="fas fa-chart-bar"></i>';
        _e.inspectorTitle.textContent     = 'Results';
        _e.inspectorClose.style.display   = 'none';

        // Clear the new-results dot now that they've been seen
        if (_e.navResultsDot) _e.navResultsDot.style.display = 'none';

        _e.inspectorBody.innerHTML = '';

        if (!_lastExecData) {
            var empty = document.createElement('div');
            empty.className = 'at-inspector-none';
            empty.innerHTML = '<i class="fas fa-chart-bar"></i><span>No results yet — run the workflow first.</span>';
            _e.inspectorBody.appendChild(empty);
            return;
        }

        var outputs  = _lastExecData.node_outputs || {};
        var statuses = _lastExecData.node_status  || {};
        var hasAny   = false;

        var list = document.createElement('div');
        list.className = 'at-inspector-results-list';

        Object.keys(outputs).forEach(function (nodeId) {
            var nd     = _active && _active.nodes.find(function (n) { return n.id === nodeId; });
            var label  = nd ? (nd.label || nd.type) : nodeId;
            var status = statuses[nodeId] || 'done';
            var outs   = outputs[nodeId] || {};
            var hasOutput = Object.keys(outs).some(function (k) {
                return !k.startsWith('_') && outs[k] !== null && outs[k] !== undefined && outs[k] !== '';
            });
            if (!hasOutput && status !== 'error') return;

            hasAny = true;
            var card = document.createElement('div');
            card.className = 'at-exec-out-card';
            card.dataset.nodeId = nodeId;

            var badgeCls  = status === 'done' ? 'at-exec-badge-ok' : 'at-exec-badge-err';
            var badgeIcon = status === 'done' ? 'fa-circle-check' : 'fa-circle-xmark';
            card.innerHTML =
                '<div class="at-exec-out-card-hdr">' +
                '  <i class="fas ' + badgeIcon + ' ' + badgeCls + '"></i>' +
                '  <span>' + _esc(label) + '</span>' +
                '  <button class="at-exec-out-card-copy" title="Copy output"><i class="fas fa-copy"></i></button>' +
                '</div>';

            var portKeys = Object.keys(outs).filter(function (k) { return !k.startsWith('_'); });
            portKeys.forEach(function (port) {
                var val = outs[port];
                if (val === null || val === undefined || val === '') return;
                var body = document.createElement('div');
                body.className = 'at-exec-out-card-body';
                var valStr = _to_str(val);
                var prefix = portKeys.length > 1 ? '[' + port + '] ' : '';
                var portRefs = _isAssetRef(val) ? [val]
                             : (Array.isArray(val) ? val.filter(_isAssetRef) : []);
                if (portRefs.length) {
                    if (prefix) {
                        var lbl = document.createElement('div');
                        lbl.className = 'at-asset-port-label';
                        lbl.textContent = prefix.trim();
                        body.appendChild(lbl);
                    }
                    portRefs.slice(0, 12).forEach(function (ref) { body.appendChild(_assetPreviewEl(ref)); });
                } else if (valStr && valStr.startsWith('data:image/')) {
                    body.innerHTML = '<img class="at-node-result-img" src="' +
                        valStr + '" alt="' + _esc(port) + ' output">';
                } else {
                    body.textContent = prefix + valStr;
                }
                card.appendChild(body);
            });

            // Copy button
            var copyBtn = card.querySelector('.at-exec-out-card-copy');
            copyBtn.addEventListener('click', function (e) {
                e.stopPropagation();
                var parts = [];
                card.querySelectorAll('.at-exec-out-card-body').forEach(function (b) {
                    var t = b.textContent.trim();
                    if (t) parts.push(t);
                });
                navigator.clipboard.writeText(parts.join('\n\n')).then(function () {
                    copyBtn.innerHTML = '<i class="fas fa-check"></i>';
                    copyBtn.classList.add('at-copied');
                    setTimeout(function () {
                        copyBtn.innerHTML = '<i class="fas fa-copy"></i>';
                        copyBtn.classList.remove('at-copied');
                    }, 1500);
                });
            });

            // Card hover → highlight canvas node
            card.addEventListener('mouseenter', function () {
                var nodeEl = _e.canvasInner.querySelector('.at-node[data-node-id="' + nodeId + '"]');
                if (nodeEl) nodeEl.classList.add('at-result-hover');
            });
            card.addEventListener('mouseleave', function () {
                var nodeEl = _e.canvasInner.querySelector('.at-node[data-node-id="' + nodeId + '"]');
                if (nodeEl) nodeEl.classList.remove('at-result-hover');
            });

            list.appendChild(card);
        });

        if (hasAny) {
            _e.inspectorBody.appendChild(list);
        } else {
            var empty2 = document.createElement('div');
            empty2.className = 'at-inspector-none';
            var ok = _lastExecData.ok !== false;
            empty2.innerHTML = ok
                ? '<i class="fas fa-circle-check" style="color:#34d399;opacity:1"></i>' +
                  '<span>Workflow completed — no output data to display.</span>'
                : '<i class="fas fa-circle-xmark" style="color:#f87171;opacity:1"></i>' +
                  '<span>Workflow had errors. Check the log for details.</span>';
            _e.inspectorBody.appendChild(empty2);
        }
    }

    //  AI node result display

    function _updateAINodeResult(nodeId, resultText, forceShow) {
        const nd      = _active && _active.nodes.find(function (n) { return n.id === nodeId; });
        const wrap    = _e.canvasInner.querySelector('[data-node-result="' + nodeId + '"]');
        const badge   = _e.canvasInner.querySelector('[data-model-badge="' + nodeId + '"]');
        if (!wrap) return;

        const shouldShow = forceShow !== undefined
            ? forceShow
            : (nd && nd.properties['show_result'] !== false);

        if (resultText !== null && resultText !== undefined) {
            const body = wrap.querySelector('[data-node-result-body="' + nodeId + '"]');
            if (body) body.textContent = resultText;
            nd._result = resultText;
        }
        // Only show the panel if there's actual content
        const hasContent = nd && nd._result;
        wrap.style.display = (shouldShow && hasContent) ? '' : 'none';
        if (badge && nd) badge.textContent = nd.properties['model'] || 'no model';
    }

    //  Public Variables panel

    function _renderPubVars() {
        if (!_e.pubvarsBody) return;
        _e.pubvarsBody.innerHTML = '';

        // Gather all global.* nodes from the active workflow
        var pubNodes = [];
        if (_active) {
            pubNodes = _active.nodes.filter(function (n) {
                return n.type && n.type.startsWith('global.');
            });
        }

        // Update the count badge on the nav item
        if (_e.navPubvarsCount) {
            _e.navPubvarsCount.textContent = pubNodes.length;
            _e.navPubvarsCount.style.display = (pubNodes.length > 0 && _active) ? '' : 'none';
        }

        if (!_active) {
            var noWf = document.createElement('div');
            noWf.className = 'at-pubvar-none';
            noWf.innerHTML = '<i class="fas fa-bolt"></i><span>Open a workflow to see its global parameters.</span>';
            _e.pubvarsBody.appendChild(noWf);
            return;
        }

        if (pubNodes.length === 0) {
            var none = document.createElement('div');
            none.className = 'at-pubvar-none';
            none.innerHTML =
                '<i class="fas fa-globe"></i>' +
                '<span>No global parameters yet.<br>' +
                'Add a <strong>Global</strong> node from the palette to expose API parameters.</span>';
            _e.pubvarsBody.appendChild(none);
            return;
        }

        pubNodes.forEach(function (nd) {
            var p       = nd.properties || {};
            var gKind   = nd.type.replace('global.', '');

            // Card shell
            var card = document.createElement('div');
            card.className = 'at-pubvar-card';
            card.dataset.pubvarId = nd.id;

            // Header row
            var hdr = document.createElement('div');
            hdr.className = 'at-pubvar-card-hdr';

            var nameDisplay = document.createElement('span');
            nameDisplay.className = 'at-pubvar-card-name';
            nameDisplay.textContent = p['name'] || 'param';

            var typeDisplay = document.createElement('span');
            typeDisplay.className = 'at-pubvar-card-type';
            typeDisplay.textContent = gKind;

            var inspBtn = document.createElement('button');
            inspBtn.className = 'at-pubvar-insp-btn';
            inspBtn.title = 'Open in Inspector';
            inspBtn.innerHTML = '<i class="fas fa-arrow-up-right-from-square"></i>';
            inspBtn.addEventListener('click', function (e) {
                e.stopPropagation();
                _deselectAll(false);
                _selNodeId = nd.id;
                if (el) {
                    el.classList.add('at-selected');
                    _raiseNodeZIndex(el, nd.type === 'ui.plate');
                }
                _openProps(nd.id);
            });

            hdr.appendChild(nameDisplay);
            hdr.appendChild(typeDisplay);
            hdr.appendChild(inspBtn);
            card.appendChild(hdr);

            // Inline field helper
            function _makeField(label, el) {
                var row = document.createElement('div');
                row.className = 'at-pubvar-field';
                var lb = document.createElement('label');
                lb.className = 'at-pubvar-field-label';
                lb.textContent = label;
                row.appendChild(lb);
                row.appendChild(el);
                return row;
            }

            // Helper: sync the canvas global strip after any property change
            function _syncStrip() {
                var strip = _e.canvasInner.querySelector('[data-var-strip="' + nd.id + '"]');
                if (!strip) return;
                var gName    = p['name']  || 'param';
                var gDef     = String(p['value'] !== undefined ? p['value'] : '');
                if (nd.type === 'global.toggle') gDef = p['value'] ? 'true' : 'false';
                var gPreview = gDef.length > 30 ? gDef.slice(0, 30) + '…' : (gDef || '(default)');
                strip.innerHTML =
                    '<span class="at-var-badge at-var-badge-global">GLOBAL</span>' +
                    '<span class="at-var-name">' + _esc(gName) + '</span>' +
                    '<span class="at-var-type">' + _esc(gKind) + '</span>' +
                    '<span class="at-var-default">' + _esc(gPreview) + '</span>';
            }

            // Parameter name field
            var nameInput = document.createElement('input');
            nameInput.type = 'text';
            nameInput.className = 'at-pubvar-input';
            nameInput.value = p['name'] || '';
            nameInput.placeholder = 'paramName';
            nameInput.addEventListener('focus', function () {
                _prePropSnapshot = {
                    nodes: JSON.parse(JSON.stringify(_active.nodes || [])),
                    connections: JSON.parse(JSON.stringify(_active.connections || [])),
                    selNodeId: nd.id,
                    selConnId: _selConnId,
                    description: 'Edit Global Name'
                };
            });
            nameInput.addEventListener('change', function () {
                if (_prePropSnapshot && !_isHistoryAction) {
                    _undoStack.push(_prePropSnapshot);
                    if (_undoStack.length > MAX_HISTORY) _undoStack.shift();
                    _redoStack = [];
                    _updateUndoRedoUI();
                }
                _prePropSnapshot = null;
            });
            nameInput.addEventListener('input', function () {
                p['name'] = nameInput.value;
                nd.properties['name'] = nameInput.value;
                nameDisplay.textContent = nameInput.value || 'param';
                _syncStrip();
                _markDirty();
            });
            card.appendChild(_makeField('Name', nameInput));

            // Default value field
            var defEl;
            if (nd.type === 'global.toggle') {
                var defWrap = document.createElement('label');
                defWrap.className = 'at-prop-toggle';
                defEl = document.createElement('input');
                defEl.type    = 'checkbox';
                defEl.checked = p['value'] === true || p['value'] === 'true';
                defEl.addEventListener('change', function () {
                    _recordHistory('Change Global Default');
                    p['value'] = defEl.checked;
                    nd.properties['value'] = defEl.checked;
                    _syncStrip();
                    _markDirty();
                });
                var defPill = document.createElement('span');
                defPill.className = 'at-prop-toggle-pill';
                defWrap.appendChild(defEl);
                defWrap.appendChild(defPill);
                card.appendChild(_makeField('Default', defWrap));
            } else {
                defEl = document.createElement('input');
                defEl.type        = nd.type === 'global.number' ? 'number' : 'text';
                defEl.className   = 'at-pubvar-input';
                defEl.value       = p['value'] !== undefined ? p['value'] : '';
                defEl.placeholder = nd.type === 'global.database' ? 'default'
                                  : nd.type === 'global.snapshot' ? '(most recent)'
                                  : 'default value';
                defEl.addEventListener('input', function () {
                    p['value'] = nd.type === 'global.number'
                        ? (parseFloat(defEl.value) || 0) : defEl.value;
                    nd.properties['value'] = p['value'];
                    _syncStrip();
                    _markDirty();
                });
                card.appendChild(_makeField('Default', defEl));
            }

            // Description field
            var descInput = document.createElement('input');
            descInput.type = 'text';
            descInput.className = 'at-pubvar-input';
            descInput.value = p['description'] || '';
            descInput.placeholder = 'What this parameter does…';
            descInput.addEventListener('input', function () {
                p['description'] = descInput.value;
                nd.properties['description'] = descInput.value;
                _markDirty();
            });
            card.appendChild(_makeField('Description', descInput));

            // Always-public hint
            var hintRow = document.createElement('div');
            hintRow.className = 'at-pubvar-field at-pubvar-field-pub';
            var hintSpan = document.createElement('span');
            hintSpan.className = 'at-pubvar-pub-hint';
            hintSpan.innerHTML = '<i class="fas fa-globe" style="margin-right:5px;color:#f59e0b;opacity:0.8"></i>Always exposed via API & compiled bundles';
            hintRow.appendChild(hintSpan);
            card.appendChild(hintRow);

            _e.pubvarsBody.appendChild(card);
        });

        // Restore selection highlight if a global node is currently selected
        if (_selNodeId) _highlightPubvarCard(_selNodeId);
    }

    // Update pubvars count badge without re-rendering the full panel
    function _updatePubvarsCount() {
        if (!_e.navPubvarsCount) return;
        var count = 0;
        if (_active) {
            count = _active.nodes.filter(function (n) {
                return n.type && n.type.startsWith('global.');
            }).length;
        }
        _e.navPubvarsCount.textContent = count;
        _e.navPubvarsCount.style.display = (count > 0 && _active) ? '' : 'none';
    }

    async function _testAINode(nodeId) {
        const nd = _active && _active.nodes.find(function (n) { return n.id === nodeId; });
        if (!nd) return;

        const testInputEl = document.getElementById('at-prop-test-input-' + nodeId);
        const inputData   = testInputEl ? testInputEl.value.trim() : '';

        // Show loading state on node
        const wrap = _e.canvasInner.querySelector('[data-node-result="' + nodeId + '"]');
        const body = wrap && wrap.querySelector('[data-node-result-body="' + nodeId + '"]');
        if (wrap) {
            wrap.style.display = '';
            wrap.classList.add('at-loading');
        }
        if (body) body.textContent = 'Running…';

        // Flash test button
        const testBtns = _e.canvasInner.querySelectorAll('[data-test-node="' + nodeId + '"]');
        testBtns.forEach(function (b) { b.disabled = true; b.innerHTML = '<i class="fas fa-spinner fa-spin"></i> Running'; });

        try {
            const resp = await _apiTestNode(nd, inputData);
            if (resp.ok) {
                _updateAINodeResult(nodeId, resp.result, true);
                _toast('Test complete. ' + (resp.model ? '(' + resp.model + ')' : ''));
            } else {
                if (body) body.textContent = '⚠ ' + (resp.error || 'Unknown error');
                if (wrap) wrap.style.display = '';
                _toast(resp.error || 'Test failed.', true);
            }
        } catch (e) {
            if (body) body.textContent = '⚠ ' + e.message;
            if (wrap) wrap.style.display = '';
            _toast('Test failed: ' + e.message, true);
        } finally {
            if (wrap) wrap.classList.remove('at-loading');
            testBtns.forEach(function (b) {
                b.disabled = false;
                b.innerHTML = '<i class="fas fa-bolt"></i> Test';
            });
        }
    }

    //  Port connections

    function _handlePortClick(portRow) {
        const nodeId   = portRow.dataset.nodeId;
        const portName = portRow.dataset.port;
        const portType = portRow.dataset.portType;

        if (!_pending) {
            // Start: only allow output ports as source
            if (portType !== 'output') return;
            var isTrig = (portName === 'trigger');
            _pending = { nodeId, portName, portType, isTrigger: isTrig };
            var dot = portRow.querySelector('.at-port');
            if (dot) dot.classList.add('at-pending');
            _e.canvas.style.cursor = 'crosshair';
            if (isTrig) _toast('Click any node to wire the trigger.');
            return;
        }

        // Trigger connections are completed by clicking a node body, not a port —
        // clicking another output port just restarts, any input port is ignored.
        if (_pending.isTrigger) {
            if (portType === 'output') { _cancelPending(); _handlePortClick(portRow); }
            return;
        }

        // Normal data connection completion: must click an input port on a different node
        if (portType !== 'input') { _cancelPending(); return; }
        if (nodeId === _pending.nodeId) {
            _cancelPending();
            _toast('Cannot connect a node to itself.');
            return;
        }
        // Duplicate check
        const dup = _active && _active.connections.find(function (c) {
            return c.sourceNodeId === _pending.nodeId && c.sourcePort === _pending.portName &&
                   c.targetNodeId === nodeId && c.targetPort === portName;
        });
        if (dup) { _cancelPending(); _toast('Connection already exists.'); return; }

        _recordHistory('Add Connection');
        _active.connections.push({
            id:           'c_' + Date.now(),
            sourceNodeId: _pending.nodeId,
            sourcePort:   _pending.portName,
            targetNodeId: nodeId,
            targetPort:   portName,
        });
        _cancelPending();
        _renderConns();
        _markDirty();
        _updateUndoRedoUI();
    }

    /** Complete a trigger connection to targetNodeId (clicks on node body, not a port). */
    function _createTriggerConn(targetNodeId) {
        if (!_pending || !_active) { _cancelPending(); return; }
        if (targetNodeId === _pending.nodeId) {
            _cancelPending();
            _toast('Cannot connect a node to itself.');
            return;
        }
        var dup = _active.connections.find(function (c) {
            return c.sourceNodeId === _pending.nodeId &&
                   c.sourcePort   === _pending.portName &&
                   c.targetNodeId === targetNodeId;
        });
        if (dup) { _cancelPending(); _toast('Trigger connection already exists.'); return; }

        _recordHistory('Add Trigger Connection');
        _active.connections.push({
            id:           'c_' + Date.now(),
            sourceNodeId: _pending.nodeId,
            sourcePort:   _pending.portName,
            targetNodeId: targetNodeId,
            targetPort:   '__trigger__',   // sentinel — targets the node body, not a port
        });
        _cancelPending();
        _renderConns();
        _markDirty();
        _updateUndoRedoUI();
    }

    function _cancelPending() {
        if (!_pending) return;
        var row = _e.canvasInner.querySelector(
            '[data-node-id="' + _pending.nodeId + '"][data-port="' + _pending.portName +
            '"][data-port-type="' + _pending.portType + '"]'
        );
        if (row) { var d = row.querySelector('.at-port'); if (d) d.classList.remove('at-pending'); }
        _pending = null;
        _e.canvas.style.cursor = '';
        var tmp = _e.svg.querySelector('.at-conn-temp');
        if (tmp) tmp.remove();
    }

    function _deleteConn(connId) {
        if (!_active) return;
        _recordHistory('Delete Connection');
        _active.connections = _active.connections.filter(function (c) { return c.id !== connId; });
        if (_selConnId === connId) _selConnId = null;
        _renderConns();
        _markDirty();
        _updateUndoRedoUI();
    }

    //  Pan / Zoom

    function _applyTransform() {
        _e.canvasInner.style.transform =
            'translate(' + _view.x + 'px,' + _view.y + 'px) scale(' + _view.scale + ')';
        _e.zoomLabel.textContent = Math.round(_view.scale * 100) + '%';
        _renderMiniMap();
    }

    function _zoom(dir, clientX, clientY) {
        const rect = _e.canvas.getBoundingClientRect();
        const mx   = clientX - rect.left;
        const my   = clientY - rect.top;
        const prev = _view.scale;
        let next   = prev * (1 + dir * ZOOM_STEP);
        next = Math.max(MIN_SCALE, Math.min(MAX_SCALE, next));
        _view.x = mx - (mx - _view.x) * (next / prev);
        _view.y = my - (my - _view.y) * (next / prev);
        _view.scale = next;
        _applyTransform();
    }

    function _fitToScreen() {
        if (!_active || _active.nodes.length === 0) return;
        const rect    = _e.canvas.getBoundingClientRect();
        const padding = 80;
        let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;

        _active.nodes.forEach(function (n) {
            minX = Math.min(minX, n.x);
            minY = Math.min(minY, n.y);
            maxX = Math.max(maxX, n.x + NODE_WIDTH);
            maxY = Math.max(maxY, n.y + NODE_H_EST);
        });

        const bboxW = maxX - minX + padding * 2;
        const bboxH = maxY - minY + padding * 2;
        const scale = Math.min(
            rect.width  / bboxW,
            rect.height / bboxH,
            MAX_SCALE
        );
        _view.scale = Math.max(MIN_SCALE, scale);
        _view.x = (rect.width  - (minX + maxX) * _view.scale) / 2;
        _view.y = (rect.height - (minY + maxY) * _view.scale) / 2;
        _applyTransform();
    }

    //  New workflow / rename

    function _newWorkflow() {
        // Auto-generate an incremental name — no prompt, straight to the canvas.
        // Scan existing names for the highest Workflow_N so deletions don't
        // cause collisions (e.g. deleting Workflow_2 still yields Workflow_4 next).
        const re = /^Workflow_(\d+)$/i;
        let maxNum = 0;
        _workflows.forEach(function (w) {
            const m = re.exec(w.name);
            if (m) maxNum = Math.max(maxNum, parseInt(m[1], 10));
        });
        const name = 'Workflow_' + (maxNum + 1);

        _apiCreateWorkflow(name).then(function (wf) {
            _workflows.unshift({ id: wf.id, name: wf.name, node_count: 0, updated: wf.updated });
            _renderWfList();
            _openWorkflow(wf.id);
        }).catch(function (e) {
            _toast('Failed to create workflow.', true);
            console.error('[Automate]', e);
        });
    }

    function _renameWorkflow() {
        if (!_active) return;
        const name = prompt('Rename workflow:', _active.name);
        if (!name || !name.trim() || name.trim() === _active.name) return;
        _recordHistory('Rename Workflow');
        _active.name = name.trim();
        _e.wfLabel.textContent = _active.name;
        const entry = _workflows.find(function (w) { return w.id === _active.id; });
        if (entry) entry.name = _active.name;
        _renderWfList();
        _markDirty();
    }

    //  History / Undo / Redo

    function _updateUndoRedoUI() {
        const has = !!_active;
        if (_e.btnUndo) {
            _e.btnUndo.disabled = !has || _undoStack.length === 0;
            const nextDesc = _undoStack.length > 0 ? _undoStack[_undoStack.length - 1].description : null;
            _e.btnUndo.title = nextDesc ? 'Undo ' + nextDesc + ' (Ctrl+Z)' : 'Undo (Ctrl+Z)';
        }
        if (_e.btnRedo) {
            _e.btnRedo.disabled = !has || _redoStack.length === 0;
            const nextDesc = _redoStack.length > 0 ? _redoStack[_redoStack.length - 1].description : null;
            _e.btnRedo.title = nextDesc ? 'Redo ' + nextDesc + ' (Ctrl+Y)' : 'Redo (Ctrl+Y)';
        }
    }

    function _recordHistory(description) {
        if (_isHistoryAction || !_active) return;
        try {
            const snapshot = {
                nodes: JSON.parse(JSON.stringify(_active.nodes || [])),
                connections: JSON.parse(JSON.stringify(_active.connections || [])),
                selNodeId: _selNodeId,
                selConnId: _selConnId,
                description: description || 'Action'
            };
            _undoStack.push(snapshot);
            if (_undoStack.length > MAX_HISTORY) {
                _undoStack.shift();
            }
            _redoStack = [];
            _updateUndoRedoUI();
        } catch (err) {
            console.warn('[Automate] Failed to record history snapshot:', err);
        }
    }

    function _clearHistory() {
        _undoStack = [];
        _redoStack = [];
        _preDragSnapshot = null;
        _prePropSnapshot = null;
        if (_selNodeIds) _selNodeIds.clear();
        _updateUndoRedoUI();
        _updateMultiSelectUI();
        _hideMultiSelectRibbon();
    }

    function _undo() {
        if (!_active || _undoStack.length === 0) return;
        _isHistoryAction = true;
        try {
            const currentSnapshot = {
                nodes: JSON.parse(JSON.stringify(_active.nodes || [])),
                connections: JSON.parse(JSON.stringify(_active.connections || [])),
                selNodeId: _selNodeId,
                selConnId: _selConnId,
                description: 'Current'
            };
            _redoStack.push(currentSnapshot);

            const prev = _undoStack.pop();
            _active.nodes = prev.nodes;
            _active.connections = prev.connections;

            _renderCanvas();
            if (prev.selNodeId && _active.nodes.some(function (n) { return n.id === prev.selNodeId; })) {
                _selectNode(prev.selNodeId);
            } else if (prev.selConnId && _active.connections.some(function (c) { return c.id === prev.selConnId; })) {
                _selectConn(prev.selConnId);
            } else {
                _deselectAll();
            }

            _markDirty();
            _updatePubvarsCount();
            _toast('Undone: ' + (prev.description || 'Action'));
        } catch (err) {
            console.error('[Automate] Undo failed:', err);
        } finally {
            _isHistoryAction = false;
            _updateUndoRedoUI();
        }
    }

    function _redo() {
        if (!_active || _redoStack.length === 0) return;
        _isHistoryAction = true;
        try {
            const currentSnapshot = {
                nodes: JSON.parse(JSON.stringify(_active.nodes || [])),
                connections: JSON.parse(JSON.stringify(_active.connections || [])),
                selNodeId: _selNodeId,
                selConnId: _selConnId,
                description: 'Current'
            };
            _undoStack.push(currentSnapshot);

            const next = _redoStack.pop();
            _active.nodes = next.nodes;
            _active.connections = next.connections;

            _renderCanvas();
            if (next.selNodeId && _active.nodes.some(function (n) { return n.id === next.selNodeId; })) {
                _selectNode(next.selNodeId);
            } else if (next.selConnId && _active.connections.some(function (c) { return c.id === next.selConnId; })) {
                _selectConn(next.selConnId);
            } else {
                _deselectAll();
            }

            _markDirty();
            _updatePubvarsCount();
            _toast('Redone: ' + (next.description || 'Action'));
        } catch (err) {
            console.error('[Automate] Redo failed:', err);
        } finally {
            _isHistoryAction = false;
            _updateUndoRedoUI();
        }
    }

    //  Toolbar state

    function _updateToolbar() {
        const has = !!_active;
        _e.btnSave.disabled   = !has;
        _e.btnDelete.disabled = !has;
        _e.btnRun.disabled    = !has;
        if (_e.triggerDropBtn) _e.triggerDropBtn.disabled = !has;
        if (_e.btnExport)   _e.btnExport.disabled   = !has;
        if (_e.btnShare)    _e.btnShare.disabled    = !has;
        if (_e.btnCompile)  _e.btnCompile.disabled  = !has;
        if (_e.btnHealth)   _e.btnHealth.disabled   = !has;
        if (_e.btnMinimap)  _e.btnMinimap.disabled  = !has;
        if (has) _validateWorkflowHealth();
        _updateUndoRedoUI();
    }

    function _markDirty() {
        _dirty = true;
    }

    //  Toast

    var _toastTimer = null;
    function _toast(msg, isError) {
        _e.toast.textContent = msg;
        _e.toast.className   = 'at-toast' + (isError ? ' at-toast-error' : '');
        _e.toast.style.display = '';
        if (_toastTimer) clearTimeout(_toastTimer);
        _toastTimer = setTimeout(function () { _e.toast.style.display = 'none'; }, 2800);
    }

    //  Utilities

    function _esc(s) {
        return String(s)
            .replace(/&/g, '&amp;')
            .replace(/</g, '&lt;')
            .replace(/>/g, '&gt;')
            .replace(/"/g, '&quot;');
    }

    function _isAutomate() {
        var p = document.getElementById('automate-panel');
        return p && p.offsetParent !== null;
    }

    //  Schedule node helpers

    function _todayStr() {
        var d = new Date();
        return d.getFullYear() + '-' +
               String(d.getMonth() + 1).padStart(2, '0') + '-' +
               String(d.getDate()).padStart(2, '0');
    }

    function _ruleLabel(rule, param) {
        var r = SCHEDULE_RULES.find(function (x) { return x.value === rule; });
        if (!r) return rule || 'Once';
        if (r.hasParam && param) return r.label.replace('X', String(param));
        return r.label;
    }

    function _scheduleWhenStr(entry) {
        var parts = [];
        if (entry.date) parts.push(entry.date);
        if (entry.time) parts.push(entry.time);
        return parts.join(' ') || '—';
    }

    /** Build the compact schedule card HTML for the node card. */
    function _buildScheduleCardHtml(nd) {
        var schedules = nd.properties['schedules'] || [];
        if (schedules.length === 0) {
            return '<div class="at-node-schedules">' +
                   '<span class="at-node-sched-none">No schedules — open properties to add</span>' +
                   '</div>';
        }
        var items = schedules.map(function (s) {
            var onCls = s.enabled !== false ? 'at-sched-on' : 'at-sched-off';
            return '<div class="at-node-sched-item ' + onCls + '">' +
                   '<i class="fas fa-circle-dot"></i>' +
                   _esc(_ruleLabel(s.rule, s.param)) +
                   (s.time ? ' · ' + _esc(s.time) : '') +
                   '</div>';
        }).join('');
        return '<div class="at-node-schedules">' + items + '</div>';
    }

    /** Re-render just the compact .at-node-schedules section on the node card. */
    function _updateScheduleCard(nodeId) {
        var nd = _active && _active.nodes.find(function (n) { return n.id === nodeId; });
        if (!nd) return;
        var nodeEl = _e.canvasInner.querySelector('[data-node-id="' + nodeId + '"].at-node');
        if (!nodeEl) return;
        var oldEl = nodeEl.querySelector('.at-node-schedules');
        if (!oldEl) return;
        var tmp = document.createElement('div');
        tmp.innerHTML = _buildScheduleCardHtml(nd);
        var newEl = tmp.firstElementChild;
        if (newEl) oldEl.parentNode.replaceChild(newEl, oldEl);
    }

    /** Rebuild the entry list inside the props panel schedule editor. */
    function _renderSchedList(nd, listEl) {
        var schedules = nd.properties['schedules'] || [];
        listEl.innerHTML = '';

        if (schedules.length === 0) {
            listEl.innerHTML = '<div class="at-sched-empty">No schedules yet — use the form above to add one.</div>';
            return;
        }

        schedules.forEach(function (s) {
            var item = document.createElement('div');
            item.className = 'at-sched-entry' + (s.enabled !== false ? '' : ' at-sched-entry-off');

            // Info block
            var info = document.createElement('div');
            info.className = 'at-sched-entry-info';

            var ruleSpan = document.createElement('div');
            ruleSpan.className = 'at-sched-entry-rule';
            ruleSpan.innerHTML = '<i class="fas fa-calendar-clock"></i>' + _esc(_ruleLabel(s.rule, s.param));

            var whenSpan = document.createElement('div');
            whenSpan.className = 'at-sched-entry-when';
            whenSpan.textContent = _scheduleWhenStr(s);

            info.appendChild(ruleSpan);
            info.appendChild(whenSpan);

            // Actions block
            var actions = document.createElement('div');
            actions.className = 'at-sched-entry-actions';

            // Toggle pill
            var toggleLabel = document.createElement('label');
            toggleLabel.className = 'at-prop-toggle at-sched-toggle';
            var toggleCheck = document.createElement('input');
            toggleCheck.type    = 'checkbox';
            toggleCheck.checked = s.enabled !== false;
            (function (entry, itemEl) {
                toggleCheck.addEventListener('change', function () {
                    _recordHistory('Toggle Schedule');
                    entry.enabled = toggleCheck.checked;
                    itemEl.classList.toggle('at-sched-entry-off', !entry.enabled);
                    _markDirty();
                    _updateScheduleCard(nd.id);
                });
            })(s, item);
            var pill = document.createElement('span');
            pill.className = 'at-prop-toggle-pill';
            toggleLabel.appendChild(toggleCheck);
            toggleLabel.appendChild(pill);

            // Delete button
            var delBtn = document.createElement('button');
            delBtn.className = 'at-sched-del-btn';
            delBtn.title = 'Remove this schedule';
            delBtn.innerHTML = '<i class="fas fa-xmark"></i>';
            (function (entryId, lEl) {
                delBtn.addEventListener('click', function () {
                    _recordHistory('Delete Schedule');
                    nd.properties['schedules'] = (nd.properties['schedules'] || []).filter(
                        function (x) { return x.id !== entryId; }
                    );
                    _markDirty();
                    _renderSchedList(nd, lEl);
                    _updateScheduleCard(nd.id);
                });
            })(s.id, listEl);

            actions.appendChild(toggleLabel);
            actions.appendChild(delBtn);

            item.appendChild(info);
            item.appendChild(actions);
            listEl.appendChild(item);
        });
    }

    /** Build the full schedule editor widget used inside the props panel. */
    function _buildSchedEditor(nd) {
        var wrapper = document.createElement('div');
        wrapper.className = 'at-sched-editor';

        // Add form
        var form = document.createElement('div');
        form.className = 'at-sched-form';

        var formTitle = document.createElement('div');
        formTitle.className = 'at-sched-form-title';
        formTitle.textContent = 'Add Schedule Entry';
        form.appendChild(formTitle);

        // Date row
        var dateLabel = document.createElement('span');
        dateLabel.className = 'at-prop-label';
        dateLabel.textContent = 'Date';
        var dateInput = document.createElement('input');
        dateInput.type      = 'date';
        dateInput.className = 'at-prop-input';
        dateInput.value     = _todayStr();
        form.appendChild(dateLabel);
        form.appendChild(dateInput);

        // Time row
        var timeLabel = document.createElement('span');
        timeLabel.className = 'at-prop-label';
        timeLabel.textContent = 'Time';
        var timeInput = document.createElement('input');
        timeInput.type      = 'time';
        timeInput.className = 'at-prop-input';
        timeInput.value     = '09:00';
        form.appendChild(timeLabel);
        form.appendChild(timeInput);

        // Recurrence rule
        var ruleLabel = document.createElement('span');
        ruleLabel.className = 'at-prop-label';
        ruleLabel.textContent = 'Recurrence';
        var ruleSelect = document.createElement('select');
        ruleSelect.className = 'at-prop-select';
        SCHEDULE_RULES.forEach(function (r) {
            var o = document.createElement('option');
            o.value       = r.value;
            o.textContent = r.label;
            ruleSelect.appendChild(o);
        });
        form.appendChild(ruleLabel);
        form.appendChild(ruleSelect);

        // Param input (shown when rule.hasParam === true)
        var paramWrap = document.createElement('div');
        paramWrap.className = 'at-sched-param-wrap';
        var paramLabel = document.createElement('span');
        paramLabel.className = 'at-prop-label';
        paramLabel.textContent = 'Amount';
        var paramInput = document.createElement('input');
        paramInput.type        = 'number';
        paramInput.className   = 'at-prop-input';
        paramInput.placeholder = 'Amount';
        paramInput.min         = '1';
        paramInput.value       = '2';
        paramWrap.appendChild(paramLabel);
        paramWrap.appendChild(paramInput);
        form.appendChild(paramWrap);

        // Show/hide param input when rule changes
        // NOTE: must use explicit 'block' — empty string defers to the CSS class which hides it
        function _syncParamVisibility() {
            var r = SCHEDULE_RULES.find(function (x) { return x.value === ruleSelect.value; });
            paramWrap.style.display = (r && r.hasParam) ? 'block' : 'none';
            if (r && r.paramLabel) {
                paramLabel.textContent = r.paramLabel;
                paramInput.placeholder = r.paramLabel;
            }
        }
        ruleSelect.addEventListener('change', _syncParamVisibility);
        _syncParamVisibility();

        // Add button
        var addBtn = document.createElement('button');
        addBtn.className = 'at-btn at-btn-accent at-btn-sm at-sched-add-btn';
        addBtn.innerHTML = '<i class="fas fa-plus"></i> Add Entry';
        form.appendChild(addBtn);
        wrapper.appendChild(form);

        // Entry list
        var listHdr = document.createElement('div');
        listHdr.className = 'at-sched-list-hdr';
        listHdr.textContent = 'Scheduled Entries';
        wrapper.appendChild(listHdr);

        var listEl = document.createElement('div');
        listEl.className = 'at-sched-list';
        _renderSchedList(nd, listEl);
        wrapper.appendChild(listEl);

        // Wire add button
        addBtn.addEventListener('click', function () {
            _recordHistory('Add Schedule');
            var ruleObj = SCHEDULE_RULES.find(function (r) { return r.value === ruleSelect.value; });
            if (!nd.properties['schedules']) nd.properties['schedules'] = [];
            nd.properties['schedules'].push({
                id:      's_' + Date.now() + '_' + (Math.random() * 9999 | 0),
                enabled: true,
                date:    dateInput.value  || _todayStr(),
                time:    timeInput.value  || '09:00',
                rule:    ruleSelect.value || 'once',
                param:   (ruleObj && ruleObj.hasParam) ? (paramInput.value || '2') : '',
            });
            _markDirty();
            _renderSchedList(nd, listEl);
            _updateScheduleCard(nd.id);
        });

        return wrapper;
    }

    //  Port tooltip

    function _showPortTooltip(portRow, mx, my) {
        if (!_e.portTooltip || !_active) return;

        var nodeId   = portRow.dataset.nodeId;
        var portName = portRow.dataset.port;
        var portDir  = portRow.dataset.portType; // 'input' | 'output'
        if (!nodeId || !portName || !portDir) return;

        var nd = _active.nodes.find(function (n) { return n.id === nodeId; });
        if (!nd) return;
        var td = _typeDef(nd.type);

        var portList = portDir === 'input' ? (td.inputs || []) : (td.outputs || []);
        var portDef  = portList.find(function (p) { return p.name === portName; });
        if (!portDef) return;

        // Direction badge
        _e.ptDir.textContent = portDir === 'input' ? 'Input' : 'Output';
        _e.ptDir.className   = 'at-pt-dir ' + (portDir === 'input' ? 'at-pt-input' : 'at-pt-output');

        // Label
        _e.ptLabel.textContent = portDef.label || portName;

        // Description (optional) or Live Execution Data
        var dataPreview = '';
        if (_lastExecData && _lastExecData.node_outputs) {
            var nodeOuts = _lastExecData.node_outputs[nodeId];
            if (portDir === 'output' && nodeOuts && nodeOuts[portName] !== undefined) {
                var val = nodeOuts[portName];
                var vStr = typeof val === 'object' ? JSON.stringify(val) : String(val);
                if (vStr.length > 90) vStr = vStr.slice(0, 87) + '…';
                dataPreview = 'Output: ' + vStr;
            } else if (portDir === 'input') {
                var feedConn = _active.connections.find(function (c) {
                    return c.targetNodeId === nodeId && c.targetPort === portName;
                });
                if (feedConn && _lastExecData.node_outputs[feedConn.sourceNodeId]) {
                    var inVal = _lastExecData.node_outputs[feedConn.sourceNodeId][feedConn.sourcePort];
                    if (inVal !== undefined) {
                        var inStr = typeof inVal === 'object' ? JSON.stringify(inVal) : String(inVal);
                        if (inStr.length > 90) inStr = inStr.slice(0, 87) + '…';
                        dataPreview = 'Input: ' + inStr;
                    }
                }
            }
        }

        if (dataPreview) {
            _e.ptDesc.textContent  = dataPreview;
            _e.ptDesc.style.display = '';
        } else if (portDef.description) {
            _e.ptDesc.textContent  = portDef.description;
            _e.ptDesc.style.display = '';
        } else {
            _e.ptDesc.style.display = 'none';
        }

        _e.portTooltip.classList.add('at-pt-visible');
        _positionPortTooltip(mx, my);
    }

    function _positionPortTooltip(mx, my) {
        if (!_e.portTooltip) return;
        var rect = _e.portTooltip.getBoundingClientRect();
        var w = rect.width  || 200;
        var h = rect.height || 60;
        var vw = window.innerWidth;
        var vh = window.innerHeight;

        // Default: right of and above the cursor
        var x = mx + 16;
        var y = my - h - 10;

        // Flip left if too close to right edge
        if (x + w > vw - 12) x = mx - w - 16;
        // Flip below if too close to top edge
        if (y < 8) y = my + 16;
        // Clamp to bottom
        if (y + h > vh - 8) y = vh - h - 8;

        _e.portTooltip.style.left = x + 'px';
        _e.portTooltip.style.top  = y + 'px';
    }

    function _hidePortTooltip() {
        if (_e.portTooltip) _e.portTooltip.classList.remove('at-pt-visible');
    }

    //  Event wiring

    function _wireEvents() {
        // Toolbar buttons
        _e.btnNew   .addEventListener('click', _newWorkflow);
        _e.btnSave  .addEventListener('click', _apiSaveWorkflow);
        if (_e.btnUndo) _e.btnUndo.addEventListener('click', _undo);
        if (_e.btnRedo) _e.btnRedo.addEventListener('click', _redo);
        _e.btnDelete.addEventListener('click', _apiDeleteWorkflow);
        _e.btnRun   .addEventListener('click', _onRunButton);

        // Multi-select ribbon actions
        if (_e.msBtnGroup) _e.msBtnGroup.addEventListener('click', _groupSelectedNodes);
        if (_e.msBtnUngroup) _e.msBtnUngroup.addEventListener('click', _ungroupSelected);
        if (_e.msBtnAlignLeft) _e.msBtnAlignLeft.addEventListener('click', function () { _alignNodes('left'); });
        if (_e.msBtnAlignTop) _e.msBtnAlignTop.addEventListener('click', function () { _alignNodes('top'); });
        if (_e.msBtnDistH) _e.msBtnDistH.addEventListener('click', function () { _alignNodes('dist-h'); });
        if (_e.msBtnDistV) _e.msBtnDistV.addEventListener('click', function () { _alignNodes('dist-v'); });
        if (_e.msBtnDuplicate) _e.msBtnDuplicate.addEventListener('click', _duplicateSelectedNodes);
        if (_e.msBtnDelete) _e.msBtnDelete.addEventListener('click', _deleteSelectedNodes);

        if (_e.viewGraph) {
            _e.viewGraph.addEventListener('click', function () {
                _switchView('graph');
            });
        }
        if (_e.viewInterface) {
            _e.viewInterface.addEventListener('click', function () {
                _switchView('interface');
            });
        }

        // Trigger selector dropdown
        if (_e.triggerDropBtn) {
            _e.triggerDropBtn.addEventListener('click', function (e) {
                e.stopPropagation();
                _e.triggerDrop.classList.toggle('at-drop-open');
            });
        }
        // Close trigger dropdown on outside click
        document.addEventListener('click', function (e) {
            if (_e.triggerDrop && !_e.triggerDrop.contains(e.target)) {
                _closeTriggerDrop();
            }
        });

        _e.btnResetView.addEventListener('click', function () {
            _view.x = 0; _view.y = 0; _view.scale = 1;
            _applyTransform();
        });
        _e.btnFit   .addEventListener('click', _fitToScreen);

        _e.wfRenameBtn.addEventListener('click', _renameWorkflow);

        _e.btnZoomIn.addEventListener('click', function () {
            var r = _e.canvas.getBoundingClientRect();
            _zoom(1, r.left + r.width / 2, r.top + r.height / 2);
        });
        _e.btnZoomOut.addEventListener('click', function () {
            var r = _e.canvas.getBoundingClientRect();
            _zoom(-1, r.left + r.width / 2, r.top + r.height / 2);
        });

        // Active workflows toggle & dropdown
        if (_e.wfActivePill) {
            _e.wfActivePill.addEventListener('click', function () {
                if (!_active) return;
                _apiToggleActiveWorkflow(_active.id);
            });
        }
        if (_e.activeWfBtn) {
            _e.activeWfBtn.addEventListener('click', function (e) {
                e.stopPropagation();
                if (!_e.activeWfDropdown) return;
                const isOpen = _e.activeWfDropdown.style.display !== 'none';
                _e.activeWfDropdown.style.display = isOpen ? 'none' : 'block';
            });
        }
        document.addEventListener('click', function (e) {
            if (_e.activeWfDropdown && _e.activeWfWrap && !_e.activeWfWrap.contains(e.target)) {
                _closeActiveDropdown();
            }
        });

        // Mini-Map Navigator (Item 5)
        if (_e.btnMinimap) {
            _e.btnMinimap.addEventListener('click', function () { _toggleMinimap(); });
        }
        if (_e.minimapToggle) {
            _e.minimapToggle.addEventListener('click', function (e) {
                e.stopPropagation();
                _toggleMinimap();
            });
        }
        if (_e.minimapCanvas) {
            _e.minimapCanvas.addEventListener('click', function (e) {
                const rect = _e.minimapCanvas.getBoundingClientRect();
                const clickX = e.clientX - rect.left;
                const clickY = e.clientY - rect.top;
                _panFromMiniMap(clickX, clickY);
            });
        }
        if (_e.minimapViewport) {
            _e.minimapViewport.addEventListener('mousedown', function (e) {
                e.stopPropagation();
                e.preventDefault();
                _minimapDragging = {
                    startCX: e.clientX,
                    startCY: e.clientY,
                    startVX: _view.x,
                    startVY: _view.y
                };
            });
        }

        // Workflow Health Validator (Item 5)
        if (_e.btnHealth) {
            _e.btnHealth.addEventListener('click', _openHealthModal);
        }
        if (_e.healthClose) {
            _e.healthClose.addEventListener('click', _closeHealthModal);
        }
        if (_e.healthOverlay) {
            _e.healthOverlay.addEventListener('click', function (e) {
                if (e.target === _e.healthOverlay) _closeHealthModal();
            });
        }
        if (_e.healthRecheck) {
            _e.healthRecheck.addEventListener('click', function () {
                _openHealthModal();
            });
        }

        // Sidebar Workflow search & category filters
        if (_e.wfSearchInput) {
            _e.wfSearchInput.addEventListener('input', function () {
                _wfSearchQuery = this.value.trim();
                _renderWfList();
            });
        }
        if (_e.wfFilterTabs) {
            _e.wfFilterTabs.addEventListener('click', function (e) {
                const btn = e.target.closest('.at-wf-filter-tab');
                if (!btn) return;
                _e.wfFilterTabs.querySelectorAll('.at-wf-filter-tab').forEach(function (b) {
                    b.classList.remove('active');
                });
                btn.classList.add('active');
                _wfFilter = btn.dataset.filter || 'all';
                _renderWfList();
            });
        }

        // Sidebar
        _e.sidebarAdd.addEventListener('click', _newWorkflow);
        if (_e.wfCreateFirst) _e.wfCreateFirst.addEventListener('click', _newWorkflow);
        if (_e.canvasNewBtn)  _e.canvasNewBtn .addEventListener('click', _newWorkflow);

        // Examples / Import / Export / Share buttons
        if (_e.btnExamples) _e.btnExamples.addEventListener('click', _openExamplesModal);
        if (_e.btnImport)   _e.btnImport  .addEventListener('click', _openImportModal);
        if (_e.btnExport)   _e.btnExport  .addEventListener('click', _apiExportWorkflow);
        if (_e.btnShare)    _e.btnShare   .addEventListener('click', _doShare);
        if (_e.btnCompile)  _e.btnCompile .addEventListener('click', _openCompileModal);

        // Examples modal
        if (_e.examplesClose) _e.examplesClose.addEventListener('click', _closeExamplesModal);
        if (_e.examplesOverlay) {
            _e.examplesOverlay.addEventListener('click', function (e) {
                if (e.target === _e.examplesOverlay) _closeExamplesModal();
            });
        }

        // Share modal
        if (_e.shareClose) _e.shareClose.addEventListener('click', _closeShareModal);
        if (_e.shareOverlay) {
            _e.shareOverlay.addEventListener('click', function (e) {
                if (e.target === _e.shareOverlay) _closeShareModal();
            });
        }
        if (_e.shareCopyBtn) {
            _e.shareCopyBtn.addEventListener('click', function () {
                var code = _e.shareCode ? _e.shareCode.textContent.trim() : '';
                if (!code) return;
                navigator.clipboard.writeText(code).then(function () {
                    _toast('Share code copied!');
                }).catch(function () {
                    _toast('Copy failed — select the code manually.', true);
                });
            });
        }

        // Import modal
        if (_e.importClose) _e.importClose.addEventListener('click', _closeImportModal);
        if (_e.importOverlay) {
            _e.importOverlay.addEventListener('click', function (e) {
                if (e.target === _e.importOverlay) _closeImportModal();
            });
        }
        // Import tabs
        document.querySelectorAll('.at-import-tab').forEach(function (tab) {
            tab.addEventListener('click', function () { _setImportTab(tab.dataset.importTab); });
        });
        // Import from file
        if (_e.importFileBtn) {
            _e.importFileBtn.addEventListener('click', function () {
                if (_e.importFileInput) _e.importFileInput.click();
            });
        }
        if (_e.importFileInput) {
            _e.importFileInput.addEventListener('change', function () {
                var file = this.files && this.files[0];
                if (file) { _doImportFile(file); this.value = ''; }
            });
        }
        // Import by code
        if (_e.importCodeBtn) _e.importCodeBtn.addEventListener('click', _doImportByCode);
        if (_e.importCodeInput) {
            _e.importCodeInput.addEventListener('keydown', function (e) {
                if (e.key === 'Enter') _doImportByCode();
            });
        }

        // Compile modal
        if (_e.compileClose) _e.compileClose.addEventListener('click', _closeCompileModal);
        if (_e.compileOverlay) {
            _e.compileOverlay.addEventListener('click', function (e) {
                if (e.target === _e.compileOverlay) _closeCompileModal();
            });
        }
        if (_e.compileBtn) _e.compileBtn.addEventListener('click', _doCompile);

        // Palette search
        _e.paletteSearch.addEventListener('input', function () {
            _renderPalette(this.value.trim() || null);
        });

        // Spotlight Quick-Add wiring
        if (_e.spotlightInput) {
            _e.spotlightInput.addEventListener('input', function () {
                _renderSpotlightList(this.value.trim());
            });
            _e.spotlightInput.addEventListener('keydown', function (e) {
                if (e.key === 'ArrowDown') {
                    e.preventDefault();
                    if (_spotlightItems.length > 0) {
                        _spotlightActiveIndex = (_spotlightActiveIndex + 1) % _spotlightItems.length;
                        _updateSpotlightActiveItem();
                        _scrollSpotlightActiveIntoView();
                    }
                } else if (e.key === 'ArrowUp') {
                    e.preventDefault();
                    if (_spotlightItems.length > 0) {
                        _spotlightActiveIndex = (_spotlightActiveIndex - 1 + _spotlightItems.length) % _spotlightItems.length;
                        _updateSpotlightActiveItem();
                        _scrollSpotlightActiveIntoView();
                    }
                } else if (e.key === 'Enter') {
                    e.preventDefault();
                    if (_spotlightActiveIndex >= 0 && _spotlightActiveIndex < _spotlightItems.length) {
                        _insertFromSpotlight(_spotlightItems[_spotlightActiveIndex].type);
                    }
                } else if (e.key === 'Escape') {
                    e.preventDefault();
                    _closeSpotlight();
                }
            });
        }

        if (_e.spotlightOverlay) {
            _e.spotlightOverlay.addEventListener('mousedown', function (e) {
                if (e.target === _e.spotlightOverlay) {
                    _closeSpotlight();
                }
            });
        }

        if (_e.spotlightCats) {
            _e.spotlightCats.addEventListener('click', function (e) {
                const btn = e.target.closest('.at-spotlight-cat');
                if (!btn) return;
                _e.spotlightCats.querySelectorAll('.at-spotlight-cat').forEach(function (c) {
                    c.classList.remove('active');
                });
                btn.classList.add('active');
                _currentSpotlightCat = btn.dataset.cat || 'all';
                _renderSpotlightList(_e.spotlightInput ? _e.spotlightInput.value.trim() : '', _currentSpotlightCat);
            });
        }

        // Canvas mouse position tracking & double-click quick-add
        _e.canvas.addEventListener('mousemove', function (e) {
            _lastMouseX = e.clientX;
            _lastMouseY = e.clientY;
        });

        _e.canvas.addEventListener('dblclick', function (e) {
            const isBg = e.target === _e.canvas || e.target === _e.canvasInner || e.target === _e.svg;
            if (isBg) {
                e.preventDefault();
                e.stopPropagation();
                _openSpotlight(e.clientX, e.clientY);
            }
        });

        // Canvas pan (middle-mouse / Alt+left-drag) or Marquee Selection (left-drag on background)
        _e.canvas.addEventListener('mousedown', function (e) {
            if (e.button === 1 || (e.button === 0 && e.altKey)) {
                e.preventDefault();
                _panning = {
                    startCX: e.clientX, startCY: e.clientY,
                    startVX: _view.x,   startVY: _view.y,
                    didPan: false
                };
                _e.canvas.classList.add('at-panning');
                return;
            }

            if (e.button === 0 && !e.altKey && !_dragging && !_pending) {
                const isBg = e.target === _e.canvas || e.target === _e.canvasInner || e.target === _e.svg;
                if (isBg) {
                    if (!e.shiftKey) {
                        _deselectAll();
                    }
                    const marqueeEl = document.createElement('div');
                    marqueeEl.className = 'at-marquee-box';
                    marqueeEl.style.pointerEvents = 'none';
                    marqueeEl.style.left = e.clientX + 'px';
                    marqueeEl.style.top  = e.clientY + 'px';
                    marqueeEl.style.width = '0px';
                    marqueeEl.style.height = '0px';
                    document.body.appendChild(marqueeEl);

                    // Pre-cache rendered node bounding boxes for exact, 60fps marquee intersection testing
                    const nodeBounds = [];
                    if (_active && _active.nodes) {
                        _active.nodes.forEach(function (nd) {
                            let nw = NODE_WIDTH;
                            let nh = 100;
                            if (nd.type === 'ui.plate') {
                                nw = parseFloat((nd.properties || {}).plate_width) || 500;
                                nh = parseFloat((nd.properties || {}).plate_height) || 380;
                            } else {
                                const el = _e.canvasInner.querySelector('[data-node-id="' + nd.id + '"].at-node');
                                if (el) {
                                    nw = el.offsetWidth || NODE_WIDTH;
                                    nh = el.offsetHeight || 100;
                                }
                            }
                            nodeBounds.push({ id: nd.id, x: nd.x, y: nd.y, w: nw, h: nh });
                        });
                    }

                    _marquee = {
                        startCX: e.clientX,
                        startCY: e.clientY,
                        el: marqueeEl,
                        isShift: e.shiftKey,
                        initialSelection: new Set(_selNodeIds),
                        nodeBounds: nodeBounds,
                        didDrag: false
                    };
                }
            }
        });

        // Canvas wrapper click handler (for clicking background outside canvasInner)
        _e.canvas.addEventListener('click', function (e) {
            if (_suppressCanvasClick) {
                _suppressCanvasClick = false;
                e.stopPropagation();
                return;
            }
            if (e.target === _e.canvas) {
                _deselectAll();
                _cancelPending();
            }
        });

        // Canvas wheel zoom
        _e.canvas.addEventListener('wheel', function (e) {
            e.preventDefault();
            _zoom(e.deltaY < 0 ? 1 : -1, e.clientX, e.clientY);
        }, { passive: false });

        // Canvas node hover ↔ inspector result card linking
        _e.canvasInner.addEventListener('mouseover', function (e) {
            if (_sidebarPage !== 'results') return;
            var nodeEl = e.target.closest('.at-node');
            if (!nodeEl) return;
            var nid = nodeEl.dataset.nodeId;
            _e.inspectorBody.querySelectorAll('.at-exec-out-card').forEach(function (c) {
                c.classList.toggle('at-result-linked', c.dataset.nodeId === nid);
            });
        });
        _e.canvasInner.addEventListener('mouseout', function (e) {
            if (_sidebarPage !== 'results') return;
            var nodeEl = e.target.closest('.at-node');
            if (!nodeEl) return;
            // Only clear when leaving the node element itself, not its children
            if (nodeEl.contains(e.relatedTarget)) return;
            _e.inspectorBody.querySelectorAll('.at-result-linked').forEach(function (c) {
                c.classList.remove('at-result-linked');
            });
        });

        // Port tooltips
        _e.canvasInner.addEventListener('mousemove', function (e) {
            var portRow = e.target.closest('.at-port-row');
            if (portRow) {
                _showPortTooltip(portRow, e.clientX, e.clientY);
            } else {
                _hidePortTooltip();
            }
        });
        _e.canvasInner.addEventListener('mouseleave', _hidePortTooltip);

        // Canvas-inner click delegation
        _e.canvasInner.addEventListener('click', function (e) {
            if (_suppressCanvasClick) {
                _suppressCanvasClick = false;
                e.stopPropagation();
                return;
            }
            // Port click
            const portRow = e.target.closest('.at-port-row');
            if (portRow) {
                e.stopPropagation();
                if (_active) _handlePortClick(portRow);
                return;
            }
            // Delete-node button
            const delBtn = e.target.closest('[data-del-node]');
            if (delBtn) {
                e.stopPropagation();
                _deleteNode(delBtn.dataset.delNode);
                return;
            }
            // Test-node button (on the AI bar in the node card)
            const testBtn = e.target.closest('[data-test-node]');
            if (testBtn) {
                e.stopPropagation();
                _testAINode(testBtn.dataset.testNode);
                return;
            }
            // Close result panel
            const closeResult = e.target.closest('[data-close-result]');
            if (closeResult) {
                e.stopPropagation();
                const nid = closeResult.dataset.closeResult;
                _disposeInline3DViewer(nid);
                const wrap = _e.canvasInner.querySelector('[data-node-result="' + nid + '"]');
                if (wrap) wrap.style.display = 'none';
                return;
            }
            // Full-resolution inline preview toggle
            const fullBtn = e.target.closest('[data-toggle-fullres]');
            if (fullBtn) {
                e.stopPropagation();
                const nid = fullBtn.dataset.toggleFullres;
                const nd = _active && _active.nodes.find(function (n) { return n.id === nid; });
                const next = !(nd && nd.properties && nd.properties.full_res);
                _setNodeFullRes(nid, next);
                _markDirty();
                if (_selNodeId === nid && _selNodeIds.size === 1) _openProps(nid);
                return;
            }
            // Inline 3D viewport toggle on Media Preview node
            const inline3dBtn = e.target.closest('[data-toggle-inline3d]');
            if (inline3dBtn) {
                e.stopPropagation();
                const nid = inline3dBtn.dataset.toggleInline3d;
                const nd = _active && _active.nodes.find(function (n) { return n.id === nid; });
                if (nd) {
                    if (!nd.properties) nd.properties = {};
                    nd.properties.inline_3d = (nd.properties.inline_3d === false);
                    _markDirty();
                    if (_lastPreviewValues[nid] !== undefined) {
                        _renderMediaPreviewCard(nid, nd, _lastPreviewValues[nid]);
                    }
                    if (_selNodeId === nid && _selNodeIds.size === 1) _openProps(nid);
                }
                return;
            }
            // Quick Pause ON/OFF toggle on flow.pause card
            const pauseLabelEl = e.target.closest('.at-pause-quick-toggle');
            if (pauseLabelEl) {
                e.stopPropagation();
                const cb = pauseLabelEl.querySelector('[data-pause-toggle]');
                if (cb && e.target !== cb) return; // label click fires input change cleanly below
                if (cb) {
                    const nid = cb.dataset.pauseToggle;
                    const nd = _active && _active.nodes.find(function (n) { return n.id === nid; });
                    if (nd) {
                        if (!nd.properties) nd.properties = {};
                        nd.properties.enabled = cb.checked;
                        _syncPauseStrip(nid, cb.checked);
                        _markDirty();
                        if (_selNodeId === nid && _selNodeIds.size === 1) _openProps(nid);
                    }
                }
                return;
            }
            // Pause Gate Continue / Stop buttons
            const gateBtn = e.target.closest('[data-gate-action]');
            if (gateBtn) {
                e.stopPropagation();
                _sendGateDecision(gateBtn.dataset.gateNode, gateBtn.dataset.gateRun, gateBtn.dataset.gateAction, gateBtn);
                return;
            }
            // Node body → select, or complete a trigger connection
            const nodeEl = e.target.closest('.at-node');
            if (nodeEl) {
                e.stopPropagation();
                if (_pending && _pending.isTrigger) {
                    _createTriggerConn(nodeEl.dataset.nodeId);
                } else {
                    _selectNode(nodeEl.dataset.nodeId, e.shiftKey);
                }
                return;
            }
            // Canvas background
            _deselectAll();
            _cancelPending();
        });

        // Node header drag or Plate resizing
        _e.canvasInner.addEventListener('mousedown', function (e) {
            if (e.button !== 0) return;

            if (e.target.closest('.at-pause-quick-toggle, .at-pause-gate-bar, .at-node-result-expand, .at-preview-bar, [data-toggle-fullres], [data-toggle-inline3d]')) {
                e.stopPropagation();
                return;
            }

            // Plate interactive resizer handle
            const resizer = e.target.closest('[data-resize-plate]');
            if (resizer) {
                e.preventDefault();
                e.stopPropagation();
                const plateId = resizer.dataset.resizePlate;
                const handle  = resizer.dataset.handle;
                const plateNd = _active && _active.nodes.find(function (n) { return n.id === plateId; });
                if (!plateNd) return;
                const props = plateNd.properties || {};
                const startPW = parseFloat(props.plate_width) || 500;
                const startPH = parseFloat(props.plate_height) || 380;

                _selectNode(plateId, false);

                _resizingPlate = {
                    plateId: plateId,
                    handle: handle,
                    startCX: e.clientX,
                    startCY: e.clientY,
                    startPW: startPW,
                    startPH: startPH,
                    snapshot: {
                        nodes: JSON.parse(JSON.stringify(_active.nodes || [])),
                        connections: JSON.parse(JSON.stringify(_active.connections || [])),
                        selNodeId: plateId,
                        selConnId: _selConnId,
                        description: 'Resize Plate ' + (plateNd.label || '')
                    }
                };
                return;
            }

            const hdr = e.target.closest('.at-node-hdr') || e.target.closest('.at-node-plate-hdr');
            if (!hdr) return;
            if (e.target.closest('[data-del-node]') || e.target.closest('.at-port-row')) return;
            const nodeEl = hdr.closest('.at-node');
            if (!nodeEl) return;
            const nodeId = nodeEl.dataset.nodeId;
            const nd     = _active && _active.nodes.find(function (n) { return n.id === nodeId; });
            if (!nd) return;
            e.preventDefault();
            e.stopPropagation();

            if (e.shiftKey) {
                _selectNode(nodeId, true);
                return;
            }

            if (!_selNodeIds.has(nodeId)) {
                _selectNode(nodeId, false);
            }

            _preDragSnapshot = {
                nodes: JSON.parse(JSON.stringify(_active.nodes || [])),
                connections: JSON.parse(JSON.stringify(_active.connections || [])),
                selNodeId: nodeId,
                selConnId: _selConnId,
                description: 'Move ' + (_selNodeIds.size > 1 ? _selNodeIds.size + ' Nodes' : (nd.label || nd.type))
            };

            const dragNodes = [];
            _selNodeIds.forEach(function (id) {
                const targetNode = _active.nodes.find(function (n) { return n.id === id; });
                if (targetNode) {
                    dragNodes.push({
                        nodeId: targetNode.id,
                        startNX: targetNode.x,
                        startNY: targetNode.y
                    });
                    if (targetNode.type === 'ui.plate') {
                        _active.nodes.forEach(function (child) {
                            if (child.properties && child.properties.plate_id === targetNode.id && !_selNodeIds.has(child.id)) {
                                dragNodes.push({
                                    nodeId: child.id,
                                    startNX: child.x,
                                    startNY: child.y
                                });
                            }
                        });
                    }
                }
            });

            _dragging = {
                startCX: e.clientX,
                startCY: e.clientY,
                nodes: dragNodes
            };
        });

        // SVG connection click & data flow hover tooltip
        _e.svg.addEventListener('click', function (e) {
            if (_suppressCanvasClick) {
                _suppressCanvasClick = false;
                e.stopPropagation();
                return;
            }
            const path = e.target.closest('.at-conn');
            if (path) {
                e.stopPropagation();
                _selectConn(path.dataset.connId);
            }
        });

        _e.svg.addEventListener('mousemove', function (e) {
            var connPath = e.target.closest('.at-conn');
            if (connPath && connPath.dataset.flowValue) {
                _showWireFlowTooltip(connPath.dataset.flowValue, e.clientX, e.clientY);
            } else {
                _hideWireFlowTooltip();
            }
        });
        _e.svg.addEventListener('mouseleave', _hideWireFlowTooltip);

        // Inspector close (deselect node)
        _e.inspectorClose.addEventListener('click', function () { _deselectAll(); });

        // Sidebar nav dropdown
        _e.sidebarNavBtn.addEventListener('click', function (e) {
            e.stopPropagation();
            _e.sidebarNav.classList.toggle('at-nav-open');
        });

        _e.sidebarNavMenu.querySelectorAll('.at-sidebar-nav-item').forEach(function (btn) {
            btn.addEventListener('click', function () {
                var page = btn.dataset.nav;
                if (page === 'workflows') {
                    // Auto-save before showing workflow list
                    var go = function () { _showPage('workflows'); _renderWfList(); };
                    if (_dirty && _active) {
                        _apiSaveWorkflow().then(go).catch(function (e) {
                            console.error('[Automate] Auto-save failed:', e);
                            go();
                        });
                    } else {
                        go();
                    }
                } else {
                    _showPage(page);
                }
            });
        });

        // Close dropdown when clicking outside
        document.addEventListener('click', function (e) {
            if (_e.sidebarNav && !_e.sidebarNav.contains(e.target)) {
                _e.sidebarNav.classList.remove('at-nav-open');
            }
        });

        // Inspector body delegation (test button)
        _e.inspectorBody.addEventListener('click', function (e) {
            const btn = e.target.closest('[data-prop-test-node]');
            if (btn) {
                e.stopPropagation();
                _testAINode(btn.dataset.propTestNode);
            }
        });

        // Execution log panel
        var execClose = document.getElementById('at-exec-panel-close');
        if (execClose) {
            execClose.addEventListener('click', function () {
                var p = document.getElementById('at-exec-panel');
                if (p) p.classList.remove('at-open');
                _clearExecState(); // reset node borders / badges back to edit mode
            });
        }

        var execCopy = document.getElementById('at-exec-panel-copy');
        if (execCopy) {
            execCopy.addEventListener('click', function () {
                var logView = document.getElementById('at-exec-log-view');
                if (!logView) return;
                var lines = [];
                logView.querySelectorAll('.at-exec-log-entry').forEach(function (row) {
                    var ts  = (row.querySelector('.at-exec-log-ts')  || {}).textContent || '';
                    var msg = (row.querySelector('.at-exec-log-msg') || {}).textContent || '';
                    lines.push(ts ? ts + '  ' + msg : msg);
                });
                var text = lines.join('\n');
                navigator.clipboard.writeText(text).then(function () {
                    execCopy.classList.add('at-log-copied');
                    execCopy.querySelector('i').className = 'fas fa-check';
                    setTimeout(function () {
                        execCopy.classList.remove('at-log-copied');
                        execCopy.querySelector('i').className = 'fas fa-copy';
                    }, 1500);
                }).catch(function () {
                    // Fallback for older browsers
                    var ta = document.createElement('textarea');
                    ta.value = text;
                    ta.style.position = 'fixed';
                    ta.style.opacity  = '0';
                    document.body.appendChild(ta);
                    ta.select();
                    document.execCommand('copy');
                    document.body.removeChild(ta);
                    execCopy.classList.add('at-log-copied');
                    execCopy.querySelector('i').className = 'fas fa-check';
                    setTimeout(function () {
                        execCopy.classList.remove('at-log-copied');
                        execCopy.querySelector('i').className = 'fas fa-copy';
                    }, 1500);
                });
            });
        }

        // Global mouse move + up
        document.addEventListener('mousemove', function (e) {
            _lastMouseX = e.clientX;
            _lastMouseY = e.clientY;

            // Mini-map viewport drag
            if (_minimapDragging && _minimapBounds) {
                const dx = e.clientX - _minimapDragging.startCX;
                const dy = e.clientY - _minimapDragging.startCY;
                _view.x = _minimapDragging.startVX - (dx / _minimapBounds.scale) * _view.scale;
                _view.y = _minimapDragging.startVY - (dy / _minimapBounds.scale) * _view.scale;
                _applyTransform();
                return;
            }

            // Plate Resizing
            if (_resizingPlate) {
                const dx = (e.clientX - _resizingPlate.startCX) / _view.scale;
                const dy = (e.clientY - _resizingPlate.startCY) / _view.scale;
                const plateNd = _active && _active.nodes.find(function (n) { return n.id === _resizingPlate.plateId; });
                if (plateNd) {
                    if (!plateNd.properties) plateNd.properties = {};
                    let newW = _resizingPlate.startPW;
                    let newH = _resizingPlate.startPH;

                    if (_resizingPlate.handle === 'e' || _resizingPlate.handle === 'se') {
                        newW = Math.max(220, Math.round((_resizingPlate.startPW + dx) / 20) * 20);
                        plateNd.properties.plate_width = newW;
                    }
                    if (_resizingPlate.handle === 's' || _resizingPlate.handle === 'se') {
                        newH = Math.max(160, Math.round((_resizingPlate.startPH + dy) / 20) * 20);
                        plateNd.properties.plate_height = newH;
                    }

                    const el = _e.canvasInner.querySelector('[data-node-id="' + plateNd.id + '"].at-node');
                    if (el) {
                        el.style.width  = newW + 'px';
                        el.style.height = newH + 'px';
                    }

                    // Live sync with inspector inputs if currently inspecting this plate
                    if (_selNodeId === plateNd.id) {
                        const inpW = _e.inspectorBody.querySelector('[data-prop-key="plate_width"]');
                        if (inpW && document.activeElement !== inpW) inpW.value = newW;
                        const inpH = _e.inspectorBody.querySelector('[data-prop-key="plate_height"]');
                        if (inpH && document.activeElement !== inpH) inpH.value = newH;
                    }

                    _renderMinimap();
                }
                return;
            }

            // Marquee selection
            if (_marquee) {
                const curX = e.clientX;
                const curY = e.clientY;
                const left = Math.min(_marquee.startCX, curX);
                const top  = Math.min(_marquee.startCY, curY);
                const width  = Math.abs(curX - _marquee.startCX);
                const height = Math.abs(curY - _marquee.startCY);

                _marquee.el.style.left   = left + 'px';
                _marquee.el.style.top    = top + 'px';
                _marquee.el.style.width  = width + 'px';
                _marquee.el.style.height = height + 'px';

                if (width > 4 || height > 4) {
                    _marquee.didDrag = true;
                    const iRect = _e.canvasInner.getBoundingClientRect();
                    const cLeft   = (left - iRect.left) / _view.scale;
                    const cTop    = (top - iRect.top) / _view.scale;
                    const cRight  = cLeft + width / _view.scale;
                    const cBottom = cTop + height / _view.scale;

                    if (!_marquee.isShift) {
                        _selNodeIds.clear();
                    } else {
                        _selNodeIds = new Set(_marquee.initialSelection);
                    }

                    if (_marquee.nodeBounds && _marquee.nodeBounds.length > 0) {
                        _marquee.nodeBounds.forEach(function (b) {
                            const overlaps = !(b.x > cRight || (b.x + b.w) < cLeft || b.y > cBottom || (b.y + b.h) < cTop);
                            if (overlaps) {
                                _selNodeIds.add(b.id);
                            }
                        });
                    } else if (_active && _active.nodes) {
                        _active.nodes.forEach(function (nd) {
                            const nw = (nd.type === 'ui.plate') ? (parseFloat((nd.properties || {}).plate_width) || 500) : NODE_WIDTH;
                            const nh = (nd.type === 'ui.plate') ? (parseFloat((nd.properties || {}).plate_height) || 380) : 100;
                            const nRight  = nd.x + nw;
                            const nBottom = nd.y + nh;
                            const overlaps = !(nd.x > cRight || nRight < cLeft || nd.y > cBottom || nBottom < cTop);
                            if (overlaps) {
                                _selNodeIds.add(nd.id);
                            }
                        });
                    }

                    _e.canvasInner.querySelectorAll('.at-node').forEach(function (nodeEl) {
                        nodeEl.classList.toggle('at-selected', _selNodeIds.has(nodeEl.dataset.nodeId));
                    });
                    _updateMultiSelectUI();
                }
                return;
            }

            // Multi-node drag
            if (_dragging) {
                const dx = (e.clientX - _dragging.startCX) / _view.scale;
                const dy = (e.clientY - _dragging.startCY) / _view.scale;
                _dragging.nodes.forEach(function (item) {
                    const nd = _active && _active.nodes.find(function (n) { return n.id === item.nodeId; });
                    if (!nd) return;
                    nd.x = Math.round(item.startNX + dx);
                    nd.y = Math.round(item.startNY + dy);
                    const el = _e.canvasInner.querySelector('[data-node-id="' + nd.id + '"].at-node');
                    if (el) { el.style.left = nd.x + 'px'; el.style.top = nd.y + 'px'; }
                });
                _renderConns();
                return;
            }

            // Pan
            if (_panning) {
                _panning.didPan = true;
                _view.x = _panning.startVX + (e.clientX - _panning.startCX);
                _view.y = _panning.startVY + (e.clientY - _panning.startCY);
                _applyTransform();
                return;
            }

            // Temp connection line
            if (_pending) {
                const src = _portPos(_pending.nodeId, _pending.portName, _pending.portType);
                if (src) {
                    const iRect = _e.canvasInner.getBoundingClientRect();
                    const tx = (e.clientX - iRect.left) / _view.scale;
                    const ty = (e.clientY - iRect.top)  / _view.scale;
                    let tmp = _e.svg.querySelector('.at-conn-temp');
                    if (!tmp) {
                        tmp = document.createElementNS('http://www.w3.org/2000/svg', 'path');
                        tmp.setAttribute('class',
                            'at-conn-temp' + (_pending.isTrigger ? ' at-conn-temp-trigger' : ''));
                        _e.svg.appendChild(tmp);
                    }
                    tmp.setAttribute('d', _bezier(src.x, src.y, tx, ty));
                }
            }
        });

        document.addEventListener('mouseup', function () {
            if (_minimapDragging) {
                _minimapDragging = null;
            }

            // Finalize Plate Resizing
            if (_resizingPlate) {
                const plateNd = _active && _active.nodes.find(function (n) { return n.id === _resizingPlate.plateId; });
                const curW = plateNd && plateNd.properties ? parseFloat(plateNd.properties.plate_width) : _resizingPlate.startPW;
                const curH = plateNd && plateNd.properties ? parseFloat(plateNd.properties.plate_height) : _resizingPlate.startPH;

                if (curW !== _resizingPlate.startPW || curH !== _resizingPlate.startPH) {
                    _undoStack.push(_resizingPlate.snapshot);
                    if (_undoStack.length > MAX_HISTORY) _undoStack.shift();
                    _redoStack = [];
                    _updateUndoRedoUI();
                    _markDirty();

                    // Check if any child nodes are now outside the resized plate
                    if (_active && _active.nodes && plateNd) {
                        const childIds = [];
                        _active.nodes.forEach(function (n) {
                            if (n.properties && n.properties.plate_id === plateNd.id) {
                                childIds.push(n.id);
                            }
                        });
                        if (childIds.length > 0) {
                            _syncNodePlateMemberships(childIds);
                        }
                    }
                }
                _suppressCanvasClick = true;
                setTimeout(function () { _suppressCanvasClick = false; }, 150);
                _resizingPlate = null;
            }

            // Finalize marquee
            if (_marquee) {
                const hadDrag = _marquee.didDrag;
                if (_marquee.el) _marquee.el.remove();
                _marquee = null;
                if (hadDrag) {
                    _suppressCanvasClick = true;
                    setTimeout(function () { _suppressCanvasClick = false; }, 150);
                }
                _selNodeId = _selNodeIds.size > 0 ? Array.from(_selNodeIds)[_selNodeIds.size - 1] : null;
                _updateMultiSelectUI();
                if (_selNodeIds.size > 1) {
                    _renderMultiSelectInspector();
                } else if (_selNodeId) {
                    _openProps(_selNodeId);
                }
            }

            // Finalize multi-node drag
            if (_dragging) {
                let anyMoved = false;
                const movedIds = [];
                _dragging.nodes.forEach(function (item) {
                    const nd = _active && _active.nodes.find(function (n) { return n.id === item.nodeId; });
                    if (!nd) return;
                    const snappedX = Math.round(nd.x / 20) * 20;
                    const snappedY = Math.round(nd.y / 20) * 20;
                    if (snappedX !== item.startNX || snappedY !== item.startNY) {
                        anyMoved = true;
                        movedIds.push(nd.id);
                    }
                    nd.x = snappedX;
                    nd.y = snappedY;
                    const el = _e.canvasInner.querySelector('[data-node-id="' + nd.id + '"].at-node');
                    if (el) {
                        el.style.left = nd.x + 'px';
                        el.style.top  = nd.y + 'px';
                    }
                });

                if (anyMoved) {
                    _syncNodePlateMemberships(movedIds);
                    _suppressCanvasClick = true;
                    setTimeout(function () { _suppressCanvasClick = false; }, 150);
                }

                if (anyMoved && _preDragSnapshot && !_isHistoryAction) {
                    _undoStack.push(_preDragSnapshot);
                    if (_undoStack.length > MAX_HISTORY) _undoStack.shift();
                    _redoStack = [];
                    _updateUndoRedoUI();
                }
                _preDragSnapshot = null;
                _markDirty();
                _dragging = null;
                _renderConns();
            }
            if (_panning)  {
                if (_panning.didPan) {
                    _suppressCanvasClick = true;
                    setTimeout(function () { _suppressCanvasClick = false; }, 150);
                }
                _panning = null;
                _e.canvas.classList.remove('at-panning');
            }
        });

        // Context menu suppression on canvas
        _e.canvas.addEventListener('contextmenu', function (e) { e.preventDefault(); });

        // Keyboard shortcuts
        document.addEventListener('keydown', function (e) {
            if (!_isAutomate()) return;
            if (e.target.tagName === 'INPUT' || e.target.tagName === 'TEXTAREA' ||
                e.target.tagName === 'SELECT') return;

            // Undo / Redo
            if ((e.ctrlKey || e.metaKey) && (e.key === 'z' || e.key === 'Z') && !e.shiftKey) {
                e.preventDefault();
                _undo();
                return;
            }
            if ((e.ctrlKey || e.metaKey) && ((e.key === 'y' || e.key === 'Y') || (e.shiftKey && (e.key === 'z' || e.key === 'Z')))) {
                e.preventDefault();
                _redo();
                return;
            }

            // Select all
            if ((e.ctrlKey || e.metaKey) && (e.key === 'a' || e.key === 'A')) {
                e.preventDefault();
                _selectAllNodes();
                return;
            }

            // Group into Plate (Ctrl+G) / Ungroup (Ctrl+Shift+G)
            if ((e.ctrlKey || e.metaKey) && (e.key === 'g' || e.key === 'G') && !e.shiftKey) {
                e.preventDefault();
                _groupSelectedNodes();
                return;
            }
            if ((e.ctrlKey || e.metaKey) && (e.key === 'g' || e.key === 'G') && e.shiftKey) {
                e.preventDefault();
                _ungroupSelected();
                return;
            }

            // Duplicate (Ctrl+D)
            if ((e.ctrlKey || e.metaKey) && (e.key === 'd' || e.key === 'D')) {
                e.preventDefault();
                _duplicateSelectedNodes();
                return;
            }

            // Mini-map toggle (M)
            if (e.key === 'm' || e.key === 'M') {
                e.preventDefault();
                _toggleMinimap();
                return;
            }

            // Spotlight quick-add (Space or Tab)
            if (e.key === ' ' || e.code === 'Space' || e.key === 'Tab') {
                if (!_e.spotlightOverlay || _e.spotlightOverlay.style.display === 'none') {
                    e.preventDefault();
                    _openSpotlight(_lastMouseX, _lastMouseY);
                    return;
                }
            }

            // Delete
            if (e.key === 'Delete' || e.key === 'Backspace') {
                if (_selNodeIds.size > 0) {
                    _deleteSelectedNodes();
                    return;
                }
                if (_selConnId) { _deleteConn(_selConnId); return; }
            }
            if (e.key === 'Escape') {
                if (_e.healthOverlay && _e.healthOverlay.style.display !== 'none') {
                    _closeHealthModal();
                    return;
                }
                if (_e.spotlightOverlay && _e.spotlightOverlay.style.display !== 'none') {
                    _closeSpotlight();
                    return;
                }
                _cancelPending();
                _deselectAll();
            }
            if (e.ctrlKey && e.key === 's') { e.preventDefault(); _apiSaveWorkflow(); }
            if (e.key === 'f' || e.key === 'F') { _fitToScreen(); }
        });
    }

    //  Panel loaded entry point

    document.addEventListener('panelLoaded', function (e) {
        if (e.detail && e.detail.tabName === 'automate') {
            _init();
        }
    });

    // Lifecycle rehydration
    document.addEventListener('tabChanged', function (e) {
        if (e.detail && e.detail.tab === 'automate') {
            if (!_nodeTypes || _nodeTypes.length === 0 || !_workflows || _workflows.length === 0) {
                _refreshData();
            }
        }
    });

    window.addEventListener('systemReady', function () {
        const onTab = typeof currentMainTab !== 'undefined' && currentMainTab === 'automate';
        if (onTab || document.getElementById('at-canvas-inner')) {
            _refreshData();
        }
    });

    if (typeof registerTabInit === 'function') {
        registerTabInit('automate', function () {
            if (!_nodeTypes || _nodeTypes.length === 0 || !_workflows || _workflows.length === 0) {
                _refreshData();
            }
        });
    }

})();
