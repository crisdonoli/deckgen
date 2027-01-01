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
let lastFrontMeta = null;
let lastBackMeta = null;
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
  dg.force_generic_back = Boolean(dg.force_generic_back);
  dg.paper_overrides = dg.paper_overrides || {};
  dg.custom_papers = { ...loadStoredCustomPapers(), ...(dg.custom_papers || {}) };
  dg.excluded_cards = Array.isArray(dg.excluded_cards) ? dg.excluded_cards : [];
  dg.extra_cards = Array.isArray(dg.extra_cards) ? dg.extra_cards : [];
  if (dg.gap_visible === undefined) dg.gap_visible = true;
  dg.gap_color = dg.gap_color || '#000000';
  if (dg.bleed_visible === undefined) dg.bleed_visible = true;
  dg.bleed_color = dg.bleed_color || '#000000';
  return dg;
}

function updateSheetCardsBadge(meta = null) {
  const badge = document.getElementById('dg-sheet-cards-badge');
  if (!badge) return;
  const cfg = ensureDgConfig();
  const exCount = meta?.excluded_count ?? (cfg.excluded_cards?.length || 0);
  const addCount = meta?.extra_count ?? (cfg.extra_cards?.length || 0);
  const parts = [];
  if (meta?.total_cards != null) parts.push(`${meta.total_cards}`);
  if (exCount > 0) parts.push(`-${exCount}`);
  if (addCount > 0) parts.push(`+${addCount}`);
  badge.textContent = parts.length ? `(${parts.join(' ')})` : '';
}

async function removeCardFromSheet(slot) {
  const cfg = ensureDgConfig();
  if (!slot || slot.source_kind === 'blank') return;
  if (slot.source_kind === 'extra' && Number.isInteger(slot.extra_index)) {
    if (slot.extra_index >= 0 && slot.extra_index < cfg.extra_cards.length) {
      cfg.extra_cards.splice(slot.extra_index, 1);
    }
  } else if (slot.card_key) {
    const low = String(slot.card_key).toLowerCase();
    if (!cfg.excluded_cards.some((x) => String(x).toLowerCase() === low)) {
      cfg.excluded_cards.push(slot.card_key);
    }
  } else {
    return;
  }
  if (selectedSlotIndex === slot.index) {
    selectedSlotIndex = null;
    selectedScaleKey = null;
    const lbl = document.getElementById('dg-selected-slot-label');
    if (lbl) lbl.textContent = 'Click a card';
    const slider = document.getElementById('dg-slot-scale');
    const resetBtn = document.getElementById('dg-slot-scale-reset');
    if (slider) slider.disabled = true;
    if (resetBtn) resetBtn.disabled = true;
  }
  updateSheetCardsBadge();
  await persist();
  await refreshPreviews();
  showToast(`Carta "${slot.name}" removida del sheet (grid reordenado).`);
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
  cfg.gap_visible = document.getElementById('dg-gap-visible')?.checked !== false;
  cfg.gap_color = document.getElementById('dg-gap-color')?.value || '#000000';
  cfg.bleed_mm = Math.max(0, Math.min(5, parseFloat(document.getElementById('dg-bleed').value) || 0));
  cfg.bleed_visible = document.getElementById('dg-bleed-visible')?.checked !== false;
  cfg.bleed_color = document.getElementById('dg-bleed-color')?.value || '#000000';
  cfg.cut = document.getElementById('dg-cut').value;
  cfg.cut_faces = document.getElementById('dg-cut-faces')?.value || 'both';
  cfg.color = document.getElementById('dg-cut-color').value;
  cfg.thickness = parseFloat(document.getElementById('dg-thickness').value) || 0.5;
  cfg.mark_len = parseFloat(document.getElementById('dg-mark-len').value) || 3.0;
  cfg.view_mode = document.getElementById('dg-view-mode').value;
  cfg.duplex_flip = document.getElementById('dg-duplex-flip').checked;
  cfg.dfc_backs = document.getElementById('dg-dfc-backs').checked;
  const offXEl = document.getElementById('dg-back-offset-x');
  const offYEl = document.getElementById('dg-back-offset-y');
  if (offXEl && offYEl) {
    const ox = clampOffset(offXEl.value);
    const oy = clampOffset(offYEl.value);
    const key = backOffsetKey(cfg);
    if (ox === 0 && oy === 0) delete cfg.back_offsets[key];
    else cfg.back_offsets[key] = { x: ox, y: oy };
  }
  return cfg;
}

function applyConfigToControls(cfg) {
  renderPaperOptions(cfg);
  syncPaperDimensionUi(cfg);
  document.getElementById('dg-landscape').checked = Boolean(cfg.landscape);
  document.getElementById('dg-spacing').value = cfg.card_spacing ?? 0;
  const gapVisEl = document.getElementById('dg-gap-visible');
  if (gapVisEl) gapVisEl.checked = cfg.gap_visible !== false;
  const gapColEl = document.getElementById('dg-gap-color');
  if (gapColEl) gapColEl.value = cfg.gap_color || '#000000';
  document.getElementById('dg-bleed').value = cfg.bleed_mm ?? 0;
  const bleedVisEl = document.getElementById('dg-bleed-visible');
  if (bleedVisEl) bleedVisEl.checked = cfg.bleed_visible !== false;
  const bleedColEl = document.getElementById('dg-bleed-color');
  if (bleedColEl) bleedColEl.value = cfg.bleed_color || '#000000';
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
  updateDefaultBackLabel(cfg);
  applyViewMode(cfg.view_mode || 'fronts');
}

