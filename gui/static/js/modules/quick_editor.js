import {
  DEFAULT_LAYER_ORDER,
  LayerManager,
  applyTemplateLayoutToFace,
  buildLayoutFromProjectFace,
  ensureSymbolsCatalog,
  getSymbolsCatalog,
  renderProjectFace,
  resolveManaSymbolUrl,
  supportsNicknameBar,
  syncCardWithProjectFace,
  syncProjectFaceFromCard,
} from './layer_manager.js?v=66';

const FRAME_FORMAT_TO_TEMPLATE = {
  regular: 'M15Regular',
  extended: 'M15Extended',
  borderless: 'M15Borderless',
};

const VALID_FRAME_FORMATS = new Set(['regular', 'extended', 'borderless']);

const KNOWN_SUPERTYPES = ['Legendary', 'Basic', 'Snow', 'Token', 'World', 'Ongoing'];
const KNOWN_CARD_TYPES = [
  'Kindred',
  'Tribal',
  'Artifact',
  'Enchantment',
  'Land',
  'Creature',
  'Instant',
  'Sorcery',
  'Planeswalker',
  'Battle',
];

const QUICK_MANA_CODES = ['T', 'Q', 'W', 'U', 'B', 'R', 'G', 'C', 'X', '0', '1', '2', '3', '4'];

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

export function inferFrameFormat(templateName) {
  const t = String(templateName || '').trim();
  if (t === 'M15Extended' || /extended/i.test(t)) return 'extended';
  if (t === 'M15Borderless' || /borderless/i.test(t)) return 'borderless';
  return 'regular';
}

function parseTypeLineParts(rawTypeLine) {
  const full = String(rawTypeLine || '').trim();
  const dashMatch = full.match(/\s*(?:—|--|-)\s*/);
  let left = full;
  let right = '';
  if (dashMatch && dashMatch.index !== undefined) {
    left = full.slice(0, dashMatch.index).trim();
    right = full.slice(dashMatch.index + dashMatch[0].length).trim();
  }
  const words = left ? left.split(/\s+/).filter(Boolean) : [];
  const supertypes = [];
  const cardTypes = [];
  const otherWords = [];
  for (const w of words) {
    const sup = KNOWN_SUPERTYPES.find((s) => s.toLowerCase() === w.toLowerCase());
    if (sup) {
      if (!supertypes.includes(sup)) supertypes.push(sup);
      continue;
    }
    const ct = KNOWN_CARD_TYPES.find((c) => c.toLowerCase() === w.toLowerCase());
    if (ct) {
      if (!cardTypes.includes(ct)) cardTypes.push(ct);
      continue;
    }
    otherWords.push(w);
  }
  return { supertypes, cardTypes, otherWords, subtypes: right };
}

