import {
  getActiveRootDir,
  initThemeAndNavbar,
  loadActiveWorkspaceState,
  setGlobalLoading,
  showToast,
} from './modules/workspace_client.js';
import { hydrateIcons } from './modules/icons.js';

initThemeAndNavbar('ai-art');

const SETTINGS_STORAGE_KEY = 'deckgen-ai-art-settings-v1';

let presets = [];
let models = [];
let defaultPromptTemplate = (
  '{style_prompt}\n'
  + 'Subject: Illustrate the Magic: The Gathering card "{name}" ({type_line}).\n'
  + 'Card concept & abilities for visual inspiration: {oracle_text}'
);

// Queue items: {
//   uid, id, name, mana_cost, type_line, oracle_text, source ('card_builder' | 'scryfall'),
//   fallback_thumb, selected, custom_prompt, ref_images: [{ name, dataUrl }], ref_note,
//   existing: { exists, rel_path, preview_url }, status: 'idle'|'generating'|'done'|'skipped'|'error', error_msg
// }
let queue = [];
let globalRefs = []; // [{ name, dataUrl }]
let isGenerating = false;
let stopRequested = false;

function escapeHtml(str) {
  return String(str ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function toSameOriginThumb(src) {
  const s = String(src || '').trim();
  if (!s) return '';
  if (/^(data:|blob:)/i.test(s)) return s;
  if (/^https?:\/\//i.test(s)) return `/api/art/proxy?url=${encodeURIComponent(s)}`;
  if (/^\/?(api|static|assets)\//i.test(s)) return s.startsWith('/') ? s : `/${s}`;
  const rootDir = getActiveRootDir() || '';
  if (!rootDir) return '';
  const rel = s.replace(/\\/g, '/').replace(/^(\.\/|\/)+/, '');
  return `/api/card-builder/art-file?root_dir=${encodeURIComponent(rootDir)}&rel=${encodeURIComponent(rel)}`;
}

function loadSavedSettings() {
  try {
    return JSON.parse(localStorage.getItem(SETTINGS_STORAGE_KEY) || '{}') || {};
  } catch {
    return {};
  }
}

function saveSettings() {
  try {
    const modelSel = document.getElementById('ai-model-select')?.value || 'gemini-2.5-flash-image';
    const payload = {
      model: modelSel,
      customModel: document.getElementById('ai-custom-model-input')?.value || '',
      aspect: document.getElementById('ai-aspect-select')?.value || '4:3',
      presetId: document.getElementById('ai-preset-select')?.value || 'modern_mtg',
      stylePrompt: document.getElementById('ai-style-prompt')?.value || '',
      promptTemplate: document.getElementById('ai-prompt-template')?.value || defaultPromptTemplate,
      excludeFrame: Boolean(document.getElementById('ai-exclude-frame-cb')?.checked),
      autoApply: Boolean(document.getElementById('ai-auto-apply-cb')?.checked),
    };
    localStorage.setItem(SETTINGS_STORAGE_KEY, JSON.stringify(payload));
  } catch {}
}

function getSelectedModelId() {
  const sel = document.getElementById('ai-model-select')?.value || 'gemini-2.5-flash-image';
  if (sel === '__custom__') {
    return (document.getElementById('ai-custom-model-input')?.value || '').trim() || 'gemini-2.5-flash-image';
  }
  return sel;
}

function buildCardPrompt(item) {
  const stylePrompt = (document.getElementById('ai-style-prompt')?.value || '').trim();
  const tpl = (document.getElementById('ai-prompt-template')?.value || defaultPromptTemplate).trim() || defaultPromptTemplate;
  const oracleClean = String(item.oracle_text || '').trim() || 'Fantasy character / spell scene matching its title and type.';
  let base = tpl
    .replace(/\{style_prompt\}/gi, stylePrompt)
    .replace(/\{name\}/gi, item.name || 'Untitled')
    .replace(/\{type_line\}/gi, item.type_line || 'Card')
    .replace(/\{oracle_text\}/gi, oracleClean)
    .replace(/\{mana_cost\}/gi, item.mana_cost || '');

  const customNote = (item.custom_prompt || '').trim();
  if (customNote) {
    base += `\nAdditional card-specific art direction: ${customNote}`;
  }
  return base.trim();
}

function fileToResizedDataUrl(file, maxDim = 1536) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onerror = () => reject(new Error('Failed reading image file'));
    reader.onload = () => {
      const img = new Image();
      img.onerror = () => reject(new Error('Invalid image file'));
      img.onload = () => {
        let { width, height } = img;
        if (width > maxDim || height > maxDim) {
          const ratio = Math.min(maxDim / width, maxDim / height);
          width = Math.max(1, Math.round(width * ratio));
          height = Math.max(1, Math.round(height * ratio));
        }
        const canvas = document.createElement('canvas');
        canvas.width = width;
        canvas.height = height;
        const ctx = canvas.getContext('2d');
        ctx.drawImage(img, 0, 0, width, height);
        resolve(canvas.toDataURL('image/jpeg', 0.9));
      };
      img.src = reader.result;
    };
    reader.readAsDataURL(file);
  });
}

// ============================================================================
// API Key Vault
// ============================================================================

async function refreshKeyStatus() {
  const badge = document.getElementById('ai-key-badge');
  const clearBtn = document.getElementById('ai-key-clear-btn');
  try {
    const resp = await fetch('/api/ai-art/key-status');
    const data = await resp.json();
    if (data.configured) {
      badge.textContent = `● Saved (${data.masked})`;
      badge.className = 'ai-key-badge ok';
      if (clearBtn) clearBtn.disabled = false;
    } else {
      badge.textContent = '○ Not Set';
      badge.className = 'ai-key-badge';
      if (clearBtn) clearBtn.disabled = true;
    }
  } catch {
    badge.textContent = '○ Error';
    badge.className = 'ai-key-badge';
  }
}

function populateModelSelect(modelList, preferred) {
  const sel = document.getElementById('ai-model-select');
  if (!sel) return;
  const current = preferred || sel.value || 'gemini-2.5-flash-image';
  sel.innerHTML = '';
  const seen = new Set();
  [...DEFAULT_MODELS_FALLBACK, ...(modelList || [])].forEach((m) => {
    if (!m?.id || seen.has(m.id)) return;
    seen.add(m.id);
    const opt = document.createElement('option');
    opt.value = m.id;
    opt.textContent = m.label || m.id;
    sel.appendChild(opt);
  });
  const customOpt = document.createElement('option');
  customOpt.value = '__custom__';
  customOpt.textContent = 'Custom model ID...';
  sel.appendChild(customOpt);

  if ([...sel.options].some((o) => o.value === current)) {
    sel.value = current;
  } else if (current && current !== '__custom__') {
    sel.value = '__custom__';
    const inp = document.getElementById('ai-custom-model-input');
    if (inp) inp.value = current;
  }
  const wrap = document.getElementById('ai-custom-model-wrap');
  if (wrap) wrap.style.display = sel.value === '__custom__' ? 'block' : 'none';
}

const DEFAULT_MODELS_FALLBACK = [
  { id: 'gemini-2.5-flash-image', label: 'Gemini 2.5 Flash Image (Fast & Multimodal)' },
  { id: 'gemini-3.1-flash-image-preview', label: 'Gemini 3.1 Flash Image Preview' },
  { id: 'gemini-3-pro-image-preview', label: 'Gemini 3 Pro Image Preview' },
];

// ============================================================================
// Queue Management & Existing Art Detection
// ============================================================================

function makeUid(card) {
  return String(card.id || card.project_id || `${card.name}_${Math.random().toString(36).slice(2, 7)}`);
}

async function syncExistingGeneratedStatus() {
  const rootDir = getActiveRootDir();
  if (!rootDir || !queue.length) {
    renderQueue();
    return;
  }
  try {
    const resp = await fetch('/api/ai-art/check-existing', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        root_dir: rootDir,
        cards: queue.map((q) => ({ id: q.uid, name: q.name })),
      }),
    });
    if (resp.ok) {
      const data = await resp.json();
      const map = data.results || {};
      queue.forEach((q) => {
        if (map[q.uid]) {
          q.existing = map[q.uid];
        }
      });
    }
  } catch {}
  renderQueue();
}

