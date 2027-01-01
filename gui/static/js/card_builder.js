import {
  getActiveRootDir,
  initThemeAndNavbar,
  loadActiveWorkspaceState,
  pickFolder,
  promptCollisionResolution,
  saveActiveWorkspaceState,
  setGlobalLoading,
  showToast,
} from './modules/workspace_client.js?v=24';
import { CropMaskModal, loadImageElement } from './modules/crop_masks.js?v=6';
import { LayerEraserModal } from './modules/eraser_modal.js?v=4';
import {
  DEFAULT_LAYER_ORDER,
  FRAME_DERIVED_LAYERS,
  LayerManager,
  applyPopOutOrder,
  baseLayerKey,
  buildCardExportSpec,
  applyTemplateLayoutToFace,
  buildLayoutFromProjectFace,
  collectorArtistBox,
  ensureSymbolsCatalog,
  getDefaultLayerCropRect,
  getLayerDisplayLabel,
  getSymbolsCatalog,
  isNicknameBarActive,
  normalizeManaCode,
  symbolizeInfinity,
  renderLayerForEraser,
  renderProjectFace,
  prepareLayerDragSession,
  paintLayerDragFrame,
  resetCardToOriginalFace,
  resolveManaSymbolUrl,
  resolveSetSymbolUrl,
  resolveTitleAndOfficialLayout,
  supportsNicknameBar,
  syncCardWithProjectFace,
  syncProjectFaceFromCard,
} from './modules/layer_manager.js?v=79';
import { QuickEditor } from './modules/quick_editor.js?v=15';

initThemeAndNavbar('card-builder');

let workspaceState = null;
let catalog = {};
let activeCardId = null;
let activeTool = 'select';
let draftShape = null;
let boardViewMode = 'grid';
let boardFaceMode = 'front';
let boardLargeIndex = 0;
let renderSeq = 0;

const imgCache = new Map();
const transparentLayerCache = new Map();
const manaGlyphCache = new Map();
const keyruneGlyphCache = new Map();

const listsView = document.getElementById('cb-lists-view');
const detailView = document.getElementById('cb-detail-view');
const loadedGrid = document.getElementById('cb-loaded-grid');
const readyList = document.getElementById('cb-ready-list');
const loadedCountEl = document.getElementById('cb-loaded-count');
const readyCountEl = document.getElementById('cb-ready-count');
const filterInput = document.getElementById('cb-filter-input');
const readyFilterSel = document.getElementById('cb-ready-filter');
const READY_FILTER_KEY = 'deckgen-cb-ready-filter';
try {
  const saved = localStorage.getItem(READY_FILTER_KEY);
  if (readyFilterSel && ['all', 'not_ready', 'ready'].includes(saved)) readyFilterSel.value = saved;
} catch {}

let activeFolderFilter = '__all__'; // '__all__' | '__none__' | <folder name>

function getFolders() {
  const cb = ensureCardBuilderState();
  if (!Array.isArray(cb.folders)) cb.folders = [];
  const seen = new Set(cb.folders.map((f) => String(f).toLowerCase()));
  getCards().forEach((c) => {
    const f = String(c?.folder || '').trim();
    if (f && !seen.has(f.toLowerCase())) {
      seen.add(f.toLowerCase());
      cb.folders.push(f);
    }
  });
  return cb.folders;
}

function activeFolderForNewCard() {
  return (activeFolderFilter && activeFolderFilter !== '__all__' && activeFolderFilter !== '__none__')
    ? activeFolderFilter
    : '';
}

function folderSelectHtml(card) {
  const folders = getFolders();
  if (!folders.length) return '';
  const cur = String(card?.folder || '').trim();
  const esc = (s) => String(s).replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;');
  const opts = [
    `<option value=""${cur === '' ? ' selected' : ''}>📁 Uncategorized</option>`,
    ...folders.map((f) => `<option value="${esc(f)}"${cur === f ? ' selected' : ''}>📁 ${esc(f)}</option>`),
  ].join('');
  return `<select class="cb-card-folder-sel" data-stop="1" title="Move card to folder">${opts}</select>`;
}

async function createCardFolder() {
  const raw = prompt('Nombre de la nueva carpeta (ej. Main Deck, Tokens, Sideboard):', '');
  if (raw === null) return;
  const name = raw.replace(/[<>:"/\\|?*]+/g, '_').replace(/\s+/g, ' ').trim();
  if (!name) return showToast('El nombre de la carpeta no puede estar vacío.');
  const folders = getFolders();
  const existing = folders.find((f) => f.toLowerCase() === name.toLowerCase());
  if (existing) {
    activeFolderFilter = existing;
    renderLists();
    return showToast(`La carpeta "${existing}" ya existe.`);
  }
  folders.push(name);
  activeFolderFilter = name;
  const rootDir = getActiveRootDir();
  if (rootDir) {
    fetch('/api/card-builder/folders/ensure', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ root_dir: rootDir, folder: name }),
    }).catch(() => {});
  }
  renderLists();
  persistState(true);
  showToast(`Carpeta "${name}" creada.`);
}

async function renameCardFolder(oldName) {
  const raw = prompt('Nuevo nombre para la carpeta:', oldName);
  if (raw === null) return;
  const next = raw.replace(/[<>:"/\\|?*]+/g, '_').replace(/\s+/g, ' ').trim();
  if (!next || next === oldName) return;
  const folders = getFolders();
  if (folders.some((f) => f.toLowerCase() === next.toLowerCase() && f !== oldName)) {
    return showToast(`Ya existe una carpeta llamada "${next}".`);
  }
  const idx = folders.indexOf(oldName);
  if (idx >= 0) folders[idx] = next;
  getCards().forEach((c) => {
    if (String(c.folder || '') === oldName) c.folder = next;
  });
  if (activeFolderFilter === oldName) activeFolderFilter = next;
  const rootDir = getActiveRootDir();
  if (rootDir) {
    fetch('/api/card-builder/folders/ensure', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ root_dir: rootDir, folder: next, old_folder: oldName }),
    }).catch(() => {});
  }
  renderLists();
  persistState(true);
  showToast(`Carpeta renombrada a "${next}".`);
}

function deleteCardFolder(name) {
  const count = getCards().filter((c) => String(c.folder || '') === name).length;
  const msg = count > 0
    ? `¿Eliminar la carpeta "${name}"? Las ${count} carta(s) volverán a quedar sin carpeta (no se borran).`
    : `¿Eliminar la carpeta vacía "${name}"?`;
  if (!confirm(msg)) return;
  const cb = ensureCardBuilderState();
  cb.folders = (cb.folders || []).filter((f) => f !== name);
  getCards().forEach((c) => {
    if (String(c.folder || '') === name) c.folder = '';
  });
  if (activeFolderFilter === name) activeFolderFilter = '__all__';
  renderLists();
  persistState(true);
  showToast(`Carpeta "${name}" eliminada.`);
}

function renderFolderBar() {
  const bar = document.getElementById('cb-folder-bar');
  if (!bar) return;
  const cards = getCards();
  const folders = getFolders();
  if (activeFolderFilter !== '__all__' && activeFolderFilter !== '__none__' && !folders.includes(activeFolderFilter)) {
    activeFolderFilter = '__all__';
  }
  const countsByFolder = new Map();
  let uncatCount = 0;
  cards.forEach((c) => {
    const f = String(c?.folder || '').trim();
    if (f) countsByFolder.set(f, (countsByFolder.get(f) || 0) + 1);
    else uncatCount += 1;
  });

  bar.innerHTML = '';

  const makePill = (label, key, editableName = null) => {
    const pill = document.createElement('div');
    pill.className = 'cb-folder-pill' + (activeFolderFilter === key ? ' active' : '');
    const textSpan = document.createElement('span');
    textSpan.textContent = label;
    pill.appendChild(textSpan);
    pill.addEventListener('click', () => {
      activeFolderFilter = key;
      renderLists();
    });
    if (editableName) {
      const renBtn = document.createElement('button');
      renBtn.type = 'button';
      renBtn.className = 'cb-folder-pill-act';
      renBtn.textContent = '✎';
      renBtn.title = `Renombrar carpeta "${editableName}"`;
      renBtn.addEventListener('click', (e) => {
        e.stopPropagation();
        renameCardFolder(editableName);
      });
      const delBtn = document.createElement('button');
      delBtn.type = 'button';
      delBtn.className = 'cb-folder-pill-act';
      delBtn.textContent = '×';
      delBtn.title = `Eliminar carpeta "${editableName}"`;
      delBtn.addEventListener('click', (e) => {
        e.stopPropagation();
        deleteCardFolder(editableName);
      });
      pill.append(renBtn, delBtn);
    }
    return pill;
  };

  bar.appendChild(makePill(`All (${cards.length})`, '__all__'));
  if (folders.length > 0 && uncatCount > 0) {
    bar.appendChild(makePill(`Uncategorized (${uncatCount})`, '__none__'));
  }
  folders.forEach((f) => {
    bar.appendChild(makePill(`📁 ${f} (${countsByFolder.get(f) || 0})`, f, f));
  });

  const addBtn = document.createElement('button');
  addBtn.type = 'button';
  addBtn.id = 'cb-new-folder-btn';
  addBtn.className = 'btn btn-sm';
  addBtn.style.cssText = 'padding:2px 8px; font-size:11.5px; margin-left:auto;';
  addBtn.textContent = '+ Folder';
  addBtn.title = 'Create a folder to organize cards (e.g. Main Deck, Tokens, Sideboard)';
  addBtn.addEventListener('click', createCardFolder);
  bar.appendChild(addBtn);
}

// Board cards matching the folder filter, text filter and the Ready filter (All / Not ready / Ready only).
function visibleBoardCards() {
  const readySet = getReadyIds();
  const q = (filterInput?.value || '').trim().toLowerCase();
  const mode = readyFilterSel?.value || 'all';
  return getCards().filter((c) => {
    const cf = String(c?.folder || '').trim();
    if (activeFolderFilter === '__none__' && cf !== '') return false;
    if (activeFolderFilter !== '__all__' && activeFolderFilter !== '__none__' && cf !== activeFolderFilter) return false;
    if (q && !cardDisplayName(c).toLowerCase().includes(q)) return false;
    if (mode === 'not_ready') return !readySet.has(c.id);
    if (mode === 'ready') return readySet.has(c.id);
    return true;
  });
}
const canvas = document.getElementById('card-canvas');
const ctx = canvas.getContext('2d');

let layerManager = null;
let cropModal = null;
const artworkActions = { change: () => {}, crop: () => {} };
let quickEditor = null;
let quickEditArtCallback = null;

const state = { project: null, faceIndex: 0, faces: {}, dirty: false };

function toSameOriginUrl(src) {
  const s = String(src || '').trim();
  if (!s) return '';
  if (/^(data:|blob:)/i.test(s)) return s;
  if (/^https?:\/\//i.test(s)) {
    return `/api/art/proxy?url=${encodeURIComponent(s)}`;
  }
  if (/^\/?(api|static|assets)\//i.test(s)) {
    return s.startsWith('/') ? s : `/${s}`;
  }
  if (/^[a-z][a-z0-9+.-]*:/i.test(s)) {
    return s;
  }
  const rootDir = getActiveRootDir() || '';
  let rel = s.replace(/\\/g, '/');
  const normRoot = rootDir.replace(/\\/g, '/').replace(/\/+$/, '');
  if (normRoot && rel.startsWith(`${normRoot}/`)) {
    rel = rel.slice(normRoot.length + 1);
  }
  rel = rel.replace(/^(\.\/|\/)+/, '');
  if (!rel) return '';
  return `/api/card-builder/art-file?root_dir=${encodeURIComponent(rootDir)}&rel=${encodeURIComponent(rel)}`;
}

async function uploadArtFile(file) {
  const form = new FormData();
  form.append('file', file);
  form.append('root_dir', getActiveRootDir());
  const resp = await fetch('/api/card-builder/upload-art', { method: 'POST', body: form });
  if (!resp.ok) throw new Error(`Art upload failed (${resp.status})`);
  const { rel_path } = await resp.json();
  return rel_path;
}

async function uploadCroppedArt(dataUrl) {
  if (!getActiveRootDir()) return '';
  const blob = await (await fetch(dataUrl)).blob();
  try {
    return await uploadArtFile(new File([blob], `crop-${Date.now()}.png`, { type: 'image/png' }));
  } catch {
    return '';
  }
}

function encodeAssetPath(relPath) {
  const raw = String(relPath || '').trim();
  if (!raw) return '';
  if (/^(data:|blob:|https?:\/\/)/i.test(raw)) return raw;
  const cleaned = raw.replace(/^\/+assets\/+assets\//i, '/assets/');
  if (/^\/?(api|static|assets)\//i.test(cleaned)) {
    return cleaned.startsWith('/') ? cleaned : `/${cleaned}`;
  }
  return '/assets/' + cleaned.replace(/^\/+/, '').split('/').map((seg) => encodeURIComponent(seg)).join('/');
}

function ensureCardBuilderState() {
  if (!workspaceState) {
    workspaceState = {
      project_name: 'Temporal',
      root_dir: getActiveRootDir(),
      card_builder: { cards: [], ready_ids: [], global_frame_style: 'M15Regular' },
      deck_generator: {},
    };
  }
  workspaceState.card_builder = workspaceState.card_builder || { cards: [], ready_ids: [] };
  workspaceState.card_builder.cards = workspaceState.card_builder.cards || [];
  workspaceState.card_builder.ready_ids = workspaceState.card_builder.ready_ids || [];
  return workspaceState.card_builder;
}

function getCards() { return ensureCardBuilderState().cards; }
function getReadyIds() { return new Set(ensureCardBuilderState().ready_ids); }
function getActiveCard() { return getCards().find((c) => c.id === activeCardId) || null; }

const historyStacks = new Map();
const MAX_HISTORY = 40;

function cloneCardSnapshot(card) {
  return JSON.parse(JSON.stringify({
    name: card.name,
    original_name: card.original_name || '',
    official_name: card.official_name || '',
    mana_cost: card.mana_cost,
    type_line: card.type_line,
    set: card.set,
    rarity: card.rarity,
    oracle_text: card.oracle_text,
    flavor_text: card.flavor_text,
    power: card.power,
    toughness: card.toughness,
    artist: card.artist,
    bg_color: card.bg_color || '#111111',
    brightness: card.brightness ?? 1.0,
    art_crop_url: card.art_crop_url,
    custom_art_data: card.custom_art_data || null,
    art_over_top: Boolean(card.art_over_top),
    hide_card_text: Boolean(card.hide_card_text),
    _auto_pt_unhide: card._auto_pt_unhide === false ? false : undefined,
    _manual_pt_show: card._manual_pt_show ? true : undefined,
    crop_mask: card.crop_mask || 'classic_box',
    layer_order: card.layer_order || null,
    hidden_layers: card.hidden_layers || {},
    layer_opacities: card.layer_opacities || {},
    layer_colors: card.layer_colors || {},
    layer_crops: card.layer_crops || {},
    layer_eraser_masks: card.layer_eraser_masks || {},
    duplicated_layers: card.duplicated_layers || {},
    frame_components: card.frame_components || {},
    layout: card.layout || {},
    shapes: card.shapes || [],
  }));
}

// Per-face edits of a project card, persisted in state.json as card.faces_ui[faceIndex]
// (the card's top-level fields only hold the face currently shown, and showing a face rebuilds
// them from the project defaults). Captured on every save and face switch, restored when the
// face is shown again, and used by the export so each face keeps its own design.
function faceEditsSnapshot(card, face) {
  const snap = cloneCardSnapshot(card);
  snap.adventure = card.adventure ? JSON.parse(JSON.stringify(card.adventure)) : null;
  snap.loyalty = card.loyalty ?? null;
  snap.template = face?.template || null;
  snap._official_manually_edited = Boolean(card._official_manually_edited);
  return snap;
}

function applyFaceSnapshot(target, snap, face) {
  if (!target || !snap) return false;
  const prevLayout = (target.layout && typeof target.layout === 'object') ? target.layout : null;
  const { template, ...fields } = JSON.parse(JSON.stringify(snap));
  Object.assign(target, fields);
  if (face && template) face.template = template;
  if (face || prevLayout) {
    const baseLayout = face
      ? buildLayoutFromProjectFace(face)
      : (prevLayout || {});
    const snapLayout = (target.layout && typeof target.layout === 'object') ? target.layout : {};
    target.layout = { ...baseLayout, ...snapLayout };
  }
  if (face) syncProjectFaceFromCard(target, face);
  return true;
}

// "Face 1 // Face 2" for double-faced cards (card.face_names, kept in state.json), else the
// card's name. card.name itself is the title drawn on the face currently shown.
function cardDisplayName(card) {
  const exp = String(card?.export_name || '').trim();
  if (exp) return exp;
  const names = Array.isArray(card?.face_names) ? card.face_names.filter((n) => String(n || '').trim()) : [];
  if (names.length >= 2) return names.join(' // ');
  return card?.name || 'Untitled';
}

// Back face shown on the board per card: transformed face 2, a per-card custom back, or the
// workspace default back (state.json card_builder.default_back → /assets/default-back.png).
function isTransformCard(card) {
  if (!card) return false;
  const names = Array.isArray(card.face_names) ? card.face_names.filter((n) => String(n || '').trim()) : [];
  if (names.length >= 2) return true;
  if (card.dfc && Array.isArray(card.dfc.face_names) && card.dfc.face_names.length >= 2) return true;
  const faces = state.project?.faces || [];
  return faces.length >= 2 && (card.project_id || card.id) === state.project?.project_id;
}

function defaultBackUrl() {
  return ensureCardBuilderState().default_back || '/assets/backs/cards/fronts/1.pdf';
}

function backPreviewImgSrc(rawUrl) {
  const s = String(rawUrl || '').trim();
  const m = s.match(/^\/assets\/backs\/cards\/fronts\/([^/?#]+\.pdf)$/i);
  if (m) return `/api/deck/builtin-back-thumb/${encodeURIComponent(m[1])}`;
  return toSameOriginUrl(s);
}

function cardBackSource(card) {
  if (isTransformCard(card)) {
    const face2 = card?.faces_ui?.['1'];
    const url = face2?.custom_art_data || face2?.art_crop_url
      || state.project?.faces?.[1]?.art_layer?.url
      || '';
    if (url) return { kind: 'transform', url };
  }
  if (card?.custom_back) return { kind: 'custom', url: card.custom_back };
  return { kind: 'default', url: defaultBackUrl() };
}

function boardThumbSrc(card) {
  if (boardFaceMode === 'back') return backPreviewImgSrc(cardBackSource(card).url);
  if (isTransformCard(card)) {
    const face0 = card?.faces_ui?.['0'];
    const f0Url = face0?.custom_art_data || face0?.art_crop_url || '';
    if (f0Url) return toSameOriginUrl(f0Url);
  }
  return toSameOriginUrl(card.custom_art_data || card.art_crop_url || '');
}

function faceBadgeHtml(card) {
  if (boardFaceMode !== 'back') return dfcBadgeHtml(card);
  const kind = cardBackSource(card).kind;
  const label = kind === 'transform' ? 'Back ⇄' : (kind === 'custom' ? 'Back' : 'Back (default)');
  return `<span class="cb-face-badge" title="Showing the back face">${label}</span>`;
}

async function handleBoardCardClick(card) {
  if (boardFaceMode !== 'back') return openDetail(card.id);
  const src = cardBackSource(card);
  if (src.kind === 'transform') {
    await openDetail(card.id);
    const faces = state.project?.faces || [];
    const back = faces.find((f, pos) => (f.face_index ?? pos) !== 0);
    if (!back) return;
    state.faceIndex = back.face_index ?? 1;
    syncProjectFaceSelect();
    await showProjectFace(state.faceIndex);
    return;
  }
  openBackEditor(card);
}

function openBackEditor(card) {
  const src = cardBackSource(card);
  const overlay = document.createElement('div');
  overlay.className = 'modal-overlay open';
  overlay.innerHTML = `
    <div class="modal-content" style="width:420px; max-width:94vw; padding:14px; display:flex; flex-direction:column; gap:10px;">
      <div class="row-between">
        <strong data-el="title"></strong>
        <button type="button" class="btn btn-sm" data-act="close">✕</button>
      </div>
      <img data-el="preview" alt="Back" style="width:100%; max-height:300px; object-fit:contain; background:#111; border-radius:6px;">
      <div class="row" style="gap:6px;">
        <button type="button" class="btn btn-sm btn-primary" data-act="upload">Subir back personalizado</button>
        <button type="button" class="btn btn-sm" data-act="default">Usar default</button>
      </div>
      <input type="file" accept=".png,.jpg,.jpeg,.webp" hidden>
    </div>
  `;
  overlay.querySelector('[data-el="title"]').textContent = `Back · ${cardDisplayName(card)}`;
  overlay.querySelector('[data-el="preview"]').src = toSameOriginUrl(src.url);
  const fileInput = overlay.querySelector('input[type="file"]');
  const close = () => overlay.remove();

  overlay.querySelector('[data-act="close"]').addEventListener('click', close);
  overlay.addEventListener('click', (e) => { if (e.target === overlay) close(); });
  overlay.querySelector('[data-act="upload"]').addEventListener('click', () => fileInput.click());
  fileInput.addEventListener('change', async () => {
    const file = fileInput.files?.[0];
    if (!file) return;
    pushUndoState(card);
    card.custom_back = await uploadArtFile(file);
    close();
    await persistState(false);
    renderLists();
    showToast('Custom back saved');
  });
  overlay.querySelector('[data-act="default"]').addEventListener('click', async () => {
    if (!card.custom_back) { close(); return; }
    pushUndoState(card);
    delete card.custom_back;
    close();
    await persistState(false);
    renderLists();
    showToast('Using default back');
  });
  document.body.appendChild(overlay);
}

function updateFaceNames(card) {
  const faces = state.project?.faces || [];
  if (!card || faces.length < 2 || (card.project_id || card.id) !== state.project.project_id) return;
  const current = currentProjectFace();
  card.face_names = faces.map((f, pos) => {
    const idx = String(f.face_index ?? pos);
    if (f === current) return card.name || '';
    return card.faces_ui?.[idx]?.name || f.text_layers?.title?.text || card.face_names?.[pos] || '';
  });
}

function captureActiveFaceEdits() {
  const card = getActiveCard();
  const face = currentProjectFace();
  if (!card || !face || !state.project) return;
  if ((card.project_id || card.id) !== state.project.project_id) return;
  card.faces_ui = card.faces_ui || {};
  card.faces_ui[String(face.face_index ?? state.faceIndex ?? 0)] = faceEditsSnapshot(card, face);
  updateFaceNames(card);
}

function getCardHistory(cardId) {
  if (!historyStacks.has(cardId)) historyStacks.set(cardId, { undo: [], redo: [] });
  return historyStacks.get(cardId);
}

function updateUndoRedoButtons() {
  const undoBtn = document.getElementById('cb-undo-btn');
  const redoBtn = document.getElementById('cb-redo-btn');
  const card = getActiveCard();
  if (!card) {
    if (undoBtn) undoBtn.disabled = true;
    if (redoBtn) redoBtn.disabled = true;
    return;
  }
  const h = getCardHistory(card.id);
  if (undoBtn) undoBtn.disabled = h.undo.length === 0;
  if (redoBtn) redoBtn.disabled = h.redo.length === 0;
}

function pushUndoState(card = getActiveCard(), customSnap = null) {
  if (!card) return;
  const h = getCardHistory(card.id);
  const snap = customSnap || cloneCardSnapshot(card);
  if (h.undo.length > 0 && JSON.stringify(h.undo[h.undo.length - 1]) === JSON.stringify(snap)) return;
  h.undo.push(snap);
  if (h.undo.length > MAX_HISTORY) h.undo.shift();
  h.redo = [];
  updateUndoRedoButtons();
}

function performUndo() {
  const card = getActiveCard();
  if (!card) return;
  const h = getCardHistory(card.id);
  if (h.undo.length === 0) return;
  h.redo.push(cloneCardSnapshot(card));
  Object.assign(card, JSON.parse(JSON.stringify(h.undo.pop())));
  populateDetailControls(card);
  updateUndoRedoButtons();
  renderCardCanvas(card);
  updateUndoRedoButtons();
  persistState(true);
}

function performRedo() {
  const card = getActiveCard();
  if (!card) return;
  const h = getCardHistory(card.id);
  if (h.redo.length === 0) return;
  h.undo.push(cloneCardSnapshot(card));
  Object.assign(card, JSON.parse(JSON.stringify(h.redo.pop())));
  populateDetailControls(card);
  renderCardCanvas(card);
  updateUndoRedoButtons();
  persistState(true);
}


let _persistTimer = null;
async function _flushPersist(silent = true) {
  if (detailView.style.display !== 'none' && state.project?.project_id) {
    const face = currentProjectFace();
    const card = getActiveCard();
    if (card && face && (card.project_id || card.id) === state.project.project_id) {
      syncProjectFaceFromCard(card, face);
      if (face.text_layers) {
        face.text_layers.official_title = {
          ...(face.text_layers.official_title || { bounds: null }),
          text: card.official_name || '',
        };
      }
      quickEditor?.projectsMap?.set(state.project.project_id, state.project);
      fetch(`/api/card-builder/project/${encodeURIComponent(state.project.project_id)}`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ project: state.project, root_dir: getActiveRootDir() }),
      }).catch(() => {});
    }
  }
  if (!workspaceState?.root_dir) return;
  try {
    await saveActiveWorkspaceState(workspaceState);
    if (!silent) showToast('State saved to state.json');
  } catch {
    if (!silent) showToast('Error saving state.json');
  }
}

async function persistState(silent = true) {
  if (!workspaceState?.root_dir) return;
  captureActiveFaceEdits();
  if (!silent) {
    if (_persistTimer) { clearTimeout(_persistTimer); _persistTimer = null; }
    return _flushPersist(false);
  }
  if (_persistTimer) clearTimeout(_persistTimer);
  _persistTimer = setTimeout(() => {
    _persistTimer = null;
    _flushPersist(true);
  }, 600);
}

function loadCachedImage(src) {
  if (!src) return Promise.resolve(null);
  const resolved = toSameOriginUrl(src);
  if (imgCache.has(resolved)) return Promise.resolve(imgCache.get(resolved));
  return new Promise((resolve) => {
    const im = new Image();
    im.onload = () => {
      if (imgCache.size > 150) {
        const firstKey = imgCache.keys().next().value;
        imgCache.delete(firstKey);
      }
      imgCache.set(resolved, im);
      resolve(im);
    };
    im.onerror = () => resolve(null);
    im.src = resolved;
  });
}

const ART_BOX = { x: 34, y: 109, w: 682, h: 477 };

const DEFAULT_LAYOUT = {
  art: { x: 34, y: 109, w: 682, h: 477, scale: 1.0, offset_x: 0, offset_y: 0 },
  title: { x: 56, y: 90, max_w: 490, font_size: 38, color: '#111111' },
  official_title: { x: 98, y: 139, max_w: 554, font_size: 20, color: '#f2f2f2', italic: true },
  mana_cost: { x: 692, y: 88, size: 35 },
  type_line: { x: 56, y: 629, max_w: 550, font_size: 31, color: '#111111' },
  set_symbol: { x: 692, y: 620, size: 41 },
  oracle_box: { x: 56, y: 663, w: 638, h: 303, font_size: 30, color: '#111111' },
  pt_text: { x: 648, y: 970, font_size: 38, color: '#111111' },
  artist: { x: 47, y: 1022, font_size: 18, color: '#ffffff' },
  // Adventure spell (card.adventure): left page of the adventure textbox.
  adventure_title: { x: 60, y: 694, max_w: 240, font_size: 28, color: '#111111' },
  adventure_mana_cost: { x: 362, y: 692, size: 26 },
  adventure_type_line: { x: 60, y: 742, max_w: 290, font_size: 25, color: '#ffffff' },
  adventure_oracle_box: { x: 58, y: 764, w: 306, h: 196, font_size: 26, color: '#111111' },
};

const ADVENTURE_KEYS = ['adventure_title', 'adventure_mana_cost', 'adventure_type_line', 'adventure_oracle_box'];
const TEXT_KEYS = ['mana_cost', 'title', 'official_title', 'set_symbol', 'type_line', 'pt_text', 'oracle_box', 'artist', ...ADVENTURE_KEYS];

let selectedElementKey = null;
let activeCropLayerKey = null;
const CARD_CENTER_X = 375;
const CARD_CENTER_Y = 525;
const CENTER_SNAP_TOL = 5;
let activeCenterGuides = { x: false, y: false, xLabel: '', yLabel: '' };
let rulerCursorPos = { x: null, y: null };
let previewZoom = 1.0;

function applyPreviewZoom(nextZoom) {
  previewZoom = Math.max(0.5, Math.min(3.0, Math.round(nextZoom * 20) / 20));
  const slot = document.querySelector('.cb-ruler-canvas-slot');
  const pCanvas = document.getElementById('cb-project-canvas');
  const lCanvas = document.getElementById('card-canvas');
  const corner = document.querySelector('.cb-ruler-corner');
  const zoomLbl = document.getElementById('cb-zoom-pct-label');
  if (zoomLbl) zoomLbl.textContent = `${Math.round(previewZoom * 100)}%`;
  if (corner) {
    corner.textContent = Math.abs(previewZoom - 1.0) < 0.01 ? 'mm' : `${Math.round(previewZoom * 100)}%`;
    corner.title = `MTG card 63.5×88.9 mm · Zoom ${Math.round(previewZoom * 100)}% (Ctrl+Scroll to zoom, click or Ctrl+0 to reset)`;
    corner.style.cursor = 'pointer';
  }
  [pCanvas, lCanvas].forEach((c) => {
    if (!c) return;
    if (Math.abs(previewZoom - 1.0) < 0.01) {
      c.style.width = '';
      c.style.maxHeight = '';
    } else {
      const baseH = Math.min(window.innerHeight * 0.72, 760);
      const targetH = Math.round(baseH * previewZoom);
      const targetW = Math.round(targetH * (750 / 1050));
      c.style.maxHeight = 'none';
      c.style.maxWidth = 'none';
      c.style.width = `${targetW}px`;
      c.style.height = `${targetH}px`;
    }
  });
  if (slot) slot.style.overflow = 'visible';
  requestAnimationFrame(() => {
    drawPreviewRulers();
    paintStageOverlay(getActiveCard());
  });
}

function snapBoxToCenter(box, allowSnap = true) {
  const res = { x: box.x, y: box.y, w: box.w, h: box.h, snapX: false, snapY: false, xLabel: '', yLabel: '' };
  if (!allowSnap) return res;
  const cx = box.x + box.w / 2;
  const cy = box.y + box.h / 2;
  if (Math.abs(cx - CARD_CENTER_X) <= CENTER_SNAP_TOL) {
    res.x = Math.round(CARD_CENTER_X - box.w / 2);
    res.snapX = true;
    res.xLabel = '50% Center';
  } else if (Math.abs(box.x - CARD_CENTER_X) <= CENTER_SNAP_TOL) {
    res.x = CARD_CENTER_X;
    res.snapX = true;
    res.xLabel = '50% Split';
  } else if (Math.abs(box.x + box.w - CARD_CENTER_X) <= CENTER_SNAP_TOL) {
    res.x = Math.round(CARD_CENTER_X - box.w);
    res.snapX = true;
    res.xLabel = '50% Split';
  }

  if (Math.abs(cy - CARD_CENTER_Y) <= CENTER_SNAP_TOL) {
    res.y = Math.round(CARD_CENTER_Y - box.h / 2);
    res.snapY = true;
    res.yLabel = '50% Center';
  } else if (Math.abs(box.y - CARD_CENTER_Y) <= CENTER_SNAP_TOL) {
    res.y = CARD_CENTER_Y;
    res.snapY = true;
    res.yLabel = '50% Split';
  } else if (Math.abs(box.y + box.h - CARD_CENTER_Y) <= CENTER_SNAP_TOL) {
    res.y = Math.round(CARD_CENTER_Y - box.h);
    res.snapY = true;
    res.yLabel = '50% Split';
  }
  return res;
}

function snapResizeEdgesToCenter(box, handle, allowSnap = true) {
  const res = { x: box.x, y: box.y, w: box.w, h: box.h, snapX: false, snapY: false, xLabel: '', yLabel: '' };
  if (!allowSnap || !handle) return res;
  if (handle.includes('e')) {
    if (Math.abs((res.x + res.w) - CARD_CENTER_X) <= CENTER_SNAP_TOL) {
      res.w = Math.max(16, CARD_CENTER_X - res.x);
      res.snapX = true;
      res.xLabel = '50% Split';
    } else if (Math.abs((res.x + res.w / 2) - CARD_CENTER_X) <= CENTER_SNAP_TOL) {
      res.w = Math.max(16, Math.round((CARD_CENTER_X - res.x) * 2));
      res.snapX = true;
      res.xLabel = '50% Center';
    }
  } else if (handle.includes('w')) {
    const right = res.x + res.w;
    if (Math.abs(res.x - CARD_CENTER_X) <= CENTER_SNAP_TOL) {
      res.x = CARD_CENTER_X;
      res.w = Math.max(16, right - CARD_CENTER_X);
      res.snapX = true;
      res.xLabel = '50% Split';
    } else if (Math.abs((res.x + res.w / 2) - CARD_CENTER_X) <= CENTER_SNAP_TOL) {
      res.w = Math.max(16, Math.round((right - CARD_CENTER_X) * 2));
      res.x = right - res.w;
      res.snapX = true;
      res.xLabel = '50% Center';
    }
  }
  if (handle.includes('s')) {
    if (Math.abs((res.y + res.h) - CARD_CENTER_Y) <= CENTER_SNAP_TOL) {
      res.h = Math.max(16, CARD_CENTER_Y - res.y);
      res.snapY = true;
      res.yLabel = '50% Split';
    } else if (Math.abs((res.y + res.h / 2) - CARD_CENTER_Y) <= CENTER_SNAP_TOL) {
      res.h = Math.max(16, Math.round((CARD_CENTER_Y - res.y) * 2));
      res.snapY = true;
      res.yLabel = '50% Center';
    }
  } else if (handle.includes('n')) {
    const bottom = res.y + res.h;
    if (Math.abs(res.y - CARD_CENTER_Y) <= CENTER_SNAP_TOL) {
      res.y = CARD_CENTER_Y;
      res.h = Math.max(16, bottom - CARD_CENTER_Y);
      res.snapY = true;
      res.yLabel = '50% Split';
    } else if (Math.abs((res.y + res.h / 2) - CARD_CENTER_Y) <= CENTER_SNAP_TOL) {
      res.h = Math.max(16, Math.round((bottom - CARD_CENTER_Y) * 2));
      res.y = bottom - res.h;
      res.snapY = true;
      res.yLabel = '50% Center';
    }
  }
  return res;
}

function drawPreviewRulers() {
  const topEl = document.getElementById('cb-ruler-top');
  const leftEl = document.getElementById('cb-ruler-left');
  const wsMain = document.getElementById('cb-workspace-main');
  const activeCanvas = (state.project && currentProjectFace())
    ? document.getElementById('cb-project-canvas')
    : document.getElementById('card-canvas');
  if (!topEl || !leftEl || !activeCanvas) return;
  const refRect = (wsMain || topEl).getBoundingClientRect();
  const cardRect = activeCanvas.getBoundingClientRect();
  const rw = Math.max(1, Math.round(refRect.width));
  const rh = Math.max(1, Math.round(wsMain ? refRect.height : leftEl.getBoundingClientRect().height));
  if (rw < 40 || rh < 40 || cardRect.width < 20 || cardRect.height < 20) return;

  const dpr = Math.min(window.devicePixelRatio || 1, 2);
  const CARD_W_MM = 63.5;
  const CARD_H_MM = 88.9;
  const pxPerMmX = cardRect.width / CARD_W_MM;
  const pxPerMmY = cardRect.height / CARD_H_MM;
  const originX = cardRect.left - refRect.left;
  const originY = cardRect.top - refRect.top;

  // Top horizontal ruler across full workspace (0 .. 63.5 mm anchored to card)
  if (topEl.width !== Math.round(rw * dpr) || topEl.height !== Math.round(22 * dpr)) {
    topEl.width = Math.round(rw * dpr);
    topEl.height = Math.round(22 * dpr);
  }
  const tctx = topEl.getContext('2d');
  tctx.save();
  tctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  tctx.clearRect(0, 0, rw, 22);

  // Subtle highlight over the card's [0 .. 63.5 mm] span
  const cardLeftClamped = Math.max(0, originX);
  const cardRightClamped = Math.min(rw, originX + cardRect.width);
  if (cardRightClamped > cardLeftClamped) {
    tctx.fillStyle = 'rgba(56, 189, 248, 0.11)';
    tctx.fillRect(cardLeftClamped, 0, cardRightClamped - cardLeftClamped, 22);
  }

  tctx.font = '9px sans-serif';
  tctx.textBaseline = 'top';
  const minIdxX = Math.floor((-originX / pxPerMmX) / 2.5) - 1;
  const maxIdxX = Math.ceil(((rw - originX) / pxPerMmX) / 2.5) + 1;
  for (let idx = minIdxX; idx <= maxIdxX; idx++) {
    const mm = idx * 2.5;
    const x = Math.round(originX + mm * pxPerMmX) + 0.5;
    if (x < -10 || x > rw + 10) continue;
    const isMajor = idx % 4 === 0;
    const isMid = idx % 2 === 0;
    const inCard = mm >= -0.01 && mm <= CARD_W_MM + 0.01;
    tctx.strokeStyle = isMajor
      ? (inCard ? 'rgba(226, 232, 240, 0.85)' : 'rgba(148, 163, 184, 0.52)')
      : (inCard ? 'rgba(148, 163, 184, 0.45)' : 'rgba(148, 163, 184, 0.25)');
    tctx.lineWidth = 1;
    tctx.beginPath();
    tctx.moveTo(x, 22);
    tctx.lineTo(x, isMajor ? 10 : (isMid ? 14 : 17));
    tctx.stroke();
    if (isMajor) {
      tctx.fillStyle = inCard ? 'rgba(241, 245, 249, 0.92)' : 'rgba(148, 163, 184, 0.68)';
      tctx.fillText(String(Math.round(mm)), x + 2, 2);
    }
  }
  // Card edge markers (0 mm & 63.5 mm) + 50% midpoint (31.75 mm)
  [originX, originX + cardRect.width].forEach((bx) => {
    if (bx >= 0 && bx <= rw) {
      const rx = Math.round(bx) + 0.5;
      tctx.strokeStyle = 'rgba(56, 189, 248, 0.75)';
      tctx.lineWidth = 1;
      tctx.beginPath();
      tctx.moveTo(rx, 0);
      tctx.lineTo(rx, 22);
      tctx.stroke();
    }
  });
  const midX = Math.round(originX + cardRect.width / 2) + 0.5;
  if (midX >= 0 && midX <= rw) {
    tctx.strokeStyle = '#ec4899';
    tctx.lineWidth = 1.5;
    tctx.beginPath();
    tctx.moveTo(midX, 0);
    tctx.lineTo(midX, 22);
    tctx.stroke();
  }
  if (rulerCursorPos.x !== null) {
    const cx = originX + (rulerCursorPos.x / 750) * cardRect.width;
    if (cx >= 0 && cx <= rw) {
      tctx.fillStyle = '#38bdf8';
      tctx.fillRect(cx - 1, 0, 2, 22);
    }
  }
  tctx.restore();

  // Left vertical ruler across full workspace (0 .. 88.9 mm anchored to card)
  if (leftEl.width !== Math.round(22 * dpr) || leftEl.height !== Math.round(rh * dpr)) {
    leftEl.width = Math.round(22 * dpr);
    leftEl.height = Math.round(rh * dpr);
  }
  const lctx = leftEl.getContext('2d');
  lctx.save();
  lctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  lctx.clearRect(0, 0, 22, rh);

  const cardTopClamped = Math.max(0, originY);
  const cardBotClamped = Math.min(rh, originY + cardRect.height);
  if (cardBotClamped > cardTopClamped) {
    lctx.fillStyle = 'rgba(56, 189, 248, 0.11)';
    lctx.fillRect(0, cardTopClamped, 22, cardBotClamped - cardTopClamped);
  }

  lctx.font = '9px sans-serif';
  lctx.textBaseline = 'top';
  const minIdxY = Math.floor((-originY / pxPerMmY) / 2.5) - 1;
  const maxIdxY = Math.ceil(((rh - originY) / pxPerMmY) / 2.5) + 1;
  for (let idx = minIdxY; idx <= maxIdxY; idx++) {
    const mm = idx * 2.5;
    const y = Math.round(originY + mm * pxPerMmY) + 0.5;
    if (y < -10 || y > rh + 10) continue;
    const isMajor = idx % 4 === 0;
    const isMid = idx % 2 === 0;
    const inCard = mm >= -0.01 && mm <= CARD_H_MM + 0.01;
    lctx.strokeStyle = isMajor
      ? (inCard ? 'rgba(226, 232, 240, 0.85)' : 'rgba(148, 163, 184, 0.52)')
      : (inCard ? 'rgba(148, 163, 184, 0.45)' : 'rgba(148, 163, 184, 0.25)');
    lctx.lineWidth = 1;
    lctx.beginPath();
    lctx.moveTo(22, y);
    lctx.lineTo(isMajor ? 10 : (isMid ? 14 : 17), y);
    lctx.stroke();
    if (isMajor) {
      const labelStr = String(Math.round(mm));
      lctx.save();
      lctx.translate(2, y + 2);
      lctx.rotate(-Math.PI / 2);
      lctx.fillStyle = inCard ? 'rgba(241, 245, 249, 0.92)' : 'rgba(148, 163, 184, 0.68)';
      lctx.fillText(labelStr, -lctx.measureText(labelStr).width - 2, 0);
      lctx.restore();
    }
  }
  [originY, originY + cardRect.height].forEach((by) => {
    if (by >= 0 && by <= rh) {
      const ry = Math.round(by) + 0.5;
      lctx.strokeStyle = 'rgba(56, 189, 248, 0.75)';
      lctx.lineWidth = 1;
      lctx.beginPath();
      lctx.moveTo(0, ry);
      lctx.lineTo(22, ry);
      lctx.stroke();
    }
  });
  const midY = Math.round(originY + cardRect.height / 2) + 0.5;
  if (midY >= 0 && midY <= rh) {
    lctx.strokeStyle = '#ec4899';
    lctx.lineWidth = 1.5;
    lctx.beginPath();
    lctx.moveTo(0, midY);
    lctx.lineTo(22, midY);
    lctx.stroke();
  }
  if (rulerCursorPos.y !== null) {
    const cy = originY + (rulerCursorPos.y / 1050) * cardRect.height;
    if (cy >= 0 && cy <= rh) {
      lctx.fillStyle = '#38bdf8';
      lctx.fillRect(0, cy - 1, 22, 2);
    }
  }
  lctx.restore();
}
let hoveredElementKey = null;
let dragState = null;
const HANDLE_SIZE = 10;

function ensureCardLayout(card) {
  if (!card) return DEFAULT_LAYOUT;
  card.layout = card.layout || {};
  for (const [k, def] of Object.entries(DEFAULT_LAYOUT)) {
    card.layout[k] = { ...def, ...(card.layout[k] || {}) };
  }
  return card.layout;
}

// Applies a per-style layout patch to a card.
function applyStyleLayoutPatch(card, data) {
  if (!card || !data) return;
  const L = ensureCardLayout(card);
  for (const [k, fields] of Object.entries(data.layout_patch || {})) {
    L[k] = { ...(L[k] || {}), ...fields };
  }
  const defaultOrder = ['background', 'art', 'pinlines', 'name_box', 'crown', 'border', 'pt_box'];
  const order = (card.layer_order || defaultOrder).filter((k) => k !== 'art');
  const bgIdx = order.indexOf('background');
  if (bgIdx !== -1) {
    order.splice(data.art_below_frame ? bgIdx : bgIdx + 1, 0, 'art');
    card.layer_order = order;
  }
}

function drawSingleShape(targetCtx, s, opOverride = undefined) {
  if (!s) return;
  const op = opOverride !== undefined
    ? Math.max(0, Math.min(1, Number(opOverride)))
    : (s.opacity !== undefined ? Math.max(0, Math.min(1, Number(s.opacity))) : 0.55);
  if (op <= 0.001) return;
  targetCtx.save();
  targetCtx.globalAlpha = op;
  targetCtx.fillStyle = s.color || '#000000';
  if (s.type === 'circle') {
    targetCtx.beginPath();
    targetCtx.ellipse(
      s.x + s.w / 2,
      s.y + s.h / 2,
      Math.max(1, s.w / 2),
      Math.max(1, s.h / 2),
      0,
      0,
      Math.PI * 2
    );
    targetCtx.fill();
  } else if (s.type === 'rounded') {
    const r = Math.min(Math.max(0, Number(s.radius ?? 14)), s.w / 2, s.h / 2);
    targetCtx.beginPath();
    targetCtx.roundRect(s.x, s.y, s.w, s.h, r);
    targetCtx.fill();
  } else {
    targetCtx.fillRect(s.x, s.y, s.w, s.h);
  }
  targetCtx.restore();
}

function drawOverlayShapes(targetCtx, card) {
  if (!Array.isArray(card.shapes) || card.shapes.length === 0) return;
  const orderSet = new Set(Array.isArray(card.layer_order) ? card.layer_order : []);
  const hidden = Array.isArray(card.hidden_layers)
    ? Object.fromEntries(card.hidden_layers.map((k) => [k, true]))
    : (card.hidden_layers || {});
  card.shapes.forEach((s) => {
    const key = `shape:${s.id}`;
    if (orderSet.has(key) || hidden[key]) return;
    drawSingleShape(targetCtx, s);
  });
}

function renderShapesList(card) {
  const shapesListEl = document.getElementById('cb-shapes-list');
  if (!shapesListEl) return;
  shapesListEl.innerHTML = '';
  if (!card) return;
  const shapes = Array.isArray(card.shapes) ? card.shapes : [];
  if (!shapes.length) {
    shapesListEl.innerHTML = '<div style="font-size:11px; color:var(--text-muted);">No boxes added.</div>';
    return;
  }

  const labelMap = { rect: 'Rectangle', rounded: 'Rounded', circle: 'Circle' };
  shapes.forEach((s, idx) => {
    const item = document.createElement('div');
    const key = `shape:${s.id}`;
    item.style.cssText = `padding:6px 8px; border:1px solid ${selectedElementKey === key ? 'var(--accent)' : 'var(--border)'}; border-radius:6px; background:var(--surface); display:flex; flex-direction:column; gap:4px;`;
    const opPct = Math.round((s.opacity ?? 0.55) * 100);
    const radVal = Math.round(s.radius ?? 14);
    item.innerHTML = `
      <div class="row-between" style="cursor:pointer;" data-act="select">
        <span style="font-size:11.5px; font-weight:600;">${labelMap[s.type] || 'Forma'} #${idx + 1}</span>
        <div class="row" style="gap:4px;">
          <input type="color" class="cb-shape-color" value="${s.color || '#000000'}" title="Solid color" style="width:24px; height:20px; border:none; background:none; cursor:pointer;">
          <button type="button" class="btn btn-sm cb-shape-dup" title="Duplicate component" style="padding:2px 6px; font-size:11px;">⧉</button>
          <button type="button" class="btn btn-sm cb-shape-del" title="Delete" style="padding:2px 6px; font-size:11px;">✕</button>
        </div>
      </div>
      <div class="row" style="font-size:10.5px;">
        <span style="min-width:48px; color:var(--text-muted);">Opacity</span>
        <input type="range" class="cb-shape-op" min="0" max="1" step="0.05" value="${s.opacity ?? 0.55}" style="flex:1;">
        <span class="cb-shape-op-val" style="min-width:32px; text-align:right;">${opPct}%</span>
      </div>
      ${s.type === 'rounded' ? `
      <div class="row" style="font-size:10.5px;">
        <span style="min-width:48px; color:var(--text-muted);">Radius</span>
        <input type="range" class="cb-shape-rad" min="0" max="60" step="2" value="${radVal}" style="flex:1;">
        <span class="cb-shape-rad-val" style="min-width:32px; text-align:right;">${radVal}px</span>
      </div>` : ''}
    `;

    item.querySelector('[data-act="select"]').addEventListener('click', (e) => {
      if (e.target.closest('input, button')) return;
      selectedElementKey = key;
      renderShapesList(card);
      renderCardCanvas(card);
    });

    item.querySelector('.cb-shape-color').addEventListener('input', (e) => {
      s.color = e.target.value;
      scheduleRender(card);
      persistState(true);
    });

    const opIn = item.querySelector('.cb-shape-op');
    const opValEl = item.querySelector('.cb-shape-op-val');
    opIn.addEventListener('input', () => {
      s.opacity = Math.max(0, Math.min(1, parseFloat(opIn.value) || 0));
      opValEl.textContent = Math.round(s.opacity * 100) + '%';
      scheduleRender(card);
      persistState(true);
    });

    const radIn = item.querySelector('.cb-shape-rad');
    const radValEl = item.querySelector('.cb-shape-rad-val');
    if (radIn) {
      radIn.addEventListener('input', () => {
        s.radius = Math.max(0, Math.min(60, parseInt(radIn.value, 10) || 0));
        radValEl.textContent = s.radius + 'px';
        renderCardCanvas(card);
        persistState(true);
      });
    }

    item.querySelector('.cb-shape-dup').addEventListener('click', () => {
      pushUndoState(card);
      const clone = JSON.parse(JSON.stringify(s));
      clone.id = 's_' + Date.now() + '_' + (++_shapeSeq);
      clone.x = Math.min(700, (clone.x || 56) + 18);
      clone.y = Math.min(980, (clone.y || 650) + 18);
      card.shapes.push(clone);
      selectedElementKey = `shape:${clone.id}`;
      renderShapesList(card);
      scheduleRender(card);
      persistState(true);
      showToast('Component duplicated');
    });

    item.querySelector('.cb-shape-del').addEventListener('click', () => {
      pushUndoState(card);
      card.shapes.splice(idx, 1);
      if (selectedElementKey === key) selectedElementKey = null;
      renderShapesList(card);
      scheduleRender(card);
      persistState(true);
    });

    shapesListEl.appendChild(item);
  });
}

let _shapeSeq = 0;
function addOverlayShape(type) {
  const card = getActiveCard();
  if (!card) return;
  pushUndoState(card);
  if (!Array.isArray(card.shapes)) card.shapes = [];
  const id = 's_' + Date.now() + '_' + (++_shapeSeq);
  card.shapes.push({
    id,
    type,
    x: 56,
    y: 650,
    w: 638,
    h: 316,
    color: '#000000',
    opacity: 0.55,
    radius: type === 'rounded' ? 16 : 0,
  });
  selectedElementKey = `shape:${id}`;
  renderShapesList(card);
  renderCardCanvas(card);
  persistState(true);
}

function getInteractiveRegions(card) {
  const L = ensureCardLayout(card);
  const regions = [];

  if (!card.hide_card_text) {
  const manaTokens = (card.mana_cost || '').match(/\{[^}]+\}/g) || [];
  const manaCount = Math.max(1, manaTokens.length);
  const manaStep = (L.mana_cost.size || 28) + 5;
  const manaW = manaCount * manaStep;
  const manaH = (L.mana_cost.size || 28) * 1.15;
  regions.push({
    key: 'mana_cost',
    label: 'Mana Cost',
    x: L.mana_cost.x - manaW,
    y: L.mana_cost.y - (L.mana_cost.size || 28) * 0.88,
    w: manaW,
    h: manaH,
    resizable: true,
  });

  const toEff = resolveTitleAndOfficialLayout(card, currentProjectFace());
  const tEff = toEff.title;

  regions.push({
    key: 'title',
    label: 'Title',
    x: tEff.x,
    y: tEff.y - (tEff.font_size || 32) * 0.9,
    w: tEff.max_w || 470,
    h: (tEff.font_size || 32) * 1.15,
    resizable: true,
  });

  if (toEff.official) {
    const oEff = toEff.official;
    regions.push({
      key: 'official_title',
      label: 'Original Name',
      x: oEff.x,
      y: oEff.y - (oEff.font_size || 20) * 0.9,
      w: oEff.max_w || 490,
      h: (oEff.font_size || 20) * 1.15,
      resizable: true,
    });
  }

  if (!L.set_symbol.hidden) {
    const setSize = L.set_symbol.size || 32;
    const setY = L.set_symbol.y ?? 620;
    regions.push({
      key: 'set_symbol',
      label: 'Set Symbol',
      x: L.set_symbol.x - setSize * 1.15,
      y: setY - setSize * 0.75,
      w: setSize * 1.2,
      h: setSize * 1.15,
      resizable: true,
    });
  }

  regions.push({
    key: 'type_line',
    label: 'Type Line',
    x: L.type_line.x,
    y: L.type_line.y - (L.type_line.font_size || 27) * 0.9,
    w: L.type_line.max_w || 520,
    h: (L.type_line.font_size || 27) * 1.15,
    resizable: true,
  });

  if (card.power !== null && card.power !== undefined && String(card.power).trim() !== '') {
    const ptFontSize = L.pt_text.font_size || 34;
    const ptTextW = 90;
    const ptTextH = ptFontSize * 1.2;
    regions.push({
      key: 'pt_text',
      label: 'P/T',
      x: L.pt_text.x - ptTextW / 2,
      y: L.pt_text.y - ptTextH / 2,
      w: ptTextW,
      h: ptTextH,
      resizable: true,
    });
  }

  if (!L.oracle_box.hidden) {
    regions.push({
      key: 'oracle_box',
      label: 'Oracle Text',
      x: L.oracle_box.x,
      y: L.oracle_box.y,
      w: L.oracle_box.w,
      h: L.oracle_box.h,
      resizable: true,
    });
  }

  if (card.adventure) {
    const A = card.adventure;
    const at = L.adventure_title;
    regions.push({
      key: 'adventure_title', label: 'Adventure Title',
      x: at.x, y: at.y - at.font_size * 0.9, w: at.max_w, h: at.font_size * 1.15, resizable: true,
    });
    const advMana = (A.mana_cost || '').match(/\{[^}]+\}/g) || [];
    const am = L.adventure_mana_cost;
    const amW = Math.max(1, advMana.length) * (am.size + 5);
    regions.push({
      key: 'adventure_mana_cost', label: 'Adventure Mana Cost',
      x: am.x - amW, y: am.y - am.size * 0.88, w: amW, h: am.size * 1.15, resizable: true,
    });
    const aty = L.adventure_type_line;
    regions.push({
      key: 'adventure_type_line', label: 'Adventure Type Line',
      x: aty.x, y: aty.y - aty.font_size * 0.9, w: aty.max_w, h: aty.font_size * 1.15, resizable: true,
    });
    if (!L.adventure_oracle_box.hidden) {
      const ao = L.adventure_oracle_box;
      regions.push({ key: 'adventure_oracle_box', label: 'Adventure Text', x: ao.x, y: ao.y, w: ao.w, h: ao.h, resizable: true });
    }
  }

  const artistRegion = (state.project && currentProjectFace())
    ? collectorArtistBox(card)
    : {
        x: L.artist.x,
        y: L.artist.y - (L.artist.font_size || 16) * 0.9,
        w: 260,
        h: (L.artist.font_size || 16) * 1.25,
      };
  regions.push({
    key: 'artist',
    label: 'Artist',
    ...artistRegion,
    resizable: true,
  });
  }

  if (Array.isArray(card.shapes)) {
    card.shapes.forEach((s, i) => {
      regions.push({
        key: `shape:${s.id}`,
        label: `Box #${i + 1}`,
        x: s.x,
        y: s.y,
        w: s.w,
        h: s.h,
        resizable: true,
      });
    });
  }

  regions.push({
    key: 'art',
    label: 'Artwork (Alt+Drag to Pan)',
    x: L.art.x,
    y: L.art.y,
    w: L.art.w,
    h: L.art.h,
    resizable: true,
  });

  return regions;
}

