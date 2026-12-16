import {
  getActiveRootDir,
  initThemeAndNavbar,
  loadActiveWorkspaceState,
  pickFolder,
  promptCollisionResolution,
  saveActiveWorkspaceState,
  setGlobalLoading,
  showToast,
} from './modules/workspace_client.js';

initThemeAndNavbar('deck-generator');

let workspaceState = null;
let frontPage = 0;
let backPage = 0;
let selectedSlotIndex = null;
let selectedScaleKey = null; // card_scales key: the front card's file name (shared by its back)

const BUILTIN_PAPERS = {
  a4: { label: 'A4', w: 210.0, h: 297.0 },
  a3: { label: 'A3', w: 297.0, h: 420.0 },
  'a4-3': { label: 'A4-3', w: 297.0, h: 420.0 },
};
const CUSTOM_PAPERS_STORAGE_KEY = 'deckgen-custom-papers';

function loadStoredCustomPapers() {
  try {
    const raw = JSON.parse(localStorage.getItem(CUSTOM_PAPERS_STORAGE_KEY) || '{}');
    return raw && typeof raw === 'object' ? raw : {};
  } catch {
    return {};
  }
}

function saveStoredCustomPapers(map) {
  try {
    localStorage.setItem(CUSTOM_PAPERS_STORAGE_KEY, JSON.stringify(map || {}));
  } catch {}
}

function fmtMm(v) {
  const n = Math.round(Number(v || 0) * 10) / 10;
  return Number.isInteger(n) ? String(n) : n.toFixed(1);
}

function clampPaperDim(v, fallback, minVal) {
  const n = parseFloat(v);
  if (!Number.isFinite(n) || n <= 0) return fallback;
  return Math.max(minVal, Math.min(2500, Math.round(n * 100) / 100));
}

function ensureDgConfig() {
  if (!workspaceState) {
    workspaceState = {
      root_dir: getActiveRootDir(),
      card_builder: {},
      deck_generator: {
        source_folder: '',
        paper: 'a4',
        paper_w_mm: 210.0,
        paper_h_mm: 297.0,
        paper_overrides: {},
        custom_papers: {},
        landscape: false,
        cut: 'corners',
        cut_faces: 'both',
        card_spacing: 0,
        color: '#ff0000',
        thickness: 0.5,
        mark_len: 3.0,
        duplex_flip: true,
        view_mode: 'fronts',
        card_scales: {},
      },
    };
  }
  workspaceState.deck_generator = workspaceState.deck_generator || {};
  const dg = workspaceState.deck_generator;
  dg.card_scales = dg.card_scales || {};
  dg.back_offsets = dg.back_offsets || {};
  dg.custom_backs = dg.custom_backs || {};
  dg.generic_back = dg.generic_back || '';
  dg.paper_overrides = dg.paper_overrides || {};
  dg.custom_papers = { ...loadStoredCustomPapers(), ...(dg.custom_papers || {}) };
  return dg;
}

function getPaperDimensionsForKey(cfg, paperKey) {
  const key = paperKey || cfg.paper || 'a4';
  if (key.startsWith('custom:') && cfg.custom_papers?.[key]) {
    const cp = cfg.custom_papers[key];
    return { w: clampPaperDim(cp.w, 210, 63.5), h: clampPaperDim(cp.h, 297, 88.9) };
  }
  const ov = cfg.paper_overrides?.[key];
  if (ov && Number(ov.w) > 0 && Number(ov.h) > 0) {
    return { w: clampPaperDim(ov.w, 210, 63.5), h: clampPaperDim(ov.h, 297, 88.9) };
  }
  if (BUILTIN_PAPERS[key]) {
    return { w: BUILTIN_PAPERS[key].w, h: BUILTIN_PAPERS[key].h };
  }
  return {
    w: clampPaperDim(cfg.paper_w_mm, 210, 63.5),
    h: clampPaperDim(cfg.paper_h_mm, 297, 88.9),
  };
}

function getActivePaperLabel(cfg) {
  const key = cfg.paper || 'a4';
  if (key.startsWith('custom:') && cfg.custom_papers?.[key]?.name) {
    return cfg.custom_papers[key].name;
  }
  if (BUILTIN_PAPERS[key]) return BUILTIN_PAPERS[key].label;
  return 'custom';
}