function updateDefaultBackLabel(cfg) {
  const lbl = document.getElementById('dg-default-back-label');
  if (!lbl) return;
  const gb = String(cfg?.generic_back || '').trim();
  const name = gb ? gb.split(/[\/\\]/).pop() : '1.pdf';
  lbl.textContent = name;
  lbl.title = gb || '/assets/backs/cards/fronts/1.pdf (built-in default #1)';
}

function drawRulerAxis(canvas, lengthPx, lengthMm, orientation, offsetMm = 0) {
  if (!canvas || lengthPx < 20 || lengthMm <= 0) return;
  const dpr = Math.min(window.devicePixelRatio || 1, 2);
  const thickness = orientation === 'x' ? 22 : 24;
  const cssW = orientation === 'x' ? Math.round(lengthPx) : thickness;
  const cssH = orientation === 'x' ? thickness : Math.round(lengthPx);
  canvas.style.width = `${cssW}px`;
  canvas.style.height = `${cssH}px`;
  canvas.width = Math.round(cssW * dpr);
  canvas.height = Math.round(cssH * dpr);

  const ctx = canvas.getContext('2d');
  if (!ctx) return;
  ctx.save();
  ctx.scale(dpr, dpr);
  ctx.clearRect(0, 0, cssW, cssH);

  const pxPerMm = lengthPx / lengthMm;
  const textColor = getComputedStyle(document.documentElement).getPropertyValue('--text-muted').trim() || '#64748b';
  const tickColor = 'rgba(100, 116, 139, 0.55)';
  const majorColor = 'rgba(100, 116, 139, 0.9)';

  const labelStep = pxPerMm < 1.2 ? 50 : (pxPerMm < 2.2 ? 20 : 10);
  const drawMinor1mm = pxPerMm >= 3.2;

  ctx.font = '600 9px system-ui, -apple-system, sans-serif';
  ctx.fillStyle = textColor;

  for (let mm = 0; mm <= Math.ceil(lengthMm); mm += (drawMinor1mm ? 1 : 5)) {
    const pos = mm * pxPerMm;
    if (pos > lengthPx + 0.5) break;
    const isMajor = mm % 10 === 0;
    const isMid = mm % 5 === 0;
    const tickLen = isMajor ? 9 : (isMid ? 6 : 3);
    ctx.strokeStyle = isMajor ? majorColor : tickColor;
    ctx.lineWidth = isMajor ? 1 : 0.75;
    ctx.beginPath();
    if (orientation === 'x') {
      ctx.moveTo(pos + 0.5, cssH);
      ctx.lineTo(pos + 0.5, cssH - tickLen);
    } else {
      ctx.moveTo(cssW, pos + 0.5);
      ctx.lineTo(cssW - tickLen, pos + 0.5);
    }
    ctx.stroke();

    if (mm % labelStep === 0 && mm < lengthMm - 4) {
      if (orientation === 'x') {
        ctx.textAlign = mm === 0 ? 'left' : 'center';
        ctx.textBaseline = 'top';
        ctx.fillText(String(mm), mm === 0 ? 2 : pos, 2);
      } else {
        ctx.save();
        ctx.translate(2, mm === 0 ? 4 : pos);
        ctx.rotate(-Math.PI / 2);
        ctx.textAlign = mm === 0 ? 'right' : 'center';
        ctx.textBaseline = 'top';
        ctx.fillText(String(mm), 0, 0);
        ctx.restore();
      }
    }
  }

  // Highlight explicit back offset shift directly on the ruler
  if (Math.abs(offsetMm) >= 0.05) {
    const shiftPx = Math.abs(offsetMm) * pxPerMm;
    const mid = lengthPx * 0.5;
    const x0 = offsetMm > 0 ? mid : mid - shiftPx;
    ctx.fillStyle = 'rgba(249, 115, 22, 0.35)';
    ctx.strokeStyle = '#ea580c';
    ctx.lineWidth = 1.5;
    if (orientation === 'x') {
      ctx.fillRect(x0, 0, Math.max(2, shiftPx), cssH);
      ctx.beginPath();
      ctx.moveTo(mid, 0); ctx.lineTo(mid, cssH);
      ctx.moveTo(mid + offsetMm * pxPerMm, 0); ctx.lineTo(mid + offsetMm * pxPerMm, cssH);
      ctx.stroke();
    } else {
      ctx.fillRect(0, x0, cssW, Math.max(2, shiftPx));
      ctx.beginPath();
      ctx.moveTo(0, mid); ctx.lineTo(cssW, mid);
      ctx.moveTo(0, mid + offsetMm * pxPerMm); ctx.lineTo(cssW, mid + offsetMm * pxPerMm);
      ctx.stroke();
    }
  }
  ctx.restore();
}