function getHandlesForRegion(r) {
  if (!r || !r.resizable) return [];
  const cx = r.x + r.w / 2;
  const cy = r.y + r.h / 2;
  return [
    { id: 'nw', x: r.x, y: r.y, cursor: 'nwse-resize' },
    { id: 'n', x: cx, y: r.y, cursor: 'ns-resize' },
    { id: 'ne', x: r.x + r.w, y: r.y, cursor: 'nesw-resize' },
    { id: 'e', x: r.x + r.w, y: cy, cursor: 'ew-resize' },
    { id: 'se', x: r.x + r.w, y: r.y + r.h, cursor: 'nwse-resize' },
    { id: 's', x: cx, y: r.y + r.h, cursor: 'ns-resize' },
    { id: 'sw', x: r.x, y: r.y + r.h, cursor: 'nesw-resize' },
    { id: 'w', x: r.x, y: cy, cursor: 'ew-resize' },
  ];
}

function drawInteractiveOverlays(targetCtx, card, viewBounds = null) {
  const interactiveCheck = document.getElementById('cb-interactive-mode');
  if (!interactiveCheck || !interactiveCheck.checked || !card) return;
  const vb = viewBounds || { minX: -2000, minY: -2000, maxX: 2750, maxY: 3050 };
  const regions = getInteractiveRegions(card);

  regions.forEach((r) => {
    const isSelected = r.key === selectedElementKey;
    const isHovered = r.key === hoveredElementKey;
    if (!isSelected && !isHovered) return;

    targetCtx.save();
    targetCtx.strokeStyle = isSelected ? '#3b82f6' : 'rgba(59, 130, 246, 0.65)';
    targetCtx.lineWidth = isSelected ? 2.5 : 1.5;
    targetCtx.setLineDash(isSelected ? [] : [6, 4]);
    targetCtx.strokeRect(r.x, r.y, r.w, r.h);

    targetCtx.setLineDash([]);
    targetCtx.font = 'bold 12px sans-serif';
    const tagText = r.label;
    const textW = targetCtx.measureText(tagText).width + 10;
    const tagY = Math.max(vb.minY, r.y - 21);
    const tagX = Math.max(vb.minX, Math.min(vb.maxX - textW, r.x));
    targetCtx.fillStyle = isSelected ? '#2563eb' : 'rgba(37, 99, 235, 0.85)';
    targetCtx.beginPath();
    targetCtx.roundRect(tagX, tagY, textW, 18, 3);
    targetCtx.fill();
    targetCtx.fillStyle = '#ffffff';
    targetCtx.textAlign = 'left';
    targetCtx.textBaseline = 'middle';
    targetCtx.fillText(tagText, tagX + 5, tagY + 9);

    if (isSelected) {
      getHandlesForRegion(r).forEach((h) => {
        targetCtx.fillStyle = '#ffffff';
        targetCtx.strokeStyle = '#1d4ed8';
        targetCtx.lineWidth = 2;
        targetCtx.fillRect(h.x - HANDLE_SIZE / 2, h.y - HANDLE_SIZE / 2, HANDLE_SIZE, HANDLE_SIZE);
        targetCtx.strokeRect(h.x - HANDLE_SIZE / 2, h.y - HANDLE_SIZE / 2, HANDLE_SIZE, HANDLE_SIZE);
      });
    }
    targetCtx.restore();
  });

  // Show visual outline + badge when a frame component (or duplicate) is selected via click / Ctrl+Click
  if (selectedElementKey && !regions.some((r) => r.key === selectedElementKey) && selectedElementKey !== activeCropLayerKey) {
    const face = currentProjectFace();
    const cropR = card.layer_crops?.[selectedElementKey];
    const box = (cropR && cropR.w > 0 && cropR.h > 0)
      ? cropR
      : getDefaultLayerCropRect(selectedElementKey, card, face);
    if (box && box.w > 0 && box.h > 0) {
      targetCtx.save();
      targetCtx.strokeStyle = '#38bdf8';
      targetCtx.lineWidth = 2;
      targetCtx.setLineDash([7, 4]);
      targetCtx.strokeRect(box.x, box.y, box.w, box.h);
      targetCtx.setLineDash([]);
      targetCtx.font = 'bold 12px sans-serif';
      const lbl = getLayerDisplayLabel(selectedElementKey, card);
      const tw = targetCtx.measureText(lbl).width + 12;
      const ty = Math.max(vb.minY, box.y - 22);
      const tx = Math.max(vb.minX, Math.min(vb.maxX - tw, box.x));
      targetCtx.fillStyle = '#0284c7';
      targetCtx.beginPath();
      targetCtx.roundRect(tx, ty, tw, 18, 3);
      targetCtx.fill();
      targetCtx.fillStyle = '#ffffff';
      targetCtx.textAlign = 'left';
      targetCtx.textBaseline = 'middle';
      targetCtx.fillText(lbl, tx + 6, ty + 9);
      targetCtx.restore();
    }
  }

  // Active live on-canvas Layer Crop Box (amber handles + subtle outside dim)
  if (activeCropLayerKey && card.layer_crops?.[activeCropLayerKey]) {
    const c = card.layer_crops[activeCropLayerKey];
    if (c.w > 0 && c.h > 0) {
      targetCtx.save();
      // Dim outside crop region over card using evenodd fill
      targetCtx.fillStyle = 'rgba(0, 0, 0, 0.28)';
      targetCtx.beginPath();
      targetCtx.rect(0, 0, 750, 1050);
      targetCtx.rect(c.x, c.y, c.w, c.h);
      targetCtx.fill('evenodd');

      targetCtx.strokeStyle = '#f59e0b';
      targetCtx.lineWidth = 2.5;
      targetCtx.setLineDash([8, 4]);
      targetCtx.strokeRect(c.x, c.y, c.w, c.h);
      targetCtx.setLineDash([]);

      targetCtx.font = 'bold 12px sans-serif';
      const lbl = `Crop: ${getLayerDisplayLabel(activeCropLayerKey, card)} (Esc to finish)`;
      const tw = targetCtx.measureText(lbl).width + 12;
      const ty = Math.max(vb.minY, c.y - 22);
      const tx = Math.max(vb.minX, Math.min(vb.maxX - tw, c.x));
      targetCtx.fillStyle = '#d97706';
      targetCtx.beginPath();
      targetCtx.roundRect(tx, ty, tw, 19, 3);
      targetCtx.fill();
      targetCtx.fillStyle = '#ffffff';
      targetCtx.textAlign = 'left';
      targetCtx.textBaseline = 'middle';
      targetCtx.fillText(lbl, tx + 6, ty + 10);

      getHandlesForRegion({ ...c, resizable: true }).forEach((h) => {
        targetCtx.fillStyle = '#fef3c7';
        targetCtx.strokeStyle = '#b45309';
        targetCtx.lineWidth = 2;
        targetCtx.fillRect(h.x - HANDLE_SIZE / 2, h.y - HANDLE_SIZE / 2, HANDLE_SIZE, HANDLE_SIZE);
        targetCtx.strokeRect(h.x - HANDLE_SIZE / 2, h.y - HANDLE_SIZE / 2, HANDLE_SIZE, HANDLE_SIZE);
      });
      targetCtx.restore();
    }
  }

  // Smart 50% Center Alignment Guides (automatic midpoint detection)
  let showCenterX = activeCenterGuides.x;
  let showCenterY = activeCenterGuides.y;
  let xGuideText = activeCenterGuides.xLabel || '50% · 31.75 mm';
  let yGuideText = activeCenterGuides.yLabel || '50% · 44.45 mm';
  if (!showCenterX && !showCenterY && (activeCropLayerKey || selectedElementKey)) {
    const targetBox = activeCropLayerKey
      ? card.layer_crops?.[activeCropLayerKey]
      : (regions.find((r) => r.key === selectedElementKey) || card.layer_crops?.[selectedElementKey]);
    if (targetBox && targetBox.w > 0 && targetBox.h > 0) {
      if (Math.abs((targetBox.x + targetBox.w / 2) - CARD_CENTER_X) <= 1 || Math.abs(targetBox.x - CARD_CENTER_X) <= 1 || Math.abs((targetBox.x + targetBox.w) - CARD_CENTER_X) <= 1) {
        showCenterX = true;
        xGuideText = Math.abs((targetBox.x + targetBox.w / 2) - CARD_CENTER_X) <= 1 ? '50% Center' : '50% Split';
      }
      if (Math.abs((targetBox.y + targetBox.h / 2) - CARD_CENTER_Y) <= 1 || Math.abs(targetBox.y - CARD_CENTER_Y) <= 1 || Math.abs((targetBox.y + targetBox.h) - CARD_CENTER_Y) <= 1) {
        showCenterY = true;
        yGuideText = Math.abs((targetBox.y + targetBox.h / 2) - CARD_CENTER_Y) <= 1 ? '50% Center' : '50% Split';
      }
    }
  }
  if (showCenterX) {
    targetCtx.save();
    targetCtx.strokeStyle = '#ec4899';
    targetCtx.lineWidth = 1.5;
    targetCtx.setLineDash([6, 4]);
    targetCtx.beginPath();
    targetCtx.moveTo(CARD_CENTER_X, 0);
    targetCtx.lineTo(CARD_CENTER_X, 1050);
    targetCtx.stroke();
    targetCtx.setLineDash([]);
    targetCtx.font = 'bold 11px sans-serif';
    const tw = targetCtx.measureText(xGuideText).width + 10;
    targetCtx.fillStyle = '#db2777';
    targetCtx.beginPath();
    targetCtx.roundRect(CARD_CENTER_X - tw / 2, 6, tw, 17, 3);
    targetCtx.fill();
    targetCtx.fillStyle = '#ffffff';
    targetCtx.textAlign = 'center';
    targetCtx.textBaseline = 'middle';
    targetCtx.fillText(xGuideText, CARD_CENTER_X, 14.5);
    targetCtx.restore();
  }
  if (showCenterY) {
    targetCtx.save();
    targetCtx.strokeStyle = '#ec4899';
    targetCtx.lineWidth = 1.5;
    targetCtx.setLineDash([6, 4]);
    targetCtx.beginPath();
    targetCtx.moveTo(0, CARD_CENTER_Y);
    targetCtx.lineTo(750, CARD_CENTER_Y);
    targetCtx.stroke();
    targetCtx.setLineDash([]);
    targetCtx.font = 'bold 11px sans-serif';
    const tw = targetCtx.measureText(yGuideText).width + 10;
    targetCtx.fillStyle = '#db2777';
    targetCtx.beginPath();
    targetCtx.roundRect(6, CARD_CENTER_Y - 21, tw, 17, 3);
    targetCtx.fill();
    targetCtx.fillStyle = '#ffffff';
    targetCtx.textAlign = 'left';
    targetCtx.textBaseline = 'middle';
    targetCtx.fillText(yGuideText, 11, CARD_CENTER_Y - 12.5);
    targetCtx.restore();
  }
}



function getIconGlyph(className, cache) {
  if (cache.has(className)) {
    const cached = cache.get(className);
    if (cached && cached.char) return cached;
  }
  const span = document.createElement('i');
  span.className = className;
  span.style.position = 'fixed';
  span.style.left = '-9999px';
  span.style.top = '-9999px';
  document.body.appendChild(span);

  const beforeStyle = window.getComputedStyle(span, '::before');
  const baseStyle = window.getComputedStyle(span);
  const content = beforeStyle.content;
  const fontFamily = beforeStyle.fontFamily && beforeStyle.fontFamily !== 'none'
    ? beforeStyle.fontFamily
    : baseStyle.fontFamily;

  document.body.removeChild(span);

  let char = '';
  if (content && content !== 'none' && content !== 'normal') {
    char = content.replace(/^["']|["']$/g, '');
    if (char.startsWith('\\')) {
      const code = parseInt(char.slice(1), 16);
      if (!Number.isNaN(code)) char = String.fromCodePoint(code);
    }
  }
  const result = { char, fontFamily };
  if (char) cache.set(className, result);
  return result;
}

function symbolToManaClass(sym) {
  const clean = sym.replace(/[{}]/g, '').toLowerCase().replace('/', '');
  if (clean === 't') return 'ms ms-tap';
  if (clean === 'q') return 'ms ms-untap';
  return `ms ms-${clean}`;
}

function getManaCircleColor(sym) {
  const s = sym.replace(/[{}]/g, '').toUpperCase();
  if (s.includes('W')) return '#f8f6d8';
  if (s.includes('U')) return '#c1d7e9';
  if (s.includes('B')) return '#bab1ab';
  if (s.includes('R')) return '#e49977';
  if (s.includes('G')) return '#a3c095';
  return '#cbc2bf';
}

function isLightColor(hex) {
  if (!hex) return false;
  const clean = hex.replace('#', '');
  if (clean.length < 6) return false;
  const r = parseInt(clean.slice(0, 2), 16);
  const g = parseInt(clean.slice(2, 4), 16);
  const b = parseInt(clean.slice(4, 6), 16);
  return (r * 299 + g * 587 + b * 114) / 1000 > 145;
}

function applyTextShadowIfLight(targetCtx, hexColor) {
  if (isLightColor(hexColor)) {
    targetCtx.shadowColor = 'rgba(0, 0, 0, 0.85)';
    targetCtx.shadowBlur = 3;
    targetCtx.shadowOffsetX = 1;
    targetCtx.shadowOffsetY = 1;
  } else {
    targetCtx.shadowColor = 'transparent';
    targetCtx.shadowBlur = 0;
    targetCtx.shadowOffsetX = 0;
    targetCtx.shadowOffsetY = 0;
  }
}

function drawManaCost(targetCtx, manaStr, rightX, baselineY, size) {
  if (!manaStr) return;
  const tokens = manaStr.match(/\{[^}]+\}/g) || [];
  const step = size + 5;
  let curX = rightX - size / 2;

  for (let i = tokens.length - 1; i >= 0; i--) {
    const sym = tokens[i];
    const svgUrl = resolveManaSymbolUrl(sym);
    const cachedImg = svgUrl ? imgCache.get(svgUrl) : null;
    if (svgUrl && !cachedImg) {
      loadCachedImage(svgUrl);
    }
    if (cachedImg) {
      targetCtx.save();
      targetCtx.beginPath();
      targetCtx.arc(curX - 1, baselineY - size * 0.32 + 2, size * 0.48, 0, Math.PI * 2);
      targetCtx.fillStyle = 'rgba(0,0,0,0.55)';
      targetCtx.fill();
      targetCtx.drawImage(cachedImg, curX - size / 2, baselineY - size * 0.82, size, size);
      targetCtx.restore();
      curX -= step;
      continue;
    }

    targetCtx.save();
    targetCtx.beginPath();
    targetCtx.arc(curX, baselineY - size * 0.32, size * 0.54, 0, Math.PI * 2);
    targetCtx.fillStyle = getManaCircleColor(sym);
    targetCtx.shadowColor = 'rgba(0,0,0,0.5)';
    targetCtx.shadowBlur = 3;
    targetCtx.shadowOffsetX = -1;
    targetCtx.shadowOffsetY = 2;
    targetCtx.fill();
    targetCtx.restore();

    targetCtx.save();
    targetCtx.fillStyle = '#111111';
    targetCtx.textAlign = 'center';
    targetCtx.textBaseline = 'middle';
    targetCtx.font = `bold ${Math.round(size * 0.65)}px "BelerenLocal", sans-serif`;
    targetCtx.fillText(sym.replace(/[{}]/g, ''), curX, baselineY - size * 0.3);
    targetCtx.restore();
    curX -= step;
  }
}

function drawSetSymbol(targetCtx, setCode, rarity, rightX, centerY, size) {
  const symUrl = resolveSetSymbolUrl(setCode, rarity);
  const cachedImg = symUrl ? imgCache.get(symUrl) : null;
  if (symUrl && !cachedImg) {
    loadCachedImage(symUrl);
  }
  if (cachedImg) {
    const iw = cachedImg.naturalWidth || cachedImg.width || size;
    const ih = cachedImg.naturalHeight || cachedImg.height || size;
    const scale = Math.min((size * 1.4) / iw, size / ih);
    const dw = Math.round(iw * scale);
    const dh = Math.round(ih * scale);
    targetCtx.drawImage(cachedImg, rightX - dw, centerY - Math.round(dh / 2), dw, dh);
    return;
  }
  const rarityColors = {
    common: '#111111',
    uncommon: '#8da2b0',
    rare: '#d4af37',
    mythic: '#e05a26',
  };
  const r = (rarity || 'common').toLowerCase();
  targetCtx.save();
  targetCtx.fillStyle = rarityColors[r] || '#111111';
  targetCtx.strokeStyle = r === 'common' ? '#ffffff' : '#111111';
  targetCtx.lineWidth = r === 'common' ? 2.5 : 3.5;
  targetCtx.lineJoin = 'round';
  targetCtx.textAlign = 'right';
  targetCtx.textBaseline = 'middle';
  targetCtx.font = `bold ${Math.round(size * 0.6)}px "BelerenLocal", serif`;
  targetCtx.fillText((setCode || 'MTG').toUpperCase(), rightX, centerY);
  targetCtx.restore();
}

function measureOracleBlockHeight(targetCtx, oracleText, flavorText, boxW, fontSize) {
  const lineHeight = Math.round(fontSize * 1.24);
  let totalH = 0;
  targetCtx.font = `${fontSize}px "MPlantinLocal", Georgia, serif`;
  const spaceW = targetCtx.measureText(' ').width;

  const paragraphs = (oracleText || '').split('\n').filter((p) => p.trim().length > 0);
  paragraphs.forEach((para) => {
    const words = para.trim().split(/\s+/);
    let lineW = 0;
    let lines = 1;
    words.forEach((word) => {
      const parts = word.split(/(\{[^}]+\})/g).filter(Boolean);
      let wordW = 0;
      parts.forEach((part) => {
        wordW += (part.startsWith('{') && part.endsWith('}'))
          ? fontSize * 0.9
          : targetCtx.measureText(part).width;
      });
      if (lineW + wordW > boxW && lineW > 0) {
        lines++;
        lineW = wordW + spaceW;
      } else {
        lineW += wordW + spaceW;
      }
    });
    totalH += lines * lineHeight + Math.round(lineHeight * 0.22);
  });

  if (flavorText && flavorText.trim()) {
    totalH += 14;
    targetCtx.font = `italic ${Math.round(fontSize * 0.92)}px "MPlantinLocal", Georgia, serif`;
    const fWords = flavorText.trim().split(/\s+/);
    let fLine = '';
    let fLines = 1;
    fWords.forEach((w) => {
      const test = fLine ? `${fLine} ${w}` : w;
      if (targetCtx.measureText(test).width > boxW) {
        fLines++;
        fLine = w;
      } else {
        fLine = test;
      }
    });
    totalH += fLines * Math.round(lineHeight * 0.92);
  }
  return totalH;
}

function drawRichOracleText(targetCtx, oracleText, flavorText, box) {
  oracleText = symbolizeInfinity(oracleText);
  let fontSize = box.font_size || 24;
  const textColor = box.color || '#111111';
  const maxW = box.w;
  const maxH = box.h;

  while (fontSize > 16 && measureOracleBlockHeight(targetCtx, oracleText, flavorText, maxW, fontSize) > maxH - 6) {
    fontSize -= 1;
  }

  const lineHeight = Math.round(fontSize * 1.24);
  const contentHeight = measureOracleBlockHeight(targetCtx, oracleText, flavorText, maxW, fontSize);
  const verticalOffset = Math.max(0, Math.floor((maxH - contentHeight) / 2));
  let curY = box.y + fontSize + verticalOffset;

  targetCtx.save();
  targetCtx.beginPath();
  targetCtx.rect(box.x - 2, box.y - 2, box.w + 4, box.h + 4);
  targetCtx.clip();
  targetCtx.textAlign = 'left';
  targetCtx.textBaseline = 'alphabetic';

  const paragraphs = (oracleText || '').split('\n').filter((p) => p.trim().length > 0);
  paragraphs.forEach((para) => {
    const words = para.trim().split(/\s+/);
    let lineTokens = [];
    let lineWidth = 0;

    function flushLine(tokens, y) {
      let x = box.x;
      tokens.forEach((tk) => {
        if (tk.type === 'mana') {
          const r = fontSize * 0.42;
          const cx = x + r;
          const cy = y - fontSize * 0.32;
          targetCtx.save();
          targetCtx.beginPath();
          targetCtx.arc(cx, cy, r, 0, Math.PI * 2);
          targetCtx.fillStyle = getManaCircleColor(tk.raw);
          targetCtx.fill();
          const g = getIconGlyph(symbolToManaClass(tk.raw), manaGlyphCache);
          targetCtx.fillStyle = '#111111';
          targetCtx.textAlign = 'center';
          targetCtx.textBaseline = 'middle';
          targetCtx.font = `${Math.round(fontSize * 0.64)}px ${g.fontFamily || 'Mana'}`;
          targetCtx.fillText(g.char || tk.raw.replace(/[{}]/g, ''), cx, cy);
          targetCtx.restore();
          x += tk.width;
        } else {
          targetCtx.save();
          targetCtx.font = `${fontSize}px "MPlantinLocal", Georgia, serif`;
          targetCtx.fillStyle = textColor;
          applyTextShadowIfLight(targetCtx, textColor);
          targetCtx.textAlign = 'left';
          targetCtx.textBaseline = 'alphabetic';
          targetCtx.fillText(tk.text, x, y);
          targetCtx.restore();
          x += tk.width;
        }
      });
    }

    targetCtx.font = `${fontSize}px "MPlantinLocal", Georgia, serif`;
    const spaceW = targetCtx.measureText(' ').width;

    words.forEach((word) => {
      const parts = word.split(/(\{[^}]+\})/g).filter(Boolean);
      const wordTokens = [];
      let wordW = 0;
      parts.forEach((part) => {
        if (part.startsWith('{') && part.endsWith('}')) {
          const w = fontSize * 0.9;
          wordTokens.push({ type: 'mana', raw: part, width: w });
          wordW += w;
        } else {
          targetCtx.font = `${fontSize}px "MPlantinLocal", Georgia, serif`;
          const w = targetCtx.measureText(part).width;
          wordTokens.push({ type: 'text', text: part, width: w });
          wordW += w;
        }
      });

      if (lineWidth + wordW > maxW && lineTokens.length > 0) {
        flushLine(lineTokens, curY);
        curY += lineHeight;
        lineTokens = [...wordTokens, { type: 'text', text: ' ', width: spaceW }];
        lineWidth = wordW + spaceW;
      } else {
        lineTokens.push(...wordTokens, { type: 'text', text: ' ', width: spaceW });
        lineWidth += wordW + spaceW;
      }
    });

    if (lineTokens.length > 0) {
      flushLine(lineTokens, curY);
      curY += Math.round(lineHeight * 1.22);
    }
  });

  if (flavorText && flavorText.trim()) {
    curY += 4;
    targetCtx.strokeStyle = isLightColor(textColor) ? 'rgba(255,255,255,0.28)' : 'rgba(0,0,0,0.22)';
    targetCtx.lineWidth = 1;
    targetCtx.beginPath();
    targetCtx.moveTo(box.x + 30, curY - fontSize * 0.68);
    targetCtx.lineTo(box.x + maxW - 30, curY - fontSize * 0.68);
    targetCtx.stroke();
    curY += 10;

    targetCtx.font = `italic ${Math.round(fontSize * 0.92)}px "MPlantinLocal", Georgia, serif`;
    targetCtx.fillStyle = textColor;
    applyTextShadowIfLight(targetCtx, textColor);
    targetCtx.textAlign = 'left';
    targetCtx.textBaseline = 'alphabetic';
    const fWords = flavorText.trim().split(/\s+/);
    let fLine = '';
    fWords.forEach((w) => {
      const test = fLine ? `${fLine} ${w}` : w;
      if (targetCtx.measureText(test).width > maxW) {
        targetCtx.fillText(fLine, box.x, curY);
        curY += Math.round(lineHeight * 0.92);
        fLine = w;
      } else {
        fLine = test;
      }
    });
    if (fLine) targetCtx.fillText(fLine, box.x, curY);
  }
  targetCtx.restore();
}