function renderPaperOptions(cfg) {
  const sel = document.getElementById('dg-paper');
  if (!sel) return;
  const current = cfg.paper || 'a4';
  sel.innerHTML = '';

  Object.entries(BUILTIN_PAPERS).forEach(([key, def]) => {
    const dims = getPaperDimensionsForKey(cfg, key);
    const modified = Math.abs(dims.w - def.w) >= 0.05 || Math.abs(dims.h - def.h) >= 0.05;
    const opt = document.createElement('option');
    opt.value = key;
    opt.textContent = `${def.label} (${fmtMm(dims.w)}×${fmtMm(dims.h)}${modified ? '*' : ''})`;
    sel.appendChild(opt);
  });

  Object.entries(cfg.custom_papers || {}).forEach(([key, cp]) => {
    if (!cp || !key.startsWith('custom:')) return;
    const opt = document.createElement('option');
    opt.value = key;
    opt.textContent = `${cp.name || 'Custom'} (${fmtMm(cp.w)}×${fmtMm(cp.h)})`;
    sel.appendChild(opt);
  });

  const customDim = getPaperDimensionsForKey(cfg, 'custom');
  const freeOpt = document.createElement('option');
  freeOpt.value = 'custom';
  freeOpt.textContent = `Custom (${fmtMm(customDim.w)}×${fmtMm(customDim.h)})`;
  sel.appendChild(freeOpt);

  if ([...sel.options].some((o) => o.value === current)) {
    sel.value = current;
  } else {
    sel.value = 'a4';
    cfg.paper = 'a4';
  }
}

function syncPaperDimensionUi(cfg) {
  const key = cfg.paper || 'a4';
  const dims = getPaperDimensionsForKey(cfg, key);
  cfg.paper_w_mm = dims.w;
  cfg.paper_h_mm = dims.h;

  const wEl = document.getElementById('dg-paper-w');
  const hEl = document.getElementById('dg-paper-h');
  if (wEl) wEl.value = dims.w;
  if (hEl) hEl.value = dims.h;

  const resetBtn = document.getElementById('dg-paper-reset-btn');
  if (resetBtn) {
    const builtin = BUILTIN_PAPERS[key];
    const hasOverride = Boolean(
      builtin && (Math.abs(dims.w - builtin.w) >= 0.05 || Math.abs(dims.h - builtin.h) >= 0.05)
    );
    resetBtn.style.display = hasOverride ? 'inline-flex' : 'none';
  }

  const delBtn = document.getElementById('dg-paper-del-custom-btn');
  if (delBtn) {
    delBtn.style.display = key.startsWith('custom:') && cfg.custom_papers?.[key] ? 'inline-flex' : 'none';
  }
}

// Back offsets are saved per paper size and orientation (a duplex misalignment is not the
// same on A4 and A3, and landscape swaps the axes).
function backOffsetKey(cfg) {
  return `${cfg.paper || 'a4'}${cfg.landscape ? '-landscape' : ''}`;
}

function currentBackOffset(cfg) {
  const off = cfg.back_offsets?.[backOffsetKey(cfg)] || {};
  return { x: Number(off.x) || 0, y: Number(off.y) || 0 };
}

function clampOffset(v) {
  const n = parseFloat(v);
  return Number.isFinite(n) ? Math.max(-10, Math.min(10, n)) : 0;
}

function showBackOffsetControls(cfg) {
  const off = currentBackOffset(cfg);
  document.getElementById('dg-back-offset-x').value = off.x;
  document.getElementById('dg-back-offset-y').value = off.y;
}

function readControlsToConfig() {
  const cfg = ensureDgConfig();
  cfg.paper = document.getElementById('dg-paper').value || 'a4';
  const defDims = getPaperDimensionsForKey(cfg, cfg.paper);
  const wVal = clampPaperDim(document.getElementById('dg-paper-w')?.value, defDims.w, 63.5);
  const hVal = clampPaperDim(document.getElementById('dg-paper-h')?.value, defDims.h, 88.9);
  cfg.paper_w_mm = wVal;
  cfg.paper_h_mm = hVal;
  cfg.landscape = document.getElementById('dg-landscape').checked;
  cfg.card_spacing = parseFloat(document.getElementById('dg-spacing').value) || 0;
  cfg.bleed_mm = Math.max(0, Math.min(5, parseFloat(document.getElementById('dg-bleed').value) || 0));
  cfg.cut = document.getElementById('dg-cut').value;
  cfg.cut_faces = document.getElementById('dg-cut-faces')?.value || 'both';
  cfg.color = document.getElementById('dg-cut-color').value;
  cfg.thickness = parseFloat(document.getElementById('dg-thickness').value) || 0.5;
  cfg.mark_len = parseFloat(document.getElementById('dg-mark-len').value) || 3.0;
  cfg.view_mode = document.getElementById('dg-view-mode').value;
  cfg.duplex_flip = document.getElementById('dg-duplex-flip').checked;
  cfg.dfc_backs = document.getElementById('dg-dfc-backs').checked;
  return cfg;
}

function applyConfigToControls(cfg) {
  renderPaperOptions(cfg);
  syncPaperDimensionUi(cfg);
  document.getElementById('dg-landscape').checked = Boolean(cfg.landscape);
  document.getElementById('dg-spacing').value = cfg.card_spacing ?? 0;
  document.getElementById('dg-bleed').value = cfg.bleed_mm ?? 0;
  document.getElementById('dg-cut').value = cfg.cut || 'corners';
  const cutFacesEl = document.getElementById('dg-cut-faces');
  if (cutFacesEl) {
    cutFacesEl.value = cfg.cut_faces || 'both';
    cutFacesEl.disabled = (cfg.cut || 'corners') === 'none';
  }
  document.getElementById('dg-cut-color').value = cfg.color || '#ff0000';
  document.getElementById('dg-thickness').value = cfg.thickness ?? 0.5;
  document.getElementById('dg-mark-len').value = cfg.mark_len ?? 3.0;
  document.getElementById('dg-view-mode').value = cfg.view_mode || 'fronts';
  document.getElementById('dg-duplex-flip').checked = cfg.duplex_flip !== false;
  document.getElementById('dg-dfc-backs').checked = Boolean(cfg.dfc_backs);
  showBackOffsetControls(cfg);
  document.getElementById('dg-source-label').textContent = cfg.source_folder
    ? cfg.source_folder.split(/[\/\\]/).pop()
    : 'cards/fronts';
  applyViewMode(cfg.view_mode || 'fronts');
}