function upsertCardsIntoQueue(cards, source = 'card_builder') {
  const byNameOrId = new Map();
  queue.forEach((q) => {
    byNameOrId.set(q.uid, q);
    if (q.name) byNameOrId.set(`name:${q.name.toLowerCase()}`, q);
  });

  let added = 0;
  cards.forEach((c) => {
    const name = String(c.name || '').trim();
    if (!name) return;
    const uid = makeUid(c);
    const existingItem = byNameOrId.get(uid) || byNameOrId.get(`name:${name.toLowerCase()}`);
    if (existingItem) {
      existingItem.selected = true;
      return;
    }
    const item = {
      uid,
      id: c.id || c.project_id || uid,
      name,
      mana_cost: c.mana_cost || '',
      type_line: c.type_line || '',
      oracle_text: c.oracle_text || '',
      source,
      fallback_thumb: c.custom_art_data || c.art_crop_url || c.art_crop || c.image || '',
      selected: true,
      custom_prompt: '',
      ref_images: [],
      ref_note: '',
      existing: { exists: false, rel_path: '', preview_url: '' },
      status: 'idle',
      error_msg: '',
    };
    queue.push(item);
    byNameOrId.set(uid, item);
    byNameOrId.set(`name:${name.toLowerCase()}`, item);
    added += 1;
  });
  syncExistingGeneratedStatus();
  return added;
}

async function importFromCardBuilder(onlyNotReady = false) {
  const rootDir = getActiveRootDir();
  if (!rootDir) {
    showToast('Create or load an active project on Home first.');
    return;
  }
  setGlobalLoading(true, 'Loading cards from Card Builder...');
  try {
    const ws = await loadActiveWorkspaceState();
    const cb = ws?.card_builder || {};
    const allCards = Array.isArray(cb.cards) ? cb.cards : [];
    const readySet = new Set(cb.ready_ids || []);
    const targetCards = onlyNotReady ? allCards.filter((c) => !readySet.has(c.id)) : allCards;
    if (!targetCards.length) {
      showToast(onlyNotReady ? 'No "Not Ready" cards found in Card Builder.' : 'No cards loaded in Card Builder yet.');
      return;
    }
    const added = upsertCardsIntoQueue(targetCards, 'card_builder');
    showToast(`Loaded ${targetCards.length} card(s) (${added} new added to queue).`);
  } finally {
    setGlobalLoading(false);
  }
}

function visibleQueueItems() {
  const q = (document.getElementById('ai-filter-input')?.value || '').trim().toLowerCase();
  const mode = document.getElementById('ai-status-filter')?.value || 'all';
  return queue.filter((item) => {
    if (mode === 'selected' && !item.selected) return false;
    if (mode === 'missing' && item.existing?.exists) return false;
    if (mode === 'generated' && !item.existing?.exists) return false;
    if (!q) return true;
    return (
      item.name.toLowerCase().includes(q)
      || (item.type_line || '').toLowerCase().includes(q)
      || (item.oracle_text || '').toLowerCase().includes(q)
    );
  });
}