function buildTypeLineFromParts({ supertypes, cardTypes, otherWords, subtypes }) {
  const orderedSups = KNOWN_SUPERTYPES.filter((s) => supertypes.includes(s));
  const orderedTypes = KNOWN_CARD_TYPES.filter((t) => cardTypes.includes(t));
  const left = [...orderedSups, ...otherWords, ...orderedTypes].join(' ').trim();
  const sub = String(subtypes || '').trim();
  if (left && sub) return `${left} — ${sub}`;
  if (sub) return `— ${sub}`;
  return left;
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
      message: ' la raíz del documento debe ser un objeto JSON { "cards": [...] }.',
    });
    return { conflicts, conflictCardIndexes, changedFields, changedCards };
  }

  for (const k of Object.keys(baseline)) {
    if (!Object.prototype.hasOwnProperty.call(candidate, k) || candidate[k] === undefined) {
      conflicts.push({
        kind: 'removed',
        path: k,
        searchHint: `"${k}"`,
        message: `Campo raíz "${k}" eliminado. No se permite destruir ningún campo.`,
      });
    }
  }
  for (const k of Object.keys(candidate)) {
    if (!Object.prototype.hasOwnProperty.call(baseline, k)) {
      conflicts.push({
        kind: 'added',
        path: k,
        searchHint: `"${k}"`,
        message: `Campo raíz "${k}" no existe en el esquema. No se permite crear campos nuevos.`,
      });
    }
  }

  if (!Array.isArray(candidate.cards)) {
    if (Object.prototype.hasOwnProperty.call(candidate, 'cards')) {
      conflicts.push({
        kind: 'invalid',
        path: 'cards',
        searchHint: '"cards"',
        message: 'El parámetro "cards" debe ser un arreglo con las cartas del deck.',
      });
    }
    return { conflicts, conflictCardIndexes, changedFields, changedCards };
  }

  const baseCards = baseline.cards || [];
  const nextCards = candidate.cards;
  const baseById = new Map();
  baseCards.forEach((c, idx) => baseById.set(c.id, { card: c, idx }));

  const seenNextIds = new Set();
  const matchedBaseIds = new Set();

  const validateObjectFields = (baseObj, nextObj, pathPrefix, cardIdx, cardLabel) => {
    let cardHasValueChange = false;
    if (!isPlainObject(nextObj)) {
      conflicts.push({
        kind: 'invalid',
        path: pathPrefix,
        cardIdx,
        searchHint: cardLabel,
        message: `Se esperaba un objeto en ${pathPrefix}, pero se recibió ${Array.isArray(nextObj) ? 'un arreglo' : typeof nextObj}.`,
      });
      conflictCardIndexes.add(cardIdx);
      return false;
    }

    for (const k of Object.keys(baseObj)) {
      if (!Object.prototype.hasOwnProperty.call(nextObj, k) || nextObj[k] === undefined) {
        conflicts.push({
          kind: 'removed',
          path: `${pathPrefix}.${k}`,
          cardIdx,
          searchHint: `"${baseObj.id || cardLabel}"`,
          message: `Campo "${k}" eliminado en ${cardLabel}. No se permite destruir ningún campo.`,
        });
        conflictCardIndexes.add(cardIdx);
      }
    }

    for (const k of Object.keys(nextObj)) {
      if (!Object.prototype.hasOwnProperty.call(baseObj, k)) {
        conflicts.push({
          kind: 'added',
          path: `${pathPrefix}.${k}`,
          cardIdx,
          searchHint: `"${k}"`,
          message: `Parámetro "${k}" no existe en ${cardLabel}. No se permite crear campos nuevos.`,
        });
        conflictCardIndexes.add(cardIdx);
      }
    }

    for (const k of Object.keys(baseObj)) {
      if (!Object.prototype.hasOwnProperty.call(nextObj, k) || nextObj[k] === undefined) continue;
      const bVal = baseObj[k];
      const nVal = nextObj[k];
      const fieldPath = `${pathPrefix}.${k}`;

      if (Array.isArray(bVal)) {
        if (!Array.isArray(nVal)) {
          conflicts.push({
            kind: 'invalid',
            path: fieldPath,
            cardIdx,
            searchHint: `"${k}"`,
            message: `"${k}" debe mantenerse como arreglo.`,
          });
          conflictCardIndexes.add(cardIdx);
          continue;
        }
        if (nVal.length !== bVal.length) {
          conflicts.push({
            kind: nVal.length < bVal.length ? 'removed' : 'added',
            path: fieldPath,
            cardIdx,
            searchHint: `"${k}"`,
            message: `"${k}" tenía ${bVal.length} elemento(s) y ahora tiene ${nVal.length}. No se pueden crear ni destruir elementos.`,
          });
          conflictCardIndexes.add(cardIdx);
        }
        const lim = Math.min(bVal.length, nVal.length);
        for (let fi = 0; fi < lim; fi++) {
          if (validateObjectFields(bVal[fi], nVal[fi], `${fieldPath}[${fi}]`, cardIdx, `${cardLabel} (cara ${fi + 1})`)) {
            cardHasValueChange = true;
          }
        }
        continue;
      }

      if (isPlainObject(bVal)) {
        if (validateObjectFields(bVal, nVal, fieldPath, cardIdx, cardLabel)) {
          cardHasValueChange = true;
        }
        continue;
      }

      // Scalar field validation
      if (isPlainObject(nVal) || Array.isArray(nVal)) {
        conflicts.push({
          kind: 'invalid',
          path: fieldPath,
          cardIdx,
          searchHint: `"${k}"`,
          message: `El parámetro "${k}" debe ser un valor simple, no un objeto/arreglo.`,
        });
        conflictCardIndexes.add(cardIdx);
        continue;
      }

      if (k === 'face_index') {
        if (nVal !== bVal) {
          conflicts.push({
            kind: 'invalid',
            path: fieldPath,
            cardIdx,
            searchHint: '"face_index"',
            message: `"face_index" no puede alterarse (${bVal} → ${JSON.stringify(nVal)}).`,
          });
          conflictCardIndexes.add(cardIdx);
        }
        continue;
      }

      if (k === 'count') {
        if (typeof nVal !== 'number' || !Number.isInteger(nVal) || nVal < 1) {
          conflicts.push({
            kind: 'invalid',
            path: fieldPath,
            cardIdx,
            searchHint: '"count"',
            message: `"count" debe ser un número entero mayor o igual a 1 (recibido: ${JSON.stringify(nVal)}).`,
          });
          conflictCardIndexes.add(cardIdx);
          continue;
        }
      } else if (k === 'frame_format') {
        if (typeof nVal !== 'string' || !VALID_FRAME_FORMATS.has(nVal)) {
          conflicts.push({
            kind: 'invalid',
            path: fieldPath,
            cardIdx,
            searchHint: '"frame_format"',
            message: `"frame_format" inválido (${JSON.stringify(nVal)}). Valores permitidos: "regular", "extended", "borderless".`,
          });
          conflictCardIndexes.add(cardIdx);
          continue;
        }
      } else if (NULLABLE_SCALAR_FIELDS.has(k)) {
        if (nVal !== null && typeof nVal !== 'string' && typeof nVal !== 'number') {
          conflicts.push({
            kind: 'invalid',
            path: fieldPath,
            cardIdx,
            searchHint: `"${k}"`,
            message: `"${k}" debe ser texto, número o null.`,
          });
          conflictCardIndexes.add(cardIdx);
          continue;
        }
      } else if (STRING_FIELDS.has(k)) {
        if (typeof nVal !== 'string') {
          conflicts.push({
            kind: 'invalid',
            path: fieldPath,
            cardIdx,
            searchHint: `"${k}"`,
            message: `"${k}" debe ser una cadena de texto (recibido: ${ nVal === null ? 'null' : typeof nVal }).`,
          });
          conflictCardIndexes.add(cardIdx);
          continue;
        }
      }

      const normB = NULLABLE_SCALAR_FIELDS.has(k) && bVal !== null ? String(bVal) : bVal;
      const normN = NULLABLE_SCALAR_FIELDS.has(k) && nVal !== null ? String(nVal) : nVal;
      if (normB !== normN) {
        changedFields += 1;
        cardHasValueChange = true;
      }
    }
    return cardHasValueChange;
  };

  // Match cards cleanly by id (when valid) or positional fallback when id was tampered with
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

    const nid = typeof nCard.id === 'string' ? nCard.id : null;
    if (nid && baseById.has(nid)) {
      if (seenNextIds.has(nid)) {
        conflicts.push({
          kind: 'added',
          path: `cards[${nIdx}].id`,
          cardIdx: nIdx,
          searchHint: `"${nid}"`,
          message: `Carta duplicada con id "${nid}". No se permite crear entradas adicionales.`,
        });
        conflictCardIndexes.add(nIdx);
        return;
      }
      seenNextIds.add(nid);
      matchedBaseIds.add(nid);
      const { card: bCard, idx: bIdx } = baseById.get(nid);
      const label = `cards[${bIdx}] ("${bCard.title || bCard.id}")`;
      if (validateObjectFields(bCard, nCard, `cards[${nIdx}]`, bIdx, label)) {
        changedCards += 1;
      }
    } else if (nIdx < baseCards.length && nextCards.length === baseCards.length) {
      // Positional match where id was deleted or modified to an invalid ID
      const bCard = baseCards[nIdx];
      matchedBaseIds.add(bCard.id);
      const label = `cards[${nIdx}] ("${bCard.title || bCard.id}")`;
      if (Object.prototype.hasOwnProperty.call(nCard, 'id') && nCard.id !== bCard.id) {
        conflicts.push({
          kind: 'invalid',
          path: `cards[${nIdx}].id`,
          cardIdx: nIdx,
          searchHint: `"${String(nCard.id)}"`,
          message: `El parámetro "id" fue reemplazado por un ID inexistente (${JSON.stringify(bCard.id)} → ${JSON.stringify(nCard.id)}).`,
        });
        conflictCardIndexes.add(nIdx);
      }
      if (validateObjectFields(bCard, nCard, `cards[${nIdx}]`, nIdx, label)) {
        changedCards += 1;
      }
    } else {
      conflicts.push({
        kind: 'added',
        path: `cards[${nIdx}]`,
        cardIdx: nIdx,
        searchHint: nid ? `"${nid}"` : (nCard.title ? `"${nCard.title}"` : '"cards"'),
        message: `Carta adicional o con ID desconocido en cards[${nIdx}] (${JSON.stringify(nCard.title || nid || 'sin id')}). No se permite crear cartas nuevas en modo Raw.`,
      });
    }
  });

  baseCards.forEach((bCard, bIdx) => {
    if (!matchedBaseIds.has(bCard.id)) {
      conflicts.push({
        kind: 'removed',
        path: `cards[${bIdx}]`,
        cardIdx: bIdx,
        searchHint: '"cards"',
        message: `Carta eliminada del JSON: "${bCard.title || bCard.id}" (id: ${bCard.id}). No se permite destruir cartas del deck.`,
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
    this.activePropFilter = 'all';
    this.activeArtSource = 'scryfall';
    this.baselineRawObj = { cards: [] };
    this._saveTimer = null;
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
      this._renderSymbolBar();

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
        ...(tpl === 'M15Borderless' ? [] : [{ z_index: 60, asset_role: 'border', id: 'border', filename: 'm15/new/border.png', url: defBorder }]),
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
    if (nextFmt === 'borderless') {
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
    this._updateSingleCardJsonReadout(ctx);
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
    const inspNote = document.getElementById('cb-qe-inspector-bulk-note');
    const inspCnt = document.getElementById('cb-qe-inspector-bulk-count');
    if (bar) bar.style.display = count > 0 ? 'block' : 'none';
    if (cntEl) cntEl.textContent = String(count);
    if (inspNote) inspNote.style.display = count > 1 ? 'flex' : 'none';
    if (inspCnt) inspCnt.textContent = String(count);

    document.querySelectorAll('#cb-qe-card-list .cb-qe-card-row').forEach((row) => {
      const cid = row.dataset.cardId;
      const isChecked = this.bulkSelectedIds.has(cid);
      row.classList.toggle('is-bulk-selected', isChecked);
      const cb = row.querySelector('.cb-qe-card-check');
      if (cb) cb.checked = isChecked;
    });
  }

  async _applyBulkFrameFormat(fmt) {
    if (!VALID_FRAME_FORMATS.has(fmt) || !this.bulkSelectedIds.size) return;
    const allCards = this.deps.getCards() || [];
    const targets = allCards.filter((c) => this.bulkSelectedIds.has(c.id));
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
      this._updateCardRowInSidebar(card);
      appliedCount += 1;
    }

    if (!appliedCount) return;

    const activeCtx = this._getActiveContext();
    if (activeCtx && this.bulkSelectedIds.has(activeCtx.card.id)) {
      this._syncFrameFormatControls(fmt);
      this._updateSingleCardJsonReadout(activeCtx);
      await this._renderLivePreview(activeCtx);
    }

    this.deps.renderLists();
    this._setSyncBadge(`Guardando frame "${fmt}" en ${appliedCount} carta(s)...`, true);
    this.deps.persistState(true);
    await this._flushPendingSaves();
    this.deps.showToast(`✓ Frame "${fmt}" aplicado a ${appliedCount} carta(s) en JSON y state.json.`);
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

    filtered.forEach((card) => {
      const row = document.createElement('div');
      row.setAttribute('role', 'button');
      row.tabIndex = 0;
      row.className = 'cb-qe-card-row'
        + (card.id === this.selectedCardId ? ' active' : '')
        + (this.bulkSelectedIds.has(card.id) ? ' is-bulk-selected' : '');
      row.dataset.cardId = card.id;
      row.innerHTML = this._cardRowInnerHtml(card);

      const cb = row.querySelector('.cb-qe-card-check');
      cb?.addEventListener('click', (e) => {
        e.stopPropagation();
        const checked = cb.checked;
        if (e.shiftKey && this._lastCheckedId && this._lastCheckedId !== card.id) {
          const ids = filtered.map((c) => c.id);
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

      row.addEventListener('click', () => this._selectCard(card.id, 0));
      row.addEventListener('keydown', (e) => {
        if (e.key === 'Enter' || e.key === ' ') {
          e.preventDefault();
          this._selectCard(card.id, 0);
        }
      });
      listEl.appendChild(row);
    });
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
      const cb = row.querySelector('.cb-qe-card-check');
      cb?.addEventListener('click', (e) => {
        e.stopPropagation();
        const checked = cb.checked;
        if (e.shiftKey && this._lastCheckedId && this._lastCheckedId !== card.id) {
          const ids = this._getFilteredCards().map((c) => c.id);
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
    const heading = document.getElementById('cb-qe-card-heading');
    if (heading && card.id === this.selectedCardId) {
      heading.textContent = this.deps.cardDisplayName(card);
    }
  }

  async _selectCard(cardId, facePos = 0) {
    this.selectedCardId = cardId;
    this.selectedFacePos = facePos;

    document.querySelectorAll('#cb-qe-card-list .cb-qe-card-row').forEach((el) => {
      el.classList.toggle('active', el.dataset.cardId === cardId);
    });

    const ctx = this._getActiveContext();
    const emptyEl = document.getElementById('cb-qe-empty-msg');
    const contentEl = document.getElementById('cb-qe-inspector-content');
    if (!ctx) {
      if (emptyEl) emptyEl.style.display = 'block';
      if (contentEl) contentEl.style.display = 'none';
      return;
    }
    if (emptyEl) emptyEl.style.display = 'none';
    if (contentEl) contentEl.style.display = 'flex';

    const { card, pid, proj, face, pos, snap } = ctx;
    document.getElementById('cb-qe-card-heading').textContent = this.deps.cardDisplayName(card);
    document.getElementById('cb-qe-project-id-badge').textContent = `${pid.slice(0, 12)}….json`;
    document.getElementById('cb-qe-project-id-badge').title = `ID JSON: ${pid}.json`;

    const faceSel = document.getElementById('cb-qe-face-select');
    if (faceSel) {
      if ((proj.faces || []).length >= 2) {
        faceSel.style.display = '';
        faceSel.innerHTML = proj.faces.map((f, idx) => {
          const k = String(f.face_index ?? idx);
          const nm = card.faces_ui?.[k]?.name || f.face_ref || `Cara ${idx + 1}`;
          return `<option value="${idx}">Cara ${idx + 1} — ${escapeHtml(nm)}</option>`;
        }).join('');
        faceSel.value = String(pos);
      } else {
        faceSel.style.display = 'none';
      }
    }

    // Populate fields directly from reconciled JSON + state
    document.getElementById('cb-qe-title').value = snap.name ?? face.text_layers?.title?.text ?? '';
    document.getElementById('cb-qe-official-title').value = snap.official_name ?? face.text_layers?.official_title?.text ?? '';
    const nickBarCheck = document.getElementById('cb-qe-nickname-bar');
    if (nickBarCheck) {
      const supported = supportsNicknameBar(face, snap);
      nickBarCheck.disabled = !supported;
      nickBarCheck.checked = supported && !snap.hidden_layers?.nickname_box;
    }

    const fmt = inferFrameFormat(snap.template || snap.frame_components?.style || face.template);
    this._syncFrameFormatControls(fmt);

    const artVal = snap.custom_art_data || snap.art_crop_url || face.art_layer?.url || '';
    document.getElementById('cb-qe-art-url').value = artVal.startsWith('data:') ? '(Imagen local subida — data URL)' : artVal;
    document.getElementById('cb-qe-artist').value = snap.artist ?? face.text_layers?.collector_info?.artist ?? '';

    const searchSeed = (snap.original_name || snap.official_name || snap.name || '').trim();
    const artQueryEl = document.getElementById('cb-qe-art-query');
    if (artQueryEl && artQueryEl.dataset.forCard !== `${card.id}:${pos}`) {
      artQueryEl.value = searchSeed;
      artQueryEl.dataset.forCard = `${card.id}:${pos}`;
      this._runInlineArtSearch();
    }

    const typeLine = snap.type_line ?? face.text_layers?.type_line?.text ?? '';
    document.getElementById('cb-qe-type-line').value = typeLine;
    this._syncTypeHelperControls(typeLine);

    document.getElementById('cb-qe-oracle').value = snap.oracle_text ?? face.text_layers?.oracle_text?.text ?? '';
    document.getElementById('cb-qe-flavor').value = snap.flavor_text ?? face.text_layers?.flavor_text?.text ?? '';

    const readyCheck = document.getElementById('cb-qe-ready-check');
    if (readyCheck) readyCheck.checked = this.deps.getReadyIds().has(card.id);

    this._updateSingleCardJsonReadout(ctx);
    await this._renderLivePreview(ctx);
  }

  _syncFrameFormatControls(fmt) {
    const sel = document.getElementById('cb-qe-frame-select');
    if (sel) sel.value = fmt;
    document.querySelectorAll('#cb-qe-frame-cards .cb-qe-frame-opt').forEach((btn) => {
      btn.classList.toggle('active', btn.dataset.frameFmt === fmt);
    });
  }

  _syncTypeHelperControls(typeLine) {
    const parts = parseTypeLineParts(typeLine);
    document.querySelectorAll('#cb-qe-supertypes .cb-qe-chip').forEach((btn) => {
      btn.classList.toggle('active', parts.supertypes.includes(btn.dataset.supertype));
    });
    document.querySelectorAll('#cb-qe-cardtypes .cb-qe-chip').forEach((btn) => {
      btn.classList.toggle('active', parts.cardTypes.includes(btn.dataset.cardtype));
    });
    const subInput = document.getElementById('cb-qe-subtypes');
    if (subInput && document.activeElement !== subInput) {
      subInput.value = parts.subtypes;
    }
  }

  _setPropertyFilter(propKey) {
    this.activePropFilter = propKey || 'all';
    const sel = document.getElementById('cb-qe-prop-select');
    if (sel && sel.value !== this.activePropFilter) sel.value = this.activePropFilter;
    document.querySelectorAll('#cb-qe-prop-pills .cb-qe-pill').forEach((btn) => {
      btn.classList.toggle('active', btn.dataset.prop === this.activePropFilter);
    });
    document.querySelectorAll('#cb-qe-inspector-content .cb-qe-section').forEach((sec) => {
      const match = this.activePropFilter === 'all' || sec.dataset.qeSec === this.activePropFilter;
      sec.style.display = match ? 'flex' : 'none';
    });
  }

  _renderSymbolBar() {
    const bar = document.getElementById('cb-qe-symbol-bar');
    if (!bar || bar.children.length > 0) return;
    QUICK_MANA_CODES.forEach((code) => {
      const token = `{${code}}`;
      const url = resolveManaSymbolUrl(token);
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'cb-qe-sym-btn';
      btn.title = `Insertar ${token}`;
      btn.innerHTML = url
        ? `<img src="${escapeHtml(url)}" alt="${token}">`
        : escapeHtml(token);
      btn.addEventListener('click', () => {
        const ta = document.getElementById('cb-qe-oracle');
        if (!ta) return;
        const start = ta.selectionStart ?? ta.value.length;
        const end = ta.selectionEnd ?? ta.value.length;
        ta.value = ta.value.slice(0, start) + token + ta.value.slice(end);
        ta.focus();
        ta.selectionStart = ta.selectionEnd = start + token.length;
        ta.dispatchEvent(new Event('input'));
      });
      bar.appendChild(btn);
    });
  }

  async _runInlineArtSearch() {
    const grid = document.getElementById('cb-qe-art-results');
    const q = (document.getElementById('cb-qe-art-query')?.value || '').trim();
    if (!grid) return;
    if (!q) {
      grid.innerHTML = '<div style="grid-column:1/-1; font-size:11.5px; color:var(--text-muted);">Escribe el nombre de la carta para buscar artes.</div>';
      return;
    }

    grid.innerHTML = '<div style="grid-column:1/-1; font-size:11.5px; color:var(--text-muted);">Buscando ilustraciones...</div>';
    try {
      if (this.activeArtSource === 'scryfall') {
        const resp = await fetch(`/api/art/scryfall-prints?name=${encodeURIComponent(q)}`);
        const data = await resp.json();
        const prints = data.prints || [];
        if (!prints.length) {
          grid.innerHTML = '<div style="grid-column:1/-1; font-size:11.5px; color:var(--text-muted);">Sin impresiones en Scryfall. Prueba en HD JSONs o MPCFill.</div>';
          return;
        }
        this._renderArtTiles(prints.map((it) => ({
          thumb: it.art_crop_url,
          url: it.art_crop_url,
          title: (it.set || '').toUpperCase(),
          artist: it.artist || '',
        })));
      } else if (this.activeArtSource === 'json') {
        const resp = await fetch(`/api/art/search?q=${encodeURIComponent(q)}&limit=24`);
        const data = await resp.json();
        const items = data.results || [];
        if (!items.length) {
          grid.innerHTML = '<div style="grid-column:1/-1; font-size:11.5px; color:var(--text-muted);">Sin resultados en HD JSONs locales.</div>';
          return;
        }
        this._renderArtTiles(items.map((it) => ({
          thumb: it.image_url,
          url: it.image_url,
          title: it.name || it.set || '',
          artist: it.artist || '',
        })));
      } else if (this.activeArtSource === 'mpcfill') {
        const resp = await fetch(`/api/art/mpcfill?q=${encodeURIComponent(q)}&limit=24`);
        const data = await resp.json();
        const items = data.results || [];
        if (!items.length) {
          grid.innerHTML = '<div style="grid-column:1/-1; font-size:11.5px; color:var(--text-muted);">Sin resultados en MPCFill.</div>';
          return;
        }
        this._renderArtTiles(items.map((it) => ({
          thumb: it.thumb_url,
          url: `/api/art/proxy?url=${encodeURIComponent(it.image_url)}&crop_art=1`,
          title: it.dpi ? `${it.dpi} DPI` : (it.name || 'MPCFill'),
          artist: it.source || 'MPCFill',
        })));
      }
    } catch {
      grid.innerHTML = '<div style="grid-column:1/-1; font-size:11.5px; color:var(--danger);">Error consultando la fuente de artes.</div>';
    }
  }

  _renderArtTiles(items) {
    const grid = document.getElementById('cb-qe-art-results');
    if (!grid) return;
    const ctx = this._getActiveContext();
    const curUrl = ctx ? (ctx.snap.custom_art_data || ctx.snap.art_crop_url || '') : '';
    grid.innerHTML = '';
    items.forEach((it) => {
      const tile = document.createElement('div');
      tile.className = 'cb-qe-art-tile' + (curUrl && curUrl === it.url ? ' active' : '');
      tile.innerHTML = `
        <img src="${escapeHtml(this.deps.toSameOriginUrl(it.thumb))}" loading="lazy" alt="">
        <div style="font-size:10px; font-weight:600; overflow:hidden; text-overflow:ellipsis; white-space:nowrap;">${escapeHtml(it.title)}</div>
        <div style="font-size:9.5px; color:var(--text-muted); overflow:hidden; text-overflow:ellipsis; white-space:nowrap;">${escapeHtml(it.artist)}</div>
      `;
      tile.addEventListener('click', () => {
        const card = this._getSelectedCard();
        if (!card) return;
        this._applyArtChange(card, it.url, it.artist);
        grid.querySelectorAll('.cb-qe-art-tile').forEach((el) => el.classList.toggle('active', el === tile));
      });
      grid.appendChild(tile);
    });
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
    if (artist) {
      snap.artist = artist;
      const artistEl = document.getElementById('cb-qe-artist');
      if (artistEl) artistEl.value = artist;
    }
    const urlEl = document.getElementById('cb-qe-art-url');
    if (urlEl) {
      urlEl.value = String(url || '').startsWith('data:') ? '(Imagen local subida — data URL)' : url;
    }
    this._commitFaceMutation(ctx, true);
  }

  _buildSingleCardCanonicalObject(card) {
    const pid = card.project_id || card.id;
    const proj = this.projectsMap.get(pid);
    const faces = proj?.faces || [];
    const face0 = faces[0];
    const fKey0 = String(face0?.face_index ?? 0);
    const s0 = card.faces_ui?.[fKey0] || card;

    const obj = {
      id: card.id,
      count: Number(card.count || 1),
      title: String(s0.name ?? face0?.text_layers?.title?.text ?? ''),
      official_title: String(s0.official_name ?? face0?.text_layers?.official_title?.text ?? ''),
      mana_cost: String(s0.mana_cost ?? face0?.text_layers?.mana_cost?.text ?? ''),
      type_line: String(s0.type_line ?? face0?.text_layers?.type_line?.text ?? ''),
      oracle_text: String(s0.oracle_text ?? face0?.text_layers?.oracle_text?.text ?? ''),
      flavor_text: String(s0.flavor_text ?? face0?.text_layers?.flavor_text?.text ?? ''),
      power: s0.power ?? face0?.text_layers?.pt?.power ?? null,
      toughness: s0.toughness ?? face0?.text_layers?.pt?.toughness ?? null,
      artist: String(s0.artist ?? face0?.text_layers?.collector_info?.artist ?? ''),
      set: String(s0.set || card.set || proj?.set || 'mtg'),
      rarity: String(s0.rarity || card.rarity || 'common'),
      art_url: String(s0.custom_art_data || s0.art_crop_url || face0?.art_layer?.url || ''),
      frame_format: inferFrameFormat(s0.template || s0.frame_components?.style || face0?.template),
    };

    if (faces.length >= 2) {
      obj.faces = faces.map((f, pos) => {
        const k = String(f.face_index ?? pos);
        const sf = card.faces_ui?.[k] || (pos === 0 ? s0 : {});
        return {
          face_index: Number(f.face_index ?? pos),
          title: String(sf.name ?? f.text_layers?.title?.text ?? ''),
          official_title: String(sf.official_name ?? f.text_layers?.official_title?.text ?? ''),
          mana_cost: String(sf.mana_cost ?? f.text_layers?.mana_cost?.text ?? ''),
          type_line: String(sf.type_line ?? f.text_layers?.type_line?.text ?? ''),
          oracle_text: String(sf.oracle_text ?? f.text_layers?.oracle_text?.text ?? ''),
          flavor_text: String(sf.flavor_text ?? f.text_layers?.flavor_text?.text ?? ''),
          power: sf.power ?? f.text_layers?.pt?.power ?? null,
          toughness: sf.toughness ?? f.text_layers?.pt?.toughness ?? null,
          artist: String(sf.artist ?? f.text_layers?.collector_info?.artist ?? ''),
          art_url: String(sf.custom_art_data || sf.art_crop_url || f.art_layer?.url || ''),
          frame_format: inferFrameFormat(sf.template || sf.frame_components?.style || f.template),
        };
      });
    }
    return obj;
  }

  _buildDeckRawObject() {
    const cards = this.deps.getCards() || [];
    return {
      cards: cards.map((c) => this._buildSingleCardCanonicalObject(c)),
    };
  }

  _updateSingleCardJsonReadout(ctx) {
    const pre = document.getElementById('cb-qe-card-json-preview');
    if (!pre || !ctx) return;
    pre.textContent = JSON.stringify(this._buildSingleCardCanonicalObject(ctx.card), null, 2);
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
    const baseCards = this.baselineRawObj.cards || [];
    const nextCards = Array.isArray(candidateObj?.cards) ? candidateObj.cards : null;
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
      nextCards.forEach((nc) => {
        if (isPlainObject(nc) && typeof nc.id === 'string') nextById.set(nc.id, nc);
      });
      for (const bIdx of [...report.conflictCardIndexes].sort((a, b) => a - b)) {
        const bCard = baseCards[bIdx];
        if (!bCard) continue;
        const nCard = nextById.get(bCard.id) || nextCards[bIdx] || {};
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

    // Valid! Apply every modified card to both project JSON and workspace state.json
    const nextById = new Map(parsed.value.cards.map((nc) => [nc.id, nc]));
    const liveCards = this.deps.getCards() || [];
    const dirtyProjects = {};
    let updatedCount = 0;

    for (const card of liveCards) {
      const nextEntry = nextById.get(card.id);
      if (!nextEntry) continue;
      const prevEntry = this._buildSingleCardCanonicalObject(card);
      if (JSON.stringify(prevEntry) === JSON.stringify(nextEntry)) continue;

      updatedCount += 1;
      card.count = nextEntry.count;
      card.set = nextEntry.set;
      card.rarity = nextEntry.rarity;

      const pid = card.project_id || card.id;
      const proj = this.projectsMap.get(pid);
      if (!proj) continue;
      const faces = proj.faces || [];

      const applyScalarFieldsToFaceSnap = (snap, face, pos, src, prevFmt) => {
        if (!snap.original_name) snap.original_name = snap.name || '';
        snap.name = src.title;
        snap.official_name = src.official_title;
        snap._official_manually_edited = Boolean(src.official_title);
        snap.mana_cost = src.mana_cost;
        snap.type_line = src.type_line;
        snap.oracle_text = src.oracle_text;
        snap.flavor_text = src.flavor_text;
        snap.power = src.power !== null && src.power !== '' ? String(src.power) : null;
        snap.toughness = src.toughness !== null && src.toughness !== '' ? String(src.toughness) : null;
        snap.artist = src.artist;
        snap.set = nextEntry.set;
        snap.rarity = nextEntry.rarity;

        if (src.art_url.startsWith('data:')) {
          snap.custom_art_data = src.art_url;
        } else {
          snap.custom_art_data = '';
          snap.art_crop_url = src.art_url;
        }
        face.art_layer = { ...(face.art_layer || {}), url: src.art_url };

        if (src.frame_format !== prevFmt) {
          this._applyFrameFormatToFace(snap, face, proj, pos, src.frame_format);
        }

        syncProjectFaceFromCard(snap, face);
        if (face.text_layers) {
          face.text_layers.official_title = {
            ...(face.text_layers.official_title || { bounds: null }),
            text: snap.official_name || '',
          };
        }
        this._syncFrameStackFromComponents(face, snap);
        this._syncRecipeFaceFromFace(proj, face, pos);
      };

      if (Array.isArray(nextEntry.faces) && faces.length >= 2) {
        faces.forEach((face, pos) => {
          const fKey = String(face.face_index ?? pos);
          const snap = card.faces_ui[fKey];
          const srcFace = nextEntry.faces[pos];
          const prevFaceFmt = prevEntry.faces?.[pos]?.frame_format || inferFrameFormat(snap?.template || face.template);
          if (snap && srcFace) {
            applyScalarFieldsToFaceSnap(snap, face, pos, srcFace, prevFaceFmt);
            if (pos === 0) this._copySnapToTopCard(card, snap);
          }
        });
        card.face_names = faces.map((f, p) => {
          const k = String(f.face_index ?? p);
          return card.faces_ui[k]?.name || f.text_layers?.title?.text || '';
        });
        proj.name = card.face_names.filter(Boolean).join(' // ') || proj.name;
      } else if (faces[0]) {
        const fKey0 = String(faces[0].face_index ?? 0);
        const snap0 = card.faces_ui[fKey0];
        applyScalarFieldsToFaceSnap(snap0, faces[0], 0, nextEntry, prevEntry.frame_format);
        this._copySnapToTopCard(card, snap0);
        proj.name = card.name || proj.name;
      }

      proj.set = card.set || proj.set;
      dirtyProjects[pid] = proj;
      this.deps.onProjectUpdated?.(pid, proj);
    }

    // Reorder deck if user reordered existing valid cards in Raw JSON
    const orderMap = new Map(parsed.value.cards.map((nc, idx) => [nc.id, idx]));
    liveCards.sort((a, b) => (orderMap.get(a.id) ?? 0) - (orderMap.get(b.id) ?? 0));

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
          ? `✓ Guardado exitoso: ${updatedCount} carta(s) actualizadas en JSON y state.json.`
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

    document.getElementById('cb-qe-face-select')?.addEventListener('change', (e) => {
      const pos = parseInt(e.target.value, 10) || 0;
      if (this.selectedCardId) this._selectCard(this.selectedCardId, pos);
    });

    document.getElementById('cb-qe-open-full-btn')?.addEventListener('click', async () => {
      const id = this.selectedCardId;
      if (!id) return;
      await this._flushPendingSaves();
      document.getElementById('cb-quick-edit-view').style.display = 'none';
      this.deps.openDetail(id);
    });

    // Property filter selector + pills
    document.getElementById('cb-qe-prop-select')?.addEventListener('change', (e) => {
      this._setPropertyFilter(e.target.value);
    });
    document.querySelectorAll('#cb-qe-prop-pills .cb-qe-pill').forEach((btn) => {
      btn.addEventListener('click', () => this._setPropertyFilter(btn.dataset.prop));
    });

    // 1. Títulos
    document.getElementById('cb-qe-title')?.addEventListener('input', (e) => {
      const ctx = this._getActiveContext();
      if (!ctx) return;
      const val = e.target.value;
      const { snap } = ctx;
      if (!snap.original_name) snap.original_name = snap.official_name || snap.name || '';
      snap.name = val;
      if (!snap._official_manually_edited && snap.original_name) {
        if (val.trim() && val.trim() !== snap.original_name.trim()) {
          snap.official_name = snap.original_name;
        } else if (val.trim() === snap.original_name.trim()) {
          snap.official_name = '';
        }
        const offEl = document.getElementById('cb-qe-official-title');
        if (offEl) offEl.value = snap.official_name || '';
      }
      this._commitFaceMutation(ctx, false);
    });

    document.getElementById('cb-qe-restore-title-btn')?.addEventListener('click', () => {
      const ctx = this._getActiveContext();
      if (!ctx) return;
      const orig = ctx.snap.original_name || ctx.face.face_ref || ctx.snap.name || '';
      ctx.snap.name = orig;
      if (!ctx.snap._official_manually_edited) {
        ctx.snap.official_name = '';
        document.getElementById('cb-qe-official-title').value = '';
      }
      document.getElementById('cb-qe-title').value = orig;
      this._commitFaceMutation(ctx, true);
    });

    document.getElementById('cb-qe-official-title')?.addEventListener('input', (e) => {
      const ctx = this._getActiveContext();
      if (!ctx) return;
      ctx.snap._official_manually_edited = true;
      ctx.snap.official_name = e.target.value;
      this._commitFaceMutation(ctx, false);
    });

    document.getElementById('cb-qe-nickname-bar')?.addEventListener('change', (e) => {
      const ctx = this._getActiveContext();
      if (!ctx) return;
      ctx.snap.hidden_layers = ctx.snap.hidden_layers || {};
      if (e.target.checked) {
        delete ctx.snap.hidden_layers.nickname_box;
      } else {
        ctx.snap.hidden_layers.nickname_box = true;
      }
      if (ctx.snap.layout?.official_title) {
        delete ctx.snap.layout.official_title._custom_pos;
        delete ctx.snap.layout.official_title._custom_size;
        delete ctx.snap.layout.official_title._custom_color;
      }
      if (ctx.snap.layout?.title) {
        delete ctx.snap.layout.title._custom_pos;
      }
      this._commitFaceMutation(ctx, true);
    });

    // 2. Formato del Frame (regular - extended - borderless)
    const onPickFrameFmt = (fmt) => {
      const ctx = this._getActiveContext();
      if (!ctx || !VALID_FRAME_FORMATS.has(fmt)) return;
      this._syncFrameFormatControls(fmt);
      this._applyFrameFormatToFace(ctx.snap, ctx.face, ctx.proj, ctx.pos, fmt);
      this._commitFaceMutation(ctx, true);
    };
    document.getElementById('cb-qe-frame-select')?.addEventListener('change', (e) => onPickFrameFmt(e.target.value));
    document.querySelectorAll('#cb-qe-frame-cards .cb-qe-frame-opt').forEach((btn) => {
      btn.addEventListener('click', () => onPickFrameFmt(btn.dataset.frameFmt));
    });

    // 3. Artes
    document.getElementById('cb-qe-art-url')?.addEventListener('change', (e) => {
      const val = e.target.value.trim();
      if (!val || val.startsWith('(Imagen local')) return;
      const card = this._getSelectedCard();
      if (card) this._applyArtChange(card, val, null);
    });

    document.getElementById('cb-qe-artist')?.addEventListener('input', (e) => {
      const ctx = this._getActiveContext();
      if (!ctx) return;
      ctx.snap.artist = e.target.value;
      this._commitFaceMutation(ctx, false);
    });

    document.querySelectorAll('.cb-qe-art-tab').forEach((btn) => {
      btn.addEventListener('click', () => {
        this.activeArtSource = btn.dataset.artSrc || 'scryfall';
        document.querySelectorAll('.cb-qe-art-tab').forEach((b) => b.classList.toggle('btn-primary', b === btn));
        this._runInlineArtSearch();
      });
    });

    document.getElementById('cb-qe-art-search-btn')?.addEventListener('click', () => this._runInlineArtSearch());
    document.getElementById('cb-qe-art-query')?.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') this._runInlineArtSearch();
    });

    const artUpBtn = document.getElementById('cb-qe-art-upload-btn');
    const artUpInput = document.getElementById('cb-qe-art-upload-input');
    artUpBtn?.addEventListener('click', () => artUpInput?.click());
    artUpInput?.addEventListener('change', async () => {
      const file = artUpInput.files?.[0];
      artUpInput.value = '';
      if (!file) return;
      const form = new FormData();
      form.append('file', file);
      form.append('root_dir', this.deps.getActiveRootDir());
      const resp = await fetch('/api/card-builder/upload-art', { method: 'POST', body: form });
      if (!resp.ok) return;
      const { rel_path } = await resp.json();
      const card = this._getSelectedCard();
      if (card && rel_path) this._applyArtChange(card, rel_path, null);
    });

    document.getElementById('cb-qe-open-art-modal-btn')?.addEventListener('click', () => {
      const card = this._getSelectedCard();
      if (card) this.deps.openFullArtModalForCard?.(card);
    });

    // 4. Tipos
    document.getElementById('cb-qe-type-line')?.addEventListener('input', (e) => {
      const ctx = this._getActiveContext();
      if (!ctx) return;
      ctx.snap.type_line = e.target.value;
      this._syncTypeHelperControls(ctx.snap.type_line);
      this._commitFaceMutation(ctx, false);
    });

    document.querySelectorAll('#cb-qe-supertypes .cb-qe-chip').forEach((btn) => {
      btn.addEventListener('click', () => {
        const ctx = this._getActiveContext();
        if (!ctx) return;
        const sup = btn.dataset.supertype;
        const parts = parseTypeLineParts(ctx.snap.type_line || '');
        const idx = parts.supertypes.indexOf(sup);
        if (idx >= 0) parts.supertypes.splice(idx, 1);
        else parts.supertypes.push(sup);
        const nextType = buildTypeLineFromParts(parts);
        ctx.snap.type_line = nextType;
        document.getElementById('cb-qe-type-line').value = nextType;
        this._syncTypeHelperControls(nextType);
        this._commitFaceMutation(ctx, true);
      });
    });

    document.querySelectorAll('#cb-qe-cardtypes .cb-qe-chip').forEach((btn) => {
      btn.addEventListener('click', () => {
        const ctx = this._getActiveContext();
        if (!ctx) return;
        const ct = btn.dataset.cardtype;
        const parts = parseTypeLineParts(ctx.snap.type_line || '');
        const idx = parts.cardTypes.indexOf(ct);
        if (idx >= 0) parts.cardTypes.splice(idx, 1);
        else parts.cardTypes.push(ct);
        const nextType = buildTypeLineFromParts(parts);
        ctx.snap.type_line = nextType;
        document.getElementById('cb-qe-type-line').value = nextType;
        this._syncTypeHelperControls(nextType);
        this._commitFaceMutation(ctx, true);
      });
    });

    document.getElementById('cb-qe-subtypes')?.addEventListener('input', (e) => {
      const ctx = this._getActiveContext();
      if (!ctx) return;
      const parts = parseTypeLineParts(ctx.snap.type_line || '');
      parts.subtypes = e.target.value;
      const nextType = buildTypeLineFromParts(parts);
      ctx.snap.type_line = nextType;
      document.getElementById('cb-qe-type-line').value = nextType;
      this._syncTypeHelperControls(nextType);
      this._commitFaceMutation(ctx, false);
    });

    // 5. Habilidad
    document.getElementById('cb-qe-oracle')?.addEventListener('input', (e) => {
      const ctx = this._getActiveContext();
      if (!ctx) return;
      ctx.snap.oracle_text = e.target.value;
      this._commitFaceMutation(ctx, false);
    });

    // 6. Texto bajo la habilidad (Flavor)
    document.getElementById('cb-qe-flavor')?.addEventListener('input', (e) => {
      const ctx = this._getActiveContext();
      if (!ctx) return;
      ctx.snap.flavor_text = e.target.value;
      this._commitFaceMutation(ctx, false);
    });
    document.getElementById('cb-qe-clear-flavor-btn')?.addEventListener('click', () => {
      const ctx = this._getActiveContext();
      if (!ctx) return;
      ctx.snap.flavor_text = '';
      document.getElementById('cb-qe-flavor').value = '';
      this._commitFaceMutation(ctx, true);
    });

    // Ready toggle inside Quick Edit preview
    document.getElementById('cb-qe-ready-check')?.addEventListener('change', (e) => {
      if (this.selectedCardId) this.deps.toggleReady(this.selectedCardId, e.target.checked);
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