async function loadTransparentLayer(relPath, layerKey = '') {
  if (!relPath) return null;
  const cacheKey = `${layerKey}::${relPath}`;
  if (transparentLayerCache.has(cacheKey)) return transparentLayerCache.get(cacheKey);

  const img = await loadCachedImage(encodeAssetPath(relPath));
  if (!img) return null;

  const off = document.createElement('canvas');
  off.width = 750;
  off.height = 1050;
  const octx = off.getContext('2d', { willReadFrequently: true });

  const w = img.naturalWidth || img.width;
  const h = img.naturalHeight || img.height;
  const ratio = h ? w / h : 0;
  if (w < h && ratio >= 0.724 && ratio <= 0.742) {
    const bx = Math.round(w * (144.0 / 3288.0));
    const by = Math.round(h * (144.0 / 4488.0));
    octx.drawImage(img, bx, by, w - bx * 2, h - by * 2, 0, 0, 750, 1050);
  } else {
    octx.drawImage(img, 0, 0, 750, 1050);
  }

  try {
    const imgData = octx.getImageData(0, 0, 750, 1050);
    const d = imgData.data;
    const cIndices = [0, (750 - 1) * 4, (1050 - 1) * 750 * 4, (1050 * 750 - 1) * 4];
    let rSum = 0, gSum = 0, bSum = 0;
    cIndices.forEach((idx) => { rSum += d[idx]; gSum += d[idx + 1]; bSum += d[idx + 2]; });
    const br = rSum / 4, bg = gSum / 4, bb = bSum / 4;
    const isWhiteBg = br > 235 && bg > 235 && bb > 235;
    const isBlackBg = br < 20 && bg < 20 && bb < 20;

    if (isWhiteBg || isBlackBg) {
      const tol = 28;
      for (let i = 0; i < d.length; i += 4) {
        const diff = Math.max(Math.abs(d[i] - br), Math.abs(d[i + 1] - bg), Math.abs(d[i + 2] - bb));
        if (diff < tol) {
          d[i + 3] = 0;
        } else if (diff < tol + 24) {
          d[i + 3] = Math.min(d[i + 3], Math.round(((diff - tol) / 24) * 255));
        }
      }
    }

    // Border JPGs have no alpha channel: their entire card interior (title/art/type/oracle)
    // is solid black (#000000) while the outer frame may be white, silver, or black.
    // Key out pure-black across the whole layer when the interior is black so Border never
    // covers Name Box, Type Line, or Oracle Text.
    if (layerKey === 'border') {
      const borderInteriorPts = [
        [375, 340], [375, 780], [200, 780], [550, 780],
      ];
      const hasBlackInterior = borderInteriorPts.every(([sx, sy]) => {
        const idx = (sy * 750 + sx) * 4;
        return d[idx] < 22 && d[idx + 1] < 22 && d[idx + 2] < 22 && d[idx + 3] > 200;
      });
      if (hasBlackInterior) {
        for (let i = 0; i < d.length; i += 4) {
          const mx = Math.max(d[i], d[i + 1], d[i + 2]);
          if (mx < 22) {
            d[i + 3] = 0;
          } else if (mx < 44) {
            d[i + 3] = Math.min(d[i + 3], Math.round(((mx - 22) / 22) * 255));
          }
        }
      }
    } else if (layerKey && layerKey !== 'background' && layerKey !== 'pt_box') {
      const samplePts = [
        [375, 340], [180, 220], [560, 220], [180, 460], [560, 460],
      ];
      const allBlackInterior = samplePts.every(([sx, sy]) => {
        const idx = (sy * 750 + sx) * 4;
        return d[idx] < 22 && d[idx + 1] < 22 && d[idx + 2] < 22 && d[idx + 3] > 200;
      });
      if (allBlackInterior) {
        const x0 = ART_BOX.x, x1 = ART_BOX.x + ART_BOX.w;
        const y0 = ART_BOX.y, y1 = ART_BOX.y + ART_BOX.h;
        for (let py = y0; py < y1; py++) {
          for (let px = x0; px < x1; px++) {
            const idx = (py * 750 + px) * 4;
            const mx = Math.max(d[idx], d[idx + 1], d[idx + 2]);
            if (mx < 22) {
              d[idx + 3] = 0;
            } else if (mx < 44) {
              d[idx + 3] = Math.min(d[idx + 3], Math.round(((mx - 22) / 22) * 255));
            }
          }
        }
      }
    }

    octx.putImageData(imgData, 0, 0);
  } catch (e) {
    console.warn('Chroma-key skipped:', e);
  }

  if (transparentLayerCache.size > 80) {
    const firstKey = transparentLayerCache.keys().next().value;
    transparentLayerCache.delete(firstKey);
  }
  transparentLayerCache.set(cacheKey, off);
  return off;
}

let _rafId = 0;
let _pendingCard = null;
const _offCanvas = document.createElement('canvas');
_offCanvas.width = 750;
_offCanvas.height = 1050;
const _offCtx = _offCanvas.getContext('2d');

const _baseCanvas = document.createElement('canvas');
_baseCanvas.width = 750;
_baseCanvas.height = 1050;
const _baseCtx = _baseCanvas.getContext('2d');
let _baseCacheKey = '';

let _activeDragSession = null;
let _dragSessionSeq = 0;

function startLayerDragSession(card, targetKey) {
  _activeDragSession = null;
  if (!state.project || !currentProjectFace() || !card || !targetKey) return;
  if (targetKey !== 'art' && !targetKey.startsWith('shape:')) return;
  const seq = ++_dragSessionSeq;
  const face = currentProjectFace();
  prepareLayerDragSession(face, card, targetKey, {
    set_symbol: state.project?.set_symbol,
  }).then((sess) => {
    if (seq === _dragSessionSeq && dragState && dragState.key === targetKey) {
      _activeDragSession = sess;
    }
  }).catch(() => {});
}

function clearLayerDragSession() {
  _dragSessionSeq += 1;
  _activeDragSession = null;
}

function scheduleRender(card) {
  if (!card) return;
  _pendingCard = card;
  if (_rafId) return;
  _rafId = requestAnimationFrame(() => {
    _rafId = 0;
    const target = _pendingCard;
    _pendingCard = null;
    if (!target) return;
    const projectCanvas = document.getElementById('cb-project-canvas');
    if (state.project && currentProjectFace() && projectCanvas && dragState) {
      if (dragState.mode === 'draw-shape' && _projectCleanReady) {
        paintProjectWithOverlays(projectCanvas, target);
        return;
      }
      if (_activeDragSession && _activeDragSession.targetKey === dragState.key) {
        paintLayerDragFrame(_projectCleanCanvas, _activeDragSession, currentProjectFace(), target);
        _projectCleanReady = true;
        paintProjectWithOverlays(projectCanvas, target);
        return;
      }
    }
    renderCardCanvas(target);
  });
}

function computeBaseLayerKey(card) {
  const lay = card.layout?.art || {};
  return JSON.stringify([
    card.id,
    card.bg_color || '#111111',
    Boolean(card.art_over_top),
    card.brightness ?? 1.0,
    card.custom_art_data ? card.custom_art_data.length : 0,
    card.art_crop_url || '',
    lay.x, lay.y, lay.w, lay.h, lay.scale, lay.offset_x, lay.offset_y,
    card.layer_order || null,
    card.hidden_layers || null,
    card.layer_opacities || null,
    card.layer_colors || null,
    card.frame_components || null,
    card.shapes || null,
  ]);
}

function drawCardForeground(octx, card) {
  drawOverlayShapes(octx, card);
  if (card.hide_card_text) return;

  // Dynamic title width so title never overlaps mana cost symbols
  const manaTokens = (card.mana_cost || '').match(/\{[^}]+\}/g) || [];
  const manaSize = card.layout?.mana_cost?.size || 35;
  const manaRightX = card.layout?.mana_cost?.x || 692;
  const titleX = card.layout?.title?.x || 56;
  const titleMaxW = Math.max(160, manaRightX - manaTokens.length * (manaSize + 5) - titleX - 12);

  const officialTitle = (card.official_name || '').trim();
  const hasOfficial = Boolean(officialTitle);
  const rawTitleSize = card.layout?.title?.font_size || 38;
  const effTitleSize = hasOfficial ? Math.min(rawTitleSize, 33) : rawTitleSize;
  const effTitleY = (hasOfficial && !card.layout?.title?._custom_pos)
    ? Math.max(46, (card.layout?.title?.y || 88) - 9)
    : (card.layout?.title?.y || 88);

  const titleColor = card.layout?.title?.color || '#111111';
  octx.save();
  octx.fillStyle = titleColor;
  applyTextShadowIfLight(octx, titleColor);
  octx.font = `bold ${effTitleSize}px "BelerenLocal", Georgia, serif`;
  octx.fillText(card.name || '', titleX, effTitleY, titleMaxW);
  octx.restore();

  if (hasOfficial) {
    const ot = card.layout?.official_title || DEFAULT_LAYOUT.official_title;
    const otColor = ot._custom_color ? (ot.color || '#111111') : titleColor;
    const otSize = ot._custom_size ? (ot.font_size || 17) : 17;
    const otX = ot._custom_pos ? (ot.x ?? titleX + 2) : (titleX + 2);
    const otY = ot._custom_pos ? (ot.y ?? effTitleY + 23) : Math.round(effTitleY + 23);
    const dispOfficial = /^[\(\[]/.test(officialTitle) ? officialTitle : `(${officialTitle})`;
    octx.save();
    octx.fillStyle = otColor;
    applyTextShadowIfLight(octx, otColor);
    octx.font = `italic ${otSize}px "MPlantinLocal", Georgia, serif`;
    octx.textAlign = 'left';
    octx.textBaseline = 'alphabetic';
    octx.fillText(dispOfficial, otX, otY, ot._custom_pos ? (ot.max_w || titleMaxW) : titleMaxW);
    octx.restore();
  }

  if (card.mana_cost) {
    drawManaCost(octx, card.mana_cost, manaRightX, card.layout?.mana_cost?.y || 88, manaSize);
  }

  const typeColor = card.layout?.type_line?.color || '#111111';
  const setSize = card.layout?.set_symbol?.size || 41;
  const setRightX = card.layout?.set_symbol?.x || 692;
  const typeX = card.layout?.type_line?.x || 56;
  const typeMaxW = Math.max(180, setRightX - setSize - typeX - 12);
  octx.save();
  octx.fillStyle = typeColor;
  applyTextShadowIfLight(octx, typeColor);
  octx.font = `bold ${card.layout?.type_line?.font_size || 31}px "BelerenLocal", Georgia, serif`;
  octx.fillText(card.type_line || '', typeX, card.layout?.type_line?.y || 626, typeMaxW);
  octx.restore();

  if (!card.layout?.set_symbol?.hidden) drawSetSymbol(octx, card.set, card.rarity, setRightX, card.layout?.set_symbol?.y || 620, setSize);

  if (!card.layout?.oracle_box?.hidden) drawRichOracleText(octx, card.oracle_text || '', card.flavor_text || '', {
    x: card.layout?.oracle_box?.x || 56,
    y: card.layout?.oracle_box?.y || 663,
    w: card.layout?.oracle_box?.w || 638,
    h: card.layout?.oracle_box?.h || 303,
    font_size: card.layout?.oracle_box?.font_size || 30,
    color: card.layout?.oracle_box?.color || '#111111',
  });

  if (card.adventure) drawAdventureText(octx, card);

  if (card.power !== null && card.power !== undefined && String(card.power) !== '') {
    const ptColor = card.layout?.pt_text?.color || '#111111';
    octx.save();
    octx.fillStyle = ptColor;
    applyTextShadowIfLight(octx, ptColor);
    octx.font = `bold ${card.layout?.pt_text?.font_size || 38}px "BelerenLocal", serif`;
    octx.textAlign = 'center';
    octx.textBaseline = 'middle';
    octx.fillText(`${card.power}/${card.toughness ?? ''}`, card.layout?.pt_text?.x || 648, card.layout?.pt_text?.y || 970);
    octx.restore();
  }

  if (card.artist) {
    const aLay = card.layout?.artist || DEFAULT_LAYOUT.artist;
    octx.save();
    octx.fillStyle = aLay.color || '#ffffff';
    octx.font = `600 ${aLay.font_size || 16}px sans-serif`;
    octx.fillText(`🖌 ${card.artist}`, aLay.x ?? 48, aLay.y ?? 1022);
    octx.restore();
  }

}

// Adventure spell on the left page of the adventure textbox (card.adventure, see
// extract_scryfall_card_payload): title + mana cost, type line, rules text.
function drawAdventureText(octx, card) {
  const A = card.adventure;
  const L = ensureCardLayout(card);
  const drawLine = (lay, text) => {
    const color = lay.color || '#111111';
    octx.save();
    octx.fillStyle = color;
    applyTextShadowIfLight(octx, color);
    octx.font = `bold ${lay.font_size}px "BelerenLocal", Georgia, serif`;
    octx.textAlign = 'left';
    octx.textBaseline = 'alphabetic';
    octx.fillText(text || '', lay.x, lay.y, lay.max_w);
    octx.restore();
  };
  const manaTokens = (A.mana_cost || '').match(/\{[^}]+\}/g) || [];
  const am = L.adventure_mana_cost;
  // keep the title clear of the mana symbols
  const titleLay = { ...L.adventure_title };
  titleLay.max_w = Math.max(80, Math.min(titleLay.max_w, am.x - manaTokens.length * (am.size + 5) - titleLay.x - 8));
  drawLine(titleLay, A.name);
  if (A.mana_cost) drawManaCost(octx, A.mana_cost, am.x, am.y, am.size);
  drawLine(L.adventure_type_line, A.type_line);
  const ao = L.adventure_oracle_box;
  if (!ao.hidden) drawRichOracleText(octx, A.oracle_text || '', A.flavor_text || '', ao);
}

function renderTextOverlayDataUrl(card, requestedScale = 4) {
  let scale = Math.max(1.5, Math.min(4.0, Number(requestedScale) || 4));
  while (scale >= 1.5) {
    const off = document.createElement('canvas');
    try {
      off.width = Math.round(750 * scale);
      off.height = Math.round(1050 * scale);
      const octx = off.getContext('2d');
      if (!octx) throw new Error('Canvas 2D unavailable');
      octx.scale(scale, scale);
      drawCardForeground(octx, card);
      const url = off.toDataURL('image/png');
      off.width = 0;
      off.height = 0;
      return url;
    } catch {
      off.width = 0;
      off.height = 0;
      scale -= 1.0;
    }
  }
  return '';
}

const _projectCleanCanvas = document.createElement('canvas');
_projectCleanCanvas.width = 1500;
_projectCleanCanvas.height = 2100;
let _projectCleanReady = false;

function paintStageOverlay(card = getActiveCard()) {
  const overlay = document.getElementById('cb-stage-overlay');
  const wsMain = document.getElementById('cb-workspace-main');
  if (!overlay || !wsMain) return;
  const wsRect = wsMain.getBoundingClientRect();
  const ow = Math.max(1, Math.round(wsRect.width));
  const oh = Math.max(1, Math.round(wsRect.height));
  const dpr = Math.min(window.devicePixelRatio || 1, 2);
  if (overlay.width !== Math.round(ow * dpr) || overlay.height !== Math.round(oh * dpr)) {
    overlay.width = Math.round(ow * dpr);
    overlay.height = Math.round(oh * dpr);
  }
  const octx = overlay.getContext('2d');
  if (!octx) return;
  octx.save();
  octx.setTransform(dpr, 0, 0, dpr, 0, 0);
  octx.clearRect(0, 0, ow, oh);

  const activeCanvas = (state.project && currentProjectFace())
    ? document.getElementById('cb-project-canvas')
    : document.getElementById('card-canvas');
  if (!card || !activeCanvas || detailView.style.display === 'none') {
    octx.restore();
    return;
  }
  const cardRect = activeCanvas.getBoundingClientRect();
  if (cardRect.width < 10 || cardRect.height < 10) {
    octx.restore();
    return;
  }
  const ox = cardRect.left - wsRect.left;
  const oy = cardRect.top - wsRect.top;
  const sx = cardRect.width / 750;
  const sy = cardRect.height / 1050;

  octx.translate(ox, oy);
  octx.scale(sx, sy);

  if (draftShape) {
    octx.save();
    octx.strokeStyle = '#38bdf8';
    octx.lineWidth = 2;
    octx.setLineDash([6, 4]);
    octx.strokeRect(draftShape.x, draftShape.y, draftShape.w, draftShape.h);
    octx.restore();
  }

  const viewBounds = {
    minX: (4 - ox) / sx,
    minY: (4 - oy) / sy,
    maxX: (ow - 4 - ox) / sx,
    maxY: (oh - 4 - oy) / sy,
  };
  drawInteractiveOverlays(octx, card, viewBounds);
  octx.restore();
}

function paintProjectWithOverlays(projectCanvas, card) {
  if (!projectCanvas) return;
  const pCtx = projectCanvas.getContext('2d');
  if (_projectCleanReady) {
    pCtx.clearRect(0, 0, projectCanvas.width, projectCanvas.height);
    pCtx.drawImage(_projectCleanCanvas, 0, 0, projectCanvas.width, projectCanvas.height);
  }
  if (draftShape) {
    pCtx.save();
    pCtx.scale(projectCanvas.width / 750, projectCanvas.height / 1050);
    drawSingleShape(pCtx, draftShape);
    pCtx.restore();
  }
  paintStageOverlay(card);
}

let _renderInFlight = false;
let _renderQueuedCard = null;
let _hiResSettleTimer = null;