function drawSheetBoundaryGuides(canvas, cssW, cssH, wMm, hMm, meta, off, face = 'fronts') {
  if (!canvas || cssW < 20 || cssH < 20 || wMm <= 0 || hMm <= 0) return;
  const dpr = Math.min(window.devicePixelRatio || 1, 2);
  canvas.width = Math.round(cssW * dpr);
  canvas.height = Math.round(cssH * dpr);
  const ctx = canvas.getContext('2d');
  if (!ctx) return;
  ctx.save();
  ctx.scale(dpr, dpr);
  ctx.clearRect(0, 0, cssW, cssH);

  // 1. Crisp sheet outer boundary
  ctx.strokeStyle = 'rgba(30, 41, 59, 0.85)';
  ctx.lineWidth = 1.5;
  ctx.strokeRect(0.75, 0.75, cssW - 1.5, cssH - 1.5);

  // 2. Sheet center crosshairs (50% X & 50% Y) to verify centering at a glance
  ctx.save();
  ctx.setLineDash([4, 4]);
  ctx.strokeStyle = 'rgba(37, 99, 235, 0.42)';
  ctx.lineWidth = 1;
  ctx.beginPath();
  ctx.moveTo(cssW * 0.5, 0);
  ctx.lineTo(cssW * 0.5, cssH);
  ctx.moveTo(0, cssH * 0.5);
  ctx.lineTo(cssW, cssH * 0.5);
  ctx.stroke();
  ctx.restore();

  // 3. Margin measurement ticks & mm labels (left, right, top, bottom)
  if (meta?.grid_w_pct > 0 && meta?.grid_h_pct > 0) {
    const pxPerMmX = cssW / wMm;
    const pxPerMmY = cssH / hMm;
    const gx0 = (meta.margin_x_pct || 0) * cssW + (off.x || 0) * pxPerMmX;
    const gy0 = (meta.margin_y_pct || 0) * cssH + (off.y || 0) * pxPerMmY;
    const gw = meta.grid_w_pct * cssW;
    const gh = meta.grid_h_pct * cssH;
    const gx1 = gx0 + gw;
    const gy1 = gy0 + gh;

    const mLeftMm = gx0 / pxPerMmX;
    const mRightMm = (cssW - gx1) / pxPerMmX;
    const mTopMm = gy0 / pxPerMmY;
    const mBotMm = (cssH - gy1) / pxPerMmY;

    // Subtle grid bounding outline
    ctx.strokeStyle = 'rgba(37, 99, 235, 0.55)';
    ctx.lineWidth = 1;
    ctx.strokeRect(gx0, gy0, gw, gh);

    const drawPill = (text, cx, cy, highlight = false) => {
      ctx.font = '700 9.5px system-ui, -apple-system, sans-serif';
      const tw = ctx.measureText(text).width;
      const pw = tw + 6;
      const ph = 13;
      const rx = Math.max(2, Math.min(cssW - pw - 2, cx - pw / 2));
      const ry = Math.max(2, Math.min(cssH - ph - 2, cy - ph / 2));
      ctx.fillStyle = highlight ? 'rgba(234, 88, 12, 0.9)' : 'rgba(15, 23, 42, 0.82)';
      ctx.fillRect(rx, ry, pw, ph);
      ctx.fillStyle = '#ffffff';
      ctx.textAlign = 'center';
      ctx.textBaseline = 'middle';
      ctx.fillText(text, rx + pw / 2, ry + ph / 2 + 0.5);
    };

    const hasOffX = Math.abs(off.x || 0) >= 0.05;
    const hasOffY = Math.abs(off.y || 0) >= 0.05;

    // On Backs, draw a vertical reference line at the Front sheet's mirrored right margin
    // (front right margin lands on the left edge of Back when flipped for duplex printing).
    if (face === 'backs') {
      const fMeta = lastFrontMeta || meta;
      const frontRightMarginPx = cssW * (1 - ((fMeta.margin_x_pct || 0) + (fMeta.grid_w_pct || 0)));
      ctx.save();
      ctx.setLineDash([5, 3]);
      ctx.strokeStyle = 'rgba(217, 70, 239, 0.92)';
      ctx.lineWidth = 1.5;
      ctx.beginPath();
      ctx.moveTo(frontRightMarginPx + 0.5, 0);
      ctx.lineTo(frontRightMarginPx + 0.5, cssH);
      ctx.stroke();
      ctx.setLineDash([]);
      // Highlight horizontal shift span between Front mirrored right margin and actual Back left edge
      if (Math.abs(gx0 - frontRightMarginPx) >= 0.5) {
        const xMin = Math.min(frontRightMarginPx, gx0);
        const xMax = Math.max(frontRightMarginPx, gx0);
        ctx.fillStyle = 'rgba(217, 70, 239, 0.16)';
        ctx.fillRect(xMin, 0, xMax - xMin, cssH);
      }
      // Small label at top of the reference line
      const tag = `Front R (${(frontRightMarginPx / pxPerMmX).toFixed(1)}mm)`;
      ctx.font = '700 9px system-ui, -apple-system, sans-serif';
      const tw = ctx.measureText(tag).width + 6;
      const tx = Math.max(2, Math.min(cssW - tw - 2, frontRightMarginPx + 3));
      ctx.fillStyle = 'rgba(192, 38, 211, 0.9)';
      ctx.fillRect(tx, 3, tw, 13);
      ctx.fillStyle = '#ffffff';
      ctx.textAlign = 'left';
      ctx.textBaseline = 'middle';
      ctx.fillText(tag, tx + 3, 10);
      ctx.restore();
    }

    // Top & Bottom margins
    drawPill(`${mTopMm.toFixed(1)}mm`, cssW * 0.5, Math.max(8, gy0 * 0.5), hasOffY);
    drawPill(`${mBotMm.toFixed(1)}mm`, cssW * 0.5, Math.min(cssH - 8, gy1 + (cssH - gy1) * 0.5), hasOffY);
    // Left & Right margins
    drawPill(`${mLeftMm.toFixed(1)}mm`, Math.max(20, gx0 * 0.5), cssH * 0.5, hasOffX);
    drawPill(`${mRightMm.toFixed(1)}mm`, Math.min(cssW - 20, gx1 + (cssW - gx1) * 0.5), cssH * 0.5, hasOffX);
  }
  ctx.restore();
}

