import {
  DEFAULT_LAYER_ORDER,
  LayerManager,
  applyTemplateLayoutToFace,
  buildLayoutFromProjectFace,
  ensureSymbolsCatalog,
  getSymbolsCatalog,
  renderProjectFace,
  syncCardWithProjectFace,
  syncProjectFaceFromCard,
} from './layer_manager.js?v=78';

const FRAME_FORMAT_TO_TEMPLATE = {
  regular: 'M15Regular',
  extended: 'M15Extended',
  borderless: 'M15Borderless',
};

const VALID_FRAME_FORMATS = new Set(['regular', 'extended', 'borderless']);

function isPlainObject(v) {
  return Boolean(v && typeof v === 'object' && !Array.isArray(v));
}

function escapeHtml(str) {
  return String(str ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function getStateCards(state) {
  if (!isPlainObject(state)) return null;
  if (Array.isArray(state.card_builder?.cards)) return state.card_builder.cards;
  if (Array.isArray(state.cards)) return state.cards;
  return null;
}

function normalizeCardName(name) {
  return String(name ?? '').trim().toLowerCase().replace(/\s+/g, ' ');
}

export function inferFrameFormat(templateName) {
  const t = String(templateName || '').trim();
  if (t === 'M15Extended' || /extended/i.test(t)) return 'extended';
  if (t === 'M15Borderless' || /borderless/i.test(t)) return 'borderless';
  return 'regular';
}

function computeLineColFromOffset(text, offset) {
  const safe = Math.max(0, Math.min(text.length, Number(offset) || 0));
  const prefix = text.slice(0, safe);
  const lines = prefix.split('\n');
  return {
    line: lines.length,
    col: lines[lines.length - 1].length + 1,
  };
}

function parseJsonWithDetails(rawText) {
  try {
    const value = JSON.parse(rawText);
    return { ok: true, value, error: null };
  } catch (err) {
    const msg = String(err?.message || err);
    const posMatch = msg.match(/position\s+(\d+)/i);
    let line = null;
    let col = null;
    if (posMatch) {
      const lc = computeLineColFromOffset(rawText, parseInt(posMatch[1], 10));
      line = lc.line;
      col = lc.col;
    } else {
      const lcMatch = msg.match(/line\s+(\d+)\s+column\s+(\d+)/i);
      if (lcMatch) {
        line = parseInt(lcMatch[1], 10);
        col = parseInt(lcMatch[2], 10);
      }
    }
    return {
      ok: false,
      value: null,
      error: { message: msg, line, col },
    };
  }
}

// Myers / LCS line diff producing contextual unified diff hunks
function computeContextualLineDiff(oldLines, newLines, contextLines = 3) {
  const n = oldLines.length;
  const m = newLines.length;
  // Guardrail for huge blocks: fallback to prefix/suffix trim + LCS on middle window
  let start = 0;
  while (start < n && start < m && oldLines[start] === newLines[start]) start++;
  let endOld = n - 1;
  let endNew = m - 1;
  while (endOld >= start && endNew >= start && oldLines[endOld] === newLines[endNew]) {
    endOld--;
    endNew--;
  }

  const midOld = oldLines.slice(start, endOld + 1);
  const midNew = newLines.slice(start, endNew + 1);
  const ops = [];
  for (let i = 0; i < start; i++) ops.push({ type: 'ctx', text: oldLines[i] });

  if (midOld.length * midNew.length <= 160000) {
    const rows = midOld.length + 1;
    const cols = midNew.length + 1;
    const dp = new Uint16Array(rows * cols);
    for (let i = midOld.length - 1; i >= 0; i--) {
      for (let j = midNew.length - 1; j >= 0; j--) {
        if (midOld[i] === midNew[j]) {
          dp[i * cols + j] = dp[(i + 1) * cols + (j + 1)] + 1;
        } else {
          const a = dp[(i + 1) * cols + j];
          const b = dp[i * cols + (j + 1)];
          dp[i * cols + j] = a >= b ? a : b;
        }
      }
    }
    let i = 0;
    let j = 0;
    while (i < midOld.length && j < midNew.length) {
      if (midOld[i] === midNew[j]) {
        ops.push({ type: 'ctx', text: midOld[i] });
        i++;
        j++;
      } else if (dp[(i + 1) * cols + j] >= dp[i * cols + (j + 1)]) {
        ops.push({ type: 'del', text: midOld[i] });
        i++;
      } else {
        ops.push({ type: 'add', text: midNew[j] });
        j++;
      }
    }
    while (i < midOld.length) ops.push({ type: 'del', text: midOld[i++] });
    while (j < midNew.length) ops.push({ type: 'add', text: midNew[j++] });
  } else {
    midOld.forEach((l) => ops.push({ type: 'del', text: l }));
    midNew.forEach((l) => ops.push({ type: 'add', text: l }));
  }

  for (let i = endOld + 1; i < n; i++) ops.push({ type: 'ctx', text: oldLines[i] });

  // Extract only hunks with changes + surrounding contextLines
  const changedIdx = [];
  ops.forEach((op, idx) => {
    if (op.type !== 'ctx') changedIdx.push(idx);
  });
  if (!changedIdx.length) return [];

  const keep = new Uint8Array(ops.length);
  for (const idx of changedIdx) {
    const lo = Math.max(0, idx - contextLines);
    const hi = Math.min(ops.length - 1, idx + contextLines);
    for (let k = lo; k <= hi; k++) keep[k] = 1;
  }

  const out = [];
  let skipping = false;
  for (let idx = 0; idx < ops.length; idx++) {
    if (keep[idx]) {
      skipping = false;
      out.push(ops[idx]);
    } else if (!skipping) {
      skipping = true;
      out.push({ type: 'sep', text: '    ...' });
    }
  }
  return out;
}

const STRING_FIELDS = new Set([
  'id',
  'title',
  'official_title',
  'mana_cost',
  'type_line',
  'oracle_text',
  'flavor_text',
  'artist',
  'set',
  'rarity',
  'art_url',
  'frame_format',
]);

const NULLABLE_SCALAR_FIELDS = new Set(['power', 'toughness']);

export function validateDeckRawAgainstBaseline(baseline, candidate) {
  const conflicts = [];
  const conflictCardIndexes = new Set();
  let changedFields = 0;
  let changedCards = 0;

  if (!isPlainObject(candidate)) {
    conflicts.push({
      kind: 'invalid',
      path: '$',
      searchHint: '{',
      message: 'La raíz del documento debe ser un objeto JSON.',
    });
    return { conflicts, conflictCardIndexes, changedFields, changedCards };
  }

  const nextCards = getStateCards(candidate);
  const baseCards = getStateCards(baseline) || [];
  if (nextCards === null) {
    conflicts.push({
      kind: 'invalid',
      path: 'card_builder.cards',
      searchHint: '"cards"',
      message: 'El documento debe contener "card_builder.cards" (o "cards") como arreglo de cartas.',
    });
    return { conflicts, conflictCardIndexes, changedFields, changedCards };
  }

  const baseById = new Map();
  const baseByName = new Map();
  baseCards.forEach((c, idx) => {
    if (!isPlainObject(c)) return;
    if (typeof c.id === 'string') baseById.set(c.id, { card: c, idx });
    const nm = normalizeCardName(c.name ?? c.title);
    if (nm && !baseByName.has(nm)) baseByName.set(nm, { card: c, idx });
  });

  const matchedBase = new Set();

  nextCards.forEach((nCard, nIdx) => {
    if (!isPlainObject(nCard)) {
      conflicts.push({
        kind: 'invalid',
        path: `cards[${nIdx}]`,
        cardIdx: nIdx,
        searchHint: '"cards"',
        message: `cards[${nIdx}] debe ser un objeto de carta.`,
      });
      conflictCardIndexes.add(nIdx);
      return;
    }
    if (nCard.count !== undefined && (typeof nCard.count !== 'number' || !Number.isInteger(nCard.count) || nCard.count < 1)) {
      conflicts.push({
        kind: 'invalid',
        path: `cards[${nIdx}].count`,
        cardIdx: nIdx,
        searchHint: '"count"',
        message: `"count" debe ser un número entero mayor o igual a 1 (recibido: ${JSON.stringify(nCard.count)}).`,
      });
      conflictCardIndexes.add(nIdx);
    }

    const nid = typeof nCard.id === 'string' ? nCard.id : null;
    let match = null;
    if (nid && baseById.has(nid)) {
      match = baseById.get(nid);
    } else {
      const nm = normalizeCardName(nCard.name ?? nCard.title);
      if (nm && baseByName.has(nm)) match = baseByName.get(nm);
    }

    if (!match) {
      conflicts.push({
        kind: 'added',
        path: `cards[${nIdx}]`,
        cardIdx: nIdx,
        searchHint: nid ? `"${nid}"` : (nCard.name || nCard.title ? `"${nCard.name || nCard.title}"` : '"cards"'),
        message: `Carta sin correspondencia por id ni por nombre en cards[${nIdx}] (${JSON.stringify(nCard.name || nCard.title || nid || 'sin id')}).`,
      });
      conflictCardIndexes.add(nIdx);
      return;
    }

    const bCard = match.card;
    const bIdx = match.idx;
    matchedBase.add(bIdx);

    const prev = { ...bCard };
    delete prev.id; delete prev.project_id;
    const next = { ...nCard };
    delete next.id; delete next.project_id;
    if (JSON.stringify(prev) !== JSON.stringify(next)) {
      changedCards += 1;
      changedFields += 1;
    }
  });

  baseCards.forEach((bCard, bIdx) => {
    if (isPlainObject(bCard) && !matchedBase.has(bIdx)) {
      conflicts.push({
        kind: 'removed',
        path: `cards[${bIdx}]`,
        cardIdx: bIdx,
        searchHint: '"cards"',
        message: `Carta sin correspondencia en el JSON pegado: "${bCard.name || bCard.title || bCard.id}".`,
      });
      conflictCardIndexes.add(bIdx);
    }
  });

  return { conflicts, conflictCardIndexes, changedFields, changedCards };
}

export class QuickEditor {
  constructor(deps) {
    this.deps = deps;
    this.projectsMap = new Map();
    this.dirtyProjectIds = new Set();
    this.selectedCardId = null;
    this.selectedFacePos = 0;
    this.bulkSelectedIds = new Set();
    this._lastCheckedId = null;
    this.mode = 'selector'; // 'selector' | 'raw'
    this.baselineRawObj = { cards: [] };
    this._saveTimer = null;
    this._brightnessCommitTimer = null;
    this._previewSeq = 0;
    this._helperLM = new LayerManager(null);
    this._bound = false;
  }

  init() {
    if (this._bound) return;
    this._bound = true;
    this._bindEvents();
  }

  updateLaunchButtonState() {
    const btn = document.getElementById('cb-quick-edit-btn');
    const countEl = document.getElementById('cb-quick-edit-count');
    const total = (this.deps.getCards() || []).length;
    if (countEl) countEl.textContent = String(total);
    if (btn) {
      btn.disabled = total === 0;
      btn.title = total > 0
        ? `Abrir modo rápido de edición (${total} carta${total === 1 ? '' : 's'})`
        : 'Carga al menos una carta para habilitar el modo rápido de edición';
    }
  }

  async open() {
    const cards = this.deps.getCards() || [];
    if (!cards.length) {
      this.deps.showToast('Primero carga o busca cartas en el Card Builder.');
      return;
    }

    this.deps.setGlobalLoading(true, 'Cargando JSON de las cartas...');
    try {
      await ensureSymbolsCatalog();
      await this._loadAndReconcileAllProjects(cards);

      document.getElementById('cb-lists-view').style.display = 'none';
      document.getElementById('cb-detail-view').style.display = 'none';
      document.getElementById('cb-quick-edit-view').style.display = 'flex';

      if (!this.selectedCardId || !cards.some((c) => c.id === this.selectedCardId)) {
        this.selectedCardId = cards[0].id;
        this.selectedFacePos = 0;
      }
      // Prune stale IDs from bulk selection
      const validIds = new Set(cards.map((c) => c.id));
      for (const id of [...this.bulkSelectedIds]) {
        if (!validIds.has(id)) this.bulkSelectedIds.delete(id);
      }

      this._setMode(this.mode, { refreshRaw: true });
      this._renderCardList();
      this._syncBulkSelectionUi();
      await this._selectCard(this.selectedCardId, this.selectedFacePos);
    } finally {
      this.deps.setGlobalLoading(false);
    }
  }

  async close() {
    await this._flushPendingSaves();
    document.getElementById('cb-quick-edit-view').style.display = 'none';
    document.getElementById('cb-lists-view').style.display = 'flex';
    this.deps.renderLists();
  }

  notifyExternalArtSelected(url, artist) {
    const card = this._getSelectedCard();
    if (!card) return;
    this._applyArtChange(card, url, artist);
  }

  notifyExternalFullCardSelected(url) {
    const ctx = this._getActiveContext();
    if (!ctx || !url) return;
    const { snap, face } = ctx;
    if (String(url).startsWith('data:')) {
      snap.custom_art_data = url;
    } else {
      snap.custom_art_data = '';
      snap.art_crop_url = url;
    }
    snap.layout = snap.layout || {};
    snap.layout.art = { x: 0, y: 0, w: 750, h: 1050, scale: 1.0, offset_x: 0, offset_y: 0 };
    snap.art_over_top = false;
    snap.hide_card_text = true;
    snap.hidden_layers = {
      ...(snap.hidden_layers || {}),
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
    Object.keys(snap.duplicated_layers || {}).forEach((dk) => {
      snap.hidden_layers[dk] = true;
    });
    delete snap.hidden_layers.art;
    face.art_layer = { ...(face.art_layer || {}), url };
    this._commitFaceMutation(ctx, true);
  }

  notifyExternalRestoreFromFullCard() {
    const ctx = this._getActiveContext();
    if (!ctx || !ctx.snap?.hide_card_text) return;
    const { snap } = ctx;
    snap.hide_card_text = false;
    snap.layout = snap.layout || {};
    snap.layout.art = { x: 58, y: 119, w: 636, h: 465, scale: 1.0, offset_x: 0, offset_y: 0 };
    snap.hidden_layers = snap.hidden_layers || {};
    ['background', 'pinlines', 'title_box', 'type_box', 'textbox', 'name_box', 'crown', 'pt_box'].forEach((k) => {
      if (snap.frame_components?.[k]) delete snap.hidden_layers[k];
      else snap.hidden_layers[k] = true;
    });
    snap.hidden_layers.border = true;
    this._commitFaceMutation(ctx, true);
  }

  async _loadAndReconcileAllProjects(cards) {
    const missingIds = [];
    for (const c of cards) {
      const pid = c.project_id || c.id;
      if (pid && !this.projectsMap.has(pid)) missingIds.push(pid);
    }

    if (missingIds.length) {
      try {
        const resp = await fetch('/api/card-builder/projects/batch', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            project_ids: missingIds,
            root_dir: this.deps.getActiveRootDir(),
          }),
        });
        if (resp.ok) {
          const data = await resp.json();
          for (const [pid, proj] of Object.entries(data.projects || {})) {
            this.projectsMap.set(pid, proj);
          }
        }
      } catch {}
    }

    // Ensure every card has a valid project JSON (fallback synthesis for any offline/legacy card)
    const synthesized = {};
    for (const card of cards) {
      let pid = card.project_id || card.id;
      if (!pid) {
        pid = 'proj_' + Date.now().toString(36) + '_' + Math.random().toString(36).slice(2, 8);
        card.id = pid;
        card.project_id = pid;
      } else if (!card.project_id) {
        card.project_id = pid;
      }

      let proj = this.projectsMap.get(pid);
      if (!proj) {
        proj = this._buildSyntheticProjectForCard(card, pid);
        this.projectsMap.set(pid, proj);
        synthesized[pid] = proj;
      }
      this._reconcileCardAndProject(card, proj);
    }

    if (Object.keys(synthesized).length > 0) {
      try {
        await fetch('/api/card-builder/projects/save-batch', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            projects: synthesized,
            root_dir: this.deps.getActiveRootDir(),
          }),
        });
      } catch {}
    }
  }

  _buildSyntheticProjectForCard(card, pid) {
    const tpl = card.frame_components?.style || 'M15Regular';
    const defBorder = getSymbolsCatalog()?.defaults_by_material?.border?.default || '/assets/resources/frames/m15/new/border.png';
    const defBg = card.frame_components?.background || '/assets/resources/frames/m15/new/a.png';
    const face = {
      face_index: 0,
      face_ref: card.name || 'Untitled',
      template: tpl,
      taxonomy: {
        frame: '2015',
        layout: 'normal',
        structural_type_override: 'standard',
        box_variant: 'regular',
        frame_effects: tpl === 'M15Extended' ? ['extendedart'] : [],
        crown_style: 'none',
        border_color: tpl === 'M15Borderless' ? 'borderless' : 'black',
        frame_texture_material: 'artifact_steel_modern',
      },
      frame_stack: [
        { z_index: 10, asset_role: 'base_frame', id: 'base', filename: 'm15/new/a.png', url: defBg },
        ...(tpl === 'M15Borderless' || tpl === 'M15Extended' ? [] : [{ z_index: 60, asset_role: 'border', id: 'border', filename: 'm15/new/border.png', url: defBorder }]),
      ],
      art_layer: {
        url: card.custom_art_data || card.art_crop_url || '',
        local_path: null,
        transform: { x: 115, y: 237, scale: 1.0, rotation: 0 },
        bounds: { x: 115, y: 237, w: 1271, h: 930 },
        source_original: card.art_crop_url || null,
      },
      text_layers: {
        title: { text: card.name || '', bounds: null },
        official_title: { text: card.official_name || '', bounds: null },
        mana_cost: { text: card.mana_cost || '', bounds: null },
        type_line: { text: card.type_line || '', bounds: null },
        oracle_text: { text: card.oracle_text || '', bounds: null },
        flavor_text: { text: card.flavor_text || null, bounds: null },
        pt: { power: card.power ?? null, toughness: card.toughness ?? null, bounds: null },
        collector_info: {
          text: card.artist || '',
          set: card.set || 'mtg',
          collector_number: card.collector_number || '',
          rarity: card.rarity || 'common',
          artist: card.artist || '',
          lang: 'en',
          bounds: null,
        },
      },
      set_symbol: { url: null, path: null },
      set_symbol_bounds: { x: 1390, y: 1241, width: 180, height: 86 },
      warnings: [],
    };
    applyTemplateLayoutToFace(null, face, tpl);
    return {
      project_id: pid,
      created_at: new Date().toISOString(),
      name: card.name || 'Untitled',
      set: card.set || 'mtg',
      collector_number: card.collector_number || '',
      canvas: { width: 1500, height: 2100 },
      faces: [face],
      set_symbol: { url: null, path: null },
      recipe: {
        meta: { canvas: { width: 1500, height: 2100 } },
        recipes: [JSON.parse(JSON.stringify(face))],
      },
      warnings: [],
    };
  }

  _reconcileCardAndProject(card, proj) {
    const faces = proj?.faces || [];
    if (!faces.length) return;
    card.faces_ui = card.faces_ui || {};

    faces.forEach((face, pos) => {
      const fKey = String(face.face_index ?? pos);
      const workCard = {
        id: card.id,
        project_id: proj.project_id,
        set: proj.set || card.set || 'mtg',
        count: card.count || 1,
      };
      syncCardWithProjectFace(workCard, face, proj);
      const jsonOfficial = face.text_layers?.official_title?.text || '';
      if (jsonOfficial && !workCard.official_name) workCard.official_name = jsonOfficial;
      if (!workCard.original_name) workCard.original_name = face.text_layers?.title?.text || workCard.name || '';

      const existingSnap = card.faces_ui[fKey];
      if (existingSnap) {
        this.deps.applyFaceSnapshot(workCard, existingSnap, face);
      } else if (pos === 0) {
        // Preserve any prior top-level state.json edits before faces_ui was populated
        if (card.frame_components) {
          workCard.frame_components = JSON.parse(JSON.stringify(card.frame_components));
          if (card.frame_components.style && card.frame_components.style !== face.template) {
            face.template = card.frame_components.style;
          }
        }
        if (card.layout) workCard.layout = JSON.parse(JSON.stringify(card.layout));
        if (card.hidden_layers) workCard.hidden_layers = JSON.parse(JSON.stringify(card.hidden_layers));
        if (card.layer_order) workCard.layer_order = [...card.layer_order];
        if (card.official_name !== undefined) workCard.official_name = card.official_name;
        if (card.original_name !== undefined) workCard.original_name = card.original_name;
        if (card._official_manually_edited !== undefined) workCard._official_manually_edited = card._official_manually_edited;
        if (card.custom_art_data) workCard.custom_art_data = card.custom_art_data;
        else if (card.art_crop_url && !card.art_crop_url.includes('scryfall.io')) workCard.art_crop_url = card.art_crop_url;
        if (typeof card.name === 'string' && card.name.trim()) workCard.name = card.name;
        if (typeof card.type_line === 'string' && card.type_line.trim()) workCard.type_line = card.type_line;
        if (typeof card.oracle_text === 'string') workCard.oracle_text = card.oracle_text;
        if (typeof card.flavor_text === 'string') workCard.flavor_text = card.flavor_text;
        if (typeof card.artist === 'string' && card.artist.trim()) workCard.artist = card.artist;
        syncProjectFaceFromCard(workCard, face);
      }

      if (face.text_layers) {
        face.text_layers.official_title = {
          ...(face.text_layers.official_title || { bounds: null }),
          text: workCard.official_name || '',
        };
      }

      card.faces_ui[fKey] = this.deps.faceEditsSnapshot(workCard, face);
      this._syncRecipeFaceFromFace(proj, face, pos);

      if (pos === 0) {
        this._copySnapToTopCard(card, card.faces_ui[fKey]);
      }
    });

    if (faces.length >= 2) {
      card.face_names = faces.map((f, pos) => {
        const fKey = String(f.face_index ?? pos);
        return card.faces_ui[fKey]?.name || f.text_layers?.title?.text || '';
      });
      proj.name = card.face_names.filter(Boolean).join(' // ') || proj.name;
    } else {
      proj.name = card.name || proj.name;
    }
  }

  _copySnapToTopCard(card, snap) {
    if (!card || !snap) return;
    const { template, ...fields } = JSON.parse(JSON.stringify(snap));
    Object.assign(card, fields);
    if (template) {
      card.frame_components = card.frame_components || {};
      card.frame_components.style = template;
    }
  }

  _syncRecipeFaceFromFace(proj, face, pos) {
    const recFaces = proj?.recipe?.recipes;
    if (!Array.isArray(recFaces) || !recFaces[pos]) return;
    const rec = recFaces[pos];
    rec.template = face.template;
    if (face.taxonomy) rec.taxonomy = JSON.parse(JSON.stringify(face.taxonomy));
    if (face.set_symbol_bounds) rec.set_symbol_bounds = { ...face.set_symbol_bounds };
    if (face.art_layer) {
      rec.art_layer = {
        ...(rec.art_layer || {}),
        source: face.art_layer.url || face.art_layer.source_original || rec.art_layer?.source,
        bounds: face.art_layer.bounds ? { ...face.art_layer.bounds } : rec.art_layer?.bounds,
        transform: face.art_layer.transform ? { ...face.art_layer.transform } : rec.art_layer?.transform,
      };
    }
    if (face.text_layers) {
      rec.text_layers = JSON.parse(JSON.stringify(face.text_layers));
    }
  }

  _syncFrameStackFromComponents(face, snap) {
    const fc = snap?.frame_components;
    if (!face || !fc) return;
    const hidden = snap.hidden_layers || {};
    const toRel = (url) => decodeURIComponent(String(url || '')).replace(/^\/assets\/resources\/frames\//, '');
    const stack = Array.isArray(face.frame_stack) ? [...face.frame_stack] : [];

    const upsertRole = (role, zIndex, url, isHidden) => {
      const idx = stack.findIndex((l) => l.asset_role === role);
      if (isHidden || !url) {
        if (idx >= 0) stack.splice(idx, 1);
        return;
      }
      const rel = toRel(url);
      const entry = {
        z_index: zIndex,
        asset_role: role,
        id: rel.replace(/\.[a-z0-9]+$/i, '').split('/').pop() || role,
        filename: rel,
        url,
      };
      if (idx >= 0) stack[idx] = { ...stack[idx], ...entry };
      else stack.push(entry);
    };

    upsertRole('base_frame', 10, fc.background, Boolean(hidden.background));
    upsertRole('crown', 20, fc.crown, Boolean(hidden.crown));
    upsertRole('pt_box', 40, fc.pt_box, Boolean(hidden.pt_box));
    upsertRole('border', 60, fc.border, Boolean(hidden.border));
    stack.sort((a, b) => (a.z_index || 0) - (b.z_index || 0));
    face.frame_stack = stack;
  }

  _getSelectedCard() {
    return (this.deps.getCards() || []).find((c) => c.id === this.selectedCardId) || null;
  }

  _getActiveContext() {
    const card = this._getSelectedCard();
    if (!card) return null;
    const pid = card.project_id || card.id;
    const proj = this.projectsMap.get(pid);
    if (!proj || !proj.faces?.length) return null;
    const pos = Math.max(0, Math.min(proj.faces.length - 1, this.selectedFacePos));
    const face = proj.faces[pos];
    const fKey = String(face.face_index ?? pos);
    card.faces_ui = card.faces_ui || {};
    if (!card.faces_ui[fKey]) {
      this._reconcileCardAndProject(card, proj);
    }
    return { card, pid, proj, face, pos, fKey, snap: card.faces_ui[fKey] };
  }

  _applyFrameFormatToFace(snap, face, proj, pos, nextFmt) {
    if (!VALID_FRAME_FORMATS.has(nextFmt)) return;
    const tplName = FRAME_FORMAT_TO_TEMPLATE[nextFmt];
    snap.template = tplName;
    snap.frame_components = snap.frame_components || {};
    snap.frame_components.style = tplName;

    applyTemplateLayoutToFace(snap, face, tplName);
    this._helperLM.setLayoutFilter(tplName, null, { backFace: pos === 1 });
    this._helperLM.applyLayoutPackFrames(snap);

    snap.hidden_layers = isPlainObject(snap.hidden_layers) ? { ...snap.hidden_layers } : {};
    if (nextFmt === 'borderless' || nextFmt === 'extended') {
      snap.hidden_layers.border = true;
    } else {
      delete snap.hidden_layers.border;
      if (!snap.frame_components.border) {
        snap.frame_components.border =
          getSymbolsCatalog()?.defaults_by_material?.border?.default ||
          '/assets/resources/frames/m15/new/border.png';
      }
    }

    face.taxonomy = face.taxonomy || {};
    const eff = new Set(Array.isArray(face.taxonomy.frame_effects) ? face.taxonomy.frame_effects : []);
    if (nextFmt === 'extended') {
      eff.add('extendedart');
      eff.delete('inverted');
      face.taxonomy.border_color = 'black';
    } else if (nextFmt === 'borderless') {
      eff.delete('extendedart');
      face.taxonomy.border_color = 'borderless';
    } else {
      eff.delete('extendedart');
      eff.delete('inverted');
      face.taxonomy.border_color = 'black';
    }
    face.taxonomy.frame_effects = [...eff];

    this._syncFrameStackFromComponents(face, snap);
    syncProjectFaceFromCard(snap, face);
    this._syncRecipeFaceFromFace(proj, face, pos);
  }

  _commitFaceMutation(ctx, immediateDiskSave = false) {
    const { card, pid, proj, face, pos, fKey, snap } = ctx;
    syncProjectFaceFromCard(snap, face);
    if (face.text_layers) {
      face.text_layers.official_title = {
        ...(face.text_layers.official_title || { bounds: null }),
        text: snap.official_name || '',
      };
    }
    this._syncFrameStackFromComponents(face, snap);
    this._syncRecipeFaceFromFace(proj, face, pos);
    card.faces_ui[fKey] = snap;

    if (pos === 0) {
      this._copySnapToTopCard(card, snap);
    }
    if ((proj.faces || []).length >= 2) {
      card.face_names = proj.faces.map((f, p) => {
        const k = String(f.face_index ?? p);
        return card.faces_ui[k]?.name || f.text_layers?.title?.text || '';
      });
      proj.name = card.face_names.filter(Boolean).join(' // ') || proj.name;
    } else {
      proj.name = card.name || snap.name || proj.name;
    }
    proj.set = card.set || snap.set || proj.set;

    this.deps.onProjectUpdated?.(pid, proj);
    this._updateCardRowInSidebar(card);
    this._schedulePreviewRender(ctx);
    this.deps.renderLists();

    this.dirtyProjectIds.add(pid);
    this._setSyncBadge('Guardando cambios en JSON y state.json...', true);
    this.deps.persistState(true);

    if (immediateDiskSave) {
      this._flushPendingSaves();
    } else {
      if (this._saveTimer) clearTimeout(this._saveTimer);
      this._saveTimer = setTimeout(() => this._flushPendingSaves(), 380);
    }
  }

  async _flushPendingSaves() {
    if (this._saveTimer) {
      clearTimeout(this._saveTimer);
      this._saveTimer = null;
    }
    if (!this.dirtyProjectIds.size) return;
    const batch = {};
    for (const pid of this.dirtyProjectIds) {
      const proj = this.projectsMap.get(pid);
      if (proj) batch[pid] = proj;
    }
    this.dirtyProjectIds.clear();
    try {
      await fetch('/api/card-builder/projects/save-batch', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          projects: batch,
          root_dir: this.deps.getActiveRootDir(),
        }),
      });
      this._setSyncBadge('✓ Guardado en JSON y state.json', false);
    } catch {
      this._setSyncBadge('⚠ Error guardando JSON en disco', false);
    }
  }

  _setSyncBadge(text, busy = false) {
    const el = document.getElementById('cb-qe-sync-status');
    if (!el) return;
    el.textContent = text;
    el.style.opacity = busy ? '0.8' : '1';
  }

  // =========================================================================
  // Selector Mode UI
  // =========================================================================

  _getFilteredCards() {
    const q = (document.getElementById('cb-qe-filter-input')?.value || '').trim().toLowerCase();
    const allCards = this.deps.getCards() || [];
    return allCards.filter((c) => {
      if (!q) return true;
      const hay = `${this.deps.cardDisplayName(c)} ${c.official_name || ''} ${c.type_line || ''}`.toLowerCase();
      return hay.includes(q);
    });
  }

  _syncBulkSelectionUi() {
    const count = this.bulkSelectedIds.size;
    const bar = document.getElementById('cb-qe-bulk-frame-bar');
    const cntEl = document.getElementById('cb-qe-bulk-count');
    if (bar) bar.style.display = 'block';
    if (cntEl) cntEl.textContent = count > 0 ? String(count) : 'Todas';

    document.querySelectorAll('#cb-qe-card-list .cb-qe-card-row').forEach((row) => {
      const cid = row.dataset.cardId;
      const isChecked = this.bulkSelectedIds.has(cid);
      row.classList.toggle('is-bulk-selected', isChecked);
      const cb = row.querySelector('.cb-qe-card-check');
      if (cb) cb.checked = isChecked;
    });
  }

  _applyBulkBrightness(value, commit = false) {
    const allCards = this.deps.getCards() || [];
    const targets = this.bulkSelectedIds.size
      ? allCards.filter((c) => this.bulkSelectedIds.has(c.id))
      : allCards;
    if (!targets.length) return;
    const nextBrightness = Math.max(0.3, Math.min(1.8, parseFloat(value) || 1.0));
    for (const card of targets) {
      card.brightness = nextBrightness;
      if (card.faces_ui && isPlainObject(card.faces_ui)) {
        for (const snap of Object.values(card.faces_ui)) {
          if (isPlainObject(snap)) snap.brightness = nextBrightness;
        }
      }
    }
    const active = this._getActiveContext();
    if (active && targets.some((c) => c.id === active.card.id)) {
      this._schedulePreviewRender(active);
    }
    if (this._brightnessCommitTimer) {
      clearTimeout(this._brightnessCommitTimer);
      this._brightnessCommitTimer = null;
    }
    const flushBrightness = () => {
      this._brightnessCommitTimer = null;
      this.deps.renderLists();
      this.deps.persistState(true);
    };
    if (commit) flushBrightness();
    else this._brightnessCommitTimer = setTimeout(flushBrightness, 180);
  }

  async _applyBulkFrameFormat(fmt) {
    if (!VALID_FRAME_FORMATS.has(fmt)) return;
    const allCards = this.deps.getCards() || [];
    const targets = this.bulkSelectedIds.size
      ? allCards.filter((c) => this.bulkSelectedIds.has(c.id))
      : allCards;
    if (!targets.length) return;

    let appliedCount = 0;
    for (const card of targets) {
      const pid = card.project_id || card.id;
      const proj = this.projectsMap.get(pid);
      if (!proj || !proj.faces?.length) continue;

      card.faces_ui = card.faces_ui || {};
      proj.faces.forEach((face, pos) => {
        const fKey = String(face.face_index ?? pos);
        if (!card.faces_ui[fKey]) {
          this._reconcileCardAndProject(card, proj);
        }
        const snap = card.faces_ui[fKey];
        if (!snap) return;
        this._applyFrameFormatToFace(snap, face, proj, pos, fmt);
        if (face.text_layers) {
          face.text_layers.official_title = {
            ...(face.text_layers.official_title || { bounds: null }),
            text: snap.official_name || '',
          };
        }
        card.faces_ui[fKey] = snap;
        if (pos === 0) {
          this._copySnapToTopCard(card, snap);
        }
      });

      this.dirtyProjectIds.add(pid);
      this.deps.onProjectUpdated?.(pid, proj);
      appliedCount += 1;
    }

    if (!appliedCount) return;

    // Single batched sidebar DOM update instead of N per-card reflows
    this._renderCardList();

    const activeCtx = this._getActiveContext();
    if (activeCtx && targets.some((c) => c.id === activeCtx.card.id)) {
      await this._renderLivePreview(activeCtx);
    }

    this.deps.renderLists();
    this._setSyncBadge(`Guardando frame "${fmt}" en ${appliedCount} carta(s)...`, true);
    this.deps.persistState(true);
    await this._flushPendingSaves();
    this.deps.showToast(`✓ Frame "${fmt}" aplicado a ${appliedCount} carta(s) en JSON y state.json.`);
  }

  _bindRowCheckbox(cb, card, getVisibleIds) {
    cb?.addEventListener('click', (e) => {
      e.stopPropagation();
      const checked = cb.checked;
      if (e.shiftKey && this._lastCheckedId && this._lastCheckedId !== card.id) {
        const ids = getVisibleIds();
        const a = ids.indexOf(this._lastCheckedId);
        const b = ids.indexOf(card.id);
        if (a >= 0 && b >= 0) {
          const [lo, hi] = a < b ? [a, b] : [b, a];
          for (let i = lo; i <= hi; i++) {
            if (checked) this.bulkSelectedIds.add(ids[i]);
            else this.bulkSelectedIds.delete(ids[i]);
          }
        }
      } else {
        if (checked) this.bulkSelectedIds.add(card.id);
        else this.bulkSelectedIds.delete(card.id);
      }
      this._lastCheckedId = card.id;
      this._syncBulkSelectionUi();
    });
  }

  _renderCardList() {
    const listEl = document.getElementById('cb-qe-card-list');
    const countEl = document.getElementById('cb-qe-cards-count');
    if (!listEl) return;

    const allCards = this.deps.getCards() || [];
    const filtered = this._getFilteredCards();

    if (countEl) {
      countEl.textContent = filtered.length === allCards.length
        ? String(allCards.length)
        : `${filtered.length}/${allCards.length}`;
    }

    listEl.innerHTML = '';
    if (!filtered.length) {
      listEl.innerHTML = '<div style="padding:14px; font-size:12px; color:var(--text-muted); text-align:center;">Sin coincidencias.</div>';
      this._syncBulkSelectionUi();
      return;
    }

    const filteredIds = filtered.map((c) => c.id);
    const getVisibleIds = () => filteredIds;
    const frag = document.createDocumentFragment();

    filtered.forEach((card) => {
      const row = document.createElement('div');
      row.setAttribute('role', 'button');
      row.tabIndex = 0;
      row.className = 'cb-qe-card-row'
        + (card.id === this.selectedCardId ? ' active' : '')
        + (this.bulkSelectedIds.has(card.id) ? ' is-bulk-selected' : '');
      row.dataset.cardId = card.id;
      row.innerHTML = this._cardRowInnerHtml(card);

      this._bindRowCheckbox(row.querySelector('.cb-qe-card-check'), card, getVisibleIds);
      row.addEventListener('click', () => this._selectCard(card.id, 0));
      row.addEventListener('keydown', (e) => {
        if (e.key === 'Enter' || e.key === ' ') {
          e.preventDefault();
          this._selectCard(card.id, 0);
        }
      });
      frag.appendChild(row);
    });
    listEl.appendChild(frag);
    this._syncBulkSelectionUi();
  }

  _cardRowInnerHtml(card) {
    const pid = card.project_id || card.id;
    const proj = this.projectsMap.get(pid);
    const face0 = proj?.faces?.[0];
    const fKey0 = String(face0?.face_index ?? 0);
    const snap0 = card.faces_ui?.[fKey0] || card;
    const fmt = inferFrameFormat(snap0.template || snap0.frame_components?.style || face0?.template);
    const thumb = this.deps.toSameOriginUrl(snap0.custom_art_data || snap0.art_crop_url || card.art_crop_url || '');
    const title = this.deps.cardDisplayName(card);
    const sub = card.official_name ? `(${card.official_name}) · ${snap0.type_line || ''}` : (snap0.type_line || '');
    const fmtClass = fmt === 'extended' ? ' is-extended' : (fmt === 'borderless' ? ' is-borderless' : '');
    const checkedAttr = this.bulkSelectedIds.has(card.id) ? ' checked' : '';
    return `
      <input type="checkbox" class="cb-qe-card-check" data-card-id="${escapeHtml(card.id)}" title="Seleccionar carta para edición de frame en lote (Shift+Clic para rango)"${checkedAttr}>
      <img class="cb-qe-card-thumb" src="${escapeHtml(thumb)}" alt="">
      <div style="flex:1; min-width:0;">
        <div style="font-size:12px; font-weight:600; overflow:hidden; text-overflow:ellipsis; white-space:nowrap;">${escapeHtml(title)}</div>
        <div style="font-size:10.5px; color:var(--text-muted); overflow:hidden; text-overflow:ellipsis; white-space:nowrap;">${escapeHtml(sub)}</div>
      </div>
      <div style="display:flex; flex-direction:column; align-items:flex-end; gap:2px;">
        <span class="cb-qe-fmt-tag${fmtClass}">${fmt}</span>
        <span style="font-size:10px; color:var(--text-muted);">×${card.count || 1}</span>
      </div>
    `;
  }

  _updateCardRowInSidebar(card) {
    const row = document.querySelector(`#cb-qe-card-list .cb-qe-card-row[data-card-id="${CSS.escape(card.id)}"]`);
    if (row) {
      row.innerHTML = this._cardRowInnerHtml(card);
      this._bindRowCheckbox(row.querySelector('.cb-qe-card-check'), card, () => this._getFilteredCards().map((c) => c.id));
    }
  }

  async _selectCard(cardId, facePos = 0) {
    this.selectedCardId = cardId;
    this.selectedFacePos = facePos;
    document.querySelectorAll('#cb-qe-card-list .cb-qe-card-row').forEach((el) => {
      el.classList.toggle('active', el.dataset.cardId === cardId);
    });
    const ctx = this._getActiveContext();
    if (ctx) {
      await this._renderLivePreview(ctx);
    }
  }

  _applyArtChange(card, url, artist) {
    const ctx = this._getActiveContext();
    if (!ctx || ctx.card.id !== card.id) return;
    const { snap, face } = ctx;
    if (String(url || '').startsWith('data:')) {
      snap.custom_art_data = url;
    } else {
      snap.custom_art_data = '';
      snap.art_crop_url = url;
    }
    face.art_layer = { ...(face.art_layer || {}), url };
    if (artist) snap.artist = artist;
    this._commitFaceMutation(ctx, true);
  }

  _buildDeckRawObject() {
    const st = this.deps.getState ? this.deps.getState() : null;
    if (st && isPlainObject(st)) return JSON.parse(JSON.stringify(st));
    return {
      card_builder: {
        cards: (this.deps.getCards() || []).map((c) => JSON.parse(JSON.stringify(c))),
      },
    };
  }

  _schedulePreviewRender(ctx) {
    if (this._previewFrame) cancelAnimationFrame(this._previewFrame);
    this._previewFrame = requestAnimationFrame(() => {
      this._previewFrame = null;
      this._renderLivePreview(ctx);
    });
  }

  async _renderLivePreview(ctx) {
    const canvas = document.getElementById('cb-qe-preview-canvas');
    if (!canvas || !ctx) return;
    const seq = ++this._previewSeq;
    const tempCanvas = document.createElement('canvas');
    tempCanvas.width = 750;
    tempCanvas.height = 1050;
    await renderProjectFace(ctx.face, tempCanvas, {
      card: ctx.snap,
      set_symbol: ctx.proj?.set_symbol,
      canvas: { width: 750, height: 1050 },
      resolveArtUrl: this.deps.toSameOriginUrl,
    });
    if (seq !== this._previewSeq) return;
    const cctx = canvas.getContext('2d');
    cctx.clearRect(0, 0, canvas.width, canvas.height);
    cctx.drawImage(tempCanvas, 0, 0, canvas.width, canvas.height);
  }

  // =========================================================================
  // Raw JSON Mode (Auto-Parse + Strict Save Validation + Conflict Diff)
  // =========================================================================

  _setMode(nextMode, { refreshRaw = false } = {}) {
    this.mode = nextMode === 'raw' ? 'raw' : 'selector';
    const selBody = document.getElementById('cb-qe-selector-body');
    const rawBody = document.getElementById('cb-qe-raw-body');
    const tabSel = document.getElementById('cb-qe-tab-selector');
    const tabRaw = document.getElementById('cb-qe-tab-raw');

    tabSel?.classList.toggle('btn-primary', this.mode === 'selector');
    tabRaw?.classList.toggle('btn-primary', this.mode === 'raw');

    if (this.mode === 'raw') {
      if (selBody) selBody.style.display = 'none';
      if (rawBody) rawBody.style.display = 'flex';
      this._populateRawEditorFromState(refreshRaw);
    } else {
      if (rawBody) rawBody.style.display = 'none';
      if (selBody) selBody.style.display = 'grid';
      this._renderCardList();
      if (this.selectedCardId) this._selectCard(this.selectedCardId, this.selectedFacePos);
    }
  }

  _populateRawEditorFromState() {
    this.baselineRawObj = this._buildDeckRawObject();
    const ta = document.getElementById('cb-qe-raw-textarea');
    if (ta) {
      ta.value = JSON.stringify(this.baselineRawObj, null, 2);
    }
    this._hideConflictDiff();
    this._autoParseRawInput();
  }

  _autoParseRawInput() {
    const ta = document.getElementById('cb-qe-raw-textarea');
    const badge = document.getElementById('cb-qe-raw-parse-badge');
    if (!ta || !badge) return null;

    const parsed = parseJsonWithDetails(ta.value);
    badge.classList.remove('is-ok', 'is-changed', 'is-warn', 'is-err');

    if (!parsed.ok) {
      const loc = parsed.error.line ? ` (Línea ${parsed.error.line}, Col ${parsed.error.col})` : '';
      badge.classList.add('is-err');
      badge.textContent = `✕ Error de sintaxis JSON${loc}`;
      badge.title = parsed.error.message;
      return { parsed, report: null };
    }

    const report = validateDeckRawAgainstBaseline(this.baselineRawObj, parsed.value);
    if (report.conflicts.length > 0) {
      badge.classList.add('is-warn');
      badge.textContent = `⚠ Parseado: ${report.conflicts.length} conflicto(s) de esquema detectado(s)`;
      badge.title = 'Pulsa Guardar JSON para inspeccionar el diff completo con los conflictos.';
      if (document.getElementById('cb-qe-diff-panel')?.style.display !== 'none') {
        this._renderConflictDiff(parsed.value, report);
      }
    } else if (report.changedFields > 0) {
      badge.classList.add('is-changed');
      badge.textContent = `✓ JSON parseado · ${report.changedFields} parámetro(s) modificado(s) en ${report.changedCards} carta(s)`;
      badge.title = 'Todos los parámetros existen y no se crearon ni eliminaron campos.';
      this._hideConflictDiff();
    } else {
      badge.classList.add('is-ok');
      badge.textContent = '✓ JSON válido · Sin cambios';
      badge.title = '';
      this._hideConflictDiff();
    }
    return { parsed, report };
  }

  _hideConflictDiff() {
    const split = document.getElementById('cb-qe-raw-split');
    const panel = document.getElementById('cb-qe-diff-panel');
    split?.classList.remove('has-diff');
    if (panel) panel.style.display = 'none';
  }

  _renderSyntaxErrorDiff(rawText, error) {
    const split = document.getElementById('cb-qe-raw-split');
    const panel = document.getElementById('cb-qe-diff-panel');
    const titleEl = document.getElementById('cb-qe-diff-title');
    const listEl = document.getElementById('cb-qe-diff-list');
    const preEl = document.getElementById('cb-qe-diff-view');
    if (!panel || !listEl || !preEl) return;

    split?.classList.add('has-diff');
    panel.style.display = 'flex';
    if (titleEl) titleEl.textContent = '✕ Error de sintaxis JSON al guardar';

    const loc = error.line ? `Línea ${error.line}, Columna ${error.col}` : 'Posición desconocida';
    listEl.innerHTML = `
      <div class="cb-qe-conflict-item">
        <span class="cb-qe-conflict-tag is-removed">SINTAXIS</span>
        <div>
          <strong>${escapeHtml(loc)}</strong>
          <div style="color:var(--text-muted);">${escapeHtml(error.message)}</div>
        </div>
      </div>
    `;

    const lines = rawText.split('\n');
    const errLine = error.line || 1;
    const from = Math.max(1, errLine - 4);
    const to = Math.min(lines.length, errLine + 4);
    const htmlLines = [`<span class="cb-diff-line is-hdr">@@ Contexto alrededor de ${escapeHtml(loc)} @@</span>`];
    for (let ln = from; ln <= to; ln++) {
      const cls = ln === errLine ? 'is-del' : 'is-ctx';
      const prefix = ln === errLine ? '✕' : ' ';
      htmlLines.push(`<span class="cb-diff-line ${cls}">${prefix} ${String(ln).padStart(4, ' ')} | ${escapeHtml(lines[ln - 1])}</span>`);
    }
    preEl.innerHTML = htmlLines.join('');
  }

  _renderConflictDiff(candidateObj, report) {
    const split = document.getElementById('cb-qe-raw-split');
    const panel = document.getElementById('cb-qe-diff-panel');
    const titleEl = document.getElementById('cb-qe-diff-title');
    const listEl = document.getElementById('cb-qe-diff-list');
    const preEl = document.getElementById('cb-qe-diff-view');
    if (!panel || !listEl || !preEl) return;

    split?.classList.add('has-diff');
    panel.style.display = 'flex';

    const removedCount = report.conflicts.filter((c) => c.kind === 'removed').length;
    const addedCount = report.conflicts.filter((c) => c.kind === 'added').length;
    const invalidCount = report.conflicts.filter((c) => c.kind === 'invalid').length;

    const parts = [];
    if (removedCount) parts.push(`${removedCount} eliminado(s)`);
    if (addedCount) parts.push(`${addedCount} creado(s)/inexistente(s)`);
    if (invalidCount) parts.push(`${invalidCount} inválido(s)`);
    if (titleEl) {
      titleEl.textContent = `✕ Conflicto al guardar (${parts.join(' · ')})`;
    }

    listEl.innerHTML = '';
    report.conflicts.forEach((c) => {
      const item = document.createElement('div');
      item.className = 'cb-qe-conflict-item';
      const tagClass = c.kind === 'removed' ? 'is-removed' : (c.kind === 'added' ? 'is-added' : 'is-invalid');
      const tagLabel = c.kind === 'removed' ? 'Eliminado' : (c.kind === 'added' ? 'Creado' : 'Inválido');
      item.innerHTML = `
        <span class="cb-qe-conflict-tag ${tagClass}">${tagLabel}</span>
        <div style="min-width:0; flex:1;">
          <code style="font-size:11px; font-weight:700; color:var(--text);">${escapeHtml(c.path)}</code>
          <div style="color:var(--text-muted); margin-top:1px;">${escapeHtml(c.message)}</div>
        </div>
      `;
      item.addEventListener('click', () => this._focusHintInRawTextarea(c.searchHint));
      listEl.appendChild(item);
    });

    // Build clean per-card or full-root diff hunks highlighting conflicts
    const htmlHunks = [];
    const baseCards = getStateCards(this.baselineRawObj) || [];
    const nextCards = getStateCards(candidateObj);
    const hasRootOrArrayCountConflict =
      !nextCards ||
      report.conflicts.some((c) => !c.path.startsWith('cards[') || /^cards\[\d+\]$/.test(c.path));

    if (hasRootOrArrayCountConflict || report.conflictCardIndexes.size === 0) {
      const oldLines = JSON.stringify(this.baselineRawObj, null, 2).split('\n');
      const newLines = JSON.stringify(candidateObj, null, 2).split('\n');
      htmlHunks.push(`<span class="cb-diff-line is-hdr">@@ Documento JSON del Deck @@</span>`);
      this._appendDiffOpsHtml(htmlHunks, computeContextualLineDiff(oldLines, newLines, 3));
    } else {
      const nextById = new Map();
      const nextByName = new Map();
      nextCards.forEach((nc) => {
        if (!isPlainObject(nc)) return;
        if (typeof nc.id === 'string') nextById.set(nc.id, nc);
        const nm = normalizeCardName(nc.name ?? nc.title);
        if (nm && !nextByName.has(nm)) nextByName.set(nm, nc);
      });
      for (const bIdx of [...report.conflictCardIndexes].sort((a, b) => a - b)) {
        const bCard = baseCards[bIdx];
        if (!bCard) continue;
        const nCard = nextById.get(bCard.id) || nextByName.get(normalizeCardName(bCard.name ?? bCard.title)) || nextCards[bIdx] || {};
        const oldLines = JSON.stringify(bCard, null, 2).split('\n');
        const newLines = JSON.stringify(nCard, null, 2).split('\n');
        htmlHunks.push(
          `<span class="cb-diff-line is-hdr">@@ cards[${bIdx}] · ${escapeHtml(bCard.title || bCard.id)} @@</span>`
        );
        this._appendDiffOpsHtml(htmlHunks, computeContextualLineDiff(oldLines, newLines, 3));
      }
    }

    preEl.innerHTML = htmlHunks.join('');
  }

  _appendDiffOpsHtml(targetArr, ops) {
    ops.forEach((op) => {
      if (op.type === 'sep') {
        targetArr.push(`<span class="cb-diff-line is-ctx">${escapeHtml(op.text)}</span>`);
      } else if (op.type === 'del') {
        targetArr.push(`<span class="cb-diff-line is-del">- ${escapeHtml(op.text)}</span>`);
      } else if (op.type === 'add') {
        targetArr.push(`<span class="cb-diff-line is-add">+ ${escapeHtml(op.text)}</span>`);
      } else {
        targetArr.push(`<span class="cb-diff-line is-ctx">  ${escapeHtml(op.text)}</span>`);
      }
    });
  }

  _focusHintInRawTextarea(hint) {
    const ta = document.getElementById('cb-qe-raw-textarea');
    if (!ta || !hint) return;
    const idx = ta.value.indexOf(hint);
    if (idx < 0) return;
    ta.focus();
    ta.setSelectionRange(idx, idx + hint.length);
    const linesBefore = ta.value.slice(0, idx).split('\n').length;
    const lineHeight = 18.75;
    ta.scrollTop = Math.max(0, (linesBefore - 5) * lineHeight);
  }

  async _saveRawJson() {
    const ta = document.getElementById('cb-qe-raw-textarea');
    if (!ta) return;

    const parsed = parseJsonWithDetails(ta.value);
    if (!parsed.ok) {
      this._renderSyntaxErrorDiff(ta.value, parsed.error);
      this.deps.showToast('Error de sintaxis en el JSON. Revisa el panel de conflicto.');
      return;
    }

    const report = validateDeckRawAgainstBaseline(this.baselineRawObj, parsed.value);
    if (report.conflicts.length > 0) {
      this._renderConflictDiff(parsed.value, report);
      this.deps.showToast(`Guardado bloqueado: ${report.conflicts.length} conflicto(s) detectado(s).`);
      return;
    }

    const candidate = parsed.value;
    const nextCards = getStateCards(candidate) || [];
    const liveCards = this.deps.getCards() || [];

    const liveIdxOfCard = new Map(liveCards.map((c, i) => [c, i]));
    const liveById = new Map();
    const liveByName = new Map();
    liveCards.forEach((c, idx) => {
      if (typeof c.id === 'string') liveById.set(c.id, idx);
      const nm = normalizeCardName(c.name ?? c.title);
      if (nm && !liveByName.has(nm)) liveByName.set(nm, idx);
    });

    const matchLiveIndex = (nc) => {
      const nid = typeof nc.id === 'string' ? nc.id : null;
      if (nid && liveById.has(nid)) return liveById.get(nid);
      const nm = normalizeCardName(nc.name ?? nc.title);
      if (nm && liveByName.has(nm)) return liveByName.get(nm);
      return null;
    };

    let updatedCount = 0;
    const dirtyProjects = {};

    nextCards.forEach((nc) => {
      if (!isPlainObject(nc)) return;
      const liveIdx = matchLiveIndex(nc);
      if (liveIdx === null) return;
      const target = liveCards[liveIdx];

      let changed = false;
      for (const k of Object.keys(nc)) {
        if (k === 'id' || k === 'project_id') continue;
        if (JSON.stringify(target[k]) !== JSON.stringify(nc[k])) changed = true;
        target[k] = JSON.parse(JSON.stringify(nc[k]));
      }

      if (!changed) return;
      updatedCount += 1;

      const pid = target.project_id || target.id;
      const proj = this.projectsMap.get(pid);
      if (proj && proj.faces?.length) {
        target.faces_ui = target.faces_ui || {};
        proj.faces.forEach((face, pos) => {
          const fKey = String(face.face_index ?? pos);
          const snap = target.faces_ui[fKey];
          if (!snap) return;
          syncProjectFaceFromCard(snap, face);
          if (face.text_layers) {
            face.text_layers.official_title = {
              ...(face.text_layers.official_title || { bounds: null }),
              text: snap.official_name || '',
            };
          }
          this._syncFrameStackFromComponents(face, snap);
          this._syncRecipeFaceFromFace(proj, face, pos);
        });
        if (proj.faces.length >= 2) {
          target.face_names = proj.faces.map((f, p) => {
            const k = String(f.face_index ?? p);
            return target.faces_ui[k]?.name || f.text_layers?.title?.text || '';
          });
          proj.name = target.face_names.filter(Boolean).join(' // ') || proj.name;
        } else {
          proj.name = target.name || proj.name;
        }
        proj.set = target.set || proj.set;
        dirtyProjects[pid] = proj;
        this.deps.onProjectUpdated?.(pid, proj);
      }
    });

    // Reorder live cards to follow the pasted order (matched cards first), unmatched keep relative order.
    const newLive = [];
    nextCards.forEach((nc) => {
      if (!isPlainObject(nc)) return;
      const idx = matchLiveIndex(nc);
      if (idx !== null) newLive.push(liveCards[idx]);
    });
    liveCards.forEach((c) => {
      if (!newLive.includes(c)) newLive.push(c);
    });
    liveCards.length = 0;
    newLive.forEach((c) => liveCards.push(c));

    // Copy deck_generator config + card_builder meta from pasted state (identity/derived fields preserved).
    const stateObj = this.deps.getState ? this.deps.getState() : null;
    if (stateObj && isPlainObject(stateObj)) {
      if (isPlainObject(candidate.deck_generator)) {
        stateObj.deck_generator = JSON.parse(JSON.stringify(candidate.deck_generator));
      }
      const cb = candidate.card_builder;
      if (isPlainObject(cb)) {
        if (Array.isArray(cb.ready_ids)) stateObj.card_builder.ready_ids = JSON.parse(JSON.stringify(cb.ready_ids));
        if (cb.global_frame_style) stateObj.card_builder.global_frame_style = cb.global_frame_style;
        if (cb.export_dpi) stateObj.card_builder.export_dpi = cb.export_dpi;
        if (cb.export_format) stateObj.card_builder.export_format = cb.export_format;
      }
    }

    this.deps.setGlobalLoading(true, 'Guardando JSON del deck y state.json...');
    try {
      if (Object.keys(dirtyProjects).length > 0) {
        const resp = await fetch('/api/card-builder/projects/save-batch', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            projects: dirtyProjects,
            root_dir: this.deps.getActiveRootDir(),
          }),
        });
        if (!resp.ok) throw new Error('Error al escribir JSON de cartas');
      }
      await this.deps.persistState(false);

      this.baselineRawObj = this._buildDeckRawObject();
      ta.value = JSON.stringify(this.baselineRawObj, null, 2);
      this._hideConflictDiff();
      this._autoParseRawInput();
      this._setSyncBadge('✓ Guardado en JSON y state.json', false);
      this.deps.renderLists();
      this.deps.showToast(
        updatedCount > 0
          ? `✓ Guardado: ${updatedCount} carta(s) actualizadas por nombre/id.`
          : '✓ Sin cambios pendientes: JSON y state.json verificados.'
      );
    } catch (err) {
      this.deps.showToast(`Error guardando cambios: ${err.message || err}`);
    } finally {
      this.deps.setGlobalLoading(false);
    }
  }

  // =========================================================================
  // Event Binding
  // =========================================================================

  _bindEvents() {
    document.getElementById('cb-quick-edit-btn')?.addEventListener('click', () => this.open());
    document.getElementById('cb-qe-back-btn')?.addEventListener('click', () => this.close());

    document.getElementById('cb-qe-tab-selector')?.addEventListener('click', () => this._setMode('selector'));
    document.getElementById('cb-qe-tab-raw')?.addEventListener('click', async () => {
      await this._flushPendingSaves();
      this._setMode('raw', { refreshRaw: true });
    });

    document.getElementById('cb-qe-filter-input')?.addEventListener('input', () => this._renderCardList());

    document.getElementById('cb-qe-select-all-btn')?.addEventListener('click', () => {
      this._getFilteredCards().forEach((c) => this.bulkSelectedIds.add(c.id));
      this._syncBulkSelectionUi();
    });
    const clearBulk = () => {
      this.bulkSelectedIds.clear();
      this._lastCheckedId = null;
      this._syncBulkSelectionUi();
    };
    document.getElementById('cb-qe-select-none-btn')?.addEventListener('click', clearBulk);
    document.getElementById('cb-qe-bulk-clear-btn')?.addEventListener('click', clearBulk);
    document.querySelectorAll('[data-bulk-frame-fmt]').forEach((btn) => {
      btn.addEventListener('click', () => this._applyBulkFrameFormat(btn.dataset.bulkFrameFmt));
    });

    const bulkBrightEl = document.getElementById('cb-qe-bulk-brightness');
    bulkBrightEl?.addEventListener('input', (e) => {
      const v = e.target.value;
      const valEl = document.getElementById('cb-qe-bulk-brightness-val');
      if (valEl) valEl.textContent = Number(v).toFixed(2);
      this._applyBulkBrightness(v, false);
    });
    bulkBrightEl?.addEventListener('change', (e) => {
      this._applyBulkBrightness(e.target.value, true);
    });

    // Raw JSON mode events
    const rawTa = document.getElementById('cb-qe-raw-textarea');
    rawTa?.addEventListener('input', () => this._autoParseRawInput());
    rawTa?.addEventListener('paste', () => {
      requestAnimationFrame(() => this._autoParseRawInput());
    });
    rawTa?.addEventListener('keydown', (e) => {
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 's') {
        e.preventDefault();
        this._saveRawJson();
      }
    });

    document.getElementById('cb-qe-raw-copy-btn')?.addEventListener('click', async () => {
      if (!rawTa) return;
      try {
        await navigator.clipboard.writeText(rawTa.value);
        this.deps.showToast('JSON del deck copiado al portapapeles.');
      } catch {
        rawTa.select();
        document.execCommand('copy');
        this.deps.showToast('JSON del deck copiado.');
      }
    });

    document.getElementById('cb-qe-raw-format-btn')?.addEventListener('click', () => {
      if (!rawTa) return;
      const p = parseJsonWithDetails(rawTa.value);
      if (!p.ok) {
        this._renderSyntaxErrorDiff(rawTa.value, p.error);
        this.deps.showToast('No se puede formatear: hay un error de sintaxis JSON.');
        return;
      }
      rawTa.value = JSON.stringify(p.value, null, 2);
      this._autoParseRawInput();
    });

    document.getElementById('cb-qe-raw-reset-btn')?.addEventListener('click', () => {
      this._populateRawEditorFromState();
      this.deps.showToast('JSON revertido al estado guardado actual.');
    });

    document.getElementById('cb-qe-raw-save-btn')?.addEventListener('click', () => this._saveRawJson());
    document.getElementById('cb-qe-diff-close-btn')?.addEventListener('click', () => this._hideConflictDiff());
  }
}