async function renderCardCanvas(card, opts = {}) {
  if (!card) return;
  const legacyWrap = document.getElementById('cb-legacy-wrap');
  const projectWrap = document.getElementById('cb-project-wrap');
  const projectCanvas = document.getElementById('cb-project-canvas');
  if (state.project && currentProjectFace() && projectCanvas) {
    if (_renderInFlight) {
      _renderQueuedCard = card;
      return;
    }
    _renderInFlight = true;
    try {
      const seq = ++renderSeq;
      const face = currentProjectFace();
      syncProjectFaceFromCard(card, face);
      if (legacyWrap) legacyWrap.style.display = 'none';
      if (projectWrap) projectWrap.style.display = 'flex';
      await renderProjectFace(face, _projectCleanCanvas, {
        card,
        set_symbol: state.project?.set_symbol,
        resolveArtUrl: toSameOriginUrl,
      });
      if (seq === renderSeq) {
        const sizeChanged = projectCanvas.width !== _projectCleanCanvas.width || projectCanvas.height !== _projectCleanCanvas.height;
        if (projectCanvas.width !== _projectCleanCanvas.width) projectCanvas.width = _projectCleanCanvas.width;
        if (projectCanvas.height !== _projectCleanCanvas.height) projectCanvas.height = _projectCleanCanvas.height;
        projectCanvas.style.maxWidth = '100%';
        projectCanvas.style.height = 'auto';
        _projectCleanReady = true;
        paintProjectWithOverlays(projectCanvas, card);
        if (sizeChanged) requestAnimationFrame(drawPreviewRulers);
      }
    } finally {
      _renderInFlight = false;
      if (_renderQueuedCard) {
        const nextCard = _renderQueuedCard;
        _renderQueuedCard = null;
        renderCardCanvas(nextCard);
      }
    }
    return;
  }
  if (projectWrap) projectWrap.style.display = 'none';
  if (legacyWrap) legacyWrap.style.display = 'flex';
  const seq = ++renderSeq;
  const W = 750;
  const H = 1050;

  const baseKey = computeBaseLayerKey(card);
  if (baseKey !== _baseCacheKey) {
    const hidden = Array.isArray(card.hidden_layers)
      ? Object.fromEntries(card.hidden_layers.map((k) => [k, true]))
      : (card.hidden_layers || {});

    // True card background (outer border + bottom collector/artist strip)
    _baseCtx.fillStyle = (/^#[0-9a-fA-F]{6}$/.test((card.bg_color || '').trim()) ? card.bg_color.trim() : '#111111');
    _baseCtx.fillRect(0, 0, W, H);

    const order = Array.isArray(card.layer_order) && card.layer_order.length
      ? card.layer_order
      : ['background', 'art', 'pinlines', 'name_box', 'crown', 'border', 'pt_box'];
    const opacities = card.layer_opacities || {};
    const fc = card.frame_components || {};

    const _tintCanvas = document.createElement('canvas');
    _tintCanvas.width = W;
    _tintCanvas.height = H;
    const _tintCtx = _tintCanvas.getContext('2d');

    const getLayerColorOverride = (key) => {
      const explicit = card.layer_colors && card.layer_colors[key];
      if (explicit && /^#[0-9a-fA-F]{6}$/.test(explicit.trim())) return explicit.trim();
      return '';
    };

    const drawFrameComp = async (key, clipYRange = null) => {
      if (seq !== renderSeq || hidden[key]) return;
      const op = opacities[key] ?? 1.0;
      if (op <= 0.01 || !fc[key]) return;
      const overrideColor = getLayerColorOverride(key);

      let drawSrc = null;
      if (overrideColor) {
        if (key === 'background') {
          // Fill the exact rounded Frame silhouette (preserving the black card border & bottom collector band)
          _baseCtx.save();
          if (clipYRange) {
            _baseCtx.beginPath();
            _baseCtx.rect(0, clipYRange[0], W, clipYRange[1] - clipYRange[0]);
            _baseCtx.clip();
          }
          _baseCtx.globalAlpha = op;
          _baseCtx.fillStyle = overrideColor;
          _baseCtx.beginPath();
          _baseCtx.roundRect(27, 28, 696, 946, 26);
          _baseCtx.fill();
          _baseCtx.restore();
          return;
        }
        // Tint solid color onto the exact alpha silhouette of the frame component
        const maskCanvas = await loadTransparentLayer(fc[key], key);
        if (seq !== renderSeq || !maskCanvas) return;
        _tintCtx.clearRect(0, 0, W, H);
        _tintCtx.globalCompositeOperation = 'source-over';
        _tintCtx.drawImage(maskCanvas, 0, 0, W, H);
        _tintCtx.globalCompositeOperation = 'source-atop';
        _tintCtx.fillStyle = overrideColor;
        _tintCtx.fillRect(0, 0, W, H);
        _tintCtx.globalCompositeOperation = 'source-over';
        drawSrc = _tintCanvas;
      } else if (key === 'background' && order.indexOf('art') < order.indexOf('background')) {
        drawSrc = await loadTransparentLayer(fc[key], key);
        if (seq !== renderSeq || !drawSrc) return;
      } else if (key === 'background') {
        const bgImg = await loadCachedImage(encodeAssetPath(fc[key]));
        if (seq !== renderSeq || !bgImg) return;
        _baseCtx.save();
        if (clipYRange) {
          _baseCtx.beginPath();
          _baseCtx.rect(0, clipYRange[0], W, clipYRange[1] - clipYRange[0]);
          _baseCtx.clip();
        }
        // Clip textured Frame JPG to the exact rounded Frame silhouette so the true Background color remains visible
        _baseCtx.beginPath();
        _baseCtx.roundRect(27, 28, 696, 946, 26);
        _baseCtx.clip();
        _baseCtx.globalAlpha = op;
        const w = bgImg.naturalWidth || bgImg.width;
        const h = bgImg.naturalHeight || bgImg.height;
        const ratio = h ? w / h : 0;
        if (w < h && ratio >= 0.724 && ratio <= 0.742) {
          const bx = Math.round(w * (144.0 / 3288.0));
          const by = Math.round(h * (144.0 / 4488.0));
          _baseCtx.drawImage(bgImg, bx, by, w - bx * 2, h - by * 2, 0, 0, W, H);
        } else {
          _baseCtx.drawImage(bgImg, 0, 0, W, H);
        }
        _baseCtx.restore();
        return;
      } else {
        const layerCanvas = await loadTransparentLayer(fc[key], key);
        if (seq !== renderSeq || !layerCanvas) return;
        drawSrc = layerCanvas;
      }

      if (!drawSrc) return;
      _baseCtx.save();
      if (clipYRange) {
        _baseCtx.beginPath();
        _baseCtx.rect(0, clipYRange[0], W, clipYRange[1] - clipYRange[0]);
        _baseCtx.clip();
      }
      _baseCtx.globalAlpha = op;
      _baseCtx.drawImage(drawSrc, 0, 0, W, H);
      _baseCtx.restore();
    };

    const drawArtComp = async (popOutTop = false) => {
      if (seq !== renderSeq || hidden.art) return;
      const op = opacities.art ?? 1.0;
      if (op <= 0.01) return;
      const artSrc = card.custom_art_data || card.art_crop_url;
      const artImg = await loadCachedImage(artSrc);
      if (seq !== renderSeq || !artImg) return;
      const lay = card.layout?.art || { x: 34, y: 109, w: 682, h: 477, scale: 1.0, offset_x: 0, offset_y: 0 };
      const bright = card.brightness ?? 1.0;
      _baseCtx.save();
      _baseCtx.globalAlpha = op;
      if (Math.abs(bright - 1.0) > 0.01) _baseCtx.filter = `brightness(${bright})`;
      _baseCtx.beginPath();
      _baseCtx.rect(lay.x, lay.y, lay.w, lay.h);
      _baseCtx.clip();
      if (lay.stretch) {
        _baseCtx.drawImage(artImg, lay.x, lay.y, lay.w, lay.h);
        _baseCtx.filter = 'none';
        _baseCtx.restore();
        return;
      }
      const baseScale = Math.max(lay.w / artImg.width, lay.h / artImg.height) * (lay.scale || 1.0);
      const dw = artImg.width * baseScale;
      const dh = artImg.height * baseScale;
      _baseCtx.drawImage(
        artImg,
        lay.x + (lay.w - dw) / 2 + (lay.offset_x || 0),
        lay.y + (lay.h - dh) / 2 + (lay.offset_y || 0),
        dw,
        dh
      );
      _baseCtx.filter = 'none';
      _baseCtx.restore();
    };

    const drawShapeComp = (key) => {
      if (seq !== renderSeq || hidden[key]) return;
      const sid = key.slice(6);
      const shape = (card.shapes || []).find((s) => s.id === sid);
      if (!shape) return;
      const op = opacities[key] ?? shape.opacity ?? 0.55;
      drawSingleShape(_baseCtx, shape, op);
    };

    const splitY = 584;
    const rawOrder = Array.isArray(order) ? [...order] : [...DEFAULT_LAYER_ORDER];
    if (!rawOrder.includes('textbox')) {
      const cIdx = rawOrder.indexOf('crown');
      const bIdx = rawOrder.indexOf('background');
      const ins = Math.max(cIdx, bIdx);
      rawOrder.splice(ins >= 0 ? ins + 1 : rawOrder.length, 0, 'textbox');
    }
    const artIdx = rawOrder.indexOf('art');
    const bgIdx = rawOrder.indexOf('background');
    const crownIdx = rawOrder.indexOf('crown');
    const popOutByOrder = artIdx >= 0 && ((bgIdx >= 0 && artIdx > bgIdx) || (crownIdx >= 0 && artIdx > crownIdx));
    for (const key of rawOrder) {
      if (key === 'art') await drawArtComp(popOutByOrder);
      else if (key.startsWith('shape:')) drawShapeComp(key);
      else if (key === 'background') await drawFrameComp('background', [0, splitY]);
      else if (key === 'textbox') {
        const tbKey = fc.textbox ? 'textbox' : 'background';
        await drawFrameComp(tbKey, [splitY, H]);
      } else await drawFrameComp(key);
    }
    if (seq !== renderSeq) return;
    _baseCacheKey = baseKey;
  }

  _offCtx.clearRect(0, 0, W, H);
  _offCtx.drawImage(_baseCanvas, 0, 0);
  const octx = _offCtx;
  if (seq !== renderSeq) return;

  drawCardForeground(octx, card);

  ctx.clearRect(0, 0, W, H);
  ctx.drawImage(_offCanvas, 0, 0);
  if (draftShape) {
    drawSingleShape(ctx, draftShape);
  }
  paintStageOverlay(card);
}

function renderLists() {
  const cards = getCards();
  renderFolderBar();
  quickEditor?.updateLaunchButtonState();
  const readySet = getReadyIds();
  const filtered = visibleBoardCards();
  loadedCountEl.textContent = filtered.length === cards.length ? String(cards.length) : `${filtered.length} / ${cards.length}`;
  loadedGrid.className = 'cb-card-grid' + (boardViewMode === 'list' ? ' view-list' : (boardViewMode === 'large' ? ' view-large' : ''));
  loadedGrid.innerHTML = '';

  if (filtered.length === 0) {
    const emptyMsg = cards.length
      ? ((readyFilterSel?.value || 'all') === 'not_ready' ? 'All cards are marked Ready.' : 'No cards match the current filter.')
      : 'No cards loaded. Search or import a .txt / .png to get started.';
    loadedGrid.innerHTML = `<p style="color:var(--text-muted); grid-column:1/-1;">${emptyMsg}</p>`;
  } else if (boardViewMode === 'list') {
    filtered.forEach((card) => {
      const isReady = readySet.has(card.id);
      const row = document.createElement('div');
      row.className = 'cb-list-row';
      const thumbSrc = boardThumbSrc(card);
      row.innerHTML = `
        <img class="cb-list-thumb" src="${thumbSrc}" alt="${card.name || ''}" loading="lazy">
        <div style="flex:1; min-width:0;">
          <div class="row-between" style="gap:4px; align-items:center;">
          <div style="font-weight:600; font-size:12.5px; overflow:hidden; text-overflow:ellipsis; white-space:nowrap; flex:1;" title="${cardDisplayName(card)}">${faceBadgeHtml(card)}${cardDisplayName(card)}</div>
          <button type="button" class="btn btn-sm cb-grid-rename-btn" title="Rename card" aria-label="Rename card" style="padding:1px 5px; font-size:11px; flex-shrink:0;">✎</button>
        </div>
          <div style="font-size:10.5px; color:var(--text-muted); overflow:hidden; text-overflow:ellipsis; white-space:nowrap;">${card.type_line || ''}</div>
        </div>
        <span style="font-size:11px; color:var(--text-muted);">×${card.count || 1}</span>
        ${folderSelectHtml(card)}
        <label class="row" style="gap:4px; cursor:pointer; font-size:11px;" data-stop="1">
          <input type="checkbox" class="cb-ready-cb" ${isReady ? 'checked' : ''}>
          <span>Ready</span>
        </label>
        <button type="button" class="btn btn-sm cb-list-dup" title="Duplicate card (independent copy)" style="padding:2px 6px;">⧉</button>
        <button type="button" class="btn btn-sm cb-list-del" title="Remove card from board" style="padding:2px 6px;">✕</button>
      `;
      row.querySelector('.cb-card-folder-sel')?.addEventListener('change', (e) => {
        e.stopPropagation();
        card.folder = e.target.value || '';
        renderLists();
        persistState(true);
      });
      row.querySelector('.cb-card-folder-sel')?.addEventListener('click', (e) => e.stopPropagation());
      row.querySelector('.cb-ready-cb').addEventListener('change', (e) => {
        e.stopPropagation();
        toggleReady(card.id, e.target.checked);
      });
      row.querySelector('[data-stop="1"]').addEventListener('click', (e) => e.stopPropagation());
      row.querySelector('.cb-list-dup').addEventListener('click', (e) => {
        e.stopPropagation();
        duplicateCardOnBoard(card.id);
      });
      row.querySelector('.cb-list-del').addEventListener('click', (e) => {
        e.stopPropagation();
        removeCardFromBoard(card.id);
      });
      row.addEventListener('click', () => handleBoardCardClick(card));
      loadedGrid.appendChild(row);
    });
  } else if (boardViewMode === 'large') {
    boardLargeIndex = Math.max(0, Math.min(filtered.length - 1, boardLargeIndex));
    const card = filtered[boardLargeIndex];
    const isReady = readySet.has(card.id);
    const thumbSrc = boardThumbSrc(card);

    const stage = document.createElement('div');
    stage.className = 'cb-large-stage';
    stage.innerHTML = `
      <button type="button" class="btn cb-large-prev" title="Previous card" ${filtered.length <= 1 ? 'disabled' : ''}>◀ Prev</button>
      <div class="cb-large-card">
        <img class="cb-large-thumb" src="${thumbSrc}" alt="${card.name || ''}" title="Click to edit card">
        <div class="row-between" style="gap:8px;">
          <div style="min-width:0;">
            <div style="font-weight:700; font-size:14px; overflow:hidden; text-overflow:ellipsis; white-space:nowrap;">${faceBadgeHtml(card)}${cardDisplayName(card)}</div>
            <div style="font-size:11px; color:var(--text-muted); overflow:hidden; text-overflow:ellipsis; white-space:nowrap;">${card.type_line || ''} · ×${card.count || 1}</div>
          </div>
          <label class="row" style="gap:4px; cursor:pointer; font-size:12px; flex-shrink:0;">
            <input type="checkbox" class="cb-ready-cb" ${isReady ? 'checked' : ''}>
            <span>Ready</span>
          </label>
        </div>
        <div class="row-between" style="gap:6px; margin-top:2px;">
          <span style="font-size:11px; color:var(--text-muted);">${boardLargeIndex + 1} / ${filtered.length}</span>
          <div class="row" style="gap:6px;">
            <button type="button" class="btn btn-sm btn-primary cb-large-edit">✎ Edit Card</button>
            <button type="button" class="btn btn-sm cb-large-dup" title="Duplicate card (independent copy)">⧉</button>
            <button type="button" class="btn btn-sm cb-large-del" title="Remove card from board">🗑</button>
          </div>
        </div>
      </div>
      <button type="button" class="btn cb-large-next" title="Next card" ${filtered.length <= 1 ? 'disabled' : ''}>Next ▶</button>
    `;
    stage.querySelector('.cb-large-prev').addEventListener('click', () => {
      boardLargeIndex = (boardLargeIndex - 1 + filtered.length) % filtered.length;
      renderLists();
    });
    stage.querySelector('.cb-large-next').addEventListener('click', () => {
      boardLargeIndex = (boardLargeIndex + 1) % filtered.length;
      renderLists();
    });
    stage.querySelector('.cb-large-thumb').addEventListener('click', () => handleBoardCardClick(card));
    stage.querySelector('.cb-large-edit').addEventListener('click', () => openDetail(card.id));
    stage.querySelector('.cb-ready-cb').addEventListener('change', (e) => toggleReady(card.id, e.target.checked));
    stage.querySelector('.cb-large-dup').addEventListener('click', () => duplicateCardOnBoard(card.id));
    stage.querySelector('.cb-large-del').addEventListener('click', () => removeCardFromBoard(card.id));
    loadedGrid.appendChild(stage);
  } else {
    filtered.forEach((card) => {
      const isReady = readySet.has(card.id);
      const item = document.createElement('div');
      item.className = 'cb-grid-item';
      const thumbSrc = boardThumbSrc(card);
      const thumbHtml = thumbSrc
        ? `<img class="cb-grid-thumb" src="${thumbSrc}" alt="${card.name || ''}" loading="lazy">`
        : `<div class="cb-grid-thumb" style="display:flex; align-items:center; justify-content:center; color:var(--text-muted); font-size:11px; background:#16181d;">No image</div>`;
      item.innerHTML = `
        <button type="button" class="cb-grid-dup-btn" title="Duplicate card (independent copy)" aria-label="Duplicate card">⧉</button>
        <button type="button" class="cb-grid-del-btn" title="Remove card from board" aria-label="Remove card">✕</button>
        ${thumbHtml}
        <div class="row-between" style="gap:4px; align-items:center;">
          <div style="font-weight:600; font-size:12.5px; overflow:hidden; text-overflow:ellipsis; white-space:nowrap; flex:1;" title="${cardDisplayName(card)}">${faceBadgeHtml(card)}${cardDisplayName(card)}</div>
          <button type="button" class="btn btn-sm cb-grid-rename-btn" title="Rename card" aria-label="Rename card" style="padding:1px 5px; font-size:11px; flex-shrink:0;">✎</button>
        </div>
        <div class="row-between" style="font-size:11px; color:var(--text-muted);">
          <span>×${card.count || 1}</span>
          <label class="row" style="gap:4px; cursor:pointer;" data-stop="1">
            <input type="checkbox" class="cb-ready-cb" ${isReady ? 'checked' : ''}>
            <span>Ready</span>
          </label>
        </div>
        ${folderSelectHtml(card)}
      `;
      item.querySelector('.cb-card-folder-sel')?.addEventListener('change', (e) => {
        e.stopPropagation();
        card.folder = e.target.value || '';
        renderLists();
        persistState(true);
      });
      item.querySelector('.cb-card-folder-sel')?.addEventListener('click', (e) => e.stopPropagation());
      item.querySelector('.cb-grid-rename-btn')?.addEventListener('click', (e) => {
        e.stopPropagation();
        renameCardOnBoard(card.id);
      });
      item.querySelector('.cb-grid-dup-btn').addEventListener('click', (e) => {
        e.stopPropagation();
        duplicateCardOnBoard(card.id);
      });
      item.querySelector('.cb-grid-del-btn').addEventListener('click', (e) => {
        e.stopPropagation();
        removeCardFromBoard(card.id);
      });
      item.querySelector('.cb-ready-cb').addEventListener('change', (e) => {
        e.stopPropagation();
        toggleReady(card.id, e.target.checked);
      });
      item.querySelector('[data-stop="1"]').addEventListener('click', (e) => e.stopPropagation());
      item.addEventListener('click', () => handleBoardCardClick(card));
      loadedGrid.appendChild(item);
    });
  }

  const readyCards = cards.filter((c) => readySet.has(c.id));
  readyCountEl.textContent = String(readyCards.length);
  const selAllBtn = document.getElementById('cb-ready-select-all-btn');
  const clrAllBtn = document.getElementById('cb-ready-clear-all-btn');
  if (selAllBtn) selAllBtn.disabled = cards.length === 0 || readyCards.length === cards.length;
  if (clrAllBtn) clrAllBtn.disabled = readyCards.length === 0;
  updateTxtCheckBadge();
  readyList.innerHTML = '';
  if (readyCards.length === 0) {
    readyList.innerHTML = '<p style="color:var(--text-muted); font-size:12px;">Check "Ready" on finished cards to list them here.</p>';
  } else {
    readyCards.forEach((card) => {
      const row = document.createElement('div');
      row.className = 'cb-ready-item';
      row.innerHTML = `
        <span style="font-weight:500; overflow:hidden; text-overflow:ellipsis; white-space:nowrap;">${cardDisplayName(card)} (×${card.count || 1})</span>
        <button type="button" class="btn btn-sm" data-act="unready" title="Return to editing">✕</button>
      `;
      row.querySelector('[data-act="unready"]').addEventListener('click', (e) => {
        e.stopPropagation();
        toggleReady(card.id, false);
      });
      row.addEventListener('click', () => openDetail(card.id));
      readyList.appendChild(row);
    });
  }
}

// Small "⇄ Front/Back" tag for the faces of a double-faced card (see card.dfc), '' otherwise.
function dfcBadgeHtml(card) {
  const dfc = card?.dfc;
  if (!dfc || !Array.isArray(dfc.face_names) || dfc.face_names.length < 2) return '';
  const isFront = dfc.face_index === 0;
  const other = dfc.face_names[isFront ? 1 : 0] || '';
  const tip = `Double-faced card (${card.scryfall_layout || 'dfc'}): ${isFront ? 'front' : 'back'} face. Other face: ${other}`;
  return `<span class="cb-dfc-badge${isFront ? '' : ' is-back'}" title="${tip.replace(/"/g, '&quot;')}">⇄ ${isFront ? 'Front' : 'Back'}</span>`;
}

const BASIC_LAND_ALIASES = {
  plain: 'Plains',
  plains: 'Plains',
  'basic plain': 'Plains',
  'basic plains': 'Plains',
  'basic land plain': 'Plains',
  'basic land plains': 'Plains',
  llanura: 'Plains',
  llanuras: 'Plains',
  'llanura basica': 'Plains',
  'llanuras basicas': 'Plains',
  island: 'Island',
  islands: 'Island',
  'basic island': 'Island',
  'basic islands': 'Island',
  'basic land island': 'Island',
  'basic land islands': 'Island',
  isla: 'Island',
  islas: 'Island',
  'isla basica': 'Island',
  'islas basicas': 'Island',
  swamp: 'Swamp',
  swamps: 'Swamp',
  swap: 'Swamp',
  swaps: 'Swamp',
  'basic swamp': 'Swamp',
  'basic swamps': 'Swamp',
  'basic land swamp': 'Swamp',
  'basic land swamps': 'Swamp',
  pantano: 'Swamp',
  pantanos: 'Swamp',
  'pantano basico': 'Swamp',
  'pantanos basicos': 'Swamp',
  mountain: 'Mountain',
  mountains: 'Mountain',
  'basic mountain': 'Mountain',
  'basic mountains': 'Mountain',
  'basic land mountain': 'Mountain',
  'basic land mountains': 'Mountain',
  montana: 'Mountain',
  montanas: 'Mountain',
  'montaña': 'Mountain',
  'montañas': 'Mountain',
  'montana basica': 'Mountain',
  'montanas basicas': 'Mountain',
  'montaña basica': 'Mountain',
  'montañas basicas': 'Mountain',
  forest: 'Forest',
  forests: 'Forest',
  'basic forest': 'Forest',
  'basic forests': 'Forest',
  'basic land forest': 'Forest',
  'basic land forests': 'Forest',
  bosque: 'Forest',
  bosques: 'Forest',
  'bosque basico': 'Forest',
  'bosques basicos': 'Forest',
  waste: 'Wastes',
  wastes: 'Wastes',
  'basic waste': 'Wastes',
  'basic wastes': 'Wastes',
  'basic land waste': 'Wastes',
  'basic land wastes': 'Wastes',
  yermo: 'Wastes',
  yermos: 'Wastes',
  'snow covered plain': 'Snow-Covered Plains',
  'snow covered plains': 'Snow-Covered Plains',
  'snow plain': 'Snow-Covered Plains',
  'snow plains': 'Snow-Covered Plains',
  'llanura nevada': 'Snow-Covered Plains',
  'llanuras nevadas': 'Snow-Covered Plains',
  'snow covered island': 'Snow-Covered Island',
  'snow covered islands': 'Snow-Covered Island',
  'snow island': 'Snow-Covered Island',
  'snow islands': 'Snow-Covered Island',
  'isla nevada': 'Snow-Covered Island',
  'islas nevadas': 'Snow-Covered Island',
  'snow covered swamp': 'Snow-Covered Swamp',
  'snow covered swamps': 'Snow-Covered Swamp',
  'snow covered swap': 'Snow-Covered Swamp',
  'snow covered swaps': 'Snow-Covered Swamp',
  'snow swamp': 'Snow-Covered Swamp',
  'snow swamps': 'Snow-Covered Swamp',
  'pantano nevado': 'Snow-Covered Swamp',
  'pantanos nevados': 'Snow-Covered Swamp',
  'snow covered mountain': 'Snow-Covered Mountain',
  'snow covered mountains': 'Snow-Covered Mountain',
  'snow mountain': 'Snow-Covered Mountain',
  'snow mountains': 'Snow-Covered Mountain',
  'montana nevada': 'Snow-Covered Mountain',
  'montanas nevadas': 'Snow-Covered Mountain',
  'montaña nevada': 'Snow-Covered Mountain',
  'montañas nevadas': 'Snow-Covered Mountain',
  'snow covered forest': 'Snow-Covered Forest',
  'snow covered forests': 'Snow-Covered Forest',
  'snow forest': 'Snow-Covered Forest',
  'snow forests': 'Snow-Covered Forest',
  'bosque nevado': 'Snow-Covered Forest',
  'bosques nevados': 'Snow-Covered Forest',
  'snow covered waste': 'Snow-Covered Wastes',
  'snow covered wastes': 'Snow-Covered Wastes',
  'snow waste': 'Snow-Covered Wastes',
  'snow wastes': 'Snow-Covered Wastes',
  'yermo nevado': 'Snow-Covered Wastes',
  'yermos nevados': 'Snow-Covered Wastes',
};

// Card-name key for matching .txt entries against cards on the board (case/space-insensitive).
function normalizeCardName(name) {
  return String(name ?? '').trim().toLowerCase().replace(/\s+/g, ' ');
}

function normalizeBasicLandName(rawName) {
  if (!rawName) return null;
  const cleaned = String(rawName)
    .trim()
    .toLowerCase()
    .replace(/[-_—]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  return BASIC_LAND_ALIASES[cleaned] || null;
}

function computeTxtCheckStatus() {
  const cb = ensureCardBuilderState();
  const manifest = cb.txt_manifest;
  if (!manifest || !Array.isArray(manifest.entries) || !manifest.entries.length) return null;
  const cards = getCards();
  const readySet = getReadyIds();

  const norm = (s) => String(s || '').toLowerCase().replace(/[^a-z0-9]/g, '');
  const cardNormIndex = new Map();
  cards.forEach((c) => {
    [c.name, c.official_name, c.original_name, c.dfc?.full_name, cardDisplayName(c), ...(c.face_names || [])].forEach((n) => {
      const k = norm(n);
      if (k && !cardNormIndex.has(k)) cardNormIndex.set(k, c);
    });
  });

  const detected = [];
  const missing = [];
  let totalCopies = 0;
  let detectedCopies = 0;
  let readyMatched = 0;

  manifest.entries.forEach((entry) => {
    const qty = entry.count || 1;
    totalCopies += qty;
    const canonicalName = normalizeBasicLandName(entry.name) || entry.name;
    const match = cardNormIndex.get(norm(canonicalName)) || cardNormIndex.get(norm(entry.name));
    if (match) {
      const isReady = readySet.has(match.id);
      if (isReady) readyMatched++;
      detectedCopies += qty;
      detected.push({ entry, card: match, isReady });
    } else {
      missing.push(entry);
    }
  });

  return {
    filename: manifest.filename || 'deck.txt',
    totalUnique: manifest.entries.length,
    totalCopies,
    detected,
    missing,
    detectedCopies,
    readyMatched,
  };
}

function updateTxtCheckBadge() {
  const btn = document.getElementById('cb-check-txt-btn');
  if (!btn) return;
  const status = computeTxtCheckStatus();
  if (!status) {
    btn.textContent = '📋 Check .txt';
    return;
  }
  if (status.missing.length === 0) {
    btn.textContent = `📋 .txt ✓ (${status.detected.length}/${status.totalUnique})`;
  } else {
    btn.textContent = `📋 .txt (${status.detected.length}/${status.totalUnique} · -${status.missing.length})`;
  }
}

function toggleReady(cardId, isReady) {
  const cb = ensureCardBuilderState();
  const set = new Set(cb.ready_ids);
  if (isReady) set.add(cardId);
  else set.delete(cardId);
  cb.ready_ids = [...set];
  renderLists();
  persistState(true);
}

function removeCardFromBoard(cardId) {
  const cb = ensureCardBuilderState();
  const target = (cb.cards || []).find((c) => c.id === cardId);
  if (!target) return;
  cb.cards = (cb.cards || []).filter((c) => c.id !== cardId);
  cb.ready_ids = (cb.ready_ids || []).filter((id) => id !== cardId);
  historyStacks.delete(cardId);
  if (activeCardId === cardId) {
    activeCardId = null;
    detailView.style.display = 'none';
    listsView.style.display = 'flex';
  }
  renderLists();
  persistState(true);
  showToast(`Removed "${target.name || 'card'}" from board.`);
}

async function duplicateCardOnBoard(cardId) {
  const cb = ensureCardBuilderState();
  const idx = (cb.cards || []).findIndex((c) => c.id === cardId);
  if (idx < 0) return;
  const src = cb.cards[idx];
  const baseName = (src.name || 'Card').replace(/\s+\(Copy(?:\s+\d+)?\)$/i, '').trim() || 'Card';
  const existingNames = new Set((cb.cards || []).map((c) => String(c.name || '').trim().toLowerCase()));
  let copyName = `${baseName} (Copy)`;
  let n = 2;
  while (existingNames.has(copyName.toLowerCase())) {
    copyName = `${baseName} (Copy ${n})`;
    n += 1;
  }

  let newProjectId = null;
  if (src.project_id) {
    try {
      const resp = await fetch('/api/card-builder/duplicate-project', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          project_id: src.project_id,
          root_dir: getActiveRootDir(),
          new_name: copyName,
        }),
      });
      if (resp.ok) {
        const data = await resp.json();
        newProjectId = data.project?.project_id || null;
      }
    } catch {}
  }

  const clone = JSON.parse(JSON.stringify(src));
  const fallbackId = (typeof crypto !== 'undefined' && crypto.randomUUID)
    ? crypto.randomUUID().replace(/-/g, '')
    : `card_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
  clone.id = newProjectId || fallbackId;
  clone.project_id = newProjectId || clone.id;
  clone.name = copyName;
  if (Array.isArray(clone.face_names) && clone.face_names.length) {
    clone.face_names[0] = copyName;
  }
  if (clone.faces_ui && clone.faces_ui['0']) {
    clone.faces_ui['0'].name = copyName;
  }

  cb.cards.splice(idx + 1, 0, clone);
  renderLists();
  persistState(true);
  showToast(`Duplicated "${src.name || 'card'}" as "${copyName}".`);
}

async function renameCardOnBoard(cardId) {
  const card = getCards().find((c) => c.id === cardId);
  if (!card) return;
  const currentFileName = (card.export_name || card.name || '').trim() || 'Untitled';
  const nextRaw = prompt('Nombre de archivo / identificador (no cambia el título impreso en la carta):', currentFileName);
  if (nextRaw === null) return;
  const nextName = nextRaw.trim();
  if (!nextName) return showToast('El nombre no puede estar vacío.');

  card.export_name = nextName;
  if (state.project && (card.project_id || card.id) === state.project.project_id) {
    state.project.name = nextName;
    if (activeCardId === card.id) {
      const expEl = document.getElementById('cb-field-export-name');
      if (expEl) expEl.value = nextName;
    }
  }
  const pid = card.project_id || card.id;
  const rdir = getActiveRootDir() || '';
  if (pid && rdir) {
    try {
      const pr = await fetch(`/api/card-builder/project/${encodeURIComponent(pid)}?root_dir=${encodeURIComponent(rdir)}`);
      if (pr.ok) {
        const proj = await pr.json();
        proj.name = nextName;
        await fetch(`/api/card-builder/project/${encodeURIComponent(pid)}`, {
          method: 'PUT',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ project: proj, root_dir: rdir }),
        });
      }
    } catch {}
  }
  renderLists();
  persistState(true);
  showToast(`Nombre de exportación cambiado a "${nextName}" (el título impreso no cambió).`);
}

let _projectNameSyncTimer = null;
function scheduleSyncProjectName(card, newName) {
  const clean = String(newName || '').trim();
  if (!clean) return;
  if (state.project && (card.project_id || card.id) === state.project.project_id) {
    state.project.name = clean;
  }
  const pid = card?.project_id || card?.id;
  const rdir = getActiveRootDir() || '';
  if (!pid || !rdir) return;
  if (_projectNameSyncTimer) clearTimeout(_projectNameSyncTimer);
  _projectNameSyncTimer = setTimeout(async () => {
    _projectNameSyncTimer = null;
    try {
      if (state.project && state.project.project_id === pid) {
        await fetch(`/api/card-builder/project/${encodeURIComponent(pid)}`, {
          method: 'PUT',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ project: state.project, root_dir: rdir }),
        });
      }
    } catch {}
  }, 600);
}

async function createBlankCard() {
  const cb = ensureCardBuilderState();
  const existingNames = new Set((cb.cards || []).map((c) => String(c.export_name || c.name || '').trim().toLowerCase()));
  const shortTag = Math.random().toString(36).slice(2, 6);
  let idx = (cb.cards || []).length + 1;
  let defaultName = `Card_${idx}_${shortTag}`;
  while (existingNames.has(defaultName.toLowerCase())) {
    idx += 1;
    defaultName = `Card_${idx}_${shortTag}`;
  }
  const prompted = prompt('Nombre de archivo / identificador para la carta en blanco (independiente del título impreso):', defaultName);
  if (prompted === null) return;
  const cardName = prompted.trim() || defaultName;

  setGlobalLoading(true, 'Creating blank card...');
  try {
    const resp = await fetch('/api/card-builder/create-blank', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ root_dir: getActiveRootDir(), name: cardName }),
    });
    if (!resp.ok) {
      const err = await resp.json().catch(() => ({}));
      throw new Error(err.detail || `Error creating blank card (${resp.status})`);
    }
    const { project } = await resp.json();
    const pid = project.project_id;
    const card = {
      id: pid,
      project_id: pid,
      name: '',
      export_name: project.name || cardName,
      folder: activeFolderForNewCard(),
      official_name: '',
      original_name: '',
      mana_cost: '',
      type_line: '',
      oracle_text: '',
      flavor_text: '',
      power: '',
      toughness: '',
      artist: '',
      set: '',
      rarity: 'common',
      count: 1,
      art_crop_url: '',
      custom_art_data: '',
      hide_card_text: false,
      hidden_layers: { border: true, pt_box: true },
    };
    cb.cards.unshift(card);
    renderLists();
    persistState(true);
    await openDetail(card.id);
    showToast('Blank card created (default regular template).');
  } catch (err) {
    showToast(err.message || 'Error creating blank card');
  } finally {
    setGlobalLoading(false);
  }
}

function showFrameHoverPreview(item, anchorRect) {
  const box = document.getElementById('cb-layer-hover-preview');
  const img = document.getElementById('cb-layer-hover-img');
  const cap = document.getElementById('cb-layer-hover-caption');
  if (!box || !img || !cap || !item?.url) {
    if (box) box.style.display = 'none';
    return;
  }
  img.src = item.url;
  cap.textContent = item.label || '';
  box.style.display = 'block';
  const sidebarRect = document.getElementById('cb-sidebar')?.getBoundingClientRect();
  const baseRight = sidebarRect ? Math.max(sidebarRect.right, anchorRect.right) : anchorRect.right;
  const left = Math.min(window.innerWidth - 185, baseRight + 12);
  const top = Math.min(window.innerHeight - 250, Math.max(54, anchorRect.top - 30));
  box.style.left = `${left}px`;
  box.style.top = `${top}px`;
}

function hideFrameHoverPreview() {
  const box = document.getElementById('cb-layer-hover-preview');
  if (box) box.style.display = 'none';
}

function renderFrameSelectors(card) {
  const container = document.getElementById('cb-frame-selectors');
  if (!container) return;
  const styleKey = card.frame_components?.style || 'M15Regular';
  const symCat = getSymbolsCatalog();
  const roleFrames = symCat.frames_by_role || {};
  const styleCat = catalog[styleKey] || roleFrames;
  const keys = [
    ['background', 'Frame'],
    ['pinlines', 'Pinlines / Textbox'],
    ['name_box', 'Holo Stamp / Badge'],
    ['crown', 'Crown'],
    ['border', 'Border'],
    ['pt_box', 'PT Box'],
  ];
  container.innerHTML = '';

  keys.forEach(([k, title]) => {
    const items = (styleCat[k] && styleCat[k].length ? styleCat[k] : roleFrames[k]) || [];
    let currentVal = card.frame_components?.[k] || '';
    let currentItem = items.find((it) => it.rel_path === currentVal || it.url === currentVal);
    if (!currentItem && currentVal) {
      const baseName = currentVal.split('/').pop();
      currentItem = { label: baseName, rel_path: currentVal, url: currentVal };
    }

    const wrap = document.createElement('div');
    wrap.style.cssText = 'position:relative; margin-bottom:8px;';
    wrap.innerHTML = `
      <label class="label" style="margin-top:0;">${title}</label>
      <button type="button" class="btn btn-sm" style="width:100%; justify-content:space-between; text-align:left;">
        <span class="cb-fs-val" style="overflow:hidden; text-overflow:ellipsis; white-space:nowrap;">${currentItem ? currentItem.label : '(None)'}</span>
        <span>▾</span>
      </button>
      <div class="cb-fs-menu" style="display:none; position:relative; z-index:20; margin-top:4px; border:1px solid var(--border); border-radius:6px; background:var(--surface); padding:6px; max-height:190px; overflow-y:auto;">
        <input type="text" class="input cb-fs-search" placeholder="Filter..." style="margin-bottom:4px; padding:4px 6px; font-size:11px;">
        <div class="cb-fs-list" style="display:flex; flex-direction:column; gap:2px;"></div>
      </div>
    `;

    const trigger = wrap.querySelector('button');
    const valSpan = wrap.querySelector('.cb-fs-val');
    const menu = wrap.querySelector('.cb-fs-menu');
    const searchIn = wrap.querySelector('.cb-fs-search');
    const listEl = wrap.querySelector('.cb-fs-list');

    function renderItems(q = '') {
      const ql = q.toLowerCase().trim();
      listEl.innerHTML = '';
      const noneBtn = document.createElement('button');
      noneBtn.type = 'button';
      noneBtn.className = 'btn btn-sm';
      noneBtn.style.cssText = 'justify-content:flex-start; font-size:11px; border:none;';
      noneBtn.textContent = '(None)';
      noneBtn.addEventListener('mouseenter', hideFrameHoverPreview);
      noneBtn.addEventListener('click', () => {
        card.frame_components = card.frame_components || {};
        card.frame_components[k] = '';
        card.hidden_layers = card.hidden_layers || {};
        card.hidden_layers[k] = true;
        if (k === 'pt_box') card._auto_pt_unhide = false;
        valSpan.textContent = '(None)';
        menu.style.display = 'none';
        hideFrameHoverPreview();
        layerManager.render(card);
        renderCardCanvas(card);
        persistState(true);
      });
      listEl.appendChild(noneBtn);

      items.forEach((it) => {
        if (ql && !it.label.toLowerCase().includes(ql) && !(it.folder || '').toLowerCase().includes(ql)) return;
        const opt = document.createElement('button');
        opt.type = 'button';
        opt.className = 'btn btn-sm';
        opt.style.cssText = `justify-content:flex-start; font-size:11px; border:none; ${card.frame_components?.[k] === it.rel_path ? 'background:var(--accent-soft); color:var(--accent); font-weight:600;' : ''}`;
        opt.textContent = it.folder && it.folder !== '.' ? `${it.label} (${it.folder})` : it.label;
        opt.addEventListener('mouseenter', () => showFrameHoverPreview(it, opt.getBoundingClientRect()));
        opt.addEventListener('mouseleave', hideFrameHoverPreview);
        opt.addEventListener('click', () => {
          card.frame_components = card.frame_components || {};
          card.frame_components[k] = it.rel_path;
          card.hidden_layers = card.hidden_layers || {};
          delete card.hidden_layers[k];
          if (k === 'pt_box') {
            card._auto_pt_unhide = false;
            card._manual_pt_show = true;
          }
          valSpan.textContent = it.label;
          menu.style.display = 'none';
          hideFrameHoverPreview();
          layerManager.render(card);
          renderCardCanvas(card);
          persistState(true);
        });
        listEl.appendChild(opt);
      });
    }

    trigger.addEventListener('click', (e) => {
      e.stopPropagation();
      const open = menu.style.display === 'block';
      container.querySelectorAll('.cb-fs-menu').forEach((m) => { m.style.display = 'none'; });
      hideFrameHoverPreview();
      if (!open) {
        menu.style.display = 'block';
        searchIn.value = '';
        renderItems('');
        searchIn.focus();
        const selItem = items.find((it) => it.rel_path === (card.frame_components?.[k] || ''));
        if (selItem) showFrameHoverPreview(selItem, menu.getBoundingClientRect());
      }
    });

    menu.addEventListener('mouseleave', hideFrameHoverPreview);

    searchIn.addEventListener('input', () => renderItems(searchIn.value));
    searchIn.addEventListener('click', (e) => e.stopPropagation());
    container.appendChild(wrap);
  });
}

async function openDetail(cardId) {
  activeCardId = cardId;
  const card = getActiveCard();
  if (!card) return;
  const wasHidden = detailView.style.display === 'none';
  listsView.style.display = 'none';
  detailView.style.display = 'flex';
  const centerStageOnOpen = () => {
    const vp = document.getElementById('cb-stage-viewport');
    if (vp && wasHidden) {
      vp.scrollLeft = Math.max(0, Math.round((vp.scrollWidth - vp.clientWidth) / 2));
      vp.scrollTop = Math.max(0, Math.round((vp.scrollHeight - vp.clientHeight) / 2));
    }
    drawPreviewRulers();
    paintStageOverlay(getActiveCard());
  };
  await ensureSymbolsCatalog();

  if (card.project_id) {
    try {
      const rdir = getActiveRootDir() || '';
      const q = rdir ? `?root_dir=${encodeURIComponent(rdir)}` : '';
      const resp = await fetch(`/api/card-builder/project/${encodeURIComponent(card.project_id)}${q}`);
      if (resp.ok) {
        const project = await resp.json();
        state.project = project;
        state.faceIndex = project.faces?.[0]?.face_index ?? 0;
        syncProjectFaceSelect();
        await showProjectFace(state.faceIndex);
        requestAnimationFrame(centerStageOnOpen);
        return;
      }
    } catch {}
  }

  // Project JSON missing or not yet created: try Scryfall import first (preserves faces_ui edits via showProjectFace).
  const lookupName = card.official_name || card.original_name || card.name;
  if (lookupName) {
    try {
      const impResp = await fetch('/api/card-builder/import-scryfall', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          name: lookupName,
          set: card.set || '',
          root_dir: getActiveRootDir(),
        }),
      });
      if (impResp.ok) {
        const proj = await impResp.json();
        card.project_id = proj.project_id;
        state.project = proj;
        state.faceIndex = proj.faces?.[0]?.face_index ?? 0;
        syncProjectFaceSelect();
        await showProjectFace(state.faceIndex);
        requestAnimationFrame(centerStageOnOpen);
        persistState(true);
        return;
      }
    } catch {}
  }

  // Offline / custom card fallback: synthesize a valid project so renderProjectFace handles frames, PT box, and art cleanly.
  if (quickEditor && typeof quickEditor._buildSyntheticProjectForCard === 'function') {
    const pid = card.project_id || card.id || `proj_${Date.now().toString(36)}`;
    card.project_id = pid;
    const synthProj = quickEditor._buildSyntheticProjectForCard(card, pid);
    state.project = synthProj;
    state.faceIndex = synthProj.faces?.[0]?.face_index ?? 0;
    syncProjectFaceSelect();
    await showProjectFace(state.faceIndex);
    requestAnimationFrame(centerStageOnOpen);
    fetch(`/api/card-builder/project/${encodeURIComponent(pid)}`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ project: synthProj, root_dir: getActiveRootDir() }),
    }).catch(() => {});
    persistState(true);
    return;
  }

  state.project = null;
  populateDetailControls(card);
  await renderCardCanvas(card);
  requestAnimationFrame(centerStageOnOpen);
}

function updateSetPreviewIcon(setCode, rarity) {
  const setIcon = document.getElementById('cb-set-preview-icon');
  if (!setIcon) return;
  const face = currentProjectFace();
  const symUrl = resolveSetSymbolUrl(setCode, rarity) || face?.set_symbol?.url || state.project?.set_symbol?.url;
  if (symUrl) {
    setIcon.className = '';
    setIcon.innerHTML = `<img src="${symUrl}" alt="${setCode}" style="height:22px; width:auto; vertical-align:middle;">`;
  } else {
    setIcon.innerHTML = '';
    setIcon.textContent = String(setCode || 'MTG').toUpperCase();
  }
}

function renderSetSymbolPickerGrid(activeSet, rarity = 'common', filterText = '') {
  const grid = document.getElementById('cb-set-symbol-grid');
  if (!grid) return;
  const cat = getSymbolsCatalog();
  const sets = cat?.sets || {};
  const rChar = String(rarity || 'common').trim().toLowerCase()[0] || 'c';
  const codeMap = new Map();
  for (const [k, url] of Object.entries(sets)) {
    const m = k.match(/^([a-z0-9_]+)-([curms])$/i);
    const code = (m ? m[1] : k).toLowerCase();
    const rc = m ? m[2].toLowerCase() : 'c';
    if (!codeMap.has(code) || rc === rChar || (rc === 'c' && !codeMap.get(code).exact)) {
      codeMap.set(code, { code, url, exact: rc === rChar });
    }
  }
  const q = String(filterText || '').trim().toLowerCase();
  const cur = String(activeSet || '').trim().toLowerCase();
  const list = [...codeMap.values()]
    .filter((it) => !q || it.code.includes(q))
    .sort((a, b) => a.code.localeCompare(b.code));
  if (!list.length) {
    grid.innerHTML = '<div style="grid-column:1/-1; font-size:10px; color:var(--text-muted); text-align:center; padding:8px;">No matching set symbols</div>';
    return;
  }
  const MAX_SHOW = 160;
  const shown = list.slice(0, MAX_SHOW);
  grid.innerHTML = shown.map((it) => `
    <button type="button" class="cb-set-sym-item${it.code === cur ? ' active' : ''}" data-set-code="${it.code}" title="${it.code.toUpperCase()}">
      <img src="${it.url}" alt="${it.code}" loading="lazy">
      <span>${it.code}</span>
    </button>
  `).join('');
  grid.querySelectorAll('[data-set-code]').forEach((btn) => {
    btn.addEventListener('click', (e) => {
      e.stopPropagation();
      const code = btn.dataset.setCode || 'mtg';
      const card = getActiveCard();
      if (!card) return;
      pushUndoState(card);
      card.set = code;
      const L = ensureCardLayout(card);
      if (L.set_symbol?.hidden) {
        L.set_symbol.hidden = false;
        const hideSetEl = document.getElementById('cb-hide-set-symbol');
        if (hideSetEl) hideSetEl.checked = false;
      }
      const setIn = document.getElementById('cb-field-set');
      if (setIn) setIn.value = code;
      updateSetPreviewIcon(code, card.rarity || 'common');
      grid.querySelectorAll('.cb-set-sym-item').forEach((b) => b.classList.toggle('active', b === btn));
      renderCardCanvas(card);
      persistState(true);
    });
  });
}

function updatePreviewDpiBadge(card) {
  const badge = document.getElementById('cb-preview-dpi-badge');
  if (!badge) return;
  const dpi = Number(card?.art_dpi) || 0;
  if (dpi > 0) {
    const src = card?.art_source_name ? ` · ${card.art_source_name}` : '';
    badge.textContent = `${dpi} DPI${src}`;
    badge.style.display = 'inline-block';
  } else {
    badge.textContent = '';
    badge.style.display = 'none';
  }
}

function populateDetailControls(card) {
  updatePreviewDpiBadge(card);
  document.getElementById('cb-detail-ready-check').checked = getReadyIds().has(card.id);
  if (card.original_name === undefined) card.original_name = card.official_name || card.name || '';
  document.getElementById('cb-field-name').value = card.name || '';
  const expNameEl = document.getElementById('cb-field-export-name');
  if (expNameEl) expNameEl.value = card.export_name || '';
  document.getElementById('cb-field-official-name').value = card.official_name || '';
  document.getElementById('cb-field-mana').value = card.mana_cost || '';
  document.getElementById('cb-field-type').value = card.type_line || '';
  document.getElementById('cb-field-oracle').value = card.oracle_text || '';
  const flavorEl = document.getElementById('cb-field-flavor');
  if (flavorEl) flavorEl.value = card.flavor_text || '';
  document.getElementById('cb-field-pt').value = card.power != null ? `${card.power}/${card.toughness ?? ''}` : '';
  document.getElementById('cb-field-artist').value = card.artist || '';
  const setIn = document.getElementById('cb-field-set');
  const rarSel = document.getElementById('cb-field-rarity');
  if (setIn) setIn.value = (card.set || 'mtg').toLowerCase();
  if (rarSel) rarSel.value = (card.rarity || 'common').toLowerCase();
  const hideSetEl = document.getElementById('cb-hide-set-symbol');
  if (hideSetEl) hideSetEl.checked = Boolean(card.layout?.set_symbol?.hidden);
  updateSetPreviewIcon(card.set || 'mtg', card.rarity || 'common');
  renderSetSymbolPickerGrid(card.set || 'mtg', card.rarity || 'common', '');
  const toResolved = resolveTitleAndOfficialLayout(card, currentProjectFace());
  document.getElementById('cb-color-title').value = card.layout?.title?.color || '#111111';
  document.getElementById('cb-color-official').value = toResolved.official?.color
    || (card.layout?.official_title?._custom_color ? card.layout.official_title.color : (supportsNicknameBar(currentProjectFace(), card) && !card.hidden_layers?.nickname_box ? '#f2f2f2' : (card.layout?.title?.color || '#111111')));
  const nickBarCheck = document.getElementById('cb-official-nickname-bar');
  if (nickBarCheck) {
    const supNick = supportsNicknameBar(currentProjectFace(), card);
    nickBarCheck.disabled = !supNick;
    nickBarCheck.checked = supNick && !card.hidden_layers?.nickname_box;
  }
  document.getElementById('cb-color-type').value = card.layout?.type_line?.color || '#111111';
  document.getElementById('cb-color-oracle').value = card.layout?.oracle_box?.color || '#111111';
  document.getElementById('cb-color-pt').value = card.layout?.pt_text?.color || '#111111';
  document.getElementById('cb-color-artist').value = card.layout?.artist?.color || '#ffffff';
  const adv = card.adventure || {};
  document.getElementById('cb-field-adv-name').value = adv.name || '';
  document.getElementById('cb-field-adv-mana').value = adv.mana_cost || '';
  document.getElementById('cb-field-adv-type').value = adv.type_line || '';
  document.getElementById('cb-field-adv-oracle').value = adv.oracle_text || '';
  document.getElementById('cb-color-adv-title').value = card.layout?.adventure_title?.color || '#111111';
  document.getElementById('cb-color-adv-type').value = card.layout?.adventure_type_line?.color || '#ffffff';
  document.getElementById('cb-color-adv-oracle').value = card.layout?.adventure_oracle_box?.color || '#111111';

  const hideTxtEl = document.getElementById('cb-hide-card-text');
  if (hideTxtEl) hideTxtEl.checked = Boolean(card.hide_card_text);
  const br = card.brightness ?? 1.0;
  document.getElementById('cb-brightness').value = br;
  document.getElementById('cb-brightness-val').textContent = Number(br).toFixed(2);

  const lay = card.layout?.art || { scale: 1.0 };
  const scEl = document.getElementById('cb-art-scale');
  const scValEl = document.getElementById('cb-art-scale-val');
  if (scEl) scEl.value = lay.scale ?? 1.0;
  if (scValEl) scValEl.textContent = Number(lay.scale ?? 1.0).toFixed(2);

  const bgVal = /^#[0-9a-fA-F]{6}$/.test((card.bg_color || '').trim()) ? card.bg_color.trim() : '#111111';
  document.getElementById('cb-bg-color-picker').value = bgVal;
  document.getElementById('cb-bg-color-text').value = bgVal;

  const styleSel = document.getElementById('cb-detail-style-select');
  if (styleSel && card.frame_components?.style) styleSel.value = card.frame_components.style;

  populateTaxonomyAndLayoutControls(card);
  renderFrameSelectors(card);
  renderShapesList(card);
  layerManager.render(card);
}

function populateTaxonomyAndLayoutControls(card) {
  const cat = getSymbolsCatalog();
  const layoutSel = document.getElementById('cb-layout-select');
  const templates = cat.templates || {};
  const tplKeys = Object.keys(templates).sort();
  if (layoutSel && tplKeys.length && layoutSel.options.length !== tplKeys.length) {
    layoutSel.innerHTML = tplKeys.map((k) => `<option value="${k}">${k}</option>`).join('');
  }
  const face = currentProjectFace();
  const activeLayout = face?.template || card?.frame_components?.style || 'M15Regular';
  if (layoutSel && tplKeys.includes(activeLayout)) {
    layoutSel.value = activeLayout;
  }

  const taxOpts = cat.taxonomy_options || {};
  const fillTax = (id, allLabel, list) => {
    const el = document.getElementById(id);
    if (!el || !Array.isArray(list)) return;
    if (el.options.length === list.length + 1) return;
    const prev = el.value;
    el.innerHTML = `<option value="">${allLabel}</option>` + list.map((o) => `<option value="${o.value}">${o.label}</option>`).join('');
    el.value = prev;
  };
  fillTax('cb-tax-era', 'Era: Todas', taxOpts.frame_era);
  fillTax('cb-tax-layout', 'Tipo: Todos', [
    ...(taxOpts.layout || []),
    ...(taxOpts.structural || []),
  ]);
  fillTax('cb-tax-material', 'Material: Todos', taxOpts.material);
  fillTax('cb-tax-showcase', 'Showcase: Todos', taxOpts.showcase_style);
}

// Normalize template profile key for display
function styleDisplayName(styleKey) {
  return String(styleKey || '');
}

function bindDetailEvents() {
  document.getElementById('cb-add-rect-btn')?.addEventListener('click', () => addOverlayShape('rect'));
  document.getElementById('cb-add-round-btn')?.addEventListener('click', () => addOverlayShape('rounded'));
  document.getElementById('cb-add-circle-btn')?.addEventListener('click', () => addOverlayShape('circle'));
  document.getElementById('cb-undo-btn')?.addEventListener('click', performUndo);
  document.getElementById('cb-redo-btn')?.addEventListener('click', performRedo);
  window.addEventListener('keydown', (evt) => {
    if (activeCropLayerKey && (evt.key === 'Escape' || evt.key === 'Enter')) {
      const c = getActiveCard();
      activeCropLayerKey = null;
      layerManager?.setCropKey(null);
      if (c) {
        layerManager?.render(c);
        renderCardCanvas(c);
        persistState(true);
      }
      return;
    }
    if (detailView.style.display === 'none') return;
    const tag = document.activeElement ? document.activeElement.tagName.toLowerCase() : '';
    if (tag === 'input' || tag === 'textarea' || tag === 'select') return;

    const card = getActiveCard();

    // Ctrl+Z (Undo), Ctrl+Y / Ctrl+Shift+Z (Redo), Ctrl+0 (Reset preview zoom)
    if ((evt.ctrlKey || evt.metaKey) && evt.key.toLowerCase() === 'z') {
      evt.preventDefault();
      if (evt.shiftKey) performRedo();
      else performUndo();
      return;
    }
    if ((evt.ctrlKey || evt.metaKey) && evt.key.toLowerCase() === 'y') {
      evt.preventDefault();
      performRedo();
      return;
    }
    if ((evt.ctrlKey || evt.metaKey) && evt.key === '0') {
      evt.preventDefault();
      applyPreviewZoom(1.0);
      return;
    }

    if (!card) return;

    // Delete (Supr) / Backspace: remove selected duplicate/shape, clear active crop, or hide standard layer
    if (evt.key === 'Delete' || evt.key === 'Backspace') {
      const targetKey = activeCropLayerKey || selectedElementKey;
      if (!targetKey) return;
      evt.preventDefault();
      pushUndoState(card);
      if (activeCropLayerKey) {
        if (card.layer_crops) delete card.layer_crops[activeCropLayerKey];
        activeCropLayerKey = null;
        layerManager?.setCropKey(null);
      } else if (targetKey.startsWith('dup:')) {
        if (card.duplicated_layers) delete card.duplicated_layers[targetKey];
        card.layer_order = (card.layer_order || []).filter((k) => k !== targetKey);
        if (card.frame_components) delete card.frame_components[targetKey];
        if (card.layer_opacities) delete card.layer_opacities[targetKey];
        if (card.layer_colors) delete card.layer_colors[targetKey];
        if (card.layer_crops) delete card.layer_crops[targetKey];
        if (card.layer_eraser_masks) delete card.layer_eraser_masks[targetKey];
        if (card.hidden_layers) delete card.hidden_layers[targetKey];
        selectedElementKey = null;
        layerManager?.setSelected(null);
      } else if (targetKey.startsWith('shape:')) {
        const sid = targetKey.slice(6);
        card.shapes = (card.shapes || []).filter((s) => s.id !== sid);
        card.layer_order = (card.layer_order || []).filter((k) => k !== targetKey);
        if (card.layer_opacities) delete card.layer_opacities[targetKey];
        if (card.hidden_layers) delete card.hidden_layers[targetKey];
        selectedElementKey = null;
        layerManager?.setSelected(null);
      } else if (!TEXT_KEYS.includes(targetKey)) {
        card.hidden_layers = Array.isArray(card.hidden_layers)
          ? Object.fromEntries(card.hidden_layers.map((k) => [k, true]))
          : (card.hidden_layers || {});
        card.hidden_layers[targetKey] = true;
        selectedElementKey = null;
        layerManager?.setSelected(null);
      } else {
        return;
      }
      layerManager?.render(card);
      renderCardCanvas(card);
      persistState(true);
      return;
    }

    // Arrow keys (1px) / Shift+Arrow keys (10px) to nudge/move selected component or active crop box
    if (['ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight'].includes(evt.key)) {
      const k = activeCropLayerKey || selectedElementKey;
      if (!k) return;
      const step = evt.shiftKey ? 10 : 1;
      const dx = evt.key === 'ArrowLeft' ? -step : (evt.key === 'ArrowRight' ? step : 0);
      const dy = evt.key === 'ArrowUp' ? -step : (evt.key === 'ArrowDown' ? step : 0);
      let moved = false;

      if (activeCropLayerKey && card.layer_crops?.[activeCropLayerKey]) {
        evt.preventDefault();
        pushUndoState(card);
        const c = card.layer_crops[activeCropLayerKey];
        c.x = Math.max(0, Math.min(750 - c.w, Math.round(c.x + dx)));
        c.y = Math.max(0, Math.min(1050 - c.h, Math.round(c.y + dy)));
        moved = true;
      } else if (k.startsWith('shape:') && Array.isArray(card.shapes)) {
        const s = card.shapes.find((sh) => sh.id === k.slice(6));
        if (s) {
          evt.preventDefault();
          pushUndoState(card);
          s.x = Math.round((s.x || 0) + dx);
          s.y = Math.round((s.y || 0) + dy);
          moved = true;
        }
      } else {
        const L = ensureCardLayout(card);
        if (k === 'art' && L.art) {
          evt.preventDefault();
          pushUndoState(card);
          L.art.x = Math.round((L.art.x || 0) + dx);
          L.art.y = Math.round((L.art.y || 0) + dy);
          moved = true;
        } else if (L[k] && typeof L[k].x === 'number') {
          evt.preventDefault();
          pushUndoState(card);
          L[k].x = Math.round(L[k].x + dx);
          L[k].y = Math.round((L[k].y ?? 0) + dy);
          moved = true;
        }
      }
      if (moved) {
        renderCardCanvas(card);
        persistState(true);
      }
    }
  });

  document.getElementById('cb-back-btn').addEventListener('click', () => {
    detailView.style.display = 'none';
    listsView.style.display = 'flex';
    renderLists();
    persistState(true);
  });

  document.getElementById('cb-delete-card-btn')?.addEventListener('click', () => {
    if (!activeCardId) return;
    removeCardFromBoard(activeCardId);
  });

  document.getElementById('cb-hide-card-text')?.addEventListener('change', (e) => {
    const card = getActiveCard();
    if (!card) return;
    pushUndoState(card);
    card.hide_card_text = e.target.checked;
    renderCardCanvas(card);
    persistState(true);
  });

  document.getElementById('cb-detail-ready-check').addEventListener('change', (e) => {
    if (activeCardId) toggleReady(activeCardId, e.target.checked);
  });

  async function applyTemplateStyleToActiveCard(styleKey) {
    const card = getActiveCard();
    if (!card || !styleKey) return;
    pushUndoState(card);
    card.frame_components = card.frame_components || {};
    card.frame_components.style = styleKey;
    const face = currentProjectFace();
    if (face) applyTemplateLayoutToFace(card, face, styleKey);
    const sel = document.getElementById('cb-detail-style-select');
    if (sel) sel.value = styleKey;
    const nickBarCheck = document.getElementById('cb-official-nickname-bar');
    if (nickBarCheck) {
      const supNick = supportsNicknameBar(face, card);
      nickBarCheck.disabled = !supNick;
      nickBarCheck.checked = supNick && !card.hidden_layers?.nickname_box;
    }
    const toRes = resolveTitleAndOfficialLayout(card, face);
    const offColorEl = document.getElementById('cb-color-official');
    if (offColorEl && toRes.official?.color) offColorEl.value = toRes.official.color;
    layerManager.render(card);
    renderFrameSelectors(card);
    renderCardCanvas(card);
    persistState(true);
  }

  document.getElementById('cb-detail-style-select')?.addEventListener('change', (e) => {
    applyTemplateStyleToActiveCard(e.target.value);
  });

  // Visual Template Picker Modal
  const tplModal = document.getElementById('cb-template-modal');
  const tplGrid = document.getElementById('cb-tpl-grid');
  const tplFilter = document.getElementById('cb-tpl-filter');
  const tplCloseBtn = document.getElementById('cb-tpl-close');

  function renderTemplatePickerGrid() {
    if (!tplGrid) return;
    const card = getActiveCard();
    const activeStyle = card?.frame_components?.style || document.getElementById('cb-detail-style-select')?.value || '';
    const q = (tplFilter?.value || '').trim().toLowerCase();
    const keys = Object.keys(catalog || {}).filter((k) => !q || k.toLowerCase().includes(q));
    tplGrid.innerHTML = '';
    if (!keys.length) {
      tplGrid.innerHTML = '<div style="font-size:12px; color:var(--text-muted); grid-column:1/-1;">No templates match your search.</div>';
      return;
    }
    keys.forEach((styleKey) => {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'cb-tpl-card' + (styleKey === activeStyle ? ' active' : '');
      const shortName = styleDisplayName(styleKey);
      btn.innerHTML = `
        <span class="cb-tpl-name" title="${styleKey}">${shortName}</span>
      `;
      btn.addEventListener('click', async () => {
        await applyTemplateStyleToActiveCard(styleKey);
        tplModal?.classList.remove('open');
      });
      tplGrid.appendChild(btn);
    });
  }

  document.getElementById('cb-browse-templates-btn')?.addEventListener('click', () => {
    if (tplFilter) tplFilter.value = '';
    renderTemplatePickerGrid();
    tplModal?.classList.add('open');
  });
  tplFilter?.addEventListener('input', renderTemplatePickerGrid);
  tplCloseBtn?.addEventListener('click', () => tplModal?.classList.remove('open'));
  tplModal?.addEventListener('click', (e) => {
    if (e.target === tplModal) tplModal.classList.remove('open');
  });

  const syncField = (id, fn) => {
    const el = document.getElementById(id);
    el.addEventListener('focus', () => { const c = getActiveCard(); if (c) pushUndoState(c); });
    el.addEventListener('input', (e) => {
      const card = getActiveCard();
      if (!card) return;
      fn(card, e.target.value);
      scheduleRender(card);
      persistState(true);
    });
  };

  syncField('cb-field-name', (c, v) => {
    if (c.original_name === undefined) c.original_name = c.official_name || c.name || '';
    c.name = v;
    if ((state.faceIndex ?? 0) === 0 && !String(c.export_name || '').trim()) {
      scheduleSyncProjectName(c, v);
    }
    if (!c._official_manually_edited && c.original_name) {
      if (v.trim() && v.trim() !== c.original_name.trim()) {
        c.official_name = c.original_name;
      } else if (v.trim() === c.original_name.trim()) {
        c.official_name = '';
      }
      const offEl = document.getElementById('cb-field-official-name');
      if (offEl) offEl.value = c.official_name || '';
    }
    const toRes = resolveTitleAndOfficialLayout(c, currentProjectFace());
    const offColorEl = document.getElementById('cb-color-official');
    if (offColorEl && toRes.official?.color) offColorEl.value = toRes.official.color;
    layerManager?.render(c);
  });
  document.getElementById('cb-field-export-name')?.addEventListener('input', (e) => {
    const c = getActiveCard();
    if (!c) return;
    const clean = String(e.target.value || '').trim();
    c.export_name = clean;
    scheduleSyncProjectName(c, clean || c.name);
    renderLists();
    persistState(true);
  });
  syncField('cb-field-official-name', (c, v) => {
    c._official_manually_edited = true;
    c.official_name = v;
    const toRes = resolveTitleAndOfficialLayout(c, currentProjectFace());
    const offColorEl = document.getElementById('cb-color-official');
    if (offColorEl && toRes.official?.color) offColorEl.value = toRes.official.color;
    layerManager?.render(c);
  });
  document.getElementById('cb-official-nickname-bar')?.addEventListener('change', (e) => {
    const c = getActiveCard();
    if (!c) return;
    pushUndoState(c);
    c.hidden_layers = c.hidden_layers || {};
    if (e.target.checked) {
      delete c.hidden_layers.nickname_box;
    } else {
      c.hidden_layers.nickname_box = true;
    }
    if (c.layout?.official_title) {
      delete c.layout.official_title._custom_pos;
      delete c.layout.official_title._custom_size;
      delete c.layout.official_title._custom_color;
    }
    if (c.layout?.title) {
      delete c.layout.title._custom_pos;
    }
    const toRes = resolveTitleAndOfficialLayout(c, currentProjectFace());
    const offColorEl = document.getElementById('cb-color-official');
    if (offColorEl && toRes.official?.color) offColorEl.value = toRes.official.color;
    layerManager?.render(c);
    renderCardCanvas(c);
    persistState(true);
  });
  syncField('cb-field-mana', (c, v) => { c.mana_cost = v; });
  syncField('cb-field-type', (c, v) => { c.type_line = v; });
  syncField('cb-field-oracle', (c, v) => { c.oracle_text = v; });
  syncField('cb-field-flavor', (c, v) => { c.flavor_text = v; });
  document.getElementById('cb-clear-flavor-btn')?.addEventListener('click', () => {
    const c = getActiveCard();
    if (!c) return;
    pushUndoState(c);
    c.flavor_text = '';
    const flEl = document.getElementById('cb-field-flavor');
    if (flEl) flEl.value = '';
    renderCardCanvas(c);
    persistState(true);
  });
  syncField('cb-field-artist', (c, v) => { c.artist = v; });
  syncField('cb-field-set', (c, v) => {
    const raw = (v || '').trim().toLowerCase();
    const code = raw || 'mtg';
    c.set = code;
    updateSetPreviewIcon(code, c.rarity || 'common');
    renderSetSymbolPickerGrid(code, c.rarity || 'common', raw);
  });
  document.getElementById('cb-hide-set-symbol')?.addEventListener('change', (e) => {
    const card = getActiveCard();
    if (!card) return;
    pushUndoState(card);
    const L = ensureCardLayout(card);
    L.set_symbol = L.set_symbol || { ...DEFAULT_LAYOUT.set_symbol };
    L.set_symbol.hidden = Boolean(e.target.checked);
    if (L.set_symbol.hidden && selectedElementKey === 'set_symbol') selectedElementKey = null;
    renderCardCanvas(card);
    persistState(true);
  });
  document.getElementById('cb-field-rarity')?.addEventListener('change', (e) => {
    const c = getActiveCard();
    if (!c) return;
    pushUndoState(c);
    c.rarity = (e.target.value || 'common').toLowerCase();
    updateSetPreviewIcon(c.set || 'mtg', c.rarity);
    renderSetSymbolPickerGrid(c.set || 'mtg', c.rarity, '');
    renderCardCanvas(c);
    persistState(true);
  });
  syncField('cb-field-pt', (c, v) => {
    const parts = v.split('/');
    c.power = parts[0]?.trim() || null;
    c.toughness = parts[1]?.trim() || null;
  });
  const bindTextColor = (elId, layoutKey) => {
    syncField(elId, (c, v) => {
      c.layout = c.layout || {};
      c.layout[layoutKey] = c.layout[layoutKey] || {};
      c.layout[layoutKey].color = v;
      if (layoutKey === 'official_title') c.layout[layoutKey]._custom_color = true;
    });
  };
  bindTextColor('cb-color-title', 'title');
  bindTextColor('cb-color-official', 'official_title');
  bindTextColor('cb-color-type', 'type_line');
  bindTextColor('cb-color-oracle', 'oracle_box');
  bindTextColor('cb-color-pt', 'pt_text');
  bindTextColor('cb-color-artist', 'artist');
  bindTextColor('cb-color-adv-title', 'adventure_title');
  bindTextColor('cb-color-adv-type', 'adventure_type_line');
  bindTextColor('cb-color-adv-oracle', 'adventure_oracle_box');
  const syncAdventureField = (id, prop) => syncField(id, (c, v) => {
    if (c.adventure) c.adventure[prop] = v;
  });
  syncAdventureField('cb-field-adv-name', 'name');
  syncAdventureField('cb-field-adv-mana', 'mana_cost');
  syncAdventureField('cb-field-adv-type', 'type_line');
  syncAdventureField('cb-field-adv-oracle', 'oracle_text');
  syncField('cb-brightness', (c, v) => {
    c.brightness = parseFloat(v);
    document.getElementById('cb-brightness-val').textContent = Number(c.brightness).toFixed(2);
  });
  syncField('cb-art-scale', (c, v) => {
    const L = ensureCardLayout(c);
    L.art.scale = parseFloat(v) || 1.0;
    L.art.stretch = false;
    const sv = document.getElementById('cb-art-scale-val');
    if (sv) sv.textContent = Number(L.art.scale).toFixed(2);
  });

  const bgPicker = document.getElementById('cb-bg-color-picker');
  const bgText = document.getElementById('cb-bg-color-text');
  const bgClearBtn = document.getElementById('cb-bg-color-clear');
  bgPicker.addEventListener('input', (e) => {
    const card = getActiveCard();
    if (!card) return;
    card.bg_color = e.target.value;
    bgText.value = e.target.value;
    renderCardCanvas(card);
    persistState(true);
  });
  bgText.addEventListener('change', (e) => {
    const card = getActiveCard();
    if (!card) return;
    const val = (e.target.value || '').trim();
    if (!val) {
      card.bg_color = '#111111';
      bgText.value = '#111111';
      bgPicker.value = '#111111';
    } else if (/^#[0-9a-fA-F]{6}$/.test(val)) {
      card.bg_color = val;
      bgPicker.value = val;
    }
    renderCardCanvas(card);
    persistState(true);
  });
  bgClearBtn?.addEventListener('click', () => {
    const card = getActiveCard();
    if (!card) return;
    pushUndoState(card);
    card.bg_color = '#111111';
    bgText.value = '#111111';
    bgPicker.value = '#111111';
    renderCardCanvas(card);
    persistState(true);
  });

  artworkActions.crop = () => {
    const card = getActiveCard();
    if (!card) return;
    const src = toSameOriginUrl(card.art_source_url || card.custom_art_data || card.art_crop_url);
    if (!src) return showToast('This card has no artwork loaded.');
    cropModal.open(src, card.crop_mask || 'classic_box');
  };

  document.getElementById('cb-save-single-btn').addEventListener('click', async () => {
    const card = getActiveCard();
    if (!card) return;
    await persistState(false);
  });

  document.getElementById('cb-export-single-pdf-btn').addEventListener('click', async () => {
    const card = getActiveCard();
    if (!card) return;
    await exportCardsBatch([card], 'fronts', 'pdf', getSingleExportDpi(), true);
  });

  const interactiveCheck = document.getElementById('cb-interactive-mode');
  interactiveCheck?.addEventListener('change', () => {
    const card = getActiveCard();
    if (card) renderCardCanvas(card);
  });

  document.getElementById('cb-reset-all-btn')?.addEventListener('click', async () => {
    const card = getActiveCard();
    if (!card) return;
    pushUndoState(card);
    const face = currentProjectFace();
    card.custom_art_data = null;
    card.art_crop_url = card.art_source_url || card.scryfall_art_url || face?.art_layer?.url || card.art_crop_url;
    card.art_source_url = null;
    if (face && face._original_ui_state) {
      resetCardToOriginalFace(card, face);
    } else {
      card.layout = face ? buildLayoutFromProjectFace(face) : JSON.parse(JSON.stringify(DEFAULT_LAYOUT));
      card.layer_order = [...DEFAULT_LAYER_ORDER];
      card.layer_opacities = {};
      card.layer_colors = {};
      card.hidden_layers = { border: true };
    }
    card.brightness = 1.0;
    card.bg_color = '';
    card.art_over_top = false;
    card.hide_card_text = false;
    card.crop_mask = 'free';
    card.frame_opacity = 1.0;
    card.shapes = [];
    selectedElementKey = null;
    populateDetailControls(card);
    layerManager.render(card);
    renderFrameSelectors(card);
    renderCardCanvas(card);
    persistState(true);
    showToast('Card reset to original state.');
  });

  // Independent Layout selector (changes text/art geometry & filters component submenus to this template)
  document.getElementById('cb-layout-select')?.addEventListener('change', (e) => {
    const card = getActiveCard();
    const tplName = e.target.value;
    if (!card || !tplName) return;
    pushUndoState(card);
    const face = currentProjectFace();
    if (face) {
      applyTemplateLayoutToFace(card, face, tplName);
    } else {
      card.frame_components = card.frame_components || {};
      card.frame_components.style = tplName;
    }
    layerManager?.setLayoutFilter(tplName, card, { backFace: (state.project?.faces || []).indexOf(face) === 1 });
    // Swap the frame components to the new layout's pack so the art matches the geometry.
    const framesChanged = layerManager?.applyLayoutPackFrames(card) || 0;
    if (framesChanged) layerManager?.render(card);
    populateDetailControls(card);
    renderCardCanvas(card);
    persistState(true);
    showToast(framesChanged ? `Layout applied: ${tplName} (frames updated)` : `Layout applied: ${tplName}`);
  });

  function getActiveStageCanvas() {
    const projectWrap = document.getElementById('cb-project-wrap');
    const projectCanvas = document.getElementById('cb-project-canvas');
    if (projectWrap && projectWrap.style.display !== 'none' && projectCanvas) {
      return projectCanvas;
    }
    return canvas;
  }

  function getCanvasMouseCoords(evt) {
    const activeCanvas = getActiveStageCanvas();
    const rect = activeCanvas.getBoundingClientRect();
    if (!rect.width || !rect.height) return { x: 0, y: 0 };
    return {
      x: (evt.clientX - rect.left) * (750 / rect.width),
      y: (evt.clientY - rect.top) * (1050 / rect.height),
    };
  }

  function isFramePixelOpaque(card, layerKey, mx, my) {
    if (mx < 0 || mx > 750 || my < 0 || my > 1050) return false;
    const crop = card.layer_crops?.[layerKey];
    if (crop && crop.w > 0 && crop.h > 0) {
      if (mx < crop.x || mx > crop.x + crop.w || my < crop.y || my > crop.y + crop.h) return false;
    }
    const base = baseLayerKey(layerKey, card);
    const fc = card.frame_components || {};
    const face = currentProjectFace();
    if (base === 'nickname_box') {
      if (!isNicknameBarActive(card, face)) return false;
    } else {
      const relPath = fc[layerKey] || fc[base] || (FRAME_DERIVED_LAYERS.has(base) ? fc.background : '');
      if (!relPath) return false;
    }
    if (base === 'background' || base === 'pinlines') {
      const L = ensureCardLayout(card);
      const a = L.art;
      if (a && mx >= a.x && mx <= a.x + a.w && my >= a.y && my <= a.y + a.h) return false;
      return true;
    }
    if (base === 'border') {
      return mx < 36 || mx > 714 || my < 36 || my > 978;
    }
    const box = getDefaultLayerCropRect(layerKey, card, face);
    if (box && box.w > 0 && box.h > 0) {
      return mx >= box.x && mx <= box.x + box.w && my >= box.y && my <= box.y + box.h;
    }
    return false;
  }

  function findAllHitTargets(mx, my, card, ignoreHandles = false) {
    const hits = [];
    // 0. Active live Layer Crop Box handles & body take priority unless cycling behind
    if (!ignoreHandles && activeCropLayerKey && card.layer_crops?.[activeCropLayerKey]) {
      const c = card.layer_crops[activeCropLayerKey];
      if (c.w > 0 && c.h > 0) {
        for (const h of getHandlesForRegion({ ...c, resizable: true })) {
          if (Math.abs(mx - h.x) <= HANDLE_SIZE + 2 && Math.abs(my - h.y) <= HANDLE_SIZE + 2) {
            hits.push({ type: 'crop-handle', key: activeCropLayerKey, handle: h.id, cursor: h.cursor, region: c });
            return hits;
          }
        }
        if (mx >= c.x && mx <= c.x + c.w && my >= c.y && my <= c.y + c.h) {
          hits.push({ type: 'crop-move', key: activeCropLayerKey, cursor: 'move', region: c });
          return hits;
        }
      }
    }

    const regions = getInteractiveRegions(card);
    if (!ignoreHandles) {
      const selRegion = regions.find((r) => r.key === selectedElementKey);
      if (selRegion) {
        for (const h of getHandlesForRegion(selRegion)) {
          if (Math.abs(mx - h.x) <= HANDLE_SIZE && Math.abs(my - h.y) <= HANDLE_SIZE) {
            hits.push({ type: 'handle', key: selRegion.key, handle: h.id, cursor: h.cursor, region: selRegion });
            return hits;
          }
        }
      }
    }

    // 1. Text & icon foreground regions (topmost)
    const textKeys = new Set(TEXT_KEYS);
    for (const r of regions) {
      if (!textKeys.has(r.key)) continue;
      if (mx >= r.x && mx <= r.x + r.w && my >= r.y && my <= r.y + r.h) {
        hits.push({ type: 'region', key: r.key, cursor: 'move', region: r });
      }
    }

    // 2. Layer stack from topmost to bottommost (shapes, art, duplicated layers, and frame components)
    const hidden = Array.isArray(card.hidden_layers)
      ? Object.fromEntries(card.hidden_layers.map((k) => [k, true]))
      : (card.hidden_layers || {});
    const order = Array.isArray(card.layer_order) && card.layer_order.length
      ? card.layer_order
      : [...DEFAULT_LAYER_ORDER];
    const regionMap = new Map(regions.map((r) => [r.key, r]));

    for (let i = order.length - 1; i >= 0; i--) {
      const key = order[i];
      if (hidden[key]) continue;
      const base = baseLayerKey(key, card);
      if (key.startsWith('shape:')) {
        const r = regionMap.get(key);
        if (r && mx >= r.x && mx <= r.x + r.w && my >= r.y && my <= r.y + r.h) {
          hits.push({ type: 'region', key, cursor: 'move', region: r });
        }
      } else if (base === 'art') {
        const crop = card.layer_crops?.[key];
        if (crop && crop.w > 0 && crop.h > 0) {
          if (mx < crop.x || mx > crop.x + crop.w || my < crop.y || my > crop.y + crop.h) continue;
        }
        const r = regionMap.get('art');
        if (r && mx >= r.x && mx <= r.x + r.w && my >= r.y && my <= r.y + r.h) {
          hits.push({ type: key === 'art' ? 'region' : 'frame', key, cursor: key === 'art' ? 'move' : 'pointer', region: key === 'art' ? r : null });
        } else if (card.art_over_top && (!crop || (mx >= crop.x && mx <= crop.x + crop.w && my >= crop.y && my <= crop.y + crop.h))) {
          hits.push({ type: key === 'art' ? 'region' : 'frame', key, cursor: key === 'art' ? 'move' : 'pointer', region: key === 'art' ? r : null });
        }
      } else if (isFramePixelOpaque(card, key, mx, my)) {
        hits.push({ type: 'frame', key, cursor: 'pointer', region: null });
      }
    }
    return hits;
  }

  function findHitTarget(mx, my, card) {
    const hits = findAllHitTargets(mx, my, card);
    return hits.length ? hits[0] : null;
  }

  function setActiveTool(tool) {
    activeTool = tool || 'select';
    document.querySelectorAll('#cb-ps-toolbox .cb-tool-btn').forEach((btn) => {
      btn.classList.toggle('active', btn.dataset.tool === activeTool);
    });
    const cur = activeTool === 'select' ? 'default' : 'crosshair';
    canvas.style.cursor = cur;
    const pc = document.getElementById('cb-project-canvas');
    if (pc) pc.style.cursor = cur;
  }

  document.querySelectorAll('#cb-ps-toolbox .cb-tool-btn[data-tool]').forEach((btn) => {
    btn.addEventListener('click', () => {
      setActiveTool(btn.dataset.tool || 'select');
      if (activeTool !== 'select') closeTextPopover();
    });
  });

  // Contextual Text Inspector Popover inside Toolbox
  const TEXT_POPOVER_KEYS = new Set(TEXT_KEYS);
  const TEXT_POPOVER_LABELS = {
    title: 'Card Title',
    official_title: 'Official / Original Name',
    mana_cost: 'Mana Cost',
    type_line: 'Type Line',
    set_symbol: 'Set Symbol (Keyrune)',
    oracle_box: 'Oracle Rules Text',
    pt_text: 'Power / Toughness',
    artist: 'Artist',
    adventure_title: 'Adventure Title',
    adventure_mana_cost: 'Adventure Mana Cost',
    adventure_type_line: 'Adventure Type Line',
    adventure_oracle_box: 'Adventure Rules Text',
  };
  const textPopoverEl = document.getElementById('cb-text-popover');
  const textPopoverTitleEl = document.getElementById('cb-text-popover-title');
  const toolTextBtn = document.getElementById('cb-tool-text-btn');
  const toolOfficialBtn = document.getElementById('cb-tool-official-btn');
  let activeTextPopoverKey = 'title';

  // Rules-box spacing controls (layout.<box>.letter_spacing / line_spacing), in %.
  const TEXT_SPACING_PROPS = {
    letter_spacing: { min: -15, max: 15, def: 0 },
    line_spacing: { min: 70, max: 160, def: 100 },
  };

  function syncTextSizeInputs(card) {
    if (!card) return;
    const L = ensureCardLayout(card);
    const toRes = resolveTitleAndOfficialLayout(card, currentProjectFace());
    document.querySelectorAll('.cb-text-size-input').forEach((inp) => {
      const k = inp.dataset.sizeKey;
      if (k === 'mana_cost' || k === 'adventure_mana_cost') inp.value = Math.round(L[k]?.size ?? 35);
      else if (k === 'set_symbol') inp.value = Math.round(L.set_symbol?.size ?? 41);
      else if (k === 'official_title') inp.value = Math.round(toRes.official?.font_size ?? (L.official_title?._custom_size ? L.official_title.font_size : (supportsNicknameBar(currentProjectFace(), card) && !card.hidden_layers?.nickname_box ? 20 : 17)));
      else if (k === 'title') inp.value = Math.round(toRes.title?.font_size ?? L.title?.font_size ?? 32);
      else if (L[k]) inp.value = Math.round(L[k].font_size ?? 24);
    });
    document.querySelectorAll('.cb-text-spacing-input').forEach((inp) => {
      const spec = TEXT_SPACING_PROPS[inp.dataset.spacingProp] || TEXT_SPACING_PROPS.letter_spacing;
      const v = Number(L[inp.dataset.spacingKey]?.[inp.dataset.spacingProp || 'letter_spacing']);
      inp.value = Number.isFinite(v) ? v : spec.def;
    });
    const nickBarCheck = document.getElementById('cb-official-nickname-bar');
    if (nickBarCheck) {
      const supNick = supportsNicknameBar(currentProjectFace(), card);
      nickBarCheck.disabled = !supNick;
      nickBarCheck.checked = supNick && !card.hidden_layers?.nickname_box;
    }
  }

  function openTextPopover(textKey, focusInput = false) {
    if (!textPopoverEl) return;
    const key = TEXT_POPOVER_KEYS.has(textKey) ? textKey : 'title';
    activeTextPopoverKey = key;
    const card = getActiveCard();
    if (card) syncTextSizeInputs(card);
    if (textPopoverTitleEl) textPopoverTitleEl.textContent = TEXT_POPOVER_LABELS[key] || 'Text Settings';
    textPopoverEl.querySelectorAll('.cb-text-tab[data-adventure]').forEach((t) => {
      t.style.display = card?.adventure ? '' : 'none';
    });
    textPopoverEl.querySelectorAll('.cb-text-tab').forEach((t) => {
      t.classList.toggle('active', t.dataset.textTab === key);
    });
    textPopoverEl.querySelectorAll('.cb-text-group').forEach((g) => {
      g.classList.toggle('active', g.dataset.textKey === key);
    });
    textPopoverEl.style.display = 'block';
    if (key === 'set_symbol' && card) {
      const hideSetEl = document.getElementById('cb-hide-set-symbol');
      if (hideSetEl) hideSetEl.checked = Boolean(card.layout?.set_symbol?.hidden);
      renderSetSymbolPickerGrid(card.set || 'mtg', card.rarity || 'common', '');
    }
    toolTextBtn?.classList.toggle('active', key !== 'official_title');
    toolOfficialBtn?.classList.toggle('active', key === 'official_title');
    if (focusInput) {
      const inp = textPopoverEl.querySelector(`.cb-text-group[data-text-key="${key}"] input[type="text"], .cb-text-group[data-text-key="${key}"] textarea`);
      inp?.focus();
    }
  }

  function closeTextPopover() {
    if (!textPopoverEl) return;
    textPopoverEl.style.display = 'none';
    toolTextBtn?.classList.remove('active');
    toolOfficialBtn?.classList.remove('active');
  }

  toolTextBtn?.addEventListener('click', () => {
    if (textPopoverEl?.style.display === 'block' && activeTextPopoverKey !== 'official_title') {
      closeTextPopover();
    } else {
      const k = TEXT_POPOVER_KEYS.has(selectedElementKey) ? selectedElementKey : 'title';
      openTextPopover(k, true);
    }
  });

  toolOfficialBtn?.addEventListener('click', () => {
    if (textPopoverEl?.style.display === 'block' && activeTextPopoverKey === 'official_title') {
      closeTextPopover();
    } else {
      openTextPopover('official_title', true);
    }
  });

  document.getElementById('cb-text-popover-close')?.addEventListener('click', closeTextPopover);
  document.querySelectorAll('#cb-text-tabs .cb-text-tab').forEach((tab) => {
    tab.addEventListener('click', () => openTextPopover(tab.dataset.textTab, true));
  });

  document.querySelectorAll('.cb-text-size-input').forEach((inp) => {
    inp.addEventListener('focus', () => { const c = getActiveCard(); if (c) pushUndoState(c); });
    inp.addEventListener('input', () => {
      const card = getActiveCard();
      if (!card) return;
      const L = ensureCardLayout(card);
      const k = inp.dataset.sizeKey;
      const val = parseInt(inp.value, 10);
      if (!Number.isFinite(val)) return;
      if (k === 'mana_cost' || k === 'adventure_mana_cost') L[k].size = Math.max(14, Math.min(64, val));
      else if (k === 'set_symbol') L.set_symbol.size = Math.max(14, Math.min(72, val));
      else if (L[k]) {
        L[k].font_size = Math.max(10, Math.min(72, val));
        if (k === 'official_title') L[k]._custom_size = true;
      }
      scheduleRender(card);
      persistState(true);
    });
  });

  document.querySelectorAll('.cb-text-spacing-input').forEach((inp) => {
    inp.addEventListener('focus', () => { const c = getActiveCard(); if (c) pushUndoState(c); });
    inp.addEventListener('input', () => {
      const card = getActiveCard();
      if (!card) return;
      const L = ensureCardLayout(card);
      const k = inp.dataset.spacingKey;
      const prop = inp.dataset.spacingProp || 'letter_spacing';
      const spec = TEXT_SPACING_PROPS[prop];
      const val = parseFloat(String(inp.value).replace(',', '.'));
      if (!spec || !Number.isFinite(val) || !L[k]) return;
      L[k][prop] = Math.max(spec.min, Math.min(spec.max, val));
      scheduleRender(card);
      persistState(true);
    });
  });

  // Movable floating Photoshop Toolbox
  const toolboxEl = document.getElementById('cb-ps-toolbox');
  const toolboxHandle = document.getElementById('cb-toolbox-drag-handle');
  if (toolboxEl && toolboxHandle) {
    let tbDrag = null;
    toolboxHandle.addEventListener('pointerdown', (e) => {
      e.preventDefault();
      const stageRect = toolboxEl.closest('.cb-stage')?.getBoundingClientRect();
      const tbRect = toolboxEl.getBoundingClientRect();
      if (!stageRect) return;
      tbDrag = {
        startX: e.clientX,
        startY: e.clientY,
        origLeft: tbRect.left - stageRect.left,
        origTop: tbRect.top - stageRect.top,
        maxLeft: Math.max(0, stageRect.width - tbRect.width - 8),
        maxTop: Math.max(0, stageRect.height - tbRect.height - 8),
      };
      toolboxHandle.setPointerCapture?.(e.pointerId);
    });
    window.addEventListener('pointermove', (e) => {
      if (!tbDrag) return;
      const nx = Math.max(6, Math.min(tbDrag.maxLeft, tbDrag.origLeft + (e.clientX - tbDrag.startX)));
      const ny = Math.max(6, Math.min(tbDrag.maxTop, tbDrag.origTop + (e.clientY - tbDrag.startY)));
      toolboxEl.style.left = `${Math.round(nx)}px`;
      toolboxEl.style.top = `${Math.round(ny)}px`;
    });
    window.addEventListener('pointerup', () => { tbDrag = null; });
  }

  // Collapsible left sidebar & icon-only rail
  const sidebarEl = document.getElementById('cb-sidebar');
  document.getElementById('cb-sidebar-collapse-btn')?.addEventListener('click', () => {
    sidebarEl?.classList.add('collapsed');
  });
  document.getElementById('cb-sidebar-expand-btn')?.addEventListener('click', () => {
    sidebarEl?.classList.remove('collapsed');
  });
  sidebarEl?.querySelectorAll('.cb-rail-btn[data-rail-act="back"]').forEach((btn) => {
    btn.addEventListener('click', () => document.getElementById('cb-back-btn')?.click());
  });
  sidebarEl?.querySelectorAll('.cb-rail-btn[data-rail-sec]').forEach((btn) => {
    btn.addEventListener('click', () => {
      sidebarEl.classList.remove('collapsed');
      const sec = btn.dataset.railSec;
      const acc = sidebarEl.querySelector(`details[data-section="${sec}"]`);
      if (acc) {
        acc.open = true;
        acc.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
      }
    });
  });

  function syncArtInputsFromLayout(L) {
    const scEl = document.getElementById('cb-art-scale');
    const scValEl = document.getElementById('cb-art-scale-val');
    const oxEl = document.getElementById('cb-art-ox');
    const oyEl = document.getElementById('cb-art-oy');
    if (scEl) scEl.value = L.art.scale ?? 1.0;
    if (scValEl) scValEl.textContent = Number(L.art.scale ?? 1.0).toFixed(2);
    if (oxEl) oxEl.value = Math.round(L.art.offset_x ?? 0);
    if (oyEl) oyEl.value = Math.round(L.art.offset_y ?? 0);
  }

  const handleStageMouseDown = (evt) => {
    const card = getActiveCard();
    if (!interactiveCheck?.checked || !card) return;
    const { x: mx, y: my } = getCanvasMouseCoords(evt);

    // Photoshop-style Shape Tool drawing
    if (activeTool !== 'select') {
      const color = document.getElementById('cb-tool-color')?.value || '#000000';
      const opacity = parseFloat(document.getElementById('cb-tool-opacity')?.value || '0.55');
      const preDragSnap = cloneCardSnapshot(card);
      draftShape = {
        id: 's_' + Date.now() + '_' + Math.floor(Math.random() * 1000),
        type: activeTool,
        x: mx,
        y: my,
        w: 1,
        h: 1,
        color,
        opacity: Number.isFinite(opacity) ? opacity : 0.55,
        radius: activeTool === 'rounded' ? 16 : 0,
      };
      dragState = { mode: 'draw-shape', startX: mx, startY: my, changed: false, preDragSnap };
      renderCardCanvas(card);
      return;
    }

    // Shift+Drag moves the currently selected component directly (even if it sits behind another layer)
    if (evt.shiftKey && !evt.ctrlKey && !evt.metaKey && (activeCropLayerKey || selectedElementKey)) {
      const targetKey = activeCropLayerKey || selectedElementKey;
      const preDragSnap = cloneCardSnapshot(card);
      if (activeCropLayerKey && card.layer_crops?.[activeCropLayerKey]) {
        dragState = {
          mode: 'crop-move',
          key: activeCropLayerKey,
          handle: null,
          startX: mx,
          startY: my,
          initialCrop: { ...card.layer_crops[activeCropLayerKey] },
          changed: false,
          preDragSnap,
        };
        renderCardCanvas(card);
        return;
      }
      const L = ensureCardLayout(card);
      const isMovableKey = targetKey === 'art' || targetKey.startsWith('shape:') || Boolean(L[targetKey]);
      if (isMovableKey) {
        const initialLayout = JSON.parse(JSON.stringify(L));
        if (targetKey === 'title' || targetKey === 'official_title') {
          const toSeed = resolveTitleAndOfficialLayout(card, currentProjectFace());
          if (targetKey === 'title' && toSeed.title) Object.assign(initialLayout.title, toSeed.title);
          if (targetKey === 'official_title' && toSeed.official) Object.assign(initialLayout.official_title, toSeed.official);
        }
        dragState = {
          mode: 'move',
          key: targetKey,
          startX: mx,
          startY: my,
          initialLayout,
          initialShapes: JSON.parse(JSON.stringify(card.shapes || [])),
          changed: false,
          preDragSnap,
        };
        startLayerDragSession(card, targetKey);
        if (state.project && currentProjectFace() && _projectCleanReady) {
          paintProjectWithOverlays(document.getElementById('cb-project-canvas'), card);
        } else {
          renderCardCanvas(card);
        }
        return;
      }
    }

    const cycleBehind = Boolean(evt.ctrlKey || evt.metaKey);
    if (evt.ctrlKey) evt.preventDefault();
    const hits = findAllHitTargets(mx, my, card, cycleBehind);
    if (!hits.length) {
      if (activeCropLayerKey) {
        activeCropLayerKey = null;
        layerManager?.setCropKey(null);
        layerManager?.render(card);
      }
      selectedElementKey = null;
      layerManager?.setSelected(null);
      closeTextPopover();
      renderCardCanvas(card);
      return;
    }

    let hit = hits[0];
    if (cycleBehind && hit.type !== 'handle' && hit.type !== 'crop-handle' && hits.length > 1) {
      const curIdx = hits.findIndex((h) => h.key === selectedElementKey);
      hit = hits[(curIdx + 1) % hits.length];
    }

    // Clicking outside the active crop box finishes crop mode cleanly
    if (activeCropLayerKey && hit.type !== 'crop-handle' && hit.type !== 'crop-move') {
      activeCropLayerKey = null;
      layerManager?.setCropKey(null);
      layerManager?.render(card);
    }

    selectedElementKey = hit.key;
    layerManager?.setSelected(hit.key);

    if (TEXT_POPOVER_KEYS.has(hit.key)) {
      openTextPopover(hit.key, false);
    } else {
      closeTextPopover();
    }

    if (hit.type === 'crop-handle' || hit.type === 'crop-move') {
      const preDragSnap = cloneCardSnapshot(card);
      const initCrop = { ...(card.layer_crops?.[hit.key] || { x: 0, y: 0, w: 750, h: 1050 }) };
      dragState = {
        mode: hit.type === 'crop-handle' ? 'crop-resize' : 'crop-move',
        key: hit.key,
        handle: hit.handle || null,
        startX: mx,
        startY: my,
        initialCrop: initCrop,
        changed: false,
        preDragSnap,
      };
      renderCardCanvas(card);
      return;
    }

    if (hit.type === 'frame') {
      renderCardCanvas(card);
      return;
    }

    const L = ensureCardLayout(card);
    const preDragSnap = cloneCardSnapshot(card);
    const initialLayout = JSON.parse(JSON.stringify(L));
    if (hit.key === 'title' || hit.key === 'official_title') {
      const toSeed = resolveTitleAndOfficialLayout(card, currentProjectFace());
      if (hit.key === 'title' && toSeed.title) Object.assign(initialLayout.title, toSeed.title);
      if (hit.key === 'official_title' && toSeed.official) Object.assign(initialLayout.official_title, toSeed.official);
    }
    const initialShapes = JSON.parse(JSON.stringify(card.shapes || []));
    if (hit.type === 'handle') {
      dragState = { mode: 'resize', key: hit.key, handle: hit.handle, startX: mx, startY: my, initialLayout, initialShapes, changed: false, preDragSnap };
    } else if (hit.key === 'art' && evt.altKey) {
      dragState = { mode: 'pan-art', key: 'art', startX: mx, startY: my, initialLayout, initialShapes, changed: false, preDragSnap };
    } else {
      dragState = { mode: 'move', key: hit.key, startX: mx, startY: my, initialLayout, initialShapes, changed: false, preDragSnap };
    }
    if (dragState && (dragState.key === 'art' || String(dragState.key || '').startsWith('shape:'))) {
      startLayerDragSession(card, dragState.key);
    }
    if (state.project && currentProjectFace() && _projectCleanReady) {
      paintProjectWithOverlays(document.getElementById('cb-project-canvas'), card);
    } else {
      renderCardCanvas(card);
    }
  };

  // Workspace Zoom (Ctrl+Scroll + topbar buttons), Scroll Sync & Panning (Space+Drag, Middle-Click+Drag, or Empty-Grid-Drag)
  const stageViewport = document.getElementById('cb-stage-viewport') || document.querySelector('.cb-stage');
  const centerStageViewport = () => {
    if (!stageViewport) return;
    stageViewport.scrollLeft = Math.max(0, Math.round((stageViewport.scrollWidth - stageViewport.clientWidth) / 2));
    stageViewport.scrollTop = Math.max(0, Math.round((stageViewport.scrollHeight - stageViewport.clientHeight) / 2));
    drawPreviewRulers();
    paintStageOverlay(getActiveCard());
  };
  stageViewport?.addEventListener('scroll', () => {
    drawPreviewRulers();
    paintStageOverlay(getActiveCard());
  }, { passive: true });
  stageViewport?.addEventListener('wheel', (evt) => {
    if (!(evt.ctrlKey || evt.metaKey)) return;
    evt.preventDefault();
    const delta = evt.deltaY < 0 ? 0.1 : -0.1;
    applyPreviewZoom(previewZoom + delta);
  }, { passive: false });
  document.querySelector('.cb-ruler-corner')?.addEventListener('click', () => {
    applyPreviewZoom(1.0);
    requestAnimationFrame(centerStageViewport);
  });
  document.getElementById('cb-zoom-in-btn')?.addEventListener('click', () => applyPreviewZoom(previewZoom + 0.15));
  document.getElementById('cb-zoom-out-btn')?.addEventListener('click', () => applyPreviewZoom(previewZoom - 0.15));
  document.getElementById('cb-zoom-reset-btn')?.addEventListener('click', () => {
    applyPreviewZoom(1.0);
    requestAnimationFrame(centerStageViewport);
  });

  let spacePanHeld = false;
  let workspacePan = null;
  window.addEventListener('keydown', (e) => {
    if (e.code !== 'Space' || detailView.style.display === 'none') return;
    const tag = document.activeElement ? document.activeElement.tagName.toLowerCase() : '';
    if (tag === 'input' || tag === 'textarea' || tag === 'select' || tag === 'button') return;
    if (!spacePanHeld) {
      spacePanHeld = true;
      stageViewport?.classList.add('space-pan-ready');
    }
    e.preventDefault();
  });
  window.addEventListener('keyup', (e) => {
    if (e.code === 'Space') {
      spacePanHeld = false;
      stageViewport?.classList.remove('space-pan-ready');
    }
  });

  // Unified workspace mousedown: handles out-of-bounds resize handles/elements anywhere in the workspace,
  // while panning or deselecting when clicking on truly empty pasteboard grid.
  stageViewport?.addEventListener('mousedown', (evt) => {
    const onInteractiveUi = Boolean(evt.target.closest('button, input, select, textarea, label, .cb-ps-toolbox, .cb-text-popover'));
    if (onInteractiveUi) return;
    const isMiddle = evt.button === 1;
    if (isMiddle || spacePanHeld) {
      evt.preventDefault();
      evt.stopPropagation();
      workspacePan = {
        startX: evt.clientX,
        startY: evt.clientY,
        scrollLeft: stageViewport.scrollLeft,
        scrollTop: stageViewport.scrollTop,
        moved: false,
        startedOnEmptyGrid: false,
      };
      stageViewport.classList.add('is-panning');
      return;
    }
    if (evt.button !== 0) return;

    const card = getActiveCard();
    if (card && interactiveCheck?.checked) {
      if (activeTool !== 'select') {
        handleStageMouseDown(evt);
        return;
      }
      if (evt.shiftKey && !evt.ctrlKey && !evt.metaKey && (activeCropLayerKey || selectedElementKey)) {
        handleStageMouseDown(evt);
        return;
      }
      const { x: mx, y: my } = getCanvasMouseCoords(evt);
      const hits = findAllHitTargets(mx, my, card, Boolean(evt.ctrlKey || evt.metaKey));
      if (hits.length > 0) {
        handleStageMouseDown(evt);
        return;
      }
    }

    workspacePan = {
      startX: evt.clientX,
      startY: evt.clientY,
      scrollLeft: stageViewport.scrollLeft,
      scrollTop: stageViewport.scrollTop,
      moved: false,
      startedOnEmptyGrid: true,
    };
    stageViewport.classList.add('is-panning');
  });

  window.addEventListener('mousemove', (evt) => {
    if (!workspacePan || !stageViewport) return;
    const dx = evt.clientX - workspacePan.startX;
    const dy = evt.clientY - workspacePan.startY;
    if (Math.abs(dx) > 3 || Math.abs(dy) > 3) workspacePan.moved = true;
    stageViewport.scrollLeft = workspacePan.scrollLeft - dx;
    stageViewport.scrollTop = workspacePan.scrollTop - dy;
  });

  window.addEventListener('mouseup', () => {
    if (!workspacePan) return;
    const wasEmptyClick = workspacePan.startedOnEmptyGrid && !workspacePan.moved;
    workspacePan = null;
    stageViewport?.classList.remove('is-panning');
    if (wasEmptyClick) {
      const card = getActiveCard();
      if (!card) return;
      const hadSelection = Boolean(selectedElementKey || activeCropLayerKey);
      selectedElementKey = null;
      if (activeCropLayerKey) {
        activeCropLayerKey = null;
        layerManager?.setCropKey(null);
        layerManager?.render(card);
      }
      layerManager?.setSelected(null);
      closeTextPopover();
      if (hadSelection) {
        paintStageOverlay(card);
        persistState(true);
      }
    }
  });

  window.addEventListener('mousemove', (evt) => {
    const card = getActiveCard();
    if (!card || detailView.style.display === 'none') return;
    const wsMain = document.getElementById('cb-workspace-main');
    const wsRect = wsMain?.getBoundingClientRect();
    const inWorkspace = wsRect
      ? (evt.clientX >= wsRect.left && evt.clientX <= wsRect.right && evt.clientY >= wsRect.top && evt.clientY <= wsRect.bottom)
      : true;
    const { x: mx, y: my } = getCanvasMouseCoords(evt);
    rulerCursorPos = inWorkspace ? { x: mx, y: my } : { x: null, y: null };
    drawPreviewRulers();

    if (!dragState) {
      const activeStage = getActiveStageCanvas();
      if (!interactiveCheck?.checked) {
        activeStage.style.cursor = 'default';
        if (stageViewport) stageViewport.style.cursor = 'default';
        return;
      }
      if (activeTool !== 'select') {
        activeStage.style.cursor = 'crosshair';
        if (stageViewport) stageViewport.style.cursor = 'crosshair';
        return;
      }
      const hit = inWorkspace ? findHitTarget(mx, my, card) : null;
      const prevHover = hoveredElementKey;
      hoveredElementKey = hit ? hit.key : null;
      const cur = hit ? hit.cursor : 'default';
      activeStage.style.cursor = cur;
      if (stageViewport && !spacePanHeld && !workspacePan) stageViewport.style.cursor = cur;
      if (prevHover !== hoveredElementKey) {
        paintStageOverlay(card);
      }
      return;
    }

    if (dragState.mode === 'draw-shape' && draftShape) {
      const nx = Math.min(dragState.startX, mx);
      const ny = Math.min(dragState.startY, my);
      const nw = Math.abs(mx - dragState.startX);
      const nh = Math.abs(my - dragState.startY);
      draftShape.x = Math.round(nx);
      draftShape.y = Math.round(ny);
      draftShape.w = Math.max(1, Math.round(nw));
      draftShape.h = Math.max(1, Math.round(nh));
      if (nw > 4 || nh > 4) dragState.changed = true;
      scheduleRender(card);
      return;
    }

    const dx = mx - dragState.startX;
    const dy = my - dragState.startY;
    if (Math.abs(dx) > 0.5 || Math.abs(dy) > 0.5) dragState.changed = true;

    const init = dragState.initialLayout;
    const L = ensureCardLayout(card);
    const k = dragState.key;

    const allowSnap = !evt.altKey;
    activeCenterGuides = { x: false, y: false, xLabel: '', yLabel: '' };
    if (dragState.mode === 'crop-move' && dragState.initialCrop) {
      card.layer_crops = card.layer_crops || {};
      const ic = dragState.initialCrop;
      const raw = {
        x: Math.max(0, Math.min(750 - ic.w, Math.round(ic.x + dx))),
        y: Math.max(0, Math.min(1050 - ic.h, Math.round(ic.y + dy))),
        w: ic.w,
        h: ic.h,
      };
      const sn = snapBoxToCenter(raw, allowSnap);
      activeCenterGuides = { x: sn.snapX, y: sn.snapY, xLabel: sn.xLabel, yLabel: sn.yLabel };
      card.layer_crops[k] = { x: sn.x, y: sn.y, w: sn.w, h: sn.h };
      scheduleRender(card);
      return;
    } else if (dragState.mode === 'crop-resize' && dragState.initialCrop) {
      card.layer_crops = card.layer_crops || {};
      const ic = dragState.initialCrop;
      const h = dragState.handle || '';
      let nx = ic.x, ny = ic.y, nw = ic.w, nh = ic.h;
      if (h.includes('e')) nw = Math.max(16, Math.min(750 - ic.x, Math.round(ic.w + dx)));
      if (h.includes('s')) nh = Math.max(16, Math.min(1050 - ic.y, Math.round(ic.h + dy)));
      if (h.includes('w')) {
        const clampedDx = Math.max(-ic.x, Math.min(ic.w - 16, Math.round(dx)));
        nx = ic.x + clampedDx;
        nw = ic.w - clampedDx;
      }
      if (h.includes('n')) {
        const clampedDy = Math.max(-ic.y, Math.min(ic.h - 16, Math.round(dy)));
        ny = ic.y + clampedDy;
        nh = ic.h - clampedDy;
      }
      const sn = snapResizeEdgesToCenter({ x: nx, y: ny, w: nw, h: nh }, h, allowSnap);
      activeCenterGuides = { x: sn.snapX, y: sn.snapY, xLabel: sn.xLabel, yLabel: sn.yLabel };
      card.layer_crops[k] = { x: sn.x, y: sn.y, w: sn.w, h: sn.h };
      scheduleRender(card);
      return;
    } else if (dragState.mode === 'pan-art') {
      L.art.stretch = false;
      L.art.offset_x = (init.art.offset_x || 0) + dx;
      L.art.offset_y = (init.art.offset_y || 0) + dy;
    } else if (dragState.mode === 'move') {
      if (k === 'art') {
        const sn = snapBoxToCenter({ x: init.art.x + dx, y: init.art.y + dy, w: L.art.w, h: L.art.h }, allowSnap);
        activeCenterGuides = { x: sn.snapX, y: sn.snapY, xLabel: sn.xLabel, yLabel: sn.yLabel };
        L.art.x = sn.x; L.art.y = sn.y;
      }
      else if (k === 'title') {
        L.title.x = init.title.x + dx;
        L.title.y = init.title.y + dy;
        if (dragState.changed) L.title._custom_pos = true;
      }
      else if (k === 'official_title') {
        L.official_title.x = init.official_title.x + dx;
        L.official_title.y = init.official_title.y + dy;
        if (dragState.changed) L.official_title._custom_pos = true;
      }
      else if (k === 'mana_cost') { L.mana_cost.x = init.mana_cost.x + dx; L.mana_cost.y = init.mana_cost.y + dy; }
      else if (k === 'type_line') { L.type_line.x = init.type_line.x + dx; L.type_line.y = init.type_line.y + dy; }
      else if (k === 'set_symbol') { L.set_symbol.x = init.set_symbol.x + dx; L.set_symbol.y = (init.set_symbol.y ?? 620) + dy; }
      else if (k === 'oracle_box') { L.oracle_box.x = init.oracle_box.x + dx; L.oracle_box.y = init.oracle_box.y + dy; }
      else if (k === 'pt_text') { L.pt_text.x = init.pt_text.x + dx; L.pt_text.y = init.pt_text.y + dy; }
      else if (k === 'artist') { L.artist.x = init.artist.x + dx; L.artist.y = init.artist.y + dy; }
      else if (ADVENTURE_KEYS.includes(k)) { L[k].x = init[k].x + dx; L[k].y = init[k].y + dy; }
      else if (k.startsWith('shape:') && Array.isArray(card.shapes)) {
        const sid = k.slice(6);
        const sInit = (dragState.initialShapes || []).find((s) => s.id === sid);
        const sCur = card.shapes.find((s) => s.id === sid);
        if (sInit && sCur) {
          const sn = snapBoxToCenter({ x: sInit.x + dx, y: sInit.y + dy, w: sInit.w, h: sInit.h }, allowSnap);
          activeCenterGuides = { x: sn.snapX, y: sn.snapY, xLabel: sn.xLabel, yLabel: sn.yLabel };
          sCur.x = sn.x; sCur.y = sn.y;
        }
      }
    } else if (dragState.mode === 'resize') {
      const h = dragState.handle;
      if (k.startsWith('shape:') && Array.isArray(card.shapes)) {
        const sid = k.slice(6);
        const sInit = (dragState.initialShapes || []).find((s) => s.id === sid);
        const sCur = card.shapes.find((s) => s.id === sid);
        if (sInit && sCur) {
          let nx = sInit.x, ny = sInit.y, nw = sInit.w, nh = sInit.h;
          if (h.includes('e')) nw = Math.max(20, sInit.w + dx);
          if (h.includes('s')) nh = Math.max(20, sInit.h + dy);
          if (h.includes('w')) { const pw = sInit.w - dx; if (pw >= 20) { nw = pw; nx = sInit.x + dx; } }
          if (h.includes('n')) { const ph = sInit.h - dy; if (ph >= 20) { nh = ph; ny = sInit.y + dy; } }
          const sn = snapResizeEdgesToCenter({ x: nx, y: ny, w: nw, h: nh }, h, allowSnap);
          activeCenterGuides = { x: sn.snapX, y: sn.snapY, xLabel: sn.xLabel, yLabel: sn.yLabel };
          sCur.x = sn.x; sCur.y = sn.y; sCur.w = sn.w; sCur.h = sn.h;
        }
      } else if (k === 'art') {
        const initArt = init.art;
        let nx = initArt.x, ny = initArt.y, nw = initArt.w, nh = initArt.h;
        if (h.includes('e')) nw = Math.max(60, initArt.w + dx);
        if (h.includes('s')) nh = Math.max(40, initArt.h + dy);
        if (h.includes('w')) { const pw = initArt.w - dx; if (pw >= 60) { nw = pw; nx = initArt.x + dx; } }
        if (h.includes('n')) { const ph = initArt.h - dy; if (ph >= 40) { nh = ph; ny = initArt.y + dy; } }

        const sn = snapResizeEdgesToCenter({ x: nx, y: ny, w: nw, h: nh }, h, allowSnap);
        activeCenterGuides = { x: sn.snapX, y: sn.snapY, xLabel: sn.xLabel, yLabel: sn.yLabel };
        L.art.x = sn.x; L.art.y = sn.y; L.art.w = sn.w; L.art.h = sn.h;
        L.art.stretch = true;
      } else if (k === 'oracle_box' || k === 'adventure_oracle_box') {
        let nx = init[k].x, ny = init[k].y, nw = init[k].w, nh = init[k].h;
        if (h.includes('e')) nw = Math.max(60, init[k].w + dx);
        if (h.includes('s')) nh = Math.max(40, init[k].h + dy);
        if (h.includes('w')) { const pw = init[k].w - dx; if (pw >= 60) { nw = pw; nx = init[k].x + dx; } }
        if (h.includes('n')) { const ph = init[k].h - dy; if (ph >= 40) { nh = ph; ny = init[k].y + dy; } }
        L[k].x = nx; L[k].y = ny; L[k].w = nw; L[k].h = nh;
      } else if (['title', 'type_line', 'official_title', 'adventure_title', 'adventure_type_line'].includes(k)) {
        if (h.includes('e')) {
          L[k].max_w = Math.max(100, (init[k].max_w || 470) + dx);
          if (dragState.changed && (k === 'title' || k === 'official_title')) L[k]._custom_pos = true;
        }
        if (h.includes('w')) {
          L[k].x = init[k].x + dx;
          L[k].max_w = Math.max(100, (init[k].max_w || 470) - dx);
          if (dragState.changed && (k === 'title' || k === 'official_title')) L[k]._custom_pos = true;
        }
        if (h.includes('s') || h.includes('n')) {
          const df = h.includes('s') ? dy : -dy;
          L[k].font_size = Math.max(10, Math.min(72, (init[k].font_size || 28) + df * 0.5));
          if (dragState.changed && k === 'official_title') L[k]._custom_size = true;
        }
      } else if (k === 'mana_cost' || k === 'adventure_mana_cost') {
        const delta = h.includes('s') || h.includes('e') ? dy + dx * 0.3 : -(dy + dx * 0.3);
        L[k].size = Math.max(14, Math.min(64, (init[k].size || 28) + delta * 0.4));
      } else if (k === 'set_symbol') {
        const delta = h.includes('s') || h.includes('e') ? dy : -dy;
        L.set_symbol.size = Math.max(16, Math.min(72, (init.set_symbol.size || 32) + delta * 0.5));
      } else if (k === 'pt_text') {
        const dir = h.includes('s') || h.includes('e') ? 1 : -1;
        L.pt_text.font_size = Math.max(16, Math.min(64, (init.pt_text.font_size || 34) + (dy + dx * 0.5) * dir * 0.4));
      } else if (k === 'artist') {
        const delta = h.includes('s') ? dy : -dy;
        L.artist.font_size = Math.max(10, Math.min(36, (init.artist.font_size || 16) + delta * 0.4));
      }
    }

    syncArtInputsFromLayout(L);
    scheduleRender(card);
  });

  window.addEventListener('mouseup', () => {
    activeCenterGuides = { x: false, y: false, xLabel: '', yLabel: '' };
    if (!dragState) return;
    const card = getActiveCard();
    const mode = dragState.mode;
    const changed = dragState.changed;
    const preSnap = dragState.preDragSnap;
    dragState = null;
    clearLayerDragSession();

    if (mode === 'draw-shape' && draftShape && card) {
      const s = { ...draftShape };
      draftShape = null;
      if (s.w < 16 && s.h < 16) {
        s.w = 260;
        s.h = 120;
        s.x = Math.max(10, Math.min(740 - s.w, Math.round(s.x - s.w / 2)));
        s.y = Math.max(10, Math.min(1040 - s.h, Math.round(s.y - s.h / 2)));
      }
      if (preSnap) pushUndoState(card, preSnap);
      if (!Array.isArray(card.shapes)) card.shapes = [];
      card.shapes.push(s);
      const key = `shape:${s.id}`;
      if (!Array.isArray(card.layer_order)) {
        card.layer_order = [...DEFAULT_LAYER_ORDER];
      }
      card.layer_order.push(key);
      card.layer_opacities = card.layer_opacities || {};
      card.layer_opacities[key] = s.opacity ?? 0.55;
      selectedElementKey = key;
      setActiveTool('select');
      if (layerManager) layerManager.expandedKey = key;
      layerManager?.setSelected(key);
      layerManager?.render(card);
      syncToolColorFromSelection(card);
      renderCardCanvas(card);
      persistState(true);
      return;
    }

    if (card) {
      if (changed && preSnap) pushUndoState(card, preSnap);
      renderCardCanvas(card);
      if (changed) persistState(true);
    }
  });
}

function promptCardBuilderExportCollision(collisions) {
  return new Promise((resolve) => {
    const modal = document.getElementById('cb-export-collision-modal');
    const listEl = document.getElementById('cb-exp-col-list');
    const closeBtn = document.getElementById('cb-exp-col-close');
    const cancelBtn = document.getElementById('cb-exp-col-cancel');
    const skipBtn = document.getElementById('cb-exp-col-skip');
    const overwriteBtn = document.getElementById('cb-exp-col-overwrite');
    const renameBtn = document.getElementById('cb-exp-col-rename');
    const autotagBtn = document.getElementById('cb-exp-col-autotag');
    if (!modal || !listEl) return resolve({ mode: 'overwrite', skip_ids: [] });

    listEl.innerHTML = '';
    const inputs = new Map();
    const skipChecks = new Map();
    (collisions || []).forEach((col) => {
      const row = document.createElement('div');
      row.style.cssText = 'display:flex; flex-direction:column; gap:4px; padding:8px; border:1px solid var(--border); border-radius:6px; background:var(--surface-2);';
      row.innerHTML = `
        <div class="row-between" style="font-size:12px; gap:8px;">
          <div><strong>${col.name || col.stem}</strong> <span style="color:var(--text-muted);">(${col.stem})</span></div>
          <label class="row" style="gap:4px; font-size:11.5px; cursor:pointer; user-select:none;">
            <input type="checkbox" class="cb-exp-col-skip-cb">
            <span>Skip</span>
          </label>
        </div>
        <input type="text" class="input cb-exp-col-rename-input" value="${col.suggested_name || `${col.stem}_1`}" style="font-size:12px;" placeholder="New filename...">
      `;
      const inp = row.querySelector('.cb-exp-col-rename-input');
      const cb = row.querySelector('.cb-exp-col-skip-cb');
      cb?.addEventListener('change', () => {
        if (inp) inp.disabled = cb.checked;
        row.style.opacity = cb.checked ? '0.6' : '1';
      });
      inputs.set(col.project_id, inp);
      skipChecks.set(col.project_id, cb);
      listEl.appendChild(row);
    });

    const getCheckedSkips = () => {
      const ids = [];
      skipChecks.forEach((cb, pid) => {
        if (cb?.checked) ids.push(pid);
      });
      return ids;
    };

    const cleanup = (result) => {
      modal.classList.remove('open');
      closeBtn?.removeEventListener('click', onCancel);
      cancelBtn?.removeEventListener('click', onCancel);
      skipBtn?.removeEventListener('click', onSkipAll);
      overwriteBtn?.removeEventListener('click', onOverwrite);
      renameBtn?.removeEventListener('click', onRename);
      autotagBtn?.removeEventListener('click', onAutotag);
      resolve(result);
    };
    const onCancel = () => cleanup(null);
    const onSkipAll = () => cleanup({
      mode: 'skip',
      skip_ids: (collisions || []).map((c) => c.project_id).filter(Boolean),
    });
    const onOverwrite = () => cleanup({ mode: 'overwrite', skip_ids: getCheckedSkips() });
    const onAutotag = () => cleanup({ mode: 'auto_tag', skip_ids: getCheckedSkips() });
    const onRename = () => {
      const skipped = new Set(getCheckedSkips());
      const custom_names = {};
      inputs.forEach((inp, pid) => {
        if (skipped.has(pid)) return;
        const val = (inp.value || '').trim();
        if (val) custom_names[pid] = val;
      });
      cleanup({ mode: 'auto_tag', custom_names, skip_ids: [...skipped] });
    };

    closeBtn?.addEventListener('click', onCancel);
    cancelBtn?.addEventListener('click', onCancel);
    skipBtn?.addEventListener('click', onSkipAll);
    overwriteBtn?.addEventListener('click', onOverwrite);
    renameBtn?.addEventListener('click', onRename);
    autotagBtn?.addEventListener('click', onAutotag);
    modal.classList.add('open');
  });
}

async function exportCardsBatch(cards, face, format, dpi, singleCard = false) {
  const rootDir = getActiveRootDir();
  if (!rootDir) {
    showToast('Create or load a project on Home first.');
    return { cancelled: true };
  }

  const allProjectIds = cards
    .map((c) => c.project_id || c.id || state.project?.project_id)
    .filter(Boolean);
  if (!allProjectIds.length) {
    if (state.project) {
      await exportCard();
      return { exportedCount: 1, skippedIds: [] };
    }
    showToast('No project cards available for export.');
    return { cancelled: true };
  }

  setGlobalLoading(true, `Checking ${allProjectIds.length} card(s)...`);
  try {
    captureActiveFaceEdits();

    // 1. Pre-check collisions BEFORE building expensive canvas frameSpecs so skipped cards cost 0ms.
    let collisionMode = 'overwrite';
    let customNames = {};
    const folderById = {};
    cards.forEach((c) => {
      const pid = c.project_id || c.id || state.project?.project_id;
      const exp = String(c.export_name || '').trim();
      if (pid && exp) customNames[pid] = exp;
      const fld = String(c.folder || '').trim();
      if (pid && fld) folderById[pid] = fld;
    });
    const skippedSet = new Set();

    const checkResp = await fetch('/api/card-builder/export-batch', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        root_dir: rootDir,
        project_ids: allProjectIds,
        frame_specs: {},
        face,
        export_format: format,
        export_dpi: dpi,
        collision_mode: 'check',
        custom_names: customNames,
        folder_by_id: folderById,
      }),
    });
    const checkData = await checkResp.json().catch(() => ({}));
    if (!checkResp.ok) {
      showToast(checkData.detail || 'Error checking export collisions');
      return { cancelled: true };
    }
    const skippedStemById = new Map();
    const skippedFolderById = new Map();
    if (checkData.status === 'collision') {
      (checkData.collisions || []).forEach((col) => {
        if (col?.project_id && col?.stem) {
          skippedStemById.set(col.project_id, col.stem);
          if (col.folder) skippedFolderById.set(col.project_id, col.folder);
        }
      });
      setGlobalLoading(false);
      const resolution = await promptCardBuilderExportCollision(checkData.collisions || []);
      if (!resolution) return { cancelled: true };
      collisionMode = resolution.mode || 'overwrite';
      customNames = { ...customNames, ...(resolution.custom_names || {}) };
      (resolution.skip_ids || []).forEach((id) => skippedSet.add(id));
    }

    const ext = format === 'png' ? '.png' : '.pdf';
    const skippedFilenames = [];
    const skippedEntries = [];
    skippedSet.forEach((pid) => {
      const stem = skippedStemById.get(pid);
      if (stem) {
        const filename = `${stem}${ext}`;
        const folder = skippedFolderById.get(pid) ?? folderById[pid] ?? '';
        skippedFilenames.push(filename);
        skippedEntries.push({ filename, folder });
      }
    });

    const cardsToExport = cards.filter((c) => {
      const pid = c.project_id || c.id || state.project?.project_id;
      return pid && !skippedSet.has(pid);
    });
    const projectIds = cardsToExport
      .map((c) => c.project_id || c.id || state.project?.project_id)
      .filter(Boolean);

    if (!projectIds.length) {
      showToast(`Skipped ${skippedSet.size} existing card(s) — nothing new to export.`);
      return {
        exportedCount: 0,
        skippedCount: skippedSet.size,
        skippedIds: [...skippedSet],
        skipExisting: collisionMode === 'skip',
        selectedFilenames: skippedFilenames,
        selectedEntries: skippedEntries,
      };
    }

    setGlobalLoading(true, `Preparing ${projectIds.length} card(s) for export...`);

    // 2. Batch-fetch all uncached project JSONs in a single request instead of N sequential GETs.
    const openPid = state.project?.project_id || null;
    const missingPids = [...new Set(projectIds.filter((pid) => pid !== openPid))];
    const projectsById = new Map();
    if (openPid && state.project) projectsById.set(openPid, state.project);
    if (missingPids.length) {
      try {
        const batchResp = await fetch('/api/card-builder/projects/batch', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ project_ids: missingPids, root_dir: rootDir }),
        });
        if (batchResp.ok) {
          const batchData = await batchResp.json();
          Object.entries(batchData.projects || {}).forEach(([pid, proj]) => {
            if (proj) projectsById.set(pid, proj);
          });
        }
      } catch (err) {
        console.warn('[ExportBatch] Batch project load fallback:', err);
      }
    }

    // 3. Build frameSpecs only for cards actually being exported.
    const frameSpecs = {};
    for (let i = 0; i < cardsToExport.length; i++) {
      const c = cardsToExport[i];
      const pid = c.project_id || c.id || openPid;
      if (!pid || frameSpecs[pid]) continue;
      if (cardsToExport.length > 4 && i % 4 === 0) {
        setGlobalLoading(true, `Preparing cards (${i + 1}/${cardsToExport.length})...`);
      }
      try {
        const isOpen = pid === openPid;
        let project = projectsById.get(pid) || null;
        if (!project) {
          const pr = await fetch(`/api/card-builder/project/${encodeURIComponent(pid)}?root_dir=${encodeURIComponent(rootDir)}`);
          if (pr.ok) project = await pr.json();
        }
        const faces = project?.faces || [];
        const specs = {};
        for (const [pos, f] of faces.slice(0, 2).entries()) {
          const idx = f.face_index ?? pos;
          let faceCard;
          if (isOpen && idx === state.faceIndex) {
            faceCard = c;
          } else if (!c.faces_ui?.[String(idx)] && !isOpen && pos === 0) {
            faceCard = c;
          } else {
            faceCard = { id: pid, project_id: pid, set: project.set || c.set, count: c.count };
            syncCardWithProjectFace(faceCard, f, project);
            applyFaceSnapshot(faceCard, c.faces_ui?.[String(idx)], f);
          }
          syncProjectFaceFromCard(faceCard, f);
          const spec = await buildCardExportSpec(faceCard, f, {
            set_symbol: project.set_symbol,
            resolveArtUrl: toSameOriginUrl,
          });
          if (spec) specs[idx] = spec;
        }
        if (Object.keys(specs).length) frameSpecs[pid] = specs;
      } catch (err) {
        console.warn('[ExportBatch] Failed to build export spec for', pid, err);
      }
    }

    setGlobalLoading(true, `Rendering ${projectIds.length} card(s)...`);
    const resp = await fetch('/api/card-builder/export-batch', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        root_dir: rootDir,
        project_ids: projectIds,
        frame_specs: frameSpecs,
        face,
        export_format: format,
        export_dpi: dpi,
        collision_mode: collisionMode === 'skip' ? 'skip' : collisionMode,
        custom_names: customNames,
        folder_by_id: folderById,
      }),
    });
    const data = await resp.json().catch(() => ({}));
    if (!resp.ok) {
      showToast(data.detail || 'Error exporting cards');
      return { cancelled: true };
    }
    const totalSkipped = skippedSet.size + (data.skipped_count || 0);
    const backsNote = data.back_count ? ` + ${data.back_count} back face(s) to ${data.backs_dir}` : '';
    const skipNote = totalSkipped ? ` (skipped ${totalSkipped} existing)` : '';
    showToast(`Exported ${data.exported_count ?? projectIds.length} card(s) to ${data.dest_dir}${backsNote}${skipNote}`);
    const normFrontsDir = String(data.dest_dir || '').replace(/\\/g, '/').replace(/\/+$/, '');
    const exportedEntries = (data.files || [])
      .map((fp) => {
        const norm = String(fp || '').replace(/\\/g, '/');
        const filename = norm.split('/').pop();
        if (!filename) return null;
        let folder = '';
        if (normFrontsDir && norm.toLowerCase().startsWith(normFrontsDir.toLowerCase() + '/')) {
          const rel = norm.slice(normFrontsDir.length + 1);
          const slashIdx = rel.lastIndexOf('/');
          if (slashIdx > 0) folder = rel.slice(0, slashIdx);
        }
        return { filename, folder };
      })
      .filter(Boolean);
    const exportedFilenames = exportedEntries.map((e) => e.filename);
    const selectedFilenames = [...new Set([...skippedFilenames, ...exportedFilenames])];
    const selectedEntries = [...skippedEntries, ...exportedEntries];
    return {
      exportedCount: data.exported_count ?? projectIds.length,
      skippedCount: totalSkipped,
      skippedIds: [...skippedSet],
      skipExisting: collisionMode === 'skip',
      selectedFilenames,
      selectedEntries,
    };
  } finally {
    setGlobalLoading(false);
  }
}

async function exportBacks(cards, dpi, skipExisting = false) {
  const rootDir = getActiveRootDir();
  if (!rootDir) return 0;
  const entries = [];
  for (const c of cards) {
    const src = cardBackSource(c);
    if (src.kind === 'transform') continue;
    entries.push({ name: c.export_name || c.name || c.id, source: src.url, folder: c.folder || '' });
  }
  if (!entries.length) return 0;
  const resp = await fetch('/api/card-builder/export-backs', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ root_dir: rootDir, entries, export_dpi: dpi, skip_existing: skipExisting }),
  });
  if (!resp.ok) {
    const data = await resp.json().catch(() => ({}));
    throw new Error(data.detail || 'Error exporting backs');
  }
  const data = await resp.json();
  return data.exported_count || 0;
}

function bindChangeArtModal() {
  const modal = document.getElementById('cb-change-art-modal');
  const closeBtn = document.getElementById('cb-ca-close');
  const tabs = modal.querySelectorAll('.cb-ca-tab');
  const panels = {
    json: document.getElementById('cb-ca-panel-json'),
    scryfall: document.getElementById('cb-ca-panel-scryfall'),
    mpcfill: document.getElementById('cb-ca-panel-mpcfill'),
    wikimedia: document.getElementById('cb-ca-panel-wikimedia'),
    upload: document.getElementById('cb-ca-panel-upload'),
  };

  function selectArt(url, artist) {
    if (quickEditArtCallback && document.getElementById('cb-quick-edit-view')?.style.display !== 'none') {
      const cb = quickEditArtCallback;
      quickEditArtCallback = null;
      modal.classList.remove('open');
      cb(url, artist);
      showToast('Artwork applied');
      return;
    }
    quickEditArtCallback = null;
    if (pendingProjectArt) {
      pendingProjectArt = false;
      modal.classList.remove('open');
      applyProjectArt(url);
      return;
    }
    const card = getActiveCard();
    if (!card) return;
    card.custom_art_data = url.startsWith('data:') ? url : '';
    if (!url.startsWith('data:')) card.art_crop_url = url;
    if (artist) card.artist = artist;
    const activeFace = currentProjectFace();
    if (activeFace) {
      activeFace.art_layer = { ...(activeFace.art_layer || {}), url };
    }
    captureActiveFaceEdits();
    modal.classList.remove('open');
    renderCardCanvas(card);
    renderLists();
    persistState(true);
    showToast('Artwork applied');
  }

  function updatePinterestLink(queryText) {
    const link = document.getElementById('cb-ca-pinterest-link');
    if (!link) return;
    const q = (queryText || '').trim();
    const fullQ = q ? `${q} mtg art` : 'mtg art';
    link.href = `https://www.pinterest.com/search/pins/?q=${encodeURIComponent(fullQ)}`;
  }

  artworkActions.change = () => {
    const card = getActiveCard();
    if (!card) return;
    const activeFace = currentProjectFace();
    const faceName = (activeFace?.printed_name || activeFace?.name || activeFace?.face_name || '').trim();
    const fallbackName = (card.official_name || card.original_name || card.name || '').trim();
    const rawDefaultQ = faceName || fallbackName;
    const defaultQ = rawDefaultQ.includes(' // ')
      ? (rawDefaultQ.split(' // ')[Number(state.faceIndex) || 0] || rawDefaultQ.split(' // ')[0]).trim()
      : rawDefaultQ;
    document.getElementById('cb-ca-json-q').value = defaultQ;
    document.getElementById('cb-ca-sf-q').value = defaultQ;
    const mpcQ = document.getElementById('cb-ca-mpc-q');
    const wmQ = document.getElementById('cb-ca-wm-q');
    if (mpcQ) mpcQ.value = defaultQ;
    if (wmQ) wmQ.value = defaultQ;
    // Clear cached grids so switching faces always fetches results for the selected face
    ['cb-ca-mpc-grid', 'cb-ca-sf-grid', 'cb-ca-wm-grid'].forEach((gid) => {
      const g = document.getElementById(gid);
      if (g) g.innerHTML = '';
    });
    const mpcPager = document.getElementById('cb-ca-mpc-pager');
    if (mpcPager) mpcPager.style.display = 'none';
    updatePinterestLink(defaultQ);
    modal.classList.add('open');
    searchLocalJsonArt();
  };

  ['cb-ca-json-q', 'cb-ca-sf-q', 'cb-ca-mpc-q', 'cb-ca-wm-q'].forEach((id) => {
    document.getElementById(id)?.addEventListener('input', (e) => updatePinterestLink(e.target.value));
  });
  closeBtn.addEventListener('click', () => {
    quickEditArtCallback = null;
    modal.classList.remove('open');
  });

  tabs.forEach((btn) => {
    btn.addEventListener('click', () => {
      tabs.forEach((b) => b.classList.remove('btn-primary'));
      btn.classList.add('btn-primary');
      Object.values(panels).forEach((p) => { if (p) p.style.display = 'none'; });
      const targetPanel = panels[btn.dataset.tab];
      if (targetPanel) targetPanel.style.display = 'block';
      if (btn.dataset.tab === 'mpcfill' && !document.getElementById('cb-ca-mpc-grid')?.children.length) {
        searchMpcFillArt();
      } else if (btn.dataset.tab === 'wikimedia' && !document.getElementById('cb-ca-wm-grid')?.children.length) {
        searchWikimediaArt();
      } else if (btn.dataset.tab === 'scryfall' && !document.getElementById('cb-ca-sf-grid')?.children.length) {
        searchScryfallPrints();
      }
    });
  });

  async function searchLocalJsonArt() {
    const q = document.getElementById('cb-ca-json-q').value.trim();
    const grid = document.getElementById('cb-ca-json-grid');
    grid.innerHTML = 'Searching...';
    try {
      const resp = await fetch(`/api/art/search?q=${encodeURIComponent(q)}&limit=36`);
      const data = await resp.json();
      grid.innerHTML = '';
      if (!resp.ok || !data.results?.length) {
        grid.innerHTML = `
          <div style="grid-column:1/-1; color:var(--text-muted); display:flex; flex-direction:column; gap:8px; align-items:flex-start;">
            <span>No matches found for "${q}" in local JSONs.</span>
            <button type="button" class="btn btn-sm btn-primary" id="cb-ca-jump-sf">🔍 Search "${q}" on Scryfall</button>
          </div>`;
        grid.querySelector('#cb-ca-jump-sf')?.addEventListener('click', () => {
          modal.querySelector('.cb-ca-tab[data-tab="scryfall"]')?.click();
          document.getElementById('cb-ca-sf-q').value = q;
          searchScryfallPrints();
        });
        return;
      }
    data.results.forEach((it) => {
      const el = document.createElement('div');
      el.className = 'art-result-card';
      el.innerHTML = `<img src="${toSameOriginUrl(it.image_url)}" loading="lazy"><div style="font-size:11px; font-weight:600;">${it.name}</div><div style="font-size:10px; color:var(--text-muted);">${it.set || ''} ${it.artist || ''}</div>`;
      el.addEventListener('click', () => selectArt(it.image_url, it.artist));
      grid.appendChild(el);
    });
    } catch (err) {
      grid.innerHTML = '<p style="color:var(--danger);">Error consultando el índice JSON local.</p>';
    }
  }

  async function searchScryfallPrints() {
    const q = document.getElementById('cb-ca-sf-q').value.trim();
    const grid = document.getElementById('cb-ca-sf-grid');
    grid.innerHTML = 'Querying Scryfall...';
    const resp = await fetch(`/api/art/scryfall-prints?name=${encodeURIComponent(q)}`);
    const data = await resp.json();
    grid.innerHTML = '';
    if (!data.prints?.length) {
      grid.innerHTML = '<p style="color:var(--text-muted);">No results found on Scryfall.</p>';
      return;
    }
    data.prints.forEach((it) => {
      const el = document.createElement('div');
      el.className = 'art-result-card';
      el.innerHTML = `<img src="${toSameOriginUrl(it.art_crop_url)}" loading="lazy"><div style="font-size:11px; font-weight:600;">${it.set}</div><div style="font-size:10px; color:var(--text-muted);">${it.artist || ''}</div>`;
      el.addEventListener('click', () => selectArt(it.art_crop_url, it.artist));
      grid.appendChild(el);
    });
  }

  function applyFullCardOverlay(card, url, toastMsg) {
    if (!card || !url) return;
    if (quickEditor && document.getElementById('cb-quick-edit-view')?.style.display !== 'none') {
      quickEditArtCallback = null;
      pendingProjectArt = false;
      modal.classList.remove('open');
      quickEditor.notifyExternalFullCardSelected(url);
      showToast(toastMsg || 'Full card image applied — toggle vector layers in Layer Manager anytime');
      return;
    }
    pushUndoState(card);
    card.custom_art_data = url.startsWith('data:') ? url : '';
    if (!url.startsWith('data:')) card.art_crop_url = url;
    const L = ensureCardLayout(card);
    L.art = { x: 0, y: 0, w: 750, h: 1050, scale: 1.0, offset_x: 0, offset_y: 0 };
    card.art_over_top = false;
    card.hide_card_text = true;
    card._auto_pt_unhide = false;
    card._manual_pt_show = false;
    card.hidden_layers = {
      ...(card.hidden_layers || {}),
      background: true,
      pinlines: true,
      title_box: true,
      type_box: true,
      textbox: true,
      name_box: true,
      nickname_box: true,
      crown: true,
      border: true,
      pt_box: true,
    };
    Object.keys(card.duplicated_layers || {}).forEach((dk) => {
      card.hidden_layers[dk] = true;
    });
    delete card.hidden_layers.art;
    captureActiveFaceEdits();
    if (card.faces_ui?.['0'] && (!state.project || (card.project_id || card.id) !== state.project.project_id)) {
      card.faces_ui['0'] = faceEditsSnapshot(card, null);
    }
    quickEditArtCallback = null;
    pendingProjectArt = false;
    modal.classList.remove('open');
    populateDetailControls(card);
    renderCardCanvas(card);
    renderLists();
    persistState(true);
    showToast(toastMsg || 'Full card image applied — toggle vector layers in Layer Manager anytime');
  }

  function restoreCardFromFullCardMode(card) {
    if (quickEditor && document.getElementById('cb-quick-edit-view')?.style.display !== 'none') {
      quickEditor.notifyExternalRestoreFromFullCard();
      return;
    }
    if (!card || !card.hide_card_text) return;
    pushUndoState(card);
    card.hide_card_text = false;
    card.art_dpi = 0;
    card.art_source_name = '';
    delete card._auto_pt_unhide;
    const L = ensureCardLayout(card);
    L.art = { ...DEFAULT_LAYOUT.art };
    card.hidden_layers = card.hidden_layers || {};
    ['background', 'pinlines', 'title_box', 'type_box', 'textbox', 'name_box', 'crown', 'pt_box'].forEach((k) => {
      if (card.frame_components?.[k]) delete card.hidden_layers[k];
      else card.hidden_layers[k] = true;
    });
    card.hidden_layers.border = true;
    captureActiveFaceEdits();
    populateDetailControls(card);
  }

  let mpcCurrentPage = 1;
  let mpcTotalPages = 1;
  const MPC_PAGE_SIZE = 36;

  async function searchMpcFillArt(page = 1) {
    const q = (document.getElementById('cb-ca-mpc-q')?.value || '').trim();
    const grid = document.getElementById('cb-ca-mpc-grid');
    const pager = document.getElementById('cb-ca-mpc-pager');
    const pagerInfo = document.getElementById('cb-ca-mpc-pager-info');
    const prevBtn = document.getElementById('cb-ca-mpc-prev');
    const nextBtn = document.getElementById('cb-ca-mpc-next');
    if (!grid || !q) return;
    mpcCurrentPage = Math.max(1, Number(page) || 1);
    grid.innerHTML = 'Querying MPCFill...';
    if (pager) pager.style.display = 'none';
    try {
      const resp = await fetch(`/api/art/mpcfill?q=${encodeURIComponent(q)}&page=${mpcCurrentPage}&page_size=${MPC_PAGE_SIZE}`);
      const data = await resp.json();
      grid.innerHTML = '';
      if (!resp.ok || !data.results?.length) {
        grid.innerHTML = `<p style="color:var(--text-muted); grid-column:1/-1;">No results found on MPCFill for "${q}".</p>`;
        return;
      }
      mpcCurrentPage = data.page || mpcCurrentPage;
      mpcTotalPages = data.total_pages || 1;
      const total = data.total ?? data.results.length;
      if (pager && total > 0) {
        pager.style.display = 'flex';
        const fromIdx = (mpcCurrentPage - 1) * (data.page_size || MPC_PAGE_SIZE) + 1;
        const toIdx = Math.min(total, fromIdx + data.results.length - 1);
        if (pagerInfo) {
          pagerInfo.textContent = `Showing ${fromIdx}–${toIdx} of ${total} MPCFill arts · Page ${mpcCurrentPage} / ${mpcTotalPages}`;
        }
        if (prevBtn) prevBtn.disabled = mpcCurrentPage <= 1;
        if (nextBtn) nextBtn.disabled = mpcCurrentPage >= mpcTotalPages;
      }
      data.results.forEach((it) => {
        const el = document.createElement('div');
        el.className = 'art-result-card';
        const dpiBadge = it.dpi ? `${it.dpi} DPI · ` : '';
        el.innerHTML = `<img src="${toSameOriginUrl(it.thumb_url)}" loading="lazy"><div style="font-size:11px; font-weight:600; overflow:hidden; text-overflow:ellipsis; white-space:nowrap;">${it.name}</div><div style="font-size:10px; color:var(--text-muted);">${dpiBadge}${it.source || 'MPCFill'}</div>`;
        el.addEventListener('click', () => {
          const mode = document.querySelector('input[name="cb-ca-mpc-mode"]:checked')?.value || 'crop';
          if (mode === 'full_card') {
            const card = getActiveCard();
            if (card) {
              card.art_dpi = Number(it.dpi) || 0;
              card.art_source_name = it.source || 'MPCFill';
            }
            const fullUrl = `/api/art/proxy?url=${encodeURIComponent(it.image_url)}&trim_bleed=1`;
            applyFullCardOverlay(card, fullUrl, 'Full MPCFill card applied — toggle vector layers in Layer Manager anytime');
          } else {
            restoreCardFromFullCardMode(getActiveCard());
            const chosenUrl = `/api/art/proxy?url=${encodeURIComponent(it.image_url)}&crop_art=1`;
            selectArt(chosenUrl, it.source);
          }
        });
        grid.appendChild(el);
      });
      grid.scrollTop = 0;
    } catch {
      grid.innerHTML = '<p style="color:var(--danger); grid-column:1/-1;">Error querying MPCFill.</p>';
    }
  }

  async function searchWikimediaArt() {
    const q = (document.getElementById('cb-ca-wm-q')?.value || '').trim();
    const grid = document.getElementById('cb-ca-wm-grid');
    if (!grid || !q) return;
    grid.innerHTML = 'Querying Wikimedia Commons...';
    try {
      const resp = await fetch(`/api/art/wikimedia?q=${encodeURIComponent(q)}&limit=30`);
      const data = await resp.json();
      grid.innerHTML = '';
      if (!resp.ok || !data.results?.length) {
        grid.innerHTML = `<p style="color:var(--text-muted); grid-column:1/-1;">No results found on Wikimedia Commons for "${q}".</p>`;
        return;
      }
      data.results.forEach((it) => {
        const el = document.createElement('div');
        el.className = 'art-result-card';
        el.innerHTML = `<img src="${toSameOriginUrl(it.thumb_url)}" loading="lazy"><div style="font-size:11px; font-weight:600; overflow:hidden; text-overflow:ellipsis; white-space:nowrap;">${it.title}</div><div style="font-size:10px; color:var(--text-muted);">${it.artist || 'Wikimedia'}</div>`;
        el.addEventListener('click', () => selectArt(it.image_url, it.artist));
        grid.appendChild(el);
      });
    } catch {
      grid.innerHTML = '<p style="color:var(--danger); grid-column:1/-1;">Error querying Wikimedia Commons.</p>';
    }
  }

  document.getElementById('cb-ca-json-btn').addEventListener('click', searchLocalJsonArt);
  document.getElementById('cb-ca-json-q').addEventListener('keydown', (e) => { if (e.key === 'Enter') searchLocalJsonArt(); });
  document.getElementById('cb-ca-sf-btn').addEventListener('click', searchScryfallPrints);
  document.getElementById('cb-ca-sf-q').addEventListener('keydown', (e) => { if (e.key === 'Enter') searchScryfallPrints(); });
  document.getElementById('cb-ca-mpc-btn')?.addEventListener('click', () => searchMpcFillArt(1));
  document.getElementById('cb-ca-mpc-q')?.addEventListener('keydown', (e) => { if (e.key === 'Enter') searchMpcFillArt(1); });
  document.getElementById('cb-ca-mpc-prev')?.addEventListener('click', () => {
    if (mpcCurrentPage > 1) searchMpcFillArt(mpcCurrentPage - 1);
  });
  document.getElementById('cb-ca-mpc-next')?.addEventListener('click', () => {
    if (mpcCurrentPage < mpcTotalPages) searchMpcFillArt(mpcCurrentPage + 1);
  });
  document.getElementById('cb-ca-wm-btn')?.addEventListener('click', searchWikimediaArt);
  document.getElementById('cb-ca-wm-q')?.addEventListener('keydown', (e) => { if (e.key === 'Enter') searchWikimediaArt(); });
  const upInput = document.getElementById('cb-ca-upload-input');
  document.getElementById('cb-ca-upload-btn').addEventListener('click', () => upInput.click());
  upInput.addEventListener('change', async () => {
    const file = upInput.files?.[0];
    if (!file) return;
    try {
      const factor = Number(document.getElementById('cb-ca-upscale')?.value || 1);
      const toUpload = factor > 1
        ? await upscaleArtFile(file, factor, file.name.replace(/\.[^.]+$/, '') + '.png')
        : file;
      const relPath = await uploadArtFile(toUpload);
      const mode = document.querySelector('input[name="cb-ca-upload-mode"]:checked')?.value || 'art_only';
      if (mode === 'full_card') {
        applyFullCardOverlay(
          getActiveCard(),
          relPath,
          'Full custom card applied — toggle vector layers in Layer Manager anytime',
        );
      } else {
        restoreCardFromFullCardMode(getActiveCard());
        selectArt(relPath, '');
      }
    } finally {
      upInput.value = '';
    }
  });
}