function updateStatsHeader() {
  const selectedCount = queue.filter((q) => q.selected).length;
  const existingCount = queue.filter((q) => q.existing?.exists).length;
  const statsEl = document.getElementById('ai-queue-stats');
  if (statsEl) {
    statsEl.innerHTML = `<strong>${selectedCount}</strong> selected / <strong>${queue.length}</strong> card(s) · <strong>${existingCount}</strong> already in <code>generated_art/</code>`;
  }
}

function renderGlobalRefStrip() {
  const strip = document.getElementById('ai-global-ref-strip');
  const noteIn = document.getElementById('ai-global-ref-note');
  if (!strip) return;
  strip.innerHTML = '';
  globalRefs.forEach((ref, idx) => {
    const chip = document.createElement('div');
    chip.className = 'ai-ref-chip';
    chip.title = ref.name || `Reference #${idx + 1}`;
    chip.innerHTML = `<img src="${ref.dataUrl}" alt="Ref"><button type="button" title="Remove">×</button>`;
    chip.querySelector('button').addEventListener('click', () => {
      globalRefs.splice(idx, 1);
      renderGlobalRefStrip();
    });
    strip.appendChild(chip);
  });
  if (noteIn) noteIn.style.display = globalRefs.length ? 'block' : 'none';
}

function openPreviewModal(title, imgUrl, subText = '') {
  if (!imgUrl) return;
  const modal = document.getElementById('ai-preview-modal');
  document.getElementById('ai-preview-title').textContent = title || 'Artwork Preview';
  document.getElementById('ai-preview-img').src = imgUrl;
  document.getElementById('ai-preview-sub').textContent = subText || '';
  modal?.classList.add('open');
}