function updateSheetRulersAndOffset(face, meta, cfg) {
  if (!meta) return;
  const img = document.getElementById(face === 'fronts' ? 'dg-front-img' : 'dg-back-img');
  const rx = document.getElementById(face === 'fronts' ? 'dg-front-ruler-x' : 'dg-back-ruler-x');
  const ry = document.getElementById(face === 'fronts' ? 'dg-front-ruler-y' : 'dg-back-ruler-y');
  const guides = document.getElementById(face === 'fronts' ? 'dg-front-guides' : 'dg-back-guides');
  if (!img) return;

  const baseW = Number(meta.paper_w_mm || cfg.paper_w_mm || 210);
  const baseH = Number(meta.paper_h_mm || cfg.paper_h_mm || 297);
  const wMm = cfg.landscape ? baseH : baseW;
  const hMm = cfg.landscape ? baseW : baseH;
  const off = face === 'backs' ? currentBackOffset(cfg) : { x: 0, y: 0 };

  if (face === 'fronts') {
    const pill = document.getElementById('dg-front-dims-pill');
    if (pill) pill.textContent = `${fmtMm(wMm)} × ${fmtMm(hMm)} mm`;
  } else {
    const pill = document.getElementById('dg-back-offset-pill');
    const hasOff = Math.abs(off.x) >= 0.05 || Math.abs(off.y) >= 0.05;
    if (pill) {
      const sx = `${off.x >= 0 ? '+' : ''}${off.x.toFixed(1)}`;
      const sy = `${off.y >= 0 ? '+' : ''}${off.y.toFixed(1)}`;
      pill.textContent = `Offset: X ${sx} · Y ${sy} mm`;
      pill.classList.toggle('has-offset', hasOff);
    }
    const ghost = document.getElementById('dg-back-offset-ghost');
    if (ghost) {
      if (hasOff && meta.grid_w_pct > 0 && meta.grid_h_pct > 0) {
        ghost.style.left = `${(meta.margin_x_pct || 0) * 100}%`;
        ghost.style.top = `${(meta.margin_y_pct || 0) * 100}%`;
        ghost.style.width = `${meta.grid_w_pct * 100}%`;
        ghost.style.height = `${meta.grid_h_pct * 100}%`;
        ghost.style.display = 'block';
        ghost.title = `Unshifted (0, 0 mm) card grid reference — current shift: X ${off.x.toFixed(1)} mm, Y ${off.y.toFixed(1)} mm`;
      } else {
        ghost.style.display = 'none';
      }
    }
  }

  const paint = () => {
    const rect = img.getBoundingClientRect();
    if (rect.width < 20 || rect.height < 20) return;
    drawRulerAxis(rx, rect.width, wMm, 'x', off.x);
    drawRulerAxis(ry, rect.height, hMm, 'y', off.y);
    drawSheetBoundaryGuides(guides, rect.width, rect.height, wMm, hMm, meta, off, face);
  };
  if (img.complete && img.naturalWidth > 0) requestAnimationFrame(paint);
  img.onload = () => requestAnimationFrame(paint);
}