let pendingProjectArt = false;

const PROJECT_TEXT_FIELDS = {
  'cb-field-name': 'title',
  'cb-field-mana': 'mana_cost',
  'cb-field-type': 'type_line',
  'cb-field-oracle': 'oracle_text',
  'cb-field-pt': 'pt',
  'cb-field-artist': 'collector_info',
};

function currentProjectFace() {
  const faces = state.project?.faces || [];
  return faces.find((f, idx) => (f.face_index ?? idx) === state.faceIndex) || faces[0] || null;
}

function projectFaceEntry(face, key) {
  face.text_layers = face.text_layers || {};
  if (!face.text_layers[key]) face.text_layers[key] = { text: '', bounds: null };
  return face.text_layers[key];
}

function projectFaceValue(face, key) {
  const entry = face?.text_layers?.[key];
  if (!entry) return '';
  if (key === 'pt') return [entry.power, entry.toughness].filter(Boolean).join('/');
  if (key === 'collector_info') return entry.artist || '';
  return entry.text || '';
}

function readProjectTextPanels(face) {
  if (!face) return null;
  for (const [id, key] of Object.entries(PROJECT_TEXT_FIELDS)) {
    const el = document.getElementById(id);
    if (!el) continue;
    const entry = projectFaceEntry(face, key);
    if (key === 'pt') {
      const [power, toughness] = el.value.split('/');
      entry.power = (power || '').trim() || null;
      entry.toughness = (toughness || '').trim() || null;
    } else if (key === 'collector_info') {
      entry.artist = el.value.trim() || null;
    } else {
      entry.text = el.value;
    }
  }
  return face;
}