function applyViewMode(mode) {
  const grid = document.getElementById('dg-dual-preview');
  const pFront = document.getElementById('dg-pane-fronts');
  const pBack = document.getElementById('dg-pane-backs');
  pFront.style.display = mode === 'backs' ? 'none' : 'flex';
  pBack.style.display = mode === 'fronts' ? 'none' : 'flex';
  grid.classList.toggle('single-pane', mode !== 'both');
}

function renderSlotHitboxes(containerEl, slots, face = 'fronts') {
  containerEl.innerHTML = '';
  const cfg = ensureDgConfig();
  (slots || []).forEach((slot) => {
    const box = document.createElement('div');
    box.className = 'dg-slot-hitbox' + (selectedSlotIndex === slot.index ? ' selected' : '');
    box.style.left = `${slot.x_pct * 100}%`;
    box.style.top = `${slot.y_pct * 100}%`;
    box.style.width = `${slot.w_pct * 100}%`;
    box.style.height = `${slot.h_pct * 100}%`;
    box.title = `${slot.name} — Escala: ${slot.scale.toFixed(2)}×`;

    const badge = document.createElement('span');
    badge.className = 'dg-slot-badge';
    badge.textContent = `${slot.scale.toFixed(2)}×`;
    box.appendChild(badge);

    if (slot.dfc) {
      const isFront = slot.dfc.role === 'front';
      const tag = document.createElement('span');
      tag.className = 'dg-dfc-badge' + (isFront ? '' : ' is-back');
      tag.textContent = isFront ? '⇄ Front' : '⇄ Back';
      tag.title = isFront
        ? `Double-faced card, front face. Back face (${slot.dfc.other}) ${slot.dfc.back_on_reverse ? 'is printed on the reverse' : 'is printed as its own front card'}.`
        : (slot.dfc.back_on_reverse
          ? `Double-faced card, back face of ${slot.dfc.other}.`
          : `Double-faced card, back face of ${slot.dfc.other}, printed as its own front card. Enable "DFC back faces as backs" to print it on the reverse.`);
      box.appendChild(tag);
    }

    if (face === 'backs') {
      box.title = `${slot.name} — Click to change back · Scale: ${slot.scale.toFixed(2)}×`;
    }
    box.addEventListener('click', () => {
      selectedSlotIndex = slot.index;
      selectedScaleKey = slot.scale_key ?? String(slot.index);
      const curScale = cfg.card_scales[selectedScaleKey] ?? 1.0;
      document.getElementById('dg-selected-slot-label').textContent = `#${slot.index + 1} ${slot.name.slice(0, 14)}`;
      const slider = document.getElementById('dg-slot-scale');
      const resetBtn = document.getElementById('dg-slot-scale-reset');
      slider.disabled = false;
      resetBtn.disabled = false;
      slider.value = curScale;
      document.getElementById('dg-slot-scale-val').textContent = `${Number(curScale).toFixed(2)}×`;
      renderSlotHitboxes(containerEl, slots, face);
      if (face === 'backs' && typeof window.openBackPickerModal === 'function') {
        window.openBackPickerModal(slot);
      }
    });
    containerEl.appendChild(box);
  });
}

async function fetchFacePreview(face, page) {
  const cfg = readControlsToConfig();
  const resp = await fetch('/api/deck/preview', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      root_dir: getActiveRootDir(),
      source_folder: cfg.source_folder,
      face,
      paper: cfg.paper,
      paper_label: getActivePaperLabel(cfg),
      paper_w_mm: cfg.paper_w_mm,
      paper_h_mm: cfg.paper_h_mm,
      landscape: cfg.landscape,
      cut: cfg.cut,
      cut_faces: cfg.cut_faces || 'both',
      color: cfg.color,
      thickness: cfg.thickness,
      mark_len: cfg.mark_len,
      card_spacing: cfg.card_spacing,
      duplex_flip: cfg.duplex_flip,
      back_offset_x: currentBackOffset(cfg).x,
      back_offset_y: currentBackOffset(cfg).y,
      bleed_mm: cfg.bleed_mm || 0,
      page,
      card_scales: cfg.card_scales,
      custom_backs: cfg.custom_backs || {},
      generic_back: cfg.generic_back || '',
      dfc_backs: Boolean(cfg.dfc_backs),
    }),
  });
  if (!resp.ok) {
    let msg = `Error rendering ${face} preview (${resp.status})`;
    try {
      const err = await resp.json();
      if (err?.detail) msg = err.detail;
    } catch {}
    console.error('[DeckGen preview]', msg);
    showToast(msg, 5000);
    return null;
  }
  return resp.json();
}