function syncSharedPagerUi(page, totalPages) {
  const safeTotal = Math.max(1, Number(totalPages) || 1);
  const safePage = Math.max(0, Math.min(Number(page) || 0, safeTotal - 1));
  frontPage = safePage;
  backPage = safePage;
  const slider = document.getElementById('dg-page-slider');
  const label = document.getElementById('dg-page-label');
  const prevBtn = document.getElementById('dg-page-prev');
  const nextBtn = document.getElementById('dg-page-next');
  if (slider) {
    slider.max = String(Math.max(0, safeTotal - 1));
    slider.value = String(safePage);
  }
  if (label) label.textContent = `${safePage + 1} / ${safeTotal}`;
  if (prevBtn) prevBtn.disabled = safePage <= 0;
  if (nextBtn) nextBtn.disabled = safePage >= safeTotal - 1;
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

    if (slot.source_kind === 'extra') {
      const exTag = document.createElement('span');
      exTag.className = 'dg-extra-badge';
      exTag.textContent = 'Extra';
      exTag.title = 'Carta agregada fuera de la carpeta de origen';
      box.appendChild(exTag);
    }

    if (face === 'fronts' && slot.source_kind !== 'blank' && (slot.card_key || Number.isInteger(slot.extra_index))) {
      const rmBtn = document.createElement('button');
      rmBtn.type = 'button';
      rmBtn.className = 'dg-slot-remove-btn';
      rmBtn.textContent = '×';
      rmBtn.title = slot.source_kind === 'extra'
        ? `Quitar carta extra "${slot.name}" del sheet`
        : `Sacar "${slot.name}" del sheet (no borra el archivo)`;
      rmBtn.addEventListener('click', (e) => {
        e.stopPropagation();
        removeCardFromSheet(slot);
      });
      box.appendChild(rmBtn);
    }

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
      const scaleAcc = document.getElementById('dg-acc-scale');
      if (scaleAcc) scaleAcc.open = true;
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
      bleed_visible: cfg.bleed_visible !== false,
      bleed_color: cfg.bleed_color || '#000000',
      gap_visible: cfg.gap_visible !== false,
      gap_color: cfg.gap_color || '#000000',
      page,
      card_scales: cfg.card_scales,
      custom_backs: cfg.custom_backs || {},
      generic_back: cfg.generic_back || '',
      force_generic_back: Boolean(cfg.force_generic_back),
      dfc_backs: Boolean(cfg.dfc_backs),
      excluded_cards: cfg.excluded_cards || [],
      extra_cards: cfg.extra_cards || [],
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
    let sharedTotalPages = 1;
    let sharedPage = frontPage;
    if (cfg.view_mode !== 'backs') {
      const fData = await fetchFacePreview('fronts', frontPage);
      if (fData) {
        lastFrontMeta = fData.meta;
        document.getElementById('dg-front-img').src = fData.image_data_url;
        sharedPage = fData.meta.page;
        sharedTotalPages = fData.meta.total_pages;
        renderSlotHitboxes(document.getElementById('dg-front-hitboxes'), fData.meta.slots, 'fronts');
        updateSheetCardsBadge(fData.meta);
        updateSheetRulersAndOffset('fronts', fData.meta, cfg);
        if (fData.meta.did_background_convert) {
          showToast('Imágenes PNG/JPG convertidas a PDF en segundo plano automáticamente.');
        }
      }
    }
    if (cfg.view_mode !== 'fronts') {
      backPage = sharedPage;
      const bData = await fetchFacePreview('backs', backPage);
      if (bData) {
        lastBackMeta = bData.meta;
        document.getElementById('dg-back-img').src = bData.image_data_url;
        sharedPage = bData.meta.page;
        sharedTotalPages = Math.max(sharedTotalPages, bData.meta.total_pages);
        renderSlotHitboxes(document.getElementById('dg-back-hitboxes'), bData.meta.slots, 'backs');
        updateSheetRulersAndOffset('backs', bData.meta, cfg);
        if (cfg.view_mode === 'backs') updateSheetCardsBadge(bData.meta);
      }
    }
    syncSharedPagerUi(sharedPage, sharedTotalPages);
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

  // Collapsible Accordion Sidebar Controls
  const dgSidebar = document.getElementById('dg-sidebar');
  const DG_SIDEBAR_KEY = 'deckgen-dg-sidebar-collapsed';
  if (dgSidebar && localStorage.getItem(DG_SIDEBAR_KEY) === '1') {
    dgSidebar.classList.add('collapsed');
  }
  const setDgSidebarCollapsed = (collapsed) => {
    if (!dgSidebar) return;
    dgSidebar.classList.toggle('collapsed', Boolean(collapsed));
    try { localStorage.setItem(DG_SIDEBAR_KEY, collapsed ? '1' : '0'); } catch {}
  };
  document.getElementById('dg-sidebar-collapse-btn')?.addEventListener('click', () => setDgSidebarCollapsed(true));
  document.getElementById('dg-sidebar-expand-btn')?.addEventListener('click', () => setDgSidebarCollapsed(false));
  document.querySelectorAll('[data-dg-rail]').forEach((btn) => {
    btn.addEventListener('click', () => {
      setDgSidebarCollapsed(false);
      const acc = document.getElementById(btn.dataset.dgRail);
      if (acc) {
        acc.open = true;
        acc.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
      }
    });
  });
  document.getElementById('dg-toggle-all-acc-btn')?.addEventListener('click', () => {
    const accs = Array.from(document.querySelectorAll('#dg-sidebar details.dg-accordion'));
    const anyOpen = accs.some((d) => d.open);
    accs.forEach((d) => { d.open = !anyOpen; });
  });

  // Add Extra Cards (outside source_folder) & Manage Sheet Cards Modal
  const addCardsInput = document.getElementById('dg-add-cards-input');
  const scModal = document.getElementById('dg-sheet-cards-modal');
  const scSearch = document.getElementById('dg-sc-search');
  const scSummary = document.getElementById('dg-sc-summary');
  const scExcludedSec = document.getElementById('dg-sc-excluded-section');
  const scExcludedGrid = document.getElementById('dg-sc-excluded-grid');
  const scActiveGrid = document.getElementById('dg-sc-active-grid');
  const scRemoveAllBtn = document.getElementById('dg-sc-remove-all-btn');
  const scRestoreAllBtn = document.getElementById('dg-sc-restore-all-btn');
  let _sheetCardsCache = null;

  const renderSheetCardsModalList = () => {
    if (!_sheetCardsCache || !scActiveGrid || !scExcludedGrid) return;
    const q = (scSearch?.value || '').trim().toLowerCase();
    const folderActive = (_sheetCardsCache.folder_cards || []).filter((c) => !c.excluded);
    const folderExcluded = (_sheetCardsCache.folder_cards || []).filter((c) => c.excluded);
    const extras = (_sheetCardsCache.extra_cards || []).filter((c) => c.exists);

    if (scSummary) {
      scSummary.textContent = `${folderActive.length + extras.length} activa(s) en el sheet (${folderActive.length} de carpeta · ${extras.length} extra) · ${folderExcluded.length} excluida(s).`;
    }
    if (scRemoveAllBtn) {
      scRemoveAllBtn.style.display = (folderActive.length + extras.length) > 0 ? 'inline-flex' : 'none';
    }
    if (scRestoreAllBtn) {
      scRestoreAllBtn.style.display = folderExcluded.length > 0 ? 'inline-flex' : 'none';
    }
    if (scExcludedSec) {
      scExcludedSec.style.display = folderExcluded.length > 0 ? 'flex' : 'none';
    }

    const makeCardTile = (item, mode) => {
      const tile = document.createElement('div');
      tile.className = 'art-result-card';
      tile.style.cssText = 'position:relative; display:flex; flex-direction:column; gap:4px; padding:4px;';
      tile.innerHTML = `
        <div style="position:relative; width:100%; aspect-ratio:63/88; background:#0f172a; border-radius:4px; overflow:hidden;">
          ${item.thumb_url ? `<img src="${item.thumb_url}" alt="${item.name}" loading="lazy" style="width:100%; height:100%; object-fit:cover;">` : ''}
          ${item.kind === 'extra' ? '<span style="position:absolute; bottom:3px; left:3px; background:rgba(5,150,105,0.92); color:#fff; font-size:9px; font-weight:700; padding:1px 4px; border-radius:3px;">Extra</span>' : ''}
        </div>
        <div style="font-size:10.5px; white-space:nowrap; overflow:hidden; text-overflow:ellipsis;" title="${item.filename}">${item.name}</div>
        <button type="button" class="btn btn-sm" style="width:100%; font-size:10.5px; padding:2px 4px; ${mode === 'remove' ? 'color:var(--danger);' : 'color:var(--accent);'}">
          ${mode === 'remove' ? '× Remove' : '+ Restore'}
        </button>
      `;
      tile.querySelector('button').addEventListener('click', async () => {
        const cfg = ensureDgConfig();
        if (mode === 'remove') {
          if (item.kind === 'extra') {
            cfg.extra_cards.splice(item.extra_index, 1);
          } else {
            const low = String(item.key).toLowerCase();
            if (!cfg.excluded_cards.some((x) => String(x).toLowerCase() === low)) {
              cfg.excluded_cards.push(item.key);
            }
          }
        } else {
          const low = String(item.key).toLowerCase();
          cfg.excluded_cards = cfg.excluded_cards.filter((x) => String(x).toLowerCase() !== low);
        }
        await persist();
        await Promise.all([refreshPreviews(), refreshSheetCardsModal()]);
      });
      return tile;
    };

    scExcludedGrid.innerHTML = '';
    folderExcluded
      .filter((c) => !q || c.name.toLowerCase().includes(q) || c.filename.toLowerCase().includes(q))
      .forEach((c) => scExcludedGrid.appendChild(makeCardTile(c, 'restore')));

    scActiveGrid.innerHTML = '';
    const activeAll = [...folderActive, ...extras].filter(
      (c) => !q || c.name.toLowerCase().includes(q) || c.filename.toLowerCase().includes(q)
    );
    if (!activeAll.length) {
      scActiveGrid.innerHTML = '<div style="grid-column:1/-1; font-size:12px; color:var(--text-muted); padding:8px;">No hay cartas activas que coincidan.</div>';
    } else {
      activeAll.forEach((c) => scActiveGrid.appendChild(makeCardTile(c, 'remove')));
    }
  };

  const refreshSheetCardsModal = async () => {
    const cfg = ensureDgConfig();
    const rdir = getActiveRootDir();
    if (!rdir) return;
    try {
      const resp = await fetch('/api/deck/sheet-cards', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          root_dir: rdir,
          source_folder: cfg.source_folder,
          excluded_cards: cfg.excluded_cards || [],
          extra_cards: cfg.extra_cards || [],
        }),
      });
      if (!resp.ok) return;
      _sheetCardsCache = await resp.json();
      renderSheetCardsModalList();
    } catch {}
  };

  const triggerAddCardsPicker = () => {
    if (!getActiveRootDir()) return showToast('Primero crea o carga un proyecto en Home.');
    addCardsInput?.click();
  };
  document.getElementById('dg-add-cards-btn')?.addEventListener('click', triggerAddCardsPicker);
  document.getElementById('dg-sc-add-btn')?.addEventListener('click', triggerAddCardsPicker);

  addCardsInput?.addEventListener('change', async () => {
    const files = Array.from(addCardsInput.files || []);
    addCardsInput.value = '';
    if (!files.length) return;
    const rdir = getActiveRootDir();
    if (!rdir) return showToast('Primero crea o carga un proyecto en Home.');
    const fd = new FormData();
    fd.append('root_dir', rdir);
    files.forEach((f) => fd.append('files', f));
    setGlobalLoading(true, `Agregando ${files.length} carta(s) al sheet...`);
    try {
      const resp = await fetch('/api/deck/upload-extra-cards', { method: 'POST', body: fd });
      const data = await resp.json().catch(() => ({}));
      if (!resp.ok) return showToast(data.detail || 'Error agregando cartas');
      const cfg = ensureDgConfig();
      const added = Array.isArray(data.added) ? data.added : [];
      added.forEach((item) => {
        cfg.extra_cards.push(item.rel_path || item.path);
      });
      await persist();
      await refreshPreviews();
      if (scModal?.classList.contains('open')) await refreshSheetCardsModal();
      showToast(`${added.length} carta(s) agregada(s) al sheet (grid reordenado).`);
    } catch (err) {
      showToast(`Error agregando cartas: ${err.message || err}`);
    } finally {
      setGlobalLoading(false);
    }
  });

  document.getElementById('dg-manage-cards-btn')?.addEventListener('click', async () => {
    if (!getActiveRootDir()) return showToast('Primero crea o carga un proyecto en Home.');
    scModal?.classList.add('open');
    await refreshSheetCardsModal();
  });
  document.getElementById('dg-sc-close')?.addEventListener('click', () => scModal?.classList.remove('open'));
  scModal?.addEventListener('click', (e) => { if (e.target === scModal) scModal.classList.remove('open'); });
  scSearch?.addEventListener('input', renderSheetCardsModalList);
  scRemoveAllBtn?.addEventListener('click', async () => {
    if (!_sheetCardsCache) return;
    const cfg = ensureDgConfig();
    const allFolderKeys = (_sheetCardsCache.folder_cards || []).map((c) => c.key).filter(Boolean);
    cfg.excluded_cards = [...new Set(allFolderKeys)];
    cfg.extra_cards = [];
    selectedSlotIndex = null;
    selectedScaleKey = null;
    await persist();
    await Promise.all([refreshPreviews(), refreshSheetCardsModal()]);
    showToast('Todas las cartas fueron sacadas del sheet.');
  });
  scRestoreAllBtn?.addEventListener('click', async () => {
    const cfg = ensureDgConfig();
    cfg.excluded_cards = [];
    await persist();
    await Promise.all([refreshPreviews(), refreshSheetCardsModal()]);
    showToast('Todas las cartas de la carpeta fueron colocadas nuevamente en el sheet.');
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

  ['dg-landscape', 'dg-spacing', 'dg-gap-visible', 'dg-gap-color', 'dg-bleed', 'dg-bleed-visible', 'dg-bleed-color', 'dg-cut', 'dg-cut-faces', 'dg-cut-color', 'dg-thickness', 'dg-mark-len', 'dg-duplex-flip', 'dg-dfc-backs'].forEach((id) => {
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
    const off = currentBackOffset(cfg);
    const url = `/api/deck/calibration-sheet?paper=${encodeURIComponent(cfg.paper)}&paper_w_mm=${encodeURIComponent(cfg.paper_w_mm)}&paper_h_mm=${encodeURIComponent(cfg.paper_h_mm)}&landscape=${cfg.landscape ? 'true' : 'false'}&card_spacing=${encodeURIComponent(cfg.card_spacing || 0)}&dpi=300&back_offset_x=${encodeURIComponent(off.x)}&back_offset_y=${encodeURIComponent(off.y)}&duplex_flip=${cfg.duplex_flip ? 'true' : 'false'}&t=${Date.now()}`;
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

  // Shared Front & Back sheet pager (moves both faces together)
  const goToSharedPage = (nextPage) => {
    const p = Math.max(0, Number(nextPage) || 0);
    frontPage = p;
    backPage = p;
    refreshPreviews();
  };
  document.getElementById('dg-page-prev')?.addEventListener('click', () => {
    if (frontPage > 0) goToSharedPage(frontPage - 1);
  });
  document.getElementById('dg-page-next')?.addEventListener('click', () => {
    goToSharedPage(frontPage + 1);
  });
  document.getElementById('dg-page-slider')?.addEventListener('input', (e) => {
    goToSharedPage(parseInt(e.target.value, 10));
  });

  // Millimeter scale rulers toggle + resize redraw
  const showRulersCb = document.getElementById('dg-show-rulers');
  const dualPreviewEl = document.getElementById('dg-dual-preview');
  const applyRulersVisibility = () => {
    const show = showRulersCb ? showRulersCb.checked : true;
    dualPreviewEl?.classList.toggle('dg-rulers-hidden', !show);
    if (show) {
      const cfg = ensureDgConfig();
      if (lastFrontMeta) updateSheetRulersAndOffset('fronts', lastFrontMeta, cfg);
      if (lastBackMeta) updateSheetRulersAndOffset('backs', lastBackMeta, cfg);
    }
  };
  showRulersCb?.addEventListener('change', applyRulersVisibility);
  window.addEventListener('resize', () => {
    const cfg = ensureDgConfig();
    if (lastFrontMeta) updateSheetRulersAndOffset('fronts', lastFrontMeta, cfg);
    if (lastBackMeta) updateSheetRulersAndOffset('backs', lastBackMeta, cfg);
  });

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
  const backBuiltinGrid = document.getElementById('dg-back-builtin-grid');
  const backProjectGrid = document.getElementById('dg-back-project-grid');

  async function applySelectedBack(backRef) {
    const cfg = ensureDgConfig();
    const applyAll = Boolean(backApplyAllChk?.checked) || !activeBackSlot;
    if (applyAll) {
      cfg.generic_back = backRef === '__default__' ? '' : (backRef || '');
      cfg.force_generic_back = true;
      cfg.custom_backs = {};
      updateDefaultBackLabel(cfg);
    } else if (activeBackSlot?.back_key) {
      if (backRef === null) delete cfg.custom_backs[activeBackSlot.back_key];
      else cfg.custom_backs[activeBackSlot.back_key] = backRef;
    }
    backModal?.classList.remove('open');
    await persist();
    await refreshPreviews();
    if (applyAll) {
      showToast(`Default Back actualizado para todas las cartas: ${cfg.generic_back ? cfg.generic_back.split(/[\/\\]/).pop() : '1.pdf'}`);
    }
  }

  window.openBackPickerModal = async function openBackPickerModal(slot, opts = {}) {
    activeBackSlot = slot || null;
    const isGlobalDefault = Boolean(opts.applyAll || !slot);
    const cfg = ensureDgConfig();
    const backKey = slot?.back_key || slot?.scale_key || slot?.name || '';
    if (backModalName) backModalName.textContent = isGlobalDefault ? 'Default Back (All Cards)' : (backKey || `Slot #${(slot?.index ?? 0) + 1}`);
    const kindLabel = isGlobalDefault
      ? 'Applies to all non-DFC cards in this sheet'
      : (slot?.back_kind === 'transform'
        ? 'Transform / DFC Back'
        : (slot?.back_kind === 'paired'
          ? 'Paired Back (cards/backs)'
          : (slot?.back_kind === 'custom' ? 'Custom Back' : 'Default Back')));
    if (backModalInfo) {
      backModalInfo.textContent = isGlobalDefault
        ? `Current default back: ${cfg.generic_back ? cfg.generic_back.split(/[\/\\]/).pop() : '1.pdf'} (${kindLabel})`
        : `Current back: ${slot?.name || '1.pdf'} (${kindLabel})`;
    }
    if (backRestoreDfcBtn) {
      backRestoreDfcBtn.style.display = (!isGlobalDefault && slot?.has_dfc_back && cfg.custom_backs?.[backKey]) ? 'inline-flex' : 'none';
    }
    if (backApplyAllChk) backApplyAllChk.checked = isGlobalDefault;
    if (backBuiltinGrid) {
      backBuiltinGrid.innerHTML = '<div style="font-size:12px; color:var(--text-muted); grid-column:1/-1;">Loading built-in backs...</div>';
    }
    if (backProjectGrid) {
      backProjectGrid.innerHTML = '<div style="font-size:12px; color:var(--text-muted); grid-column:1/-1;">Loading project cards...</div>';
    }
    backModal?.classList.add('open');

    // Load built-in backs from assets/backs/
    try {
      const bResp = await fetch('/api/deck/builtin-backs');
      const bData = await bResp.json();
      const builtins = Array.isArray(bData.backs) ? bData.backs : [];
      if (backBuiltinGrid) {
        backBuiltinGrid.innerHTML = '';
        if (!builtins.length) {
          backBuiltinGrid.innerHTML = '<div style="font-size:12px; color:var(--text-muted); grid-column:1/-1;">No files in assets/backs/.</div>';
        } else {
          const curGeneric = String(cfg.generic_back || '').trim() || (bData.default_url || '/assets/backs/cards/fronts/1.pdf');
          builtins.forEach((b) => {
            const isSelected = curGeneric === b.url;
            const tile = document.createElement('div');
            tile.className = 'art-result-card';
            tile.style.cssText = `cursor:pointer; ${isSelected ? 'border-color:var(--accent); box-shadow:0 0 0 2px rgba(37,99,235,0.28);' : ''}`;
            tile.innerHTML = `
              <img src="${b.thumb_url || b.url}" loading="lazy" alt="${b.name}" style="width:100%; aspect-ratio:5/7; object-fit:cover; border-radius:4px; background:#111;">
              <div style="font-size:11px; font-weight:600; text-align:center;">Back #${b.name}${b.is_default ? ' (Default)' : ''}</div>
            `;
            tile.addEventListener('click', () => applySelectedBack(b.url));
            backBuiltinGrid.appendChild(tile);
          });
        }
      }
    } catch {
      if (backBuiltinGrid) {
        backBuiltinGrid.innerHTML = '<div style="font-size:12px; color:var(--danger); grid-column:1/-1;">Error loading built-in backs.</div>';
      }
    }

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

  document.getElementById('dg-default-back-btn')?.addEventListener('click', () => {
    if (!getActiveRootDir()) return showToast('Primero crea o carga un proyecto en Home.');
    window.openBackPickerModal(null, { applyAll: true });
  });
  document.getElementById('dg-default-back-reset-btn')?.addEventListener('click', async () => {
    const cfg = ensureDgConfig();
    cfg.generic_back = '';
    cfg.force_generic_back = true;
    cfg.custom_backs = {};
    updateDefaultBackLabel(cfg);
    await persist();
    await refreshPreviews();
    showToast('Default Back restaurado a assets/backs/cards/fronts/1.pdf para todas las cartas.');
  });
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
      bleed_visible: cfg.bleed_visible !== false,
      bleed_color: cfg.bleed_color || '#000000',
      gap_visible: cfg.gap_visible !== false,
      gap_color: cfg.gap_color || '#000000',
      export_dpi: exportDpi,
      card_scales: cfg.card_scales,
      custom_backs: cfg.custom_backs || {},
      generic_back: cfg.generic_back || '',
      force_generic_back: Boolean(cfg.force_generic_back),
      dfc_backs: Boolean(cfg.dfc_backs),
      excluded_cards: cfg.excluded_cards || [],
      extra_cards: cfg.extra_cards || [],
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