function populateProjectTextPanels(face) {
  if (!face) return;
  for (const [id, key] of Object.entries(PROJECT_TEXT_FIELDS)) {
    const el = document.getElementById(id);
    if (el) el.value = projectFaceValue(face, key);
  }
}

function syncProjectFaceSelect() {
  const faces = state.project?.faces || [];
  ['cb-sf-face', 'cb-stage-face-select'].forEach((id) => {
    const sel = document.getElementById(id);
    if (!sel) return;
    sel.innerHTML = faces.length
      ? faces.map((f, idx) => {
        const val = f.face_index ?? idx;
        return `<option value="${val}">Cara ${idx + 1}${f.face_ref ? ` — ${f.face_ref}` : ''}</option>`;
      }).join('')
      : '<option value="0">Cara 1</option>';
    sel.value = String(state.faceIndex ?? 0);
  });
  const addFace2Btn = document.getElementById('cb-add-face2-btn');
  if (addFace2Btn) {
    addFace2Btn.style.display = (state.project && faces.length < 2) ? 'inline-flex' : 'none';
  }
}

async function addCustomBackFace() {
  const card = getActiveCard();
  if (!card || !state.project) return showToast('Abre una carta primero.');
  if ((state.project.faces || []).length >= 2) {
    await switchProjectFace(1);
    return;
  }
  const pid = state.project.project_id || card.project_id || card.id;
  const rdir = getActiveRootDir() || '';
  rememberProjectFaceEdits();
  setGlobalLoading(true, 'Agregando Cara 2 (Back custom)...');
  try {
    const resp = await fetch(`/api/card-builder/project/${encodeURIComponent(pid)}/add-back-face`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ root_dir: rdir }),
    });
    const data = await resp.json().catch(() => ({}));
    if (!resp.ok || !data.project) {
      throw new Error(data.detail || `Error agregando Cara 2 (${resp.status})`);
    }
    state.project = data.project;
    card.faces_ui = card.faces_ui || {};
    if (card.faces_ui['0'] && !card.faces_ui['1']) {
      card.faces_ui['1'] = JSON.parse(JSON.stringify(card.faces_ui['0']));
    }
    const baseLabel = card.name || card.export_name || 'Front';
    card.face_names = [baseLabel, baseLabel];
    syncProjectFaceSelect();
    await showProjectFace(1);
    captureActiveFaceEdits();
    renderLists();
    persistState(true);
    showToast('Cara 2 creada duplicando la Cara 1 — ya puedes editarla de forma independiente.');
  } catch (err) {
    showToast(err.message || 'Error agregando Cara 2');
  } finally {
    setGlobalLoading(false);
  }
}