function renderQueue() {
  updateStatsHeader();
  const listEl = document.getElementById('ai-queue-list');
  if (!listEl) return;
  listEl.innerHTML = '';

  const items = visibleQueueItems();
  if (!items.length) {
    const msg = queue.length
      ? 'No cards match the current filter.'
      : 'Queue is empty. Load your cards from Card Builder or search new cards on Scryfall on the left.';
    listEl.innerHTML = `<div style="padding:28px 16px; text-align:center; color:var(--text-muted); border:1px dashed var(--border); border-radius:var(--radius);">${msg}</div>`;
    return;
  }

  items.forEach((item) => {
    const row = document.createElement('div');
    row.className = 'ai-card-row'
      + (!item.selected ? ' deselected' : '')
      + (item.status === 'generating' ? ' generating' : '');

    const hasGen = Boolean(item.existing?.exists && item.existing?.preview_url);
    const thumbUrl = hasGen ? item.existing.preview_url : toSameOriginThumb(item.fallback_thumb);
    let badgeText = hasGen ? '✓ generated_art/' : 'Pending';
    let badgeCls = hasGen ? 'ai-status-pill exists' : 'ai-status-pill';
    if (item.status === 'generating') {
      badgeText = '⏳ Generating...';
      badgeCls = 'ai-status-pill';
    } else if (item.status === 'skipped') {
      badgeText = '⏭ Skipped (Saved)';
      badgeCls = 'ai-status-pill exists';
    } else if (item.status === 'error') {
      badgeText = '⚠ Error';
      badgeCls = 'ai-status-pill error';
    }

    const thumbInner = thumbUrl
      ? `<img src="${escapeHtml(thumbUrl)}" alt="${escapeHtml(item.name)}" loading="lazy">`
      : `<div style="width:100%; height:100%; display:flex; align-items:center; justify-content:center; color:var(--text-muted); font-size:11px;">No image</div>`;

    row.innerHTML = `
      <div style="padding-top:4px;">
        <input type="checkbox" class="ai-row-select-cb" ${item.selected ? 'checked' : ''} title="Select/deselect this card for batch generation">
      </div>
      <div>
        <div class="ai-thumb-wrap" title="Click to preview full image">
          ${thumbInner}
          <span class="${badgeCls}">${badgeText}</span>
        </div>
        ${hasGen ? `<div style="font-size:10px; color:var(--text-muted); font-family:monospace; margin-top:4px; overflow:hidden; text-overflow:ellipsis; white-space:nowrap;" title="${escapeHtml(item.existing.rel_path)}">${escapeHtml(item.existing.rel_path)}</div>` : ''}
      </div>
      <div style="display:flex; flex-direction:column; gap:7px; min-width:0;">
        <div class="row-between" style="gap:8px; flex-wrap:wrap;">
          <div style="min-width:0;">
            <strong style="font-size:14px;">${escapeHtml(item.name)}</strong>
            <span style="font-size:11.5px; color:var(--text-muted); margin-left:6px;">${escapeHtml(item.mana_cost)} · ${escapeHtml(item.type_line)}</span>
          </div>
          <div class="row" style="gap:5px;">
            ${hasGen ? `<button type="button" class="btn btn-sm ai-row-apply-btn" title="Apply this generated_art image to Card Builder">↳ Apply to Builder</button>` : ''}
            <button type="button" class="btn btn-sm ai-row-gen-one-btn" title="Generate art for this single card" ${isGenerating ? 'disabled' : ''}>✨ Generate</button>
            <button type="button" class="btn btn-sm ai-row-remove-btn" title="Remove from queue" ${isGenerating ? 'disabled' : ''}>✕</button>
          </div>
        </div>
        ${item.oracle_text ? `<div style="font-size:11.5px; color:var(--text-muted); max-height:36px; overflow:hidden; text-overflow:ellipsis;">${escapeHtml(item.oracle_text)}</div>` : ''}
        ${item.error_msg ? `<div style="font-size:11.5px; color:var(--danger); background:rgba(220,38,38,0.08); border:1px solid var(--danger); border-radius:4px; padding:4px 8px;">${escapeHtml(item.error_msg)}</div>` : ''}
        <input type="text" class="input ai-row-custom-prompt" value="${escapeHtml(item.custom_prompt)}" placeholder="Card-specific prompt direction (optional, e.g. 'sitting on a golden throne surrounded by robots')..." style="font-size:12px;">
        <div class="row" style="gap:8px; flex-wrap:wrap; align-items:center;">
          <button type="button" class="btn btn-sm ai-row-add-ref-btn" title="Upload reference photo(s) for this card (e.g. a celebrity or character face)">📷 Reference Photo (${item.ref_images.length})</button>
          <input type="file" class="ai-row-ref-input" accept="image/*" multiple hidden>
          <div class="ai-ref-strip ai-row-ref-strip"></div>
          <input type="text" class="input ai-row-ref-note" value="${escapeHtml(item.ref_note)}" placeholder="How to use photo (e.g. 'Inspire main character face on this person')" style="flex:1; min-width:190px; font-size:11.5px; display:${item.ref_images.length ? 'block' : 'none'};">
        </div>
      </div>
    `;

    const selCb = row.querySelector('.ai-row-select-cb');
    selCb.addEventListener('change', () => {
      item.selected = selCb.checked;
      row.classList.toggle('deselected', !item.selected);
      updateStatsHeader();
    });

    row.querySelector('.ai-thumb-wrap').addEventListener('click', () => {
      openPreviewModal(item.name, thumbUrl, hasGen ? item.existing.rel_path : 'Current reference / Scryfall art');
    });

    const promptIn = row.querySelector('.ai-row-custom-prompt');
    promptIn.addEventListener('input', () => {
      item.custom_prompt = promptIn.value;
    });

    const refNoteIn = row.querySelector('.ai-row-ref-note');
    refNoteIn.addEventListener('input', () => {
      item.ref_note = refNoteIn.value;
    });

    const refStrip = row.querySelector('.ai-row-ref-strip');
    const paintRowRefs = () => {
      refStrip.innerHTML = '';
      item.ref_images.forEach((rf, rIdx) => {
        const chip = document.createElement('div');
        chip.className = 'ai-ref-chip';
        chip.title = rf.name || `Photo #${rIdx + 1}`;
        chip.innerHTML = `<img src="${rf.dataUrl}" alt="Ref"><button type="button" title="Remove photo">×</button>`;
        chip.querySelector('button').addEventListener('click', () => {
          item.ref_images.splice(rIdx, 1);
          renderQueue();
        });
        refStrip.appendChild(chip);
      });
    };
    paintRowRefs();

    const refInput = row.querySelector('.ai-row-ref-input');
    row.querySelector('.ai-row-add-ref-btn').addEventListener('click', () => refInput.click());
    refInput.addEventListener('change', async () => {
      const files = [...(refInput.files || [])];
      refInput.value = '';
      if (!files.length) return;
      for (const f of files.slice(0, 3)) {
        try {
          const dataUrl = await fileToResizedDataUrl(f);
          item.ref_images.push({ name: f.name, dataUrl });
        } catch (err) {
          showToast(`Could not load photo ${f.name}: ${err.message}`);
        }
      }
      if (item.ref_images.length && !item.ref_note) {
        item.ref_note = 'Inspire the main character likeness, facial features, and expression on the person in the reference photo.';
      }
      renderQueue();
    });

    row.querySelector('.ai-row-remove-btn').addEventListener('click', () => {
      queue = queue.filter((q) => q.uid !== item.uid);
      renderQueue();
    });

    row.querySelector('.ai-row-gen-one-btn').addEventListener('click', () => {
      runGenerationBatch([item]);
    });

    row.querySelector('.ai-row-apply-btn')?.addEventListener('click', async () => {
      const rootDir = getActiveRootDir();
      if (!rootDir || !item.existing?.rel_path) return;
      const resp = await fetch('/api/ai-art/apply-to-card-builder', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          root_dir: rootDir,
          items: [{ card_id: item.id, name: item.name, rel_path: item.existing.rel_path }],
        }),
      });
      const data = await resp.json().catch(() => ({}));
      if (resp.ok && data.updated_count > 0) {
        showToast(`Applied ${item.existing.rel_path} to "${item.name}" in Card Builder.`);
      } else {
        showToast(`"${item.name}" is saved in generated_art/, but is not currently loaded in Card Builder.`);
      }
    });

    listEl.appendChild(row);
  });

  hydrateIcons(listEl);
}

// ============================================================================
// Token-Guard Confirmation Modal for Cards Already in generated_art/
// ============================================================================