async function refreshPreviews() {
  const cfg = readControlsToConfig();
  setGlobalLoading(true, 'Rendering sheet preview...');
  try {
  if (cfg.view_mode !== 'backs') {
    const fData = await fetchFacePreview('fronts', frontPage);
    if (fData) {
      document.getElementById('dg-front-img').src = fData.image_data_url;
      frontPage = fData.meta.page;
      const maxP = Math.max(0, fData.meta.total_pages - 1);
      const slider = document.getElementById('dg-front-slider');
      slider.max = String(maxP);
      slider.value = String(frontPage);
      document.getElementById('dg-front-page-label').textContent = `${frontPage + 1} / ${fData.meta.total_pages}`;
      renderSlotHitboxes(document.getElementById('dg-front-hitboxes'), fData.meta.slots, 'fronts');
      if (fData.meta.did_background_convert) {
        showToast('Imágenes PNG/JPG convertidas a PDF en segundo plano automáticamente.');
      }
    }
  }
  if (cfg.view_mode !== 'fronts') {
    const bData = await fetchFacePreview('backs', backPage);
    if (bData) {
      document.getElementById('dg-back-img').src = bData.image_data_url;
      backPage = bData.meta.page;
      const maxP = Math.max(0, bData.meta.total_pages - 1);
      const slider = document.getElementById('dg-back-slider');
      slider.max = String(maxP);
      slider.value = String(backPage);
      document.getElementById('dg-back-page-label').textContent = `${backPage + 1} / ${bData.meta.total_pages}`;
      renderSlotHitboxes(document.getElementById('dg-back-hitboxes'), bData.meta.slots, 'backs');
    }
  }
  } finally { setGlobalLoading(false); }
}

async function persist() {
  if (!workspaceState?.root_dir) return;
  try { workspaceState = await saveActiveWorkspaceState(workspaceState); } catch {}
}