async function showProjectFace(faceIndex) {
  await ensureSymbolsCatalog();
  state.faceIndex = faceIndex;
  const face = currentProjectFace();
  ['cb-sf-face', 'cb-stage-face-select'].forEach((id) => {
    const sel = document.getElementById(id);
    if (sel) sel.value = String(state.faceIndex);
  });
  if (!face) return;

  let card = getActiveCard();
  if (!card && state.project) {
    card = {
      id: state.project.project_id,
      project_id: state.project.project_id,
      name: state.project.name || face.face_ref || 'Untitled',
      set: state.project.set || 'mtg',
      folder: activeFolderForNewCard(),
      count: 1,
    };
    getCards().push(card);
    activeCardId = card.id;
  }

  if (card) {
    // Cards saved before per-face edits existed keep their edits as face 1's.
    const firstIndex = state.project?.faces?.[0]?.face_index ?? 0;
    const legacySnap = (!card.faces_ui && card.frame_components && !face._ui_state && faceIndex === firstIndex)
      ? faceEditsSnapshot(card, null)
      : null;
    syncCardWithProjectFace(card, face, state.project);
    const saved = card.faces_ui?.[String(face.face_index ?? faceIndex)] || legacySnap;
    if (saved) {
      applyFaceSnapshot(card, saved, face);
    } else {
      // First time this face is shown: its own printed name is the "original" one
      // (the other face's name must not leak into the official-title line).
      card.original_name = card.name || '';
      card.official_name = '';
      card._official_manually_edited = false;
    }
    updateFaceNames(card);
    populateDetailControls(card);
    // Show this face's template pack in the Layer Manager's Frame / P/T browsers.
    const facePos = (state.project?.faces || []).indexOf(face);
    layerManager?.setLayoutFilter(face.template || card.frame_components?.style || '', card, { backFace: facePos === 1 });
  } else {
    populateProjectTextPanels(face);
  }

  const legacyWrap = document.getElementById('cb-legacy-wrap');
  const projectWrap = document.getElementById('cb-project-wrap');
  if (legacyWrap) legacyWrap.style.display = 'none';
  if (projectWrap) projectWrap.style.display = 'flex';
  const canvasEl = document.getElementById('cb-project-canvas');
  if (canvasEl) {
    await renderProjectFace(face, _projectCleanCanvas, {
      card,
      set_symbol: state.project?.set_symbol,
      resolveArtUrl: toSameOriginUrl,
    });
    canvasEl.width = _projectCleanCanvas.width;
    canvasEl.height = _projectCleanCanvas.height;
    canvasEl.style.maxWidth = '100%';
    canvasEl.style.height = 'auto';
    _projectCleanReady = true;
    paintProjectWithOverlays(canvasEl, card);
  }
}

function rememberProjectFaceEdits() {
  const face = currentProjectFace();
  if (!face) return;
  const card = getActiveCard();
  if (card) syncProjectFaceFromCard(card, face);
  captureActiveFaceEdits();
  readProjectTextPanels(face);
  state.faces[face.face_index ?? 0] = face.text_layers;
  state.dirty = true;
}

async function switchProjectFace(faceIndex) {
  const next = Number(faceIndex);
  if (!state.project || Number.isNaN(next) || next === state.faceIndex) return;
  rememberProjectFaceEdits();
  await showProjectFace(next);
}

async function importFromScryfall() {
  const statusEl = document.getElementById('cb-sf-status');
  const errorEl = document.getElementById('cb-sf-error');
  if (errorEl) errorEl.style.display = 'none';
  if (statusEl) statusEl.textContent = 'Importing from Scryfall...';
  const faceIndexRaw = document.getElementById('cb-sf-face')?.value;
  const faceIndex = faceIndexRaw !== undefined && faceIndexRaw !== '' ? Number(faceIndexRaw) : null;
  const rawJson = (document.getElementById('cb-sf-json')?.value || '').trim();
  const payload = {
    card: rawJson ? JSON.parse(rawJson) : null,
    url: (document.getElementById('cb-sf-url')?.value || '').trim(),
    name: (document.getElementById('cb-sf-name')?.value || '').trim(),
    set: (document.getElementById('cb-sf-set')?.value || '').trim(),
    face_index: null,
    showcase_style_override: (document.getElementById('cb-sf-showcase')?.value || '').trim(),
    root_dir: getActiveRootDir(),
  };
  let resp;
  try {
    resp = await fetch('/api/card-builder/import-scryfall', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    });
  } catch (err) {
    if (errorEl) { errorEl.textContent = String(err); errorEl.style.display = 'block'; }
    if (statusEl) statusEl.textContent = '';
    return;
  }
  if (!resp.ok) {
    const detail = await resp.json().catch(() => ({ detail: `HTTP ${resp.status}` }));
    if (errorEl) { errorEl.textContent = detail.detail || `HTTP ${resp.status}`; errorEl.style.display = 'block'; }
    if (statusEl) statusEl.textContent = '';
    return;
  }
  const project = await resp.json();
  const edits = state.faces || {};
  state.project = project;
  state.faces = {};
  (project.faces || []).forEach((face) => {
    const saved = edits[face.face_index ?? 0];
    face.text_layers = face.text_layers || {};
    if (saved) {
      Object.entries(saved).forEach(([key, entry]) => {
        face.text_layers[key] = { ...(face.text_layers[key] || {}), ...entry };
      });
    }
    state.faces[face.face_index ?? 0] = face.text_layers;
  });
  state.faceIndex = (faceIndex !== null && (project.faces || []).some((f) => f.face_index === faceIndex))
    ? faceIndex
    : (project.faces?.[0]?.face_index ?? 0);
  state.dirty = false;

  let existingCard = getCards().find((c) => c.project_id === project.project_id || c.id === project.project_id);
  if (!existingCard) {
    existingCard = {
      id: project.project_id,
      project_id: project.project_id,
      name: project.name || project.faces?.[0]?.face_ref || 'Untitled',
      set: project.set || 'mtg',
      folder: activeFolderForNewCard(),
      art_crop_url: project.faces?.[0]?.art_layer?.url || '',
      count: 1,
    };
    getCards().push(existingCard);
  }
  activeCardId = existingCard.id;

  syncProjectFaceSelect();
  listsView.style.display = 'none';
  detailView.style.display = 'flex';
  await showProjectFace(state.faceIndex);
  const warnings = [...(project.warnings || []), ...(project.faces || []).flatMap((f) => f.warnings || [])];
  if (statusEl) statusEl.textContent = warnings.length ? `Imported. Warnings: ${warnings.join(', ')}` : 'Imported.';
  document.getElementById('cb-sf-import-modal')?.classList.remove('open');
}

const DEFAULT_SINGLE_EXPORT_DPI = 1200;

function getSingleExportDpi() {
  const el = document.getElementById('cb-single-export-dpi');
  const raw = parseInt(el?.value || '', 10);
  if (!Number.isFinite(raw)) return DEFAULT_SINGLE_EXPORT_DPI;
  return Math.max(500, Math.min(2400, raw));
}

function syncToolColorFromSelection(card) {
  const el = document.getElementById('cb-tool-color');
  if (!el || !card || !selectedElementKey || !selectedElementKey.startsWith('shape:')) return;
  const sid = selectedElementKey.slice(6);
  const shape = (card.shapes || []).find((s) => s.id === sid);
  if (shape && /^#[0-9a-fA-F]{6}$/.test(String(shape.color || '').trim())) {
    el.value = shape.color.trim();
  }
}

function closeExportMenuPopover() {
  const pop = document.getElementById('cb-export-menu-popover');
  const btn = document.getElementById('cb-export-menu-btn');
  pop?.classList.remove('open');
  if (btn) btn.setAttribute('aria-expanded', 'false');
}

function syncSingleExportDpiUi() {
  const dpi = getSingleExportDpi();
  const pxW = Math.round(2.5 * dpi);
  const pxH = Math.round(3.5 * dpi);
  const pdfLbl = document.getElementById('cb-export-single-pdf-label');
  const pngLbl = document.getElementById('cb-export-single-png-label');
  const pdfBtn = document.getElementById('cb-export-single-pdf-btn');
  const pngBtn = document.getElementById('cb-export-single-png-btn');
  const pxEl = document.getElementById('cb-export-px-readout');
  if (pdfLbl) pdfLbl.textContent = `Export PDF · ${dpi} DPI`;
  if (pngLbl) pngLbl.textContent = `Export PNG · ${dpi} DPI`;
  if (pxEl) pxEl.textContent = `${pxW} × ${pxH} px`;
  if (pdfBtn) pdfBtn.title = `One-card PDF, 63.5×88.9 mm at ${dpi} DPI (${pxW}×${pxH} px), saved to cards/pdf`;
  if (pngBtn) pngBtn.title = `PNG at ${dpi} DPI (${pxW}×${pxH} px), downloaded by the browser`;
  document.querySelectorAll('[data-dpi-preset]').forEach((b) => {
    b.classList.toggle('active', parseInt(b.dataset.dpiPreset || '', 10) === dpi);
  });
}

async function exportCard() {
  const errorEl = document.getElementById('cb-sf-error');
  if (!state.project) return;
  const face = currentProjectFace();
  const card = getActiveCard();
  if (card && face) syncProjectFaceFromCard(card, face);
  const payload = {
    project_id: state.project.project_id,
    root_dir: getActiveRootDir(),
    face_index: state.faceIndex,
    text_layers: face?.text_layers || null,
    frame_spec: card ? await buildCardExportSpec(card, face, { set_symbol: state.project?.set_symbol }) : null,
    export_dpi: getSingleExportDpi(),
  };
  if (face?.art_layer?.url?.startsWith('data:image/')) {
    payload.art_override_dataurl = face.art_layer.url;
  }
  const resp = await fetch('/api/card-builder/export', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
  });
  if (resp.status !== 200) {
    const detail = await resp.json().catch(() => ({ detail: `HTTP ${resp.status}` }));
    if (errorEl) { errorEl.textContent = detail.detail || `HTTP ${resp.status}`; errorEl.style.display = 'block'; }
    return;
  }
  const blob = await resp.blob();
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = `${state.project.name || state.project.project_id}-face${state.faceIndex}.png`;
  a.click();
  URL.revokeObjectURL(a.href);
}

async function applyProjectArt(url) {
  const face = currentProjectFace();
  if (!face || !url) return;
  face.art_layer = { ...(face.art_layer || {}), url };
  const card = getActiveCard();
  if (card) {
    if (url.startsWith('data:')) card.custom_art_data = url;
    else { card.custom_art_data = ''; card.art_crop_url = url; }
    captureActiveFaceEdits();
  }
  state.dirty = true;
  if (card) {
    await renderCardCanvas(card);
    renderLists();
    persistState(true);
  } else {
    const canvasEl = document.getElementById('cb-project-canvas');
    if (canvasEl) await renderProjectFace(face, canvasEl, { card, set_symbol: state.project?.set_symbol, resolveArtUrl: toSameOriginUrl });
  }
}

async function upscaleArtFile(source, factor, name = 'art.png') {
  const objectUrl = source instanceof File ? URL.createObjectURL(source) : '';
  try {
    const img = await loadImageElement(objectUrl || toSameOriginUrl(source));
    const target = document.createElement('canvas');
    target.width = img.naturalWidth * factor;
    target.height = img.naturalHeight * factor;
    const targetCtx = target.getContext('2d');
    targetCtx.imageSmoothingEnabled = true;
    targetCtx.imageSmoothingQuality = 'high';
    targetCtx.drawImage(img, 0, 0, target.width, target.height);
    const blob = await new Promise((resolve) => target.toBlob(resolve, 'image/png'));
    return new File([blob], name, { type: 'image/png' });
  } finally {
    if (objectUrl) URL.revokeObjectURL(objectUrl);
  }
}

function openArtMenu() {
  document.getElementById('cb-art-menu')?.remove();
  const menu = document.createElement('div');
  menu.id = 'cb-art-menu';
  menu.style.cssText = 'position:fixed; z-index:9999; top:110px; left:50%; transform:translateX(-50%); background:var(--surface); border:1px solid var(--border); border-radius:var(--radius-sm); padding:10px; display:flex; flex-direction:column; gap:8px; min-width:230px; box-shadow:0 12px 30px rgba(0,0,0,0.35);';
  const fileInput = document.createElement('input');
  fileInput.type = 'file';
  fileInput.accept = 'image/png,image/jpeg,image/webp';
  fileInput.hidden = true;
  fileInput.addEventListener('change', async () => {
    const file = fileInput.files?.[0];
    if (!file) return;
    const factor = Number(document.getElementById('cb-ca-upscale')?.value || 1);
    const toUpload = factor > 1
      ? await upscaleArtFile(file, factor, file.name.replace(/\.[^.]+$/, '') + '.png')
      : file;
    await applyProjectArt(await uploadArtFile(toUpload));
    menu.remove();
  });
  const uploadBtn = document.createElement('button');
  uploadBtn.type = 'button';
  uploadBtn.className = 'btn btn-sm';
  uploadBtn.textContent = 'Upload image';
  uploadBtn.addEventListener('click', () => fileInput.click());
  const searchBtn = document.createElement('button');
  searchBtn.type = 'button';
  searchBtn.className = 'btn btn-sm';
  searchBtn.textContent = 'Search art library';
  searchBtn.addEventListener('click', () => {
    pendingProjectArt = true;
    menu.remove();
    artworkActions.change();
  });
  const upscaleBtn = document.createElement('button');
  upscaleBtn.type = 'button';
  upscaleBtn.className = 'btn btn-sm';
  upscaleBtn.textContent = 'Upscale current art';
  upscaleBtn.addEventListener('click', async () => {
    const face = currentProjectFace();
    const factor = Number(document.getElementById('cb-ca-upscale')?.value || 1);
    if (face?.art_layer?.url && factor > 1) await applyProjectArt(await uploadArtFile(await upscaleArtFile(face.art_layer.url, factor)));
    menu.remove();
  });
  menu.append(uploadBtn, searchBtn, upscaleBtn, fileInput);
  document.body.appendChild(menu);
}

function bindProjectPanels() {
  document.getElementById('cb-scryfall-import-btn')?.addEventListener('click', () => {
    const statusEl = document.getElementById('cb-sf-status');
    const errorEl = document.getElementById('cb-sf-error');
    if (statusEl) statusEl.textContent = '';
    if (errorEl) errorEl.style.display = 'none';
    syncProjectFaceSelect();
    document.getElementById('cb-sf-import-modal')?.classList.add('open');
  });
  document.getElementById('cb-new-blank-btn')?.addEventListener('click', () => {
    createBlankCard();
  });
  document.getElementById('cb-sf-close')?.addEventListener('click', () => {
    document.getElementById('cb-sf-import-modal')?.classList.remove('open');
  });
  document.getElementById('cb-sf-cancel')?.addEventListener('click', () => {
    document.getElementById('cb-sf-import-modal')?.classList.remove('open');
  });
  document.getElementById('cb-sf-import')?.addEventListener('click', importFromScryfall);
  document.getElementById('cb-sf-face')?.addEventListener('change', (e) => switchProjectFace(e.target.value));
  document.getElementById('cb-stage-face-select')?.addEventListener('change', (e) => switchProjectFace(e.target.value));
  document.getElementById('cb-add-face2-btn')?.addEventListener('click', addCustomBackFace);
  const exportMenuBtn = document.getElementById('cb-export-menu-btn');
  const exportMenuWrap = document.getElementById('cb-export-menu-wrap');
  const exportMenuPop = document.getElementById('cb-export-menu-popover');
  exportMenuBtn?.addEventListener('click', (e) => {
    e.stopPropagation();
    const isOpen = exportMenuPop?.classList.toggle('open');
    exportMenuBtn.setAttribute('aria-expanded', isOpen ? 'true' : 'false');
    if (isOpen) syncSingleExportDpiUi();
  });
  document.addEventListener('click', (e) => {
    if (exportMenuPop?.classList.contains('open') && exportMenuWrap && !exportMenuWrap.contains(e.target)) {
      closeExportMenuPopover();
    }
  });
  window.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && exportMenuPop?.classList.contains('open')) {
      closeExportMenuPopover();
    }
  });
  document.getElementById('cb-export-single-pdf-btn')?.addEventListener('click', closeExportMenuPopover);
  document.getElementById('cb-export-single-png-btn')?.addEventListener('click', () => {
    closeExportMenuPopover();
    exportCard();
  });
  const singleDpiEl = document.getElementById('cb-single-export-dpi');
  if (singleDpiEl) {
    singleDpiEl.addEventListener('input', syncSingleExportDpiUi);
    singleDpiEl.addEventListener('change', () => {
      singleDpiEl.value = String(getSingleExportDpi());
      syncSingleExportDpiUi();
    });
    document.querySelectorAll('[data-dpi-preset]').forEach((btn) => {
      btn.addEventListener('click', (e) => {
        e.stopPropagation();
        singleDpiEl.value = btn.dataset.dpiPreset || String(DEFAULT_SINGLE_EXPORT_DPI);
        syncSingleExportDpiUi();
      });
    });
    syncSingleExportDpiUi();
  }
  const toolColorEl = document.getElementById('cb-tool-color');
  if (toolColorEl) {
    const applyToolColorToSelected = () => {
      const card = getActiveCard();
      if (!card || !selectedElementKey || !selectedElementKey.startsWith('shape:')) return;
      const sid = selectedElementKey.slice(6);
      const shape = (card.shapes || []).find((s) => s.id === sid);
      if (!shape) return;
      shape.color = toolColorEl.value;
      const drawerColor = document.querySelector(`.layer-item[data-layer-key="${CSS.escape(selectedElementKey)}"]`)?.parentElement?.querySelector('[data-act="color"]');
      const drawerHex = document.querySelector(`.layer-item[data-layer-key="${CSS.escape(selectedElementKey)}"]`)?.parentElement?.querySelector('[data-act="color-hex"]');
      const drawerDot = document.querySelector(`.layer-item[data-layer-key="${CSS.escape(selectedElementKey)}"] [data-role="shape-dot"]`);
      if (drawerColor) drawerColor.value = shape.color;
      if (drawerHex) drawerHex.value = shape.color;
      if (drawerDot) drawerDot.style.background = shape.color;
      renderCardCanvas(card);
      persistState(true);
    };
    toolColorEl.addEventListener('input', applyToolColorToSelected);
    toolColorEl.addEventListener('change', applyToolColorToSelected);
  }
  const syncStageMetrics = () => {
    drawPreviewRulers();
    paintStageOverlay(getActiveCard());
  };
  if (typeof ResizeObserver !== 'undefined') {
    const ro = new ResizeObserver(syncStageMetrics);
    const pCanvas = document.getElementById('cb-project-canvas');
    const lCanvas = document.getElementById('card-canvas');
    const wsMain = document.getElementById('cb-workspace-main');
    if (pCanvas) ro.observe(pCanvas);
    if (lCanvas) ro.observe(lCanvas);
    if (wsMain) ro.observe(wsMain);
  }
  window.addEventListener('resize', syncStageMetrics);
  document.getElementById('cb-replace-art-btn')?.addEventListener('click', openArtMenu);
}