function promptExistingArtResolution(collidingItems) {
  return new Promise((resolve) => {
    const modal = document.getElementById('ai-existing-modal');
    const listEl = document.getElementById('ai-ex-list');
    const closeBtn = document.getElementById('ai-ex-close');
    const cancelBtn = document.getElementById('ai-ex-cancel');
    const skipAllBtn = document.getElementById('ai-ex-skip-all');
    const versionBtn = document.getElementById('ai-ex-version');
    const overwriteBtn = document.getElementById('ai-ex-overwrite');
    if (!modal || !listEl) return resolve({ mode: 'skip', skipUids: new Set(collidingItems.map((i) => i.uid)) });

    listEl.innerHTML = '';
    const checkMap = new Map();

    collidingItems.forEach((item) => {
      const row = document.createElement('div');
      row.className = 'row-between';
      row.style.cssText = 'gap:10px; padding:8px 10px; border:1px solid var(--border); border-radius:6px; background:var(--surface-2);';
      row.innerHTML = `
        <div class="row" style="gap:10px; min-width:0;">
          <img src="${escapeHtml(item.existing?.preview_url || '')}" alt="" style="width:52px; height:39px; object-fit:cover; border-radius:4px; background:#111; flex-shrink:0;">
          <div style="min-width:0;">
            <div style="font-weight:600; font-size:12.5px; overflow:hidden; text-overflow:ellipsis; white-space:nowrap;">${escapeHtml(item.name)}</div>
            <div style="font-size:11px; color:var(--text-muted); font-family:monospace;">${escapeHtml(item.existing?.rel_path || '')}</div>
          </div>
        </div>
        <label class="row" style="gap:5px; font-size:12px; cursor:pointer; flex-shrink:0; user-select:none;">
          <input type="checkbox" class="ai-ex-skip-cb">
          <span>Skip</span>
        </label>
      `;
      checkMap.set(item.uid, row.querySelector('.ai-ex-skip-cb'));
      listEl.appendChild(row);
    });

    const checkedSet = () => {
      const s = new Set();
      checkMap.forEach((cb, uid) => { if (cb?.checked) s.add(uid); });
      return s;
    };

    const cleanup = (res) => {
      modal.classList.remove('open');
      closeBtn?.removeEventListener('click', onCancel);
      cancelBtn?.removeEventListener('click', onCancel);
      skipAllBtn?.removeEventListener('click', onSkipAll);
      versionBtn?.removeEventListener('click', onVersion);
      overwriteBtn?.removeEventListener('click', onOverwrite);
      resolve(res);
    };
    const onCancel = () => cleanup(null);
    const onSkipAll = () => cleanup({
      mode: 'skip',
      skipUids: new Set(collidingItems.map((i) => i.uid)),
    });
    const onVersion = () => cleanup({ mode: 'version', skipUids: checkedSet() });
    const onOverwrite = () => cleanup({ mode: 'overwrite', skipUids: checkedSet() });

    closeBtn?.addEventListener('click', onCancel);
    cancelBtn?.addEventListener('click', onCancel);
    skipAllBtn?.addEventListener('click', onSkipAll);
    versionBtn?.addEventListener('click', onVersion);
    overwriteBtn?.addEventListener('click', onOverwrite);
    modal.classList.add('open');
  });
}

// ============================================================================
// Generation Runner
// ============================================================================

async function runGenerationBatch(targetItems) {
  if (isGenerating) return;
  const rootDir = getActiveRootDir();
  if (!rootDir) {
    showToast('Create or load an active project on Home first (generated_art/ lives inside your project).');
    return;
  }
  if (!targetItems.length) {
    showToast('Select at least one card to generate artwork.');
    return;
  }

  // Verify API key is configured first
  const keyResp = await fetch('/api/ai-art/key-status');
  const keyData = await keyResp.json().catch(() => ({}));
  if (!keyData.configured) {
    showToast('Please enter and save your Gemini API key on the left panel first.');
    document.getElementById('ai-key-input')?.focus();
    return;
  }

  // Fresh check of generated_art/ before spending any tokens
  await syncExistingGeneratedStatus();
  const colliding = targetItems.filter((it) => it.existing?.exists);
  let existingMode = 'overwrite';
  let skipUids = new Set();

  if (colliding.length > 0) {
    const decision = await promptExistingArtResolution(colliding);
    if (!decision) return;
    existingMode = decision.mode;
    skipUids = decision.skipUids || new Set();
  }

  const workList = targetItems.filter((it) => !skipUids.has(it.uid));
  targetItems.forEach((it) => {
    if (skipUids.has(it.uid)) {
      it.status = 'skipped';
      it.error_msg = '';
    }
  });

  if (!workList.length) {
    renderQueue();
    showToast(`Skipped ${skipUids.size} card(s) with existing art — 0 tokens spent.`);
    return;
  }

  saveSettings();
  isGenerating = true;
  stopRequested = false;

  const stopBtn = document.getElementById('ai-stop-btn');
  const genBtn = document.getElementById('ai-generate-btn');
  const progBox = document.getElementById('ai-progress-box');
  const progTitle = document.getElementById('ai-progress-title');
  const progCounts = document.getElementById('ai-progress-counts');
  const progBar = document.getElementById('ai-progress-bar');

  if (stopBtn) stopBtn.style.display = 'inline-flex';
  if (genBtn) genBtn.disabled = true;
  if (progBox) progBox.style.display = 'flex';

  const model = getSelectedModelId();
  const aspectRatio = document.getElementById('ai-aspect-select')?.value || '4:3';
  const excludeFrame = Boolean(document.getElementById('ai-exclude-frame-cb')?.checked);
  const autoApply = Boolean(document.getElementById('ai-auto-apply-cb')?.checked);
  const globalNote = (document.getElementById('ai-global-ref-note')?.value || '').trim();

  let generatedCount = 0;
  let errorCount = 0;

  try {
    for (let idx = 0; idx < workList.length; idx++) {
      if (stopRequested) break;
      const item = workList[idx];
      item.status = 'generating';
      item.error_msg = '';
      renderQueue();

      if (progTitle) progTitle.textContent = `Generating (${idx + 1}/${workList.length}): ${item.name}...`;
      if (progCounts) progCounts.textContent = `${idx} / ${workList.length} (${skipUids.size} skipped)`;
      if (progBar) progBar.style.width = `${Math.round((idx / workList.length) * 100)}%`;

      const combinedRefs = [
        ...item.ref_images.map((r) => r.dataUrl),
        ...globalRefs.map((r) => r.dataUrl),
      ].slice(0, 4);
      const combinedRefNote = [item.ref_note, globalNote].filter(Boolean).join(' ');

      try {
        const resp = await fetch('/api/ai-art/generate-one', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            root_dir: rootDir,
            card: {
              id: item.id,
              name: item.name,
              mana_cost: item.mana_cost,
              type_line: item.type_line,
              oracle_text: item.oracle_text,
            },
            model,
            prompt: buildCardPrompt(item),
            aspect_ratio: aspectRatio,
            exclude_card_frame: excludeFrame,
            reference_images: combinedRefs,
            reference_note: combinedRefNote,
            existing_mode: existingMode,
            apply_to_card_builder: autoApply,
          }),
        });
        const data = await resp.json().catch(() => ({}));
        if (!resp.ok) {
          throw new Error(data.detail || `HTTP ${resp.status}`);
        }
        if (data.status === 'skipped') {
          item.status = 'skipped';
        } else {
          item.status = 'done';
          item.existing = {
            exists: true,
            rel_path: data.rel_path,
            preview_url: data.preview_url,
          };
          generatedCount += 1;
        }
      } catch (err) {
        item.status = 'error';
        item.error_msg = err.message || String(err);
        errorCount += 1;
      }

      if (progBar) progBar.style.width = `${Math.round(((idx + 1) / workList.length) * 100)}%`;
      if (progCounts) progCounts.textContent = `${idx + 1} / ${workList.length}`;
      renderQueue();
    }
  } finally {
    isGenerating = false;
    stopRequested = false;
    if (stopBtn) stopBtn.style.display = 'none';
    if (genBtn) genBtn.disabled = false;
    setTimeout(() => {
      if (!isGenerating && progBox) progBox.style.display = 'none';
    }, 1200);
  }

  const parts = [`Generated ${generatedCount} artwork(s) in generated_art/`];
  if (skipUids.size) parts.push(`${skipUids.size} skipped`);
  if (errorCount) parts.push(`${errorCount} error(s)`);
  showToast(parts.join(' · '));
}

