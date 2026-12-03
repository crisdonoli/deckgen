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

function ensureDgConfig() {
  if (!workspaceState) {
    workspaceState = {
      root_dir: getActiveRootDir(),
      card_builder: {},
      deck_generator: {
        source_folder: '',
        paper: 'a4',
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
  workspaceState.deck_generator.card_scales = workspaceState.deck_generator.card_scales || {};
  workspaceState.deck_generator.back_offsets = workspaceState.deck_generator.back_offsets || {};
  return workspaceState.deck_generator;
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
  cfg.paper = document.getElementById('dg-paper').value;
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
  document.getElementById('dg-paper').value = cfg.paper || 'a4';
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

  ['dg-paper', 'dg-landscape', 'dg-spacing', 'dg-bleed', 'dg-cut', 'dg-cut-faces', 'dg-cut-color', 'dg-thickness', 'dg-mark-len', 'dg-duplex-flip', 'dg-dfc-backs'].forEach((id) => {
    document.getElementById(id).addEventListener('change', () => {
      const cfg = readControlsToConfig();
      if (id === 'dg-paper' || id === 'dg-landscape') showBackOffsetControls(cfg);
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
    const url = `/api/deck/calibration-sheet?paper=${encodeURIComponent(cfg.paper)}&landscape=${cfg.landscape ? 'true' : 'false'}&dpi=300`;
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

  // Matrix Alignment Check Modal (Front − Flip(Back) == 0)
  const alignModal = document.getElementById('dg-align-modal');
  const runAlignmentCheck = async () => {
    const cfg = readControlsToConfig();
    const off = currentBackOffset(cfg);
    const statusEl = document.getElementById('dg-align-status');
    const statsEl = document.getElementById('dg-align-stats');
    const diffImg = document.getElementById('dg-align-diff-img');
    if (statusEl) {
      statusEl.textContent = 'Calculando matriz Front − Flip(Back)...';
      statusEl.style.color = 'var(--text)';
    }
    alignModal?.classList.add('open');
    try {
      const resp = await fetch('/api/deck/verify-alignment', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          paper: cfg.paper,
          landscape: cfg.landscape,
          cut: cfg.cut,
          color: cfg.color,
          thickness: cfg.thickness,
          mark_len: cfg.mark_len,
          card_spacing: cfg.card_spacing,
          duplex_flip: cfg.duplex_flip,
          bleed_mm: cfg.bleed_mm || 0,
          back_offset_x: off.x,
          back_offset_y: off.y,
          dpi: 150,
        }),
      });
      const data = await resp.json();
      if (!resp.ok) throw new Error(data.detail || 'Error al verificar alineación');
      if (diffImg && data.diff_image_data_url) diffImg.src = data.diff_image_data_url;
      if (statusEl) {
        if (data.aligned_zero) {
          statusEl.textContent = '✓ Alineación perfecta: Front − Flip(Back) = 0 absoluto (0 píxeles de diferencia)';
          statusEl.style.color = '#22c55e';
        } else {
          statusEl.textContent = `⚠ Diferencia detectada: ${data.nonzero_pixels.toLocaleString()} píxeles ≠ 0 (max_diff = ${data.max_diff})`;
          statusEl.style.color = '#f59e0b';
        }
      }
      if (statsEl) {
        statsEl.textContent = `Grilla: ${data.grid[0]}×${data.grid[1]} · Duplex Mirror: ${data.duplex_flip ? 'ON' : 'OFF'} · Back Offset: (${data.back_offset_mm[0]} mm, ${data.back_offset_mm[1]} mm) · Media |Δ|: ${data.mean_abs_diff}`;
      }
    } catch (err) {
      if (statusEl) {
        statusEl.textContent = `Error: ${err.message || err}`;
        statusEl.style.color = 'var(--danger)';
      }
    }
  };
  document.getElementById('dg-verify-align-btn')?.addEventListener('click', runAlignmentCheck);
  document.getElementById('dg-align-close')?.addEventListener('click', () => alignModal?.classList.remove('open'));
  document.getElementById('dg-align-ok-btn')?.addEventListener('click', () => alignModal?.classList.remove('open'));
  document.getElementById('dg-align-zero-btn')?.addEventListener('click', async () => {
    const cfg = readControlsToConfig();
    cfg.duplex_flip = true;
    document.getElementById('dg-duplex-flip').checked = true;
    delete cfg.back_offsets[backOffsetKey(cfg)];
    showBackOffsetControls(cfg);
    persist();
    refreshPreviews();
    await runAlignmentCheck();
    showToast('✓ Calibrado a 0 absoluto (Duplex Mirror ON · Back Offset 0, 0)');
  });

  // Export Sheet DPI popup
  const exportModal = document.getElementById('dg-export-modal');
  document.getElementById('dg-export-sheet-btn').addEventListener('click', () => {
    if (!getActiveRootDir()) return showToast('Primero crea o carga un proyecto en Home.');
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
      paper: cfg.paper,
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
      if (!resp.ok) return showToast(data.detail || 'Error exportando hoja');
      updateProgressUi({ percent: 100, message: 'Completado', elapsed_s: (Date.now() - pollStartMs) / 1000, eta_s: 0 });
      await new Promise((r) => setTimeout(r, 250));
      exportModal.classList.remove('open');
      showToast(`PDF generado en ${data.pdf_path}`);
    } catch (err) {
      stopPolling();
      showToast(`Error exportando hoja: ${err.message || err}`);
    } finally {
      stopPolling();
      setBusy(false);
      progEl.style.display = 'none';
    }
  });
})();