(async function init() {
  if (document.fonts && document.fonts.ready) {
    await Promise.allSettled([
      document.fonts.load('bold 24px "BelerenLocal"'),
      document.fonts.load('24px "MPlantinLocal"'),
      document.fonts.ready,
    ]);
    document.fonts.addEventListener('loadingdone', () => {
      const c = getActiveCard();
      if (c) renderCardCanvas(c);
    });
  }
  workspaceState = await loadActiveWorkspaceState();
  const symCat = await ensureSymbolsCatalog();
  catalog = {};
  const tplNames = Object.keys(symCat.templates || {});
  const roleFrames = symCat.frames_by_role || {};
  (tplNames.length ? tplNames : ['M15Regular']).forEach((k) => {
    catalog[k] = roleFrames;
  });

  const styleKeys = Object.keys(catalog);
  ['cb-detail-style-select'].forEach((id) => {
    const sel = document.getElementById(id);
    if (!sel) return;
    sel.innerHTML = styleKeys.length
      ? styleKeys.map((k) => `<option value="${k}" title="${k}">${styleDisplayName(k)}</option>`).join('')
      : '<option value="M15Regular">M15Regular</option>';
  });

  layerManager = new LayerManager(
    document.getElementById('cb-layer-list'),
    (changedCard) => {
      const card = changedCard || getActiveCard();
      if (card) {
        renderCardCanvas(card);
        persistState(true);
      }
    },
    (selectedKey, changedCard) => {
      selectedElementKey = selectedKey || null;
      const card = changedCard || getActiveCard();
      if (card) {
        syncToolColorFromSelection(card);
        renderCardCanvas(card);
      }
    }
  );

  // Choosing a sibling template for the Frame (e.g. Tokens › Tall) switches Layout (Geometry) too.
  layerManager.onLayoutRequest = (card, tplName) => {
    const layoutSel = document.getElementById('cb-layout-select');
    if (!layoutSel || card !== getActiveCard() || ![...layoutSel.options].some((o) => o.value === tplName)) return;
    layoutSel.value = tplName;
    layoutSel.dispatchEvent(new Event('change'));
  };

  layerManager.onCropToggle = (key, card) => {
    const active = card || getActiveCard();
    if (!active) return;
    if (!key || activeCropLayerKey === key) {
      activeCropLayerKey = null;
      layerManager.setCropKey(null);
      layerManager.render(active);
      renderCardCanvas(active);
      persistState(true);
      return;
    }
    active.layer_crops = active.layer_crops || {};
    if (!active.layer_crops[key]) {
      pushUndoState(active);
      active.layer_crops[key] = getDefaultLayerCropRect(key, active, currentProjectFace());
    }
    activeCropLayerKey = key;
    selectedElementKey = key;
    layerManager.setCropKey(key);
    layerManager.setSelected(key);
    layerManager.render(active);
    renderCardCanvas(active);
  };

  layerManager.onArtworkAction = (action) => artworkActions[action]?.();
  layerManager.onArtPopOut = (checked) => {
    const card = getActiveCard();
    if (!card) return;
    pushUndoState(card);
    applyPopOutOrder(card, Boolean(checked));
    layerManager.render(card);
    renderCardCanvas(card);
    persistState(true);
  };

  const eraserModal = new LayerEraserModal(document.getElementById('cb-eraser-modal'), (layerKey, maskDataUrl) => {
    const card = getActiveCard();
    if (!card || !layerKey) return;
    pushUndoState(card);
    card.layer_eraser_masks = card.layer_eraser_masks || {};
    if (maskDataUrl) card.layer_eraser_masks[layerKey] = maskDataUrl;
    else delete card.layer_eraser_masks[layerKey];
    layerManager?.render(card);
    renderCardCanvas(card);
    persistState(true);
  });

  layerManager.onEraserOpen = async (key, card) => {
    const active = card || getActiveCard();
    const face = currentProjectFace();
    if (!active || !face || !key) return;
    syncProjectFaceFromCard(active, face);
    const { refCanvas, targetCanvas } = await renderLayerForEraser(face, active, key, {
      set_symbol: state.project?.set_symbol,
    });
    await eraserModal.open({
      layerKey: key,
      layerLabel: getLayerDisplayLabel(key, active),
      refCanvas,
      targetCanvas,
      existingMaskDataUrl: active.layer_eraser_masks?.[key] || null,
    });
  };

  cropModal = new CropMaskModal(document.getElementById('cb-crop-modal'), async (dataUrl, maskType) => {
    const card = getActiveCard();
    if (!card) return;
    pushUndoState(card);
    card.art_source_url = card.art_source_url || card.custom_art_data || card.art_crop_url || '';
    const relPath = await uploadCroppedArt(dataUrl);
    if (relPath) {
      card.custom_art_data = '';
      card.art_crop_url = relPath;
    } else {
      card.custom_art_data = dataUrl;
    }
    card.crop_mask = maskType;
    if (maskType === 'borderless_bottom_curve') {
      const L = ensureCardLayout(card);
      L.art = { x: 0, y: 0, w: 750, h: 970, scale: 1.0, offset_x: 0, offset_y: 0 };
      const scEl = document.getElementById('cb-art-scale');
      const scValEl = document.getElementById('cb-art-scale-val');
      if (scEl) scEl.value = 1.0;
      if (scValEl) scValEl.textContent = '1.00';
    }
    renderCardCanvas(card);
    persistState(true);
    showToast('Crop mask applied');
  });

  bindDetailEvents();
  bindChangeArtModal();
  bindProjectPanels();

  quickEditor = new QuickEditor({
    getState: () => workspaceState,
    getCards,
    getReadyIds,
    toggleReady,
    getActiveRootDir,
    persistState,
    renderLists,
    openDetail,
    showToast,
    setGlobalLoading,
    toSameOriginUrl,
    faceEditsSnapshot,
    applyFaceSnapshot,
    cardDisplayName,
    onProjectUpdated: (pid, proj) => {
      if (state.project && state.project.project_id === pid) {
        state.project = proj;
      }
    },
    openFullArtModalForCard: (card) => {
      activeCardId = card.id;
      quickEditArtCallback = (url, artist) => quickEditor.notifyExternalArtSelected(url, artist);
      artworkActions.change();
    },
  });
  quickEditor.init();

  renderLists();

  document.getElementById('nav-save-state-btn')?.addEventListener('click', () => persistState(false));
  filterInput.addEventListener('input', renderLists);
  readyFilterSel?.addEventListener('change', () => {
    try { localStorage.setItem(READY_FILTER_KEY, readyFilterSel.value); } catch {}
    boardLargeIndex = 0;
    renderLists();
  });

  document.getElementById('cb-select-all-btn')?.addEventListener('click', () => {
    const visible = visibleBoardCards();
    if (!visible.length) return;
    const readySet = getReadyIds();
    const allSelected = visible.every((c) => readySet.has(c.id));
    visible.forEach((c) => {
      if (allSelected) readySet.delete(c.id);
      else readySet.add(c.id);
    });
    ensureCardBuilderState().ready_ids = [...readySet];
    renderLists();
    persistState(true);
  });

  document.getElementById('cb-apply-hd-not-ready-btn')?.addEventListener('click', async () => {
    const readySet = getReadyIds();
    const notReady = getCards().filter((c) => !readySet.has(c.id));
    if (!notReady.length) {
      showToast('No hay cartas "Not ready" en el tablero.', 'info');
      return;
    }
    if (!confirm(`¿Aplicar arte de HD JSON a ${notReady.length} carta(s) "Not ready"? Las que no estén en HD JSON quedarán sin imagen.`)) {
      return;
    }
    const btn = document.getElementById('cb-apply-hd-not-ready-btn');
    if (btn) btn.disabled = true;
    try {
      const names = [...new Set(notReady.map((c) => String(c.name || '').trim()).filter(Boolean))];
      const resp = await fetch('/api/art/lookup-batch', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ names }),
      });
      if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
      const data = await resp.json();
      const map = data.results || {};
      let matched = 0;
      let cleared = 0;
      notReady.forEach((card) => {
        const key = String(card.name || '').trim();
        const hit = map[key];
        if (hit && hit.image_url) {
          card.custom_art_data = '';
          card.art_crop_url = hit.image_url;
          card.art_source_url = hit.image_url;
          if (hit.artist) card.artist = hit.artist;
          if (card.faces_ui?.['0']) {
            card.faces_ui['0'].custom_art_data = '';
            card.faces_ui['0'].art_crop_url = hit.image_url;
            if (hit.artist) card.faces_ui['0'].artist = hit.artist;
          }
          matched += 1;
        } else {
          card.custom_art_data = '';
          card.art_crop_url = '';
          card.art_source_url = '';
          if (card.faces_ui?.['0']) {
            card.faces_ui['0'].custom_art_data = '';
            card.faces_ui['0'].art_crop_url = '';
          }
          cleared += 1;
        }
      });
      renderLists();
      persistState(true);
      showToast(`HD JSON aplicado: ${matched} con arte HD, ${cleared} sin imagen.`, 'success');
    } catch (err) {
      showToast(`Error aplicando HD JSON: ${err.message}`, 'error');
    } finally {
      if (btn) btn.disabled = false;
    }
  });

  function pickBestMpcFillCard(results) {
    if (!Array.isArray(results) || !results.length) return null;
    const with1200 = results.find((it) => Number(it.dpi) === 1200);
    if (with1200) return with1200;
    return [...results].sort((a, b) => (Number(b.dpi) || 0) - (Number(a.dpi) || 0))[0];
  }

  (function setupMpcFillBatchModal() {
    const batchBtn = document.getElementById('cb-apply-mpcfill-batch-btn');
    const modal = document.getElementById('cb-mpcfill-batch-modal');
    if (!batchBtn || !modal) return;
    const closeBtn = document.getElementById('cb-mpc-batch-close');
    const cancelBtn = document.getElementById('cb-mpc-batch-cancel');
    const startBtn = document.getElementById('cb-mpc-batch-start');
    const skipCheck = document.getElementById('cb-mpc-batch-skip-existing');
    const progWrap = document.getElementById('cb-mpc-batch-progress-wrap');
    const progText = document.getElementById('cb-mpc-batch-progress-text');
    const progBar = document.getElementById('cb-mpc-batch-progress-bar');

    let cancelled = false;
    let running = false;

    const closeModal = () => {
      if (running) {
        cancelled = true;
        return;
      }
      modal.classList.remove('open');
    };

    closeBtn?.addEventListener('click', closeModal);
    cancelBtn?.addEventListener('click', closeModal);

    batchBtn.addEventListener('click', () => {
      const allCards = getCards();
      if (!allCards.length) {
        showToast('No hay cartas cargadas.', 'info');
        return;
      }
      const readySet = getReadyIds();
      const readyCount = allCards.filter((c) => readySet.has(c.id)).length;
      const notReadyCount = allCards.length - readyCount;
      document.getElementById('cb-mpc-batch-count-ready').textContent = String(readyCount);
      document.getElementById('cb-mpc-batch-count-not-ready').textContent = String(notReadyCount);
      document.getElementById('cb-mpc-batch-count-all').textContent = String(allCards.length);
      const preferredScope = readyCount > 0 ? 'ready' : 'all';
      const radio = modal.querySelector(`input[name="cb-mpc-batch-scope"][value="${preferredScope}"]`);
      if (radio) radio.checked = true;
      if (progWrap) progWrap.style.display = 'none';
      if (progBar) progBar.style.width = '0%';
      startBtn.disabled = false;
      startBtn.textContent = 'Asignar cartas';
      cancelled = false;
      modal.classList.add('open');
    });

    startBtn?.addEventListener('click', async () => {
      if (running) return;
      const scope = modal.querySelector('input[name="cb-mpc-batch-scope"]:checked')?.value || 'all';
      const skipExisting = Boolean(skipCheck?.checked);
      const readySet = getReadyIds();
      let targets = getCards();
      if (scope === 'ready') targets = targets.filter((c) => readySet.has(c.id));
      else if (scope === 'not_ready') targets = targets.filter((c) => !readySet.has(c.id));
      if (skipExisting) targets = targets.filter((c) => !c.hide_card_text);

      if (!targets.length) {
        showToast('No hay cartas que coincidan con la selección.', 'info');
        return;
      }

      running = true;
      cancelled = false;
      startBtn.disabled = true;
      startBtn.textContent = 'Procesando...';
      if (cancelBtn) cancelBtn.textContent = 'Detener';
      if (progWrap) progWrap.style.display = 'flex';

      let matched = 0;
      let missed = 0;
      const cache = new Map();

      try {
        for (let i = 0; i < targets.length; i += 1) {
          if (cancelled) break;
          const card = targets[i];
          const rawName = String(card.name || '').trim();
          const query = rawName.includes(' // ') ? rawName.split(' // ')[0].trim() : rawName;
          if (progText) progText.textContent = `Procesando ${i + 1} / ${targets.length}: ${query || rawName}`;
          if (progBar) progBar.style.width = `${Math.round(((i + 1) / targets.length) * 100)}%`;

          if (!query) {
            missed += 1;
            continue;
          }

          let best = cache.get(query.toLowerCase());
          if (best === undefined) {
            try {
              const resp = await fetch(`/api/art/mpcfill?q=${encodeURIComponent(query)}&page=1&page_size=60`);
              if (resp.ok) {
                const data = await resp.json();
                best = pickBestMpcFillCard(data.results) || null;
              } else {
                best = null;
              }
            } catch {
              best = null;
            }
            cache.set(query.toLowerCase(), best);
          }

          if (best && best.image_url) {
            const fullUrl = `/api/art/proxy?url=${encodeURIComponent(best.image_url)}&trim_bleed=1`;
            card.custom_art_data = '';
            card.art_crop_url = fullUrl;
            card.art_source_url = best.image_url;
            card.art_dpi = Number(best.dpi) || 0;
            card.art_source_name = best.source || 'MPCFill';
            const L = ensureCardLayout(card);
            L.art = { x: 0, y: 0, w: 750, h: 1050, scale: 1.0, offset_x: 0, offset_y: 0 };
            card.art_over_top = false;
            card.hide_card_text = true;
            card._auto_pt_unhide = false;
            card._manual_pt_show = false;
            card.hidden_layers = {
              ...(card.hidden_layers || {}),
              background: true,
              pinlines: true,
              title_box: true,
              type_box: true,
              textbox: true,
              name_box: true,
              nickname_box: true,
              crown: true,
              border: true,
              pt_box: true,
            };
            Object.keys(card.duplicated_layers || {}).forEach((dk) => {
              card.hidden_layers[dk] = true;
            });
            delete card.hidden_layers.art;
            card.faces_ui = card.faces_ui || {};
            card.faces_ui['0'] = faceEditsSnapshot(card, null);
            matched += 1;
          } else {
            missed += 1;
          }
        }

        const activeCard = getActiveCard();
        if (activeCard) {
          populateDetailControls(activeCard);
          renderCardCanvas(activeCard);
        }
        renderLists();
        persistState(true);
        const statusMsg = cancelled
          ? `MPCFill detenido: ${matched} asignadas, ${missed} sin resultados.`
          : `MPCFill listo: ${matched} carta(s) asignadas, ${missed} sin resultados.`;
        showToast(statusMsg, matched > 0 ? 'success' : 'info');
        modal.classList.remove('open');
      } finally {
        running = false;
        cancelled = false;
        startBtn.disabled = false;
        startBtn.textContent = 'Asignar cartas';
        if (cancelBtn) cancelBtn.textContent = 'Cancelar';
      }
    });
  })();

  // A /search response holds results / cards array from Scryfall search.
  async function addSearchedCards(data, count) {
    const rawList = data?.cards?.length ? data.cards : (data?.results?.length ? data.results : (data?.card ? [data.card] : []));
    if (!rawList.length) return [];
    const target = rawList[0];
    try {
      const impResp = await fetch('/api/card-builder/import-scryfall', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          scryfall_id: target.id,
          name: target.name,
          set: target.set,
          root_dir: getActiveRootDir(),
        }),
      });
      if (impResp.ok) {
        const project = await impResp.json();
        const cardItem = {
          ...target,
          id: project.project_id,
          project_id: project.project_id,
          folder: activeFolderForNewCard(),
          art_crop_url: project.faces?.[0]?.art_layer?.url || target.art_crop_url || target.art_crop || '',
          count: count || 1,
        };
        getCards().push(cardItem);
        return [cardItem];
      }
    } catch {}
    if (count) target.count = count;
    const actF = activeFolderForNewCard();
    if (actF) target.folder = actF;
    getCards().push(target);
    return [target];
  }

  const searchPickerModal = document.getElementById('cb-search-picker-modal');
  const searchPickerClose = document.getElementById('cb-search-picker-close');
  const searchPickerGrid = document.getElementById('cb-search-picker-grid');
  const searchPickerSub = document.getElementById('cb-search-picker-sub');
  searchPickerClose?.addEventListener('click', () => searchPickerModal?.classList.remove('open'));
  searchPickerModal?.addEventListener('click', (e) => {
    if (e.target === searchPickerModal) searchPickerModal.classList.remove('open');
  });

  function openSearchPickerModal(query, results) {
    if (!searchPickerModal || !searchPickerGrid) return;
    if (searchPickerSub) {
      searchPickerSub.textContent = `Found ${results.length} matches for "${query}". Click the card you want to add:`;
    }
    searchPickerGrid.innerHTML = '';
    results.forEach((item) => {
      const tile = document.createElement('div');
      tile.className = 'art-result-card';
      tile.style.cursor = 'pointer';
      const imgUrl = toSameOriginUrl(item.image || item.art_crop || '');
      tile.innerHTML = `
        <img src="${imgUrl}" loading="lazy" alt="${item.name || ''}" style="width:100%; aspect-ratio:5/7; object-fit:cover; border-radius:4px; background:#111;">
        <div style="font-size:11px; font-weight:600; overflow:hidden; text-overflow:ellipsis; white-space:nowrap;" title="${item.name || ''}">${item.name || ''}</div>
        <div style="font-size:10px; color:var(--text-muted); overflow:hidden; text-overflow:ellipsis; white-space:nowrap;">${(item.set || '').toUpperCase()} · ${item.type_line || ''}</div>
      `;
      tile.addEventListener('click', async () => {
        searchPickerModal.classList.remove('open');
        setGlobalLoading(true, `Importing ${item.name}...`);
        try {
          const added = await addSearchedCards({ results: [item] });
          renderLists();
          persistState(true);
          showToast(`Added: ${added.map((c) => c.name).join(' + ')}`);
        } finally {
          setGlobalLoading(false);
        }
      });
      searchPickerGrid.appendChild(tile);
    });
    searchPickerModal.classList.add('open');
  }

  document.getElementById('cb-search-adv-toggle')?.addEventListener('click', () => {
    const row = document.getElementById('cb-search-adv-row');
    if (row) row.style.display = row.style.display === 'none' ? 'flex' : 'none';
  });

  async function runBoardCardSearch() {
    const q = document.getElementById('cb-search-input').value.trim();
    const setCode = document.getElementById('cb-search-set')?.value.trim() || '';
    const collectorNumber = document.getElementById('cb-search-cn')?.value.trim() || '';
    const rarity = document.getElementById('cb-search-rarity')?.value.trim() || '';
    const cardType = document.getElementById('cb-search-type')?.value.trim() || '';
    const tokens = !!document.getElementById('cb-search-tokens')?.checked;
    if (!q && !setCode && !collectorNumber && !rarity && !cardType) return;

    setGlobalLoading(true, `Searching ${q || cardType || setCode || 'cards'}...`);
    try {
      const resp = await fetch('/api/card-builder/search', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          query: q,
          tokens,
          set_code: setCode,
          collector_number: collectorNumber,
          rarity,
          card_type: cardType,
          root_dir: getActiveRootDir(),
        }),
      });
      const data = await resp.json();
      if (!resp.ok) return showToast(data.detail || 'Card not found');
      const results = Array.isArray(data.results) ? data.results : [];
      if (!results.length && !data.card) {
        return showToast(`No ${tokens ? 'tokens' : 'cards'} found for "${q}"`);
      }
      if (results.length > 1) {
        setGlobalLoading(false);
        openSearchPickerModal(q, results);
        return;
      }
      const added = await addSearchedCards(data);
      renderLists();
      persistState(true);
      showToast(`Added: ${added.map((c) => c.name).join(' + ')}`);
    } finally {
      setGlobalLoading(false);
    }
  }

  document.getElementById('cb-search-btn').addEventListener('click', runBoardCardSearch);
  ['cb-search-input', 'cb-search-set', 'cb-search-cn'].forEach((id) => {
    document.getElementById(id)?.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') runBoardCardSearch();
    });
  });

  function parseMtgoLines(text) {
    const mergedMap = new Map();
    const entries = [];
    for (const rawLine of text.split(/\r?\n/)) {
      let line = rawLine
        .replace(/\s+#.*$/, '')
        .replace(/\s+\^[^^]*\^\s*$/, '')
        .replace(/(?:\s+\*[A-Za-z]+\*)+\s*$/g, '')
        .trim();
      if (!line || line.startsWith('//') || line.startsWith('#')) continue;
      if (/^(?:deck|maindeck|mainboard|sideboard|commander|companion|maybeboard|lands|creatures|instants|sorceries|artifacts|enchantments|planeswalkers|battles)(?:\s*\(\d+\))?\s*:?$/i.test(line)) {
        continue;
      }

      let count = 1;
      let rest = line;

      // Match leading "x9 Plains", "X 9 Plains", "9x Plains", "9 x Plains", or "9 Plains"
      const mLeadX = line.match(/^[xX]\s*(\d+)\s+(.+)$/);
      const mLeadNum = !mLeadX && line.match(/^(\d+)\s*[xX]?\s+(.+)$/);
      // Match trailing "Plains x9" or "Plains 9x"
      const mTrail = !mLeadX && !mLeadNum && line.match(/^(.+?)\s+(?:[xX]\s*(\d+)|(\d+)\s*[xX])$/);

      if (mLeadX) {
        count = parseInt(mLeadX[1], 10) || 1;
        rest = mLeadX[2].trim();
      } else if (mLeadNum) {
        count = parseInt(mLeadNum[1], 10) || 1;
        rest = mLeadNum[2].trim();
      } else if (mTrail) {
        rest = mTrail[1].trim();
        count = parseInt(mTrail[2] || mTrail[3], 10) || 1;
      }

      let setCode = '';
      const setMatch = rest.match(/^(.+?)\s+(?:\(([A-Za-z0-9]{2,6})\)|\[([A-Za-z0-9]{2,6})\])(?:\s+[A-Za-z0-9★†-]+)?$/);
      if (setMatch) {
        rest = setMatch[1].trim();
        setCode = (setMatch[2] || setMatch[3] || '').toLowerCase();
      }

      const canonicalBasic = normalizeBasicLandName(rest);
      const finalName = canonicalBasic || rest;
      if (!finalName) continue;

      const mergeKey = `${finalName.toLowerCase()}|${setCode}`;
      if (mergedMap.has(mergeKey)) {
        mergedMap.get(mergeKey).count += count;
      } else {
        const entry = { count, name: finalName, ...(setCode ? { set: setCode } : {}) };
        mergedMap.set(mergeKey, entry);
        entries.push(entry);
      }
    }
    return entries;
  }

  async function prefetchDecklistBatch(entries) {
    if (!Array.isArray(entries) || entries.length === 0) return;
    try {
      await fetch('/api/card-builder/prefetch-decklist', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ entries }),
      });
    } catch {}
  }

  async function importDecklistEntry(entry) {
    const canonicalName = normalizeBasicLandName(entry.name) || entry.name;
    for (let attempt = 0; attempt < 3; attempt++) {
      try {
        const impResp = await fetch('/api/card-builder/import-scryfall', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            name: canonicalName,
            set: entry.set || '',
            root_dir: getActiveRootDir(),
          }),
        });
        if (impResp.status === 429 && attempt < 2) {
          await new Promise((r) => setTimeout(r, 2000 * (attempt + 1)));
          continue;
        }
        if (impResp.ok) {
          const project = await impResp.json();
          const face0 = project.faces?.[0] || {};
          const tl = face0.text_layers || {};
          const col = tl.collector_info || {};
          const existing = getCards().find((c) => c.project_id === project.project_id || c.id === project.project_id);
          if (existing) {
            existing.count = (existing.count || 1) + (entry.count || 1);
            return [existing];
          }
          const cardItem = {
            id: project.project_id,
            project_id: project.project_id,
            name: tl.title?.text || project.name || canonicalName,
            set: (project.set || col.set || entry.set || 'mtg').toLowerCase(),
            collector_number: project.collector_number || col.collector_number || '',
            rarity: (col.rarity || 'common').toLowerCase(),
            mana_cost: tl.mana_cost?.text || '',
            type_line: tl.type_line?.text || '',
            oracle_text: tl.oracle_text?.text || '',
            flavor_text: tl.flavor_text?.text || '',
            artist: col.artist || '',
            folder: activeFolderForNewCard(),
            art_crop_url: face0.art_layer?.url || '',
            count: entry.count || 1,
          };
          if ((project.faces || []).length >= 2) {
            cardItem.face_names = project.faces.map((f, idx) => f.text_layers?.title?.text || f.face_ref || `Face ${idx + 1}`);
          }
          getCards().push(cardItem);
          return [cardItem];
        }
        break;
      } catch {
        if (attempt < 2) await new Promise((r) => setTimeout(r, 1000));
      }
    }
    return [];
  }


  // --- Bulk / Direct Full-Card .png Import ---
  const fullPngBtn = document.getElementById('cb-import-full-png-btn');
  const fullPngInput = document.getElementById('cb-import-full-png-input');
  fullPngBtn?.addEventListener('click', () => fullPngInput?.click());
  fullPngInput?.addEventListener('change', async () => {
    const files = Array.from(fullPngInput.files || []).filter((f) => /\.png$/i.test(f.name) || f.type === 'image/png');
    fullPngInput.value = '';
    if (!files.length) return;
    const rootDir = getActiveRootDir();
    if (!rootDir) return showToast('Create or load a project on Home first.');

    const cb = ensureCardBuilderState();
    const existingNames = new Set((cb.cards || []).map((c) => String(c.name || '').trim().toLowerCase()));
    setGlobalLoading(true, `Importing ${files.length} full-card PNG(s)...`);
    let imported = 0;
    try {
      for (const file of files) {
        const relPath = await uploadArtFile(file);
        const rawBase = file.name.replace(/\.[^.]+$/, '').trim() || `Card_${Date.now()}`;
        let cardName = rawBase;
        let suffix = 2;
        while (existingNames.has(cardName.toLowerCase())) {
          cardName = `${rawBase}_${suffix}`;
          suffix += 1;
        }
        existingNames.add(cardName.toLowerCase());

        const resp = await fetch('/api/card-builder/create-blank', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ root_dir: rootDir, name: cardName }),
        });
        if (!resp.ok) continue;
        const { project } = await resp.json();
        const pid = project.project_id;
        const card = {
          id: pid,
          project_id: pid,
          name: project.name || cardName,
          official_name: '',
          original_name: '',
          mana_cost: '',
          type_line: '',
          oracle_text: '',
          flavor_text: '',
          power: '',
          toughness: '',
          artist: '',
          set: '',
          rarity: 'common',
          count: 1,
          art_crop_url: relPath,
          custom_art_data: '',
          folder: activeFolderForNewCard(),
          art_over_top: false,
          hide_card_text: true,
          _auto_pt_unhide: false,
          _manual_pt_show: false,
          layout: { ...DEFAULT_LAYOUT, art: { x: 0, y: 0, w: 750, h: 1050, scale: 1.0, offset_x: 0, offset_y: 0 } },
          hidden_layers: {
            background: true,
            pinlines: true,
            title_box: true,
            type_box: true,
            textbox: true,
            name_box: true,
            nickname_box: true,
            crown: true,
            border: true,
            pt_box: true,
          },
        };
        const face0 = project.faces?.[0];
        if (face0) {
          face0.art_layer = { ...(face0.art_layer || {}), url: relPath, bounds: { x: 0, y: 0, w: 750, h: 1050 } };
          syncProjectFaceFromCard(card, face0);
          await fetch(`/api/card-builder/project/${encodeURIComponent(pid)}`, {
            method: 'PUT',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ root_dir: rootDir, project }),
          }).catch(() => {});
        }
        cb.cards.unshift(card);
        imported += 1;
      }
      renderLists();
      await persistState(false);
      showToast(`Imported ${imported} full-card PNG(s) with hidden template layers.`);
    } catch (err) {
      showToast(err.message || 'Error importing PNGs');
    } finally {
      setGlobalLoading(false);
    }
  });

  const txtInput = document.getElementById('cb-import-txt-input');
  const txtBtn = document.getElementById('cb-import-txt-btn');
  txtBtn.addEventListener('click', () => txtInput.click());
  txtInput.addEventListener('change', async () => {
    const file = txtInput.files?.[0];
    if (!file) return;
    const content = await file.text();
    txtInput.value = '';
    const entries = parseMtgoLines(content);
    if (!entries.length) return showToast('The .txt file contains no valid cards.');

    // Incremental merge: preserve all existing cards (edits & custom art) and only add new ones.
    const existingNorms = new Set();
    for (const c of getCards()) {
      [c.name, c.official_name, c.original_name].forEach((n) => {
        const norm = normalizeCardName(n);
        if (norm) existingNorms.add(norm);
        if (n && String(n).includes('//')) {
          const frontNorm = normalizeCardName(String(n).split('//')[0]);
          if (frontNorm) existingNorms.add(frontNorm);
        }
      });
      if (Array.isArray(c.face_names)) {
        c.face_names.forEach((fn) => {
          const norm = normalizeCardName(fn);
          if (norm) existingNorms.add(norm);
        });
      }
    }

    const newEntries = entries.filter((e) => !existingNorms.has(normalizeCardName(e.name)));
    const skippedCount = entries.length - newEntries.length;

    const cbState = ensureCardBuilderState();
    const prevManifestEntries = Array.isArray(cbState.txt_manifest?.entries) ? cbState.txt_manifest.entries : [];
    const mergedManifestMap = new Map();
    prevManifestEntries.forEach((e) => mergedManifestMap.set(normalizeCardName(e.name), e));
    entries.forEach((e) => {
      const k = normalizeCardName(e.name);
      if (!mergedManifestMap.has(k)) {
        mergedManifestMap.set(k, { name: e.name, count: e.count, ...(e.set ? { set: e.set } : {}) });
      }
    });
    cbState.txt_manifest = {
      filename: file.name,
      entries: Array.from(mergedManifestMap.values()),
    };

    if (!newEntries.length) {
      await persistState(false);
      return showToast(`No new cards to add (${skippedCount} existing card(s) preserved).`);
    }

    const modal = document.getElementById('cb-import-progress-modal');
    const txtEl = document.getElementById('cb-import-progress-text');
    const barEl = document.getElementById('cb-import-progress-bar');
    const subEl = document.getElementById('cb-import-progress-sub');

    txtBtn.disabled = true;
    modal.classList.add('open');
    barEl.style.width = '0%';
    subEl.textContent = `0 / ${newEntries.length}`;

    let imported = 0;

    try {
      txtEl.textContent = `Resolving ${newEntries.length} new card(s) in batch...`;
      await prefetchDecklistBatch(newEntries);
      for (let i = 0; i < newEntries.length; i++) {
        const entry = newEntries[i];
        txtEl.textContent = `Downloading: ${entry.name}...`;
        try {
          if ((await importDecklistEntry(entry)).length) imported++;
        } catch {}
        const pct = Math.round(((i + 1) / newEntries.length) * 100);
        barEl.style.width = `${pct}%`;
        subEl.textContent = `${i + 1} / ${newEntries.length} (${pct}%)`;
      }
      renderLists();
      await persistState(false);
      showToast(`Added ${imported} new card(s)${skippedCount ? ` (${skippedCount} existing preserved)` : ''}`);
    } finally {
      txtBtn.disabled = false;
      modal.classList.remove('open');
    }
  });

  document.querySelectorAll('#cb-view-switcher .cb-view-btn').forEach((btn) => {
    btn.addEventListener('click', () => {
      boardViewMode = btn.dataset.view || 'grid';
      document.querySelectorAll('#cb-view-switcher .cb-view-btn').forEach((b) => {
        b.classList.toggle('btn-primary', b === btn);
      });
      renderLists();
    });
  });

  document.getElementById('cb-face-toggle')?.addEventListener('change', (e) => {
    boardFaceMode = e.target.value === 'back' ? 'back' : 'front';
    renderLists();
  });
  const defaultBackBtn = document.getElementById('cb-default-back-btn');
  const defaultBackInput = document.getElementById('cb-default-back-input');
  defaultBackBtn?.addEventListener('click', async () => {
    const overlay = document.createElement('div');
    overlay.className = 'modal-overlay open';
    overlay.innerHTML = `
      <div class="modal-content" style="width:520px; max-width:94vw; padding:14px; display:flex; flex-direction:column; gap:10px;">
        <div class="row-between">
          <strong>Default Back (assets/backs)</strong>
          <button type="button" class="btn btn-sm" data-act="close">✕</button>
        </div>
        <div class="row" style="gap:8px; flex-wrap:wrap;">
          <button type="button" class="btn btn-sm btn-primary" data-act="upload">Upload Custom Back from PC</button>
          <button type="button" class="btn btn-sm" data-act="reset">Reset to Back #1</button>
        </div>
        <div data-el="grid" class="art-results-grid" style="grid-template-columns:repeat(auto-fill, minmax(105px, 1fr)); max-height:360px; overflow-y:auto;">
          <div style="font-size:12px; color:var(--text-muted); grid-column:1/-1;">Loading built-in backs...</div>
        </div>
      </div>
    `;
    const close = () => overlay.remove();
    overlay.querySelector('[data-act="close"]').addEventListener('click', close);
    overlay.addEventListener('click', (e) => { if (e.target === overlay) close(); });
    overlay.querySelector('[data-act="upload"]').addEventListener('click', () => {
      close();
      defaultBackInput?.click();
    });
    overlay.querySelector('[data-act="reset"]').addEventListener('click', async () => {
      ensureCardBuilderState().default_back = '/assets/backs/cards/fronts/1.pdf';
      await persistState(false);
      renderLists();
      close();
      showToast('Default back set to Back #1 (assets/backs/cards/fronts/1.pdf)');
    });
    document.body.appendChild(overlay);
    try {
      const resp = await fetch('/api/deck/builtin-backs');
      const data = await resp.json();
      const grid = overlay.querySelector('[data-el="grid"]');
      const backs = Array.isArray(data.backs) ? data.backs : [];
      const cur = defaultBackUrl();
      grid.innerHTML = '';
      backs.forEach((b) => {
        const isSel = cur === b.url;
        const tile = document.createElement('div');
        tile.className = 'art-result-card';
        tile.style.cssText = `cursor:pointer; ${isSel ? 'border-color:var(--accent); box-shadow:0 0 0 2px rgba(37,99,235,0.28);' : ''}`;
        tile.innerHTML = `
          <img src="${b.thumb_url || b.url}" loading="lazy" alt="${b.name}" style="width:100%; aspect-ratio:5/7; object-fit:cover; border-radius:4px; background:#111;">
          <div style="font-size:11px; font-weight:600; text-align:center;">Back #${b.name}${b.is_default ? ' (Default)' : ''}</div>
        `;
        tile.addEventListener('click', async () => {
          ensureCardBuilderState().default_back = b.url;
          await persistState(false);
          renderLists();
          close();
          showToast(`Default back changed to Back #${b.name}`);
        });
        grid.appendChild(tile);
      });
    } catch {
      const grid = overlay.querySelector('[data-el="grid"]');
      if (grid) grid.innerHTML = '<div style="font-size:12px; color:var(--danger); grid-column:1/-1;">Error loading built-in backs.</div>';
    }
  });
  defaultBackInput?.addEventListener('change', async () => {
    const file = defaultBackInput.files?.[0];
    if (!file) return;
    ensureCardBuilderState().default_back = await uploadArtFile(file);
    defaultBackInput.value = '';
    await persistState(false);
    renderLists();
    showToast('Default back updated');
  });

  window.addEventListener('keydown', (e) => {
    if (boardViewMode !== 'large' || detailView.style.display !== 'none') return;
    const tag = (e.target?.tagName || '').toLowerCase();
    if (tag === 'input' || tag === 'textarea' || tag === 'select') return;
    if (e.key === 'ArrowLeft') {
      loadedGrid.querySelector('.cb-large-prev')?.click();
    } else if (e.key === 'ArrowRight') {
      loadedGrid.querySelector('.cb-large-next')?.click();
    }
  });

  // --- .txt Deck Checklist Modal ---
  const txtCheckModal = document.getElementById('cb-txt-check-modal');
  const txtCheckClose = document.getElementById('cb-txt-check-close');

  async function retryFetchCardFromTxt(entry) {
    return (await importDecklistEntry(entry)).length > 0;
  }

  function renderTxtCheckModal() {
    const sumEl = document.getElementById('cb-txt-check-summary');
    const actEl = document.getElementById('cb-txt-check-actions');
    const missWrap = document.getElementById('cb-txt-check-missing-wrap');
    const missCountEl = document.getElementById('cb-txt-missing-count');
    const missListEl = document.getElementById('cb-txt-missing-list');
    const foundWrap = document.getElementById('cb-txt-check-found-wrap');
    const foundCountEl = document.getElementById('cb-txt-found-count');
    const foundListEl = document.getElementById('cb-txt-found-list');
    if (!sumEl) return;

    const status = computeTxtCheckStatus();
    actEl.innerHTML = '';
    if (!status) {
      sumEl.innerHTML = '<span style="color:var(--text-muted);">No .txt deck list uploaded yet. Upload an MTGO .txt file to compare detected vs. missing cards.</span>';
      missWrap.style.display = 'none';
      foundWrap.style.display = 'none';
      const upBtn = document.createElement('button');
      upBtn.type = 'button';
      upBtn.className = 'btn btn-sm btn-primary';
      upBtn.textContent = '📄 Upload MTGO .txt';
      upBtn.addEventListener('click', () => {
        txtCheckModal?.classList.remove('open');
        txtInput?.click();
      });
      actEl.appendChild(upBtn);
      return;
    }

    sumEl.innerHTML = `
      <div><strong>File:</strong> ${status.filename}</div>
      <div style="margin-top:4px; display:flex; gap:12px; flex-wrap:wrap;">
        <span><strong>In .txt:</strong> ${status.totalUnique} unique (${status.totalCopies} total)</span>
        <span style="color:var(--ok, #22c55e);"><strong>Detected:</strong> ${status.detected.length} (${status.detectedCopies} copies)</span>
        <span style="color:${status.missing.length ? 'var(--danger)' : 'var(--ok, #22c55e)'};"><strong>Missing:</strong> ${status.missing.length}</span>
        <span><strong>Ready:</strong> ${status.readyMatched}/${status.totalUnique}</span>
      </div>
    `;

    if (status.missing.length > 0) {
      const retryAllBtn = document.createElement('button');
      retryAllBtn.type = 'button';
      retryAllBtn.className = 'btn btn-sm btn-primary';
      retryAllBtn.textContent = `⚡ Retry All Missing (${status.missing.length})`;
      retryAllBtn.addEventListener('click', async () => {
        retryAllBtn.disabled = true;
        retryAllBtn.textContent = 'Retrying...';
        let added = 0;
        await prefetchDecklistBatch(status.missing);
        for (const entry of status.missing) {
          try { if (await retryFetchCardFromTxt(entry)) added++; } catch {}
        }
        renderLists();
        await persistState(true);
        renderTxtCheckModal();
        showToast(`Recovered ${added}/${status.missing.length} missing cards`);
      });
      actEl.appendChild(retryAllBtn);
    }

    missCountEl.textContent = String(status.missing.length);
    missListEl.innerHTML = '';
    missWrap.style.display = status.missing.length ? 'block' : 'none';
    status.missing.forEach((entry) => {
      const row = document.createElement('div');
      row.className = 'row-between';
      row.style.cssText = 'font-size:12px; gap:8px; padding:2px 4px;';
      row.innerHTML = `
        <span>×${entry.count || 1} <strong>${entry.name}</strong></span>
        <button type="button" class="btn btn-sm" style="padding:2px 7px; font-size:11px;">+ Retry</button>
      `;
      row.querySelector('button').addEventListener('click', async (e) => {
        const b = e.currentTarget;
        b.disabled = true;
        b.textContent = '...';
        const ok = await retryFetchCardFromTxt(entry);
        if (ok) {
          renderLists();
          await persistState(true);
          renderTxtCheckModal();
          showToast(`Added ${entry.name}`);
        } else {
          b.disabled = false;
          b.textContent = '+ Retry';
          showToast(`Not found: ${entry.name}`);
        }
      });
      missListEl.appendChild(row);
    });

    foundCountEl.textContent = String(status.detected.length);
    foundListEl.innerHTML = '';
    foundWrap.style.display = status.detected.length ? 'block' : 'none';
    status.detected.forEach(({ entry, card, isReady }) => {
      const row = document.createElement('div');
      row.className = 'row-between';
      row.style.cssText = 'padding:2px 4px; cursor:pointer;';
      row.innerHTML = `
        <span>✓ ×${entry.count || 1} ${entry.name}${card.name !== entry.name ? ` <small style="opacity:0.7;">(as "${card.name}")</small>` : ''}</span>
        <span style="font-size:10.5px; opacity:0.8;">${isReady ? '✅ Ready' : 'Editing'}</span>
      `;
      row.addEventListener('click', () => {
        txtCheckModal?.classList.remove('open');
        openDetail(card.id);
      });
      foundListEl.appendChild(row);
    });
  }

  document.getElementById('cb-check-txt-btn')?.addEventListener('click', () => {
    renderTxtCheckModal();
    txtCheckModal?.classList.add('open');
  });
  txtCheckClose?.addEventListener('click', () => txtCheckModal?.classList.remove('open'));
  txtCheckModal?.addEventListener('click', (e) => {
    if (e.target === txtCheckModal) txtCheckModal.classList.remove('open');
  });

  document.getElementById('cb-ready-select-all-btn')?.addEventListener('click', () => {
    const cb = ensureCardBuilderState();
    const targetCards = activeFolderFilter === '__all__' ? getCards() : visibleBoardCards();
    const addIds = targetCards.map((c) => c.id).filter(Boolean);
    if (!addIds.length) return;
    cb.ready_ids = [...new Set([...(cb.ready_ids || []), ...addIds])];
    renderLists();
    persistState(true);
    const scopeLabel = activeFolderFilter === '__all__' ? '' : (activeFolderFilter === '__none__' ? ' (Uncategorized)' : ` (${activeFolderFilter})`);
    showToast(`${addIds.length} carta(s)${scopeLabel} agregada(s) a Ready to Export.`);
  });

  document.getElementById('cb-ready-clear-all-btn')?.addEventListener('click', () => {
    const cb = ensureCardBuilderState();
    if (!cb.ready_ids?.length) return;
    cb.ready_ids = [];
    renderLists();
    persistState(true);
    showToast('Lista Ready to Export vaciada.');
  });

  async function runReadyExportAndBacks(format, dpi) {
    const readySet = getReadyIds();
    const readyCards = getCards().filter((c) => readySet.has(c.id));
    if (!readyCards.length) {
      showToast('No hay cartas en Ready to Export.');
      return null;
    }
    const batchRes = await exportCardsBatch(readyCards, 'fronts', format, dpi);
    if (batchRes?.cancelled) return null;
    if (format === 'pdf') {
      try {
        const skippedIds = new Set(batchRes?.skippedIds || []);
        const backCards = skippedIds.size
          ? readyCards.filter((c) => !skippedIds.has(c.project_id || c.id))
          : readyCards;
        if (backCards.length) {
          const backCount = await exportBacks(backCards, dpi, Boolean(batchRes?.skipExisting));
          if (backCount > 0) showToast(` + ${backCount} back(s) to cards/backs`);
        }
      } catch (err) {
        showToast(`Backs no exportados: ${err.message || err}`);
      }
    }
    return { readyCards, batchRes };
  }

  document.getElementById('cb-export-ready-btn').addEventListener('click', async () => {
    const format = document.getElementById('cb-export-format').value;
    const dpi = parseInt(document.getElementById('cb-export-dpi').value, 10);
    await runReadyExportAndBacks(format, dpi);
  });

  document.getElementById('cb-send-to-deckgen-btn')?.addEventListener('click', async () => {
    const rootDir = getActiveRootDir();
    if (!rootDir) return showToast('Primero crea o carga un proyecto en Home.');
    const dpi = parseInt(document.getElementById('cb-export-dpi').value, 10) || 1200;
    const res = await runReadyExportAndBacks('pdf', dpi);
    if (!res) return;

    const entries = Array.isArray(res.batchRes?.selectedEntries) && res.batchRes.selectedEntries.length
      ? res.batchRes.selectedEntries
      : (res.batchRes?.selectedFilenames || []).map((filename) => ({ filename, folder: '' }));

    // Pick the folder containing the most selected cards as Deck Generator's source_folder,
    // and attach any selected cards from other folders via extra_cards so every card shows up.
    const countsByFolder = new Map();
    entries.forEach((e) => {
      const f = String(e.folder || '').trim();
      countsByFolder.set(f, (countsByFolder.get(f) || 0) + 1);
    });
    let primaryFolder = '';
    let bestCount = -1;
    countsByFolder.forEach((cnt, f) => {
      if (cnt > bestCount) {
        bestCount = cnt;
        primaryFolder = f;
      }
    });
    const targetSourceFolder = primaryFolder ? `cards/fronts/${primaryFolder}` : 'cards/fronts';
    const selectedInPrimary = new Set(
      entries
        .filter((e) => String(e.folder || '').trim() === primaryFolder)
        .map((e) => String(e.filename || '').toLowerCase())
    );
    const extraPaths = entries
      .filter((e) => String(e.folder || '').trim() !== primaryFolder && e.filename)
      .map((e) => {
        const f = String(e.folder || '').trim();
        return f ? `cards/fronts/${f}/${e.filename}` : `cards/fronts/${e.filename}`;
      });

    setGlobalLoading(true, 'Configurando sheet en Deck Generator...');
    try {
      const scResp = await fetch('/api/deck/sheet-cards', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          root_dir: rootDir,
          source_folder: targetSourceFolder,
          excluded_cards: [],
          extra_cards: [],
        }),
      });
      const scData = scResp.ok ? await scResp.json() : { folder_cards: [] };
      const allFolderFiles = (scData.folder_cards || []).map((c) => c.key).filter(Boolean);
      const excluded = selectedInPrimary.size
        ? allFolderFiles.filter((fname) => !selectedInPrimary.has(String(fname).toLowerCase()))
        : [];

      workspaceState.deck_generator = workspaceState.deck_generator || {};
      workspaceState.deck_generator.source_folder = targetSourceFolder;
      workspaceState.deck_generator.excluded_cards = excluded;
      workspaceState.deck_generator.extra_cards = extraPaths;
      await persistState(false);
      window.location.href = '/deck-generator';
    } catch (err) {
      showToast(`Error enviando a Deck Generator: ${err.message || err}`);
    } finally {
      setGlobalLoading(false);
    }
  });
})();