// ============================================================================
// Scryfall Search in Sidebar
// ============================================================================

async function searchScryfallCards() {
  const q = (document.getElementById('ai-sf-input')?.value || '').trim();
  const box = document.getElementById('ai-sf-results');
  if (!q || !box) return;
  box.style.display = 'flex';
  box.innerHTML = '<div style="font-size:12px; color:var(--text-muted); padding:6px;">Searching Scryfall...</div>';
  try {
    const resp = await fetch('/api/card-builder/search', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ query: q, page: 1, page_size: 25 }),
    });
    const data = await resp.json().catch(() => ({}));
    const results = data.results || data.cards || [];
    box.innerHTML = '';
    if (!results.length) {
      box.innerHTML = '<div style="font-size:12px; color:var(--text-muted); padding:6px;">No cards found on Scryfall.</div>';
      return;
    }
    results.forEach((c) => {
      const el = document.createElement('div');
      el.className = 'ai-sf-item';
      const thumb = toSameOriginThumb(c.art_crop_url || c.art_crop || c.image || '');
      el.innerHTML = `
        <img src="${escapeHtml(thumb)}" alt="" loading="lazy">
        <div style="flex:1; min-width:0;">
          <div style="font-weight:600; font-size:12px; overflow:hidden; text-overflow:ellipsis; white-space:nowrap;">${escapeHtml(c.name)}</div>
          <div style="font-size:10.5px; color:var(--text-muted); overflow:hidden; text-overflow:ellipsis; white-space:nowrap;">${escapeHtml(c.type_line || '')}</div>
        </div>
        <button type="button" class="btn btn-sm">+ Add</button>
      `;
      el.querySelector('button').addEventListener('click', () => {
        const added = upsertCardsIntoQueue([c], 'scryfall');
        showToast(added ? `Added "${c.name}" to AI Art queue.` : `"${c.name}" is already in the queue (selected).`);
      });
      box.appendChild(el);
    });
  } catch (err) {
    box.innerHTML = `<div style="font-size:12px; color:var(--danger); padding:6px;">Error querying Scryfall: ${escapeHtml(err.message)}</div>`;
  }
}

// ============================================================================
// Initialization
// ============================================================================