(async function init() {
  workspaceState = await loadActiveWorkspaceState();
  applyConfigToControls(ensureDgConfig());
  await refreshPreviews();

  document.getElementById('nav-save-state-btn')?.addEventListener('click', async () => {
    readControlsToConfig();
    await persist();
    showToast('Configuración guardada en state.json');
  });

  document.getElementById('dg-paper').addEventListener('change', () => {
    const cfg = ensureDgConfig();
    cfg.paper = document.getElementById('dg-paper').value || 'a4';
    syncPaperDimensionUi(cfg);
    showBackOffsetControls(cfg);
    frontPage = 0;
    backPage = 0;
    persist();
    refreshPreviews();
  });

  const onPaperDimChange = () => {
    const cfg = ensureDgConfig();
    const key = cfg.paper || 'a4';
    const curDims = getPaperDimensionsForKey(cfg, key);
    const w = clampPaperDim(document.getElementById('dg-paper-w')?.value, curDims.w, 63.5);
    const h = clampPaperDim(document.getElementById('dg-paper-h')?.value, curDims.h, 88.9);
    if (key.startsWith('custom:') && cfg.custom_papers?.[key]) {
      cfg.custom_papers[key] = { ...cfg.custom_papers[key], w, h };
      saveStoredCustomPapers(cfg.custom_papers);
    } else if (BUILTIN_PAPERS[key]) {
      const def = BUILTIN_PAPERS[key];
      if (Math.abs(w - def.w) < 0.05 && Math.abs(h - def.h) < 0.05) {
        delete cfg.paper_overrides[key];
      } else {
        cfg.paper_overrides[key] = { w, h };
      }
    } else {
      cfg.paper_overrides[key] = { w, h };
    }
    renderPaperOptions(cfg);
    syncPaperDimensionUi(cfg);
    frontPage = 0;
    backPage = 0;
    persist();
    refreshPreviews();
  };
  document.getElementById('dg-paper-w')?.addEventListener('change', onPaperDimChange);
  document.getElementById('dg-paper-h')?.addEventListener('change', onPaperDimChange);

  document.getElementById('dg-paper-reset-btn')?.addEventListener('click', () => {
    const cfg = ensureDgConfig();
    if (BUILTIN_PAPERS[cfg.paper]) {
      delete cfg.paper_overrides[cfg.paper];
      renderPaperOptions(cfg);
      syncPaperDimensionUi(cfg);
      frontPage = 0;
      backPage = 0;
      persist();
      refreshPreviews();
      showToast(`Dimensiones de ${BUILTIN_PAPERS[cfg.paper].label} restauradas.`);
    }
  });

  // Custom Paper Size Modal
  const cpModal = document.getElementById('dg-custom-paper-modal');
  const cpNameIn = document.getElementById('dg-cp-name');
  const cpWIn = document.getElementById('dg-cp-w');
  const cpHIn = document.getElementById('dg-cp-h');

  document.getElementById('dg-paper-save-custom-btn')?.addEventListener('click', () => {
    const cfg = readControlsToConfig();
    const isExistingCustom = cfg.paper.startsWith('custom:') && cfg.custom_papers?.[cfg.paper];
    if (cpNameIn) cpNameIn.value = isExistingCustom ? (cfg.custom_papers[cfg.paper].name || '') : '';
    if (cpWIn) cpWIn.value = cfg.paper_w_mm || 215.9;
    if (cpHIn) cpHIn.value = cfg.paper_h_mm || 279.4;
    cpModal?.classList.add('open');
    cpNameIn?.focus();
  });
  document.getElementById('dg-cp-close')?.addEventListener('click', () => cpModal?.classList.remove('open'));
  document.getElementById('dg-cp-cancel')?.addEventListener('click', () => cpModal?.classList.remove('open'));
  cpModal?.addEventListener('click', (e) => { if (e.target === cpModal) cpModal.classList.remove('open'); });

  document.getElementById('dg-cp-save')?.addEventListener('click', () => {
    const cfg = ensureDgConfig();
    const rawName = (cpNameIn?.value || '').trim() || 'Custom Sheet';
    const w = clampPaperDim(cpWIn?.value, 210, 63.5);
    const h = clampPaperDim(cpHIn?.value, 297, 88.9);
    const slug = rawName.toLowerCase().replace(/[^a-z0-9_-]+/g, '_').replace(/^_+|_+$/g, '') || `size_${Date.now().toString(36)}`;
    const key = `custom:${slug}`;
    cfg.custom_papers = cfg.custom_papers || {};
    cfg.custom_papers[key] = { name: rawName, w, h };
    saveStoredCustomPapers(cfg.custom_papers);
    cfg.paper = key;
    renderPaperOptions(cfg);
    syncPaperDimensionUi(cfg);
    showBackOffsetControls(cfg);
    cpModal?.classList.remove('open');
    frontPage = 0;
    backPage = 0;
    persist();
    refreshPreviews();
    showToast(`Tamaño personalizado "${rawName}" (${fmtMm(w)}×${fmtMm(h)} mm) guardado.`);
  });

  document.getElementById('dg-paper-del-custom-btn')?.addEventListener('click', () => {
    const cfg = ensureDgConfig();
    const key = cfg.paper;
    if (!key.startsWith('custom:') || !cfg.custom_papers?.[key]) return;
    const label = cfg.custom_papers[key].name || key;
    if (!confirm(`¿Eliminar el tamaño personalizado "${label}"?`)) return;
    delete cfg.custom_papers[key];
    saveStoredCustomPapers(cfg.custom_papers);
    cfg.paper = 'a4';
    renderPaperOptions(cfg);
    syncPaperDimensionUi(cfg);
    showBackOffsetControls(cfg);
    frontPage = 0;
    backPage = 0;
    persist();
    refreshPreviews();
  });

  ['dg-landscape', 'dg-spacing', 'dg-bleed', 'dg-cut', 'dg-cut-faces', 'dg-cut-color', 'dg-thickness', 'dg-mark-len', 'dg-duplex-flip', 'dg-dfc-backs'].forEach((id) => {
    document.getElementById(id).addEventListener('change', () => {
      const cfg = readControlsToConfig();
      if (id === 'dg-landscape') showBackOffsetControls(cfg);
      if (id === 'dg-cut') {
        const cutFacesEl = document.getElementById('dg-cut-faces');
        if (cutFacesEl) cutFacesEl.disabled = cfg.cut === 'none';
      }
      persist();
      refreshPreviews();
    });
  });

  ['dg-back-offset-x', 'dg-back-offset-y'].forEach((id) => {
    document.getElementById(id).addEventListener('change', () => {
      const cfg = readControlsToConfig();
      const x = clampOffset(document.getElementById('dg-back-offset-x').value);
      const y = clampOffset(document.getElementById('dg-back-offset-y').value);
      const key = backOffsetKey(cfg);
      if (x === 0 && y === 0) delete cfg.back_offsets[key];
      else cfg.back_offsets[key] = { x, y };
      showBackOffsetControls(cfg);
      persist();
      refreshPreviews();
    });
  });

  document.getElementById('dg-view-mode').addEventListener('change', (e) => {
    applyViewMode(e.target.value);
    readControlsToConfig();
    persist();
    refreshPreviews();
  });

  document.getElementById('dg-show-backs-btn').addEventListener('click', () => {
    const sel = document.getElementById('dg-view-mode');
    sel.value = sel.value === 'both' ? 'fronts' : 'both';
    sel.dispatchEvent(new Event('change'));
  });

  document.getElementById('dg-calibrate-btn')?.addEventListener('click', () => {
    const cfg = readControlsToConfig();
    const url = `/api/deck/calibration-sheet?paper=${encodeURIComponent(cfg.paper)}&paper_w_mm=${encodeURIComponent(cfg.paper_w_mm)}&paper_h_mm=${encodeURIComponent(cfg.paper_h_mm)}&landscape=${cfg.landscape ? 'true' : 'false'}&card_spacing=${encodeURIComponent(cfg.card_spacing || 0)}&dpi=300`;
    window.open(url, '_blank');
  });

  document.getElementById('dg-pick-source-btn').addEventListener('click', async () => {
    const dir = await pickFolder(getActiveRootDir());
    if (!dir) return;
    ensureDgConfig().source_folder = dir;
    document.getElementById('dg-source-label').textContent = dir.split(/[\/\\]/).pop();
    frontPage = 0;
    backPage = 0;
    persist();
    refreshPreviews();
  });

  // Independent pagers
  document.getElementById('dg-front-prev').addEventListener('click', () => { if (frontPage > 0) { frontPage--; refreshPreviews(); } });
  document.getElementById('dg-front-next').addEventListener('click', () => { frontPage++; refreshPreviews(); });
  document.getElementById('dg-front-slider').addEventListener('input', (e) => { frontPage = parseInt(e.target.value, 10); refreshPreviews(); });

  document.getElementById('dg-back-prev').addEventListener('click', () => { if (backPage > 0) { backPage--; refreshPreviews(); } });
  document.getElementById('dg-back-next').addEventListener('click', () => { backPage++; refreshPreviews(); });
  document.getElementById('dg-back-slider').addEventListener('input', (e) => { backPage = parseInt(e.target.value, 10); refreshPreviews(); });

  // Individual card scale
  const scaleSlider = document.getElementById('dg-slot-scale');
  scaleSlider.addEventListener('input', (e) => {
    if (selectedSlotIndex === null) return;
    const val = parseFloat(e.target.value);
    document.getElementById('dg-slot-scale-val').textContent = `${val.toFixed(2)}×`;
    ensureDgConfig().card_scales[selectedScaleKey] = val;
  });
  scaleSlider.addEventListener('change', () => { persist(); refreshPreviews(); });

  document.getElementById('dg-slot-scale-reset').addEventListener('click', () => {
    if (selectedSlotIndex === null) return;
    delete ensureDgConfig().card_scales[selectedScaleKey];
    scaleSlider.value = '1.0';
    document.getElementById('dg-slot-scale-val').textContent = '1.00×';
    persist();
    refreshPreviews();
  });

  // Interactive Back Picker Modal (click on any back card)
  let activeBackSlot = null;
  const backModal = document.getElementById('dg-back-modal');
  const backModalName = document.getElementById('dg-back-modal-card-name');
  const backModalInfo = document.getElementById('dg-back-modal-info');
  const backUseDefaultBtn = document.getElementById('dg-back-use-default-btn');
  const backRestoreDfcBtn = document.getElementById('dg-back-restore-dfc-btn');
  const backUploadBtn = document.getElementById('dg-back-upload-btn');
  const backUploadInput = document.getElementById('dg-back-upload-input');
  const backApplyAllChk = document.getElementById('dg-back-apply-all');
  const backProjectGrid = document.getElementById('dg-back-project-grid');

  async function applySelectedBack(backRef) {
    const cfg = ensureDgConfig();
    const applyAll = Boolean(backApplyAllChk?.checked);
    if (applyAll) {
      cfg.generic_back = backRef === '__default__' ? '' : backRef;
      if (activeBackSlot?.back_key) {
        if (backRef === '__default__') cfg.custom_backs[activeBackSlot.back_key] = '__default__';
        else delete cfg.custom_backs[activeBackSlot.back_key];
      }
    } else if (activeBackSlot?.back_key) {
      if (backRef === null) delete cfg.custom_backs[activeBackSlot.back_key];
      else cfg.custom_backs[activeBackSlot.back_key] = backRef;
    }
    backModal?.classList.remove('open');
    await persist();
    await refreshPreviews();
  }

  window.openBackPickerModal = async function openBackPickerModal(slot) {
    activeBackSlot = slot;
    const cfg = ensureDgConfig();
    const backKey = slot?.back_key || slot?.scale_key || slot?.name || '';
    if (backModalName) backModalName.textContent = backKey || `Slot #${(slot?.index ?? 0) + 1}`;
    const kindLabel = slot?.back_kind === 'transform'
      ? 'Transform / DFC Back'
      : (slot?.back_kind === 'paired'
        ? 'Paired Back (cards/backs)'
        : (slot?.back_kind === 'custom' ? 'Custom Back' : 'Default Back'));
    if (backModalInfo) backModalInfo.textContent = `Current back: ${slot?.name || 'default_back.png'} (${kindLabel})`;
    if (backRestoreDfcBtn) {
      backRestoreDfcBtn.style.display = slot?.has_dfc_back && cfg.custom_backs?.[backKey] ? 'inline-flex' : 'none';
    }
    if (backApplyAllChk) backApplyAllChk.checked = false;
    if (backProjectGrid) {
      backProjectGrid.innerHTML = '<div style="font-size:12px; color:var(--text-muted); grid-column:1/-1;">Loading project cards...</div>';
    }
    backModal?.classList.add('open');

    try {
      const rootDir = getActiveRootDir();
      const resp = await fetch(`/api/deck/project-cards?root_dir=${encodeURIComponent(rootDir)}&source_folder=${encodeURIComponent(cfg.source_folder || '')}`);
      const data = await resp.json();
      const cards = Array.isArray(data.cards) ? data.cards : [];
      if (!backProjectGrid) return;
      backProjectGrid.innerHTML = '';
      if (!cards.length) {
        backProjectGrid.innerHTML = '<div style="font-size:12px; color:var(--text-muted); grid-column:1/-1;">No cards/backs found in project yet.</div>';
        return;
      }
      cards.forEach((item) => {
        const tile = document.createElement('div');
        tile.className = 'art-result-card';
        tile.style.cursor = 'pointer';
        tile.innerHTML = `
          <img src="${item.thumb_url}" loading="lazy" alt="${item.name}" style="width:100%; aspect-ratio:5/7; object-fit:cover; border-radius:4px; background:#111;">
          <div style="font-size:11px; font-weight:600; overflow:hidden; text-overflow:ellipsis; white-space:nowrap;" title="${item.name}">${item.name}</div>
          <div style="font-size:10px; color:var(--text-muted);">${item.folder}</div>
        `;
        tile.addEventListener('click', () => applySelectedBack(item.rel_path || item.path));
        backProjectGrid.appendChild(tile);
      });
    } catch {
      if (backProjectGrid) {
        backProjectGrid.innerHTML = '<div style="font-size:12px; color:var(--danger); grid-column:1/-1;">Error loading project cards.</div>';
      }
    }
  };

  document.getElementById('dg-back-modal-close')?.addEventListener('click', () => backModal?.classList.remove('open'));
  backModal?.addEventListener('click', (e) => { if (e.target === backModal) backModal.classList.remove('open'); });
  backUseDefaultBtn?.addEventListener('click', () => applySelectedBack('__default__'));
  backRestoreDfcBtn?.addEventListener('click', () => applySelectedBack(null));
  backUploadBtn?.addEventListener('click', () => backUploadInput?.click());
  backUploadInput?.addEventListener('change', async () => {
    const file = backUploadInput.files?.[0];
    backUploadInput.value = '';
    if (!file) return;
    const rootDir = getActiveRootDir();
    if (!rootDir) return showToast('Primero crea o carga un proyecto en Home.');
    const form = new FormData();
    form.append('file', file);
    form.append('root_dir', rootDir);
    form.append('card_name', activeBackSlot?.back_key || file.name);
    setGlobalLoading(true, 'Uploading custom back...');
    try {
      const resp = await fetch('/api/deck/upload-back', { method: 'POST', body: form });
      const data = await resp.json();
      if (!resp.ok) throw new Error(data.detail || 'Error uploading back');
      await applySelectedBack(data.rel_path || data.path);
      showToast('Back updated');
    } catch (err) {
      showToast(err.message || 'Error uploading back');
    } finally {
      setGlobalLoading(false);
    }
  });

  // Export Sheet DPI popup
  const exportModal = document.getElementById('dg-export-modal');
  const exportFaceSel = document.getElementById('dg-export-face');
  const exportInterleavedRow = document.getElementById('dg-export-interleaved-row');
  const exportInterleavedCb = document.getElementById('dg-export-interleaved');

  const syncExportFaceUi = () => {
    if (exportInterleavedRow && exportFaceSel) {
      exportInterleavedRow.style.display = exportFaceSel.value === 'both' ? 'flex' : 'none';
    }
  };
  exportFaceSel?.addEventListener('change', syncExportFaceUi);
  syncExportFaceUi();

  document.getElementById('dg-export-sheet-btn').addEventListener('click', () => {
    if (!getActiveRootDir()) return showToast('Primero crea o carga un proyecto en Home.');
    syncExportFaceUi();
    exportModal.classList.add('open');
  });
  document.getElementById('dg-export-close').addEventListener('click', () => exportModal.classList.remove('open'));
  document.getElementById('dg-export-cancel').addEventListener('click', () => exportModal.classList.remove('open'));

  const formatEtaSec = (sec) => {
    if (sec == null || !Number.isFinite(sec)) return 'calculando...';
    const s = Math.max(0, Math.round(sec));
    if (s < 1) return '< 1s';
    if (s < 60) return `${s}s`;
    const m = Math.floor(s / 60);
    const rem = s % 60;
    return `${m}m ${String(rem).padStart(2, '0')}s`;
  };

  document.getElementById('dg-export-confirm').addEventListener('click', async () => {
    const cfg = readControlsToConfig();
    const face = document.getElementById('dg-export-face').value;
    const exportDpi = parseInt(document.getElementById('dg-export-dpi').value, 10);
    const progEl = document.getElementById('dg-export-progress');
    const progMsg = document.getElementById('dg-export-progress-msg');
    const progPct = document.getElementById('dg-export-progress-pct');
    const progBar = document.getElementById('dg-export-progress-bar');
    const progElapsed = document.getElementById('dg-export-progress-elapsed');
    const progEta = document.getElementById('dg-export-progress-eta');
    const confirmBtn = document.getElementById('dg-export-confirm');
    const cancelBtn = document.getElementById('dg-export-cancel');

    const setBusy = (busy) => {
      if (confirmBtn) confirmBtn.disabled = busy;
      if (cancelBtn) cancelBtn.disabled = busy;
    };

    const updateProgressUi = ({ percent = 0, message = '', elapsed_s = 0, eta_s = null }) => {
      const clamped = Math.max(0, Math.min(100, Math.round(percent)));
      if (progMsg) progMsg.textContent = message || 'Procesando...';
      if (progPct) progPct.textContent = `${clamped}%`;
      if (progBar) progBar.style.width = `${clamped}%`;
      if (progElapsed) progElapsed.textContent = `Transcurrido: ${formatEtaSec(elapsed_s)}`;
      if (progEta) progEta.textContent = eta_s == null ? 'ETA: calculando...' : `ETA: ~${formatEtaSec(eta_s)}`;
    };

    let pollTimer = null;
    let pollStartMs = Date.now();
    const startPolling = () => {
      stopPolling();
      pollStartMs = Date.now();
      pollTimer = setInterval(async () => {
        try {
          const r = await fetch('/api/deck/progress', { cache: 'no-store' });
          if (!r.ok) return;
          const p = await r.json();
          const localElapsed = (Date.now() - pollStartMs) / 1000;
          updateProgressUi({
            percent: p.percent ?? 0,
            message: p.message || 'Generando hojas...',
            elapsed_s: p.elapsed_s || localElapsed,
            eta_s: p.eta_s,
          });
        } catch {}
      }, 300);
    };
    const stopPolling = () => {
      if (pollTimer) {
        clearInterval(pollTimer);
        pollTimer = null;
      }
    };

    progEl.style.display = 'flex';
    setBusy(true);
    updateProgressUi({ percent: 2, message: 'Preparando exportación...', elapsed_s: 0, eta_s: null });

    const payload = {
      root_dir: getActiveRootDir(),
      source_folder: cfg.source_folder,
      face,
      combined_duplex: face === 'both' && Boolean(exportInterleavedCb?.checked),
      paper: cfg.paper,
      paper_label: getActivePaperLabel(cfg),
      paper_w_mm: cfg.paper_w_mm,
      paper_h_mm: cfg.paper_h_mm,
      landscape: cfg.landscape,
      cut: cfg.cut,
      cut_faces: cfg.cut_faces || 'both',
      color: cfg.color,
      thickness: cfg.thickness,
      mark_len: cfg.mark_len,
      card_spacing: cfg.card_spacing,
      duplex_flip: cfg.duplex_flip,
      back_offset_x: currentBackOffset(cfg).x,
      back_offset_y: currentBackOffset(cfg).y,
      bleed_mm: cfg.bleed_mm || 0,
      export_dpi: exportDpi,
      card_scales: cfg.card_scales,
      custom_backs: cfg.custom_backs || {},
      generic_back: cfg.generic_back || '',
      dfc_backs: Boolean(cfg.dfc_backs),
      collision_mode: 'check',
    };

    try {
      startPolling();
      let resp = await fetch('/api/deck/generate', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
      });
      let data = await resp.json();
      if (data.status === 'collision') {
        stopPolling();
        const choice = await promptCollisionResolution(data.collision);
        if (!choice) return;
        payload.collision_mode = choice;
        updateProgressUi({ percent: 3, message: 'Iniciando generación de hojas...', elapsed_s: 0, eta_s: null });
        startPolling();
        resp = await fetch('/api/deck/generate', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(payload),
        });
        data = await resp.json();
      }
      stopPolling();
      if (!resp.ok) {
        const msg = data.detail || `Error exportando hoja (HTTP ${resp.status})`;
        updateProgressUi({ percent: 0, message: `Error: ${msg}`, elapsed_s: (Date.now() - pollStartMs) / 1000, eta_s: 0 });
        progEl.dataset.keepError = '1';
        return showToast(msg);
      }
      delete progEl.dataset.keepError;
      updateProgressUi({ percent: 100, message: 'Completado', elapsed_s: (Date.now() - pollStartMs) / 1000, eta_s: 0 });
      await new Promise((r) => setTimeout(r, 250));
      exportModal.classList.remove('open');
      if (Array.isArray(data.pdf_paths) && data.pdf_paths.length > 1) {
        showToast(`${data.pdf_paths.length} PDFs generados (Fronts + Backs) en ${data.dest_dir}`);
      } else {
        showToast(`PDF generado en ${data.pdf_path}`);
      }
    } catch (err) {
      stopPolling();
      const msg = err.message || String(err);
      updateProgressUi({ percent: 0, message: `Error: ${msg}`, elapsed_s: (Date.now() - pollStartMs) / 1000, eta_s: 0 });
      progEl.dataset.keepError = '1';
      showToast(`Error exportando hoja: ${msg}`);
    } finally {
      stopPolling();
      setBusy(false);
      if (!progEl.dataset.keepError) progEl.style.display = 'none';
    }
  });
})();