(async function init() {
  await refreshKeyStatus();

  const saved = loadSavedSettings();
  try {
    const resp = await fetch('/api/ai-art/presets');
    if (resp.ok) {
      const data = await resp.json();
      presets = data.presets || [];
      models = data.models || DEFAULT_MODELS_FALLBACK;
      if (data.default_prompt_template) defaultPromptTemplate = data.default_prompt_template;
    }
  } catch {}

  populateModelSelect(models, saved.model || 'gemini-2.5-flash-image');
  if (saved.customModel) {
    const cm = document.getElementById('ai-custom-model-input');
    if (cm) cm.value = saved.customModel;
  }
  if (saved.aspect) {
    const asp = document.getElementById('ai-aspect-select');
    if (asp) asp.value = saved.aspect;
  }

  const presetSel = document.getElementById('ai-preset-select');
  const styleIn = document.getElementById('ai-style-prompt');
  const tplIn = document.getElementById('ai-prompt-template');
  const activeStyleBox = document.getElementById('ai-active-style-preview');
  const activeStyleImg = document.getElementById('ai-active-style-img');
  const activeStyleEra = document.getElementById('ai-active-style-era');
  const activeStyleName = document.getElementById('ai-active-style-name');
  const activeStyleSample = document.getElementById('ai-active-style-sample');
  const styleGalleryModal = document.getElementById('ai-style-gallery-modal');
  const styleGalleryGrid = document.getElementById('ai-style-gallery-grid');

  function updateActiveStylePreview() {
    if (!activeStyleBox || !presetSel) return;
    const p = presets.find((x) => x.id === presetSel.value);
    if (!p || !p.preview_url) {
      activeStyleBox.style.display = 'none';
      return;
    }
    activeStyleBox.style.display = 'flex';
    if (activeStyleImg) activeStyleImg.src = p.preview_url;
    if (activeStyleEra) activeStyleEra.textContent = p.era || 'MTG Style';
    if (activeStyleName) activeStyleName.textContent = p.name || '';
    if (activeStyleSample) activeStyleSample.textContent = p.sample_card ? `Ref: ${p.sample_card}` : '';
  }

  function renderStyleGallery() {
    if (!styleGalleryGrid) return;
    const curId = presetSel?.value || '';
    styleGalleryGrid.innerHTML = '';
    presets.forEach((p) => {
      const card = document.createElement('div');
      card.className = 'ai-style-card' + (p.id === curId ? ' active' : '');
      const mediaHtml = p.preview_url
        ? `<img src="${escapeHtml(p.preview_url)}" alt="${escapeHtml(p.name)}" loading="lazy">`
        : `<div style="padding:12px; text-align:center;">✍️ Write your own custom art style</div>`;
      card.innerHTML = `
        <div class="ai-style-card-media">
          ${mediaHtml}
          <span class="ai-style-era-tag">${escapeHtml(p.era || 'MTG')}</span>
        </div>
        <div style="padding:8px 10px; display:flex; flex-direction:column; gap:3px;">
          <div style="font-weight:700; font-size:12px; line-height:1.3;">${escapeHtml(p.name)}</div>
          <div style="font-size:10.5px; color:var(--text-muted); overflow:hidden; text-overflow:ellipsis; white-space:nowrap;">${escapeHtml(p.sample_card || '')}</div>
        </div>
      `;
      card.addEventListener('click', () => {
        if (presetSel) {
          presetSel.value = p.id;
          presetSel.dispatchEvent(new Event('change'));
        }
        styleGalleryModal?.classList.remove('open');
      });
      styleGalleryGrid.appendChild(card);
    });
  }

  function openStyleGallery() {
    renderStyleGallery();
    styleGalleryModal?.classList.add('open');
  }

  document.getElementById('ai-open-style-gallery-btn')?.addEventListener('click', openStyleGallery);
  activeStyleBox?.addEventListener('click', openStyleGallery);
  document.getElementById('ai-sg-close')?.addEventListener('click', () => styleGalleryModal?.classList.remove('open'));
  styleGalleryModal?.addEventListener('click', (e) => { if (e.target === styleGalleryModal) styleGalleryModal.classList.remove('open'); });

  if (presetSel) {
    presetSel.innerHTML = '';
    presets.forEach((p) => {
      const opt = document.createElement('option');
      opt.value = p.id;
      opt.textContent = p.name;
      presetSel.appendChild(opt);
    });
    const initPresetId = presets.some((p) => p.id === saved.presetId) ? saved.presetId : (presets[0]?.id || 'modern_mtg');
    presetSel.value = initPresetId;
    const matched = presets.find((p) => p.id === initPresetId);
    if (styleIn) {
      styleIn.value = typeof saved.stylePrompt === 'string' && saved.stylePrompt.trim()
        ? saved.stylePrompt
        : (matched?.style_prompt || '');
    }
    updateActiveStylePreview();
    presetSel.addEventListener('change', () => {
      const p = presets.find((x) => x.id === presetSel.value);
      if (p && p.id !== 'custom' && styleIn) {
        styleIn.value = p.style_prompt;
      }
      updateActiveStylePreview();
      saveSettings();
    });
  }

  if (tplIn) {
    tplIn.value = saved.promptTemplate || defaultPromptTemplate;
    tplIn.addEventListener('change', saveSettings);
  }
  styleIn?.addEventListener('change', saveSettings);

  if (typeof saved.excludeFrame === 'boolean') {
    document.getElementById('ai-exclude-frame-cb').checked = saved.excludeFrame;
  }
  if (typeof saved.autoApply === 'boolean') {
    document.getElementById('ai-auto-apply-cb').checked = saved.autoApply;
  }

  document.getElementById('ai-reset-template-btn')?.addEventListener('click', () => {
    if (tplIn) tplIn.value = defaultPromptTemplate;
    saveSettings();
    showToast('Default prompt template restored.');
  });

  document.getElementById('ai-model-select')?.addEventListener('change', (e) => {
    const wrap = document.getElementById('ai-custom-model-wrap');
    if (wrap) wrap.style.display = e.target.value === '__custom__' ? 'block' : 'none';
    saveSettings();
  });
  document.getElementById('ai-custom-model-input')?.addEventListener('change', saveSettings);
  document.getElementById('ai-aspect-select')?.addEventListener('change', saveSettings);
  document.getElementById('ai-exclude-frame-cb')?.addEventListener('change', saveSettings);
  document.getElementById('ai-auto-apply-cb')?.addEventListener('change', saveSettings);

  // Key Vault events
  const keyIn = document.getElementById('ai-key-input');
  document.getElementById('ai-key-eye-btn')?.addEventListener('click', () => {
    if (!keyIn) return;
    keyIn.type = keyIn.type === 'password' ? 'text' : 'password';
  });

  document.getElementById('ai-key-save-btn')?.addEventListener('click', async () => {
    const val = (keyIn?.value || '').trim();
    if (!val) return showToast('Paste your Gemini API key first.');
    const resp = await fetch('/api/ai-art/key', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ api_key: val }),
    });
    const data = await resp.json().catch(() => ({}));
    if (!resp.ok) return showToast(data.detail || 'Error saving API key');
    if (keyIn) {
      keyIn.value = '';
      keyIn.type = 'password';
    }
    await refreshKeyStatus();
    showToast(`Gemini API key encrypted & saved locally (${data.masked}).`);
  });

  document.getElementById('ai-key-test-btn')?.addEventListener('click', async () => {
    const typed = (keyIn?.value || '').trim();
    setGlobalLoading(true, 'Verifying Gemini API key...');
    try {
      const resp = await fetch('/api/ai-art/test-key', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(typed ? { api_key: typed } : {}),
      });
      const data = await resp.json().catch(() => ({}));
      if (!resp.ok) throw new Error(data.detail || `HTTP ${resp.status}`);
      if (Array.isArray(data.image_models) && data.image_models.length) {
        populateModelSelect(data.image_models, getSelectedModelId());
      }
      showToast('Gemini API key is valid and ready!');
    } catch (err) {
      showToast(`API key check failed: ${err.message}`);
    } finally {
      setGlobalLoading(false);
    }
  });

  document.getElementById('ai-key-clear-btn')?.addEventListener('click', async () => {
    if (!confirm('Remove the stored Gemini API key from this computer?')) return;
    await fetch('/api/ai-art/key', { method: 'DELETE' });
    await refreshKeyStatus();
    showToast('Stored Gemini API key removed.');
  });

  // Card Sources
  document.getElementById('ai-load-cb-all-btn')?.addEventListener('click', () => importFromCardBuilder(false));
  document.getElementById('ai-load-cb-notready-btn')?.addEventListener('click', () => importFromCardBuilder(true));
  document.getElementById('ai-sf-btn')?.addEventListener('click', searchScryfallCards);
  document.getElementById('ai-sf-input')?.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') searchScryfallCards();
  });

  // Global Reference Photos
  const globalRefInput = document.getElementById('ai-global-ref-input');
  document.getElementById('ai-global-ref-btn')?.addEventListener('click', () => globalRefInput?.click());
  globalRefInput?.addEventListener('change', async () => {
    const files = [...(globalRefInput.files || [])];
    globalRefInput.value = '';
    for (const f of files.slice(0, 3)) {
      try {
        const dataUrl = await fileToResizedDataUrl(f);
        globalRefs.push({ name: f.name, dataUrl });
      } catch (err) {
        showToast(`Could not load photo ${f.name}: ${err.message}`);
      }
    }
    renderGlobalRefStrip();
  });

  // Queue Toolbar
  document.getElementById('ai-select-all-btn')?.addEventListener('click', () => {
    visibleQueueItems().forEach((q) => { q.selected = true; });
    renderQueue();
  });
  document.getElementById('ai-deselect-all-btn')?.addEventListener('click', () => {
    visibleQueueItems().forEach((q) => { q.selected = false; });
    renderQueue();
  });
  document.getElementById('ai-select-missing-btn')?.addEventListener('click', () => {
    queue.forEach((q) => { q.selected = !q.existing?.exists; });
    renderQueue();
  });
  document.getElementById('ai-clear-queue-btn')?.addEventListener('click', () => {
    if (!queue.length) return;
    queue = [];
    renderQueue();
  });
  document.getElementById('ai-filter-input')?.addEventListener('input', renderQueue);
  document.getElementById('ai-status-filter')?.addEventListener('change', renderQueue);

  document.getElementById('ai-generate-btn')?.addEventListener('click', () => {
    const selected = queue.filter((q) => q.selected);
    runGenerationBatch(selected);
  });
  document.getElementById('ai-stop-btn')?.addEventListener('click', () => {
    stopRequested = true;
    showToast('Stopping after the current card finishes...');
  });

  document.getElementById('ai-apply-all-existing-btn')?.addEventListener('click', async () => {
    const rootDir = getActiveRootDir();
    if (!rootDir) return showToast('Select or create a project on Home first.');
    const withArt = queue.filter((q) => q.existing?.exists && q.existing?.rel_path);
    if (!withArt.length) return showToast('No generated_art/ images found for the cards in the queue yet.');
    const resp = await fetch('/api/ai-art/apply-to-card-builder', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        root_dir: rootDir,
        items: withArt.map((q) => ({ card_id: q.id, name: q.name, rel_path: q.existing.rel_path })),
      }),
    });
    const data = await resp.json().catch(() => ({}));
    showToast(`Applied generated art to ${data.updated_count || 0} matching card(s) in Card Builder.`);
  });

  // Preview Lightbox close
  const prevModal = document.getElementById('ai-preview-modal');
  document.getElementById('ai-preview-close')?.addEventListener('click', () => prevModal?.classList.remove('open'));
  prevModal?.addEventListener('click', (e) => { if (e.target === prevModal) prevModal.classList.remove('open'); });

  // Auto-populate queue from active project's Card Builder if loaded
  if (getActiveRootDir()) {
    try {
      const ws = await loadActiveWorkspaceState();
      const cbCards = ws?.card_builder?.cards;
      if (Array.isArray(cbCards) && cbCards.length) {
        upsertCardsIntoQueue(cbCards, 'card_builder');
      } else {
        renderQueue();
      }
    } catch {
      renderQueue();
    }
  } else {
    renderQueue();
  }
})();
