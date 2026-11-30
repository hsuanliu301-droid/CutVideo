import {
  state,
  TRANSITIONS,
  roundSec,
  formatTime,
  showToast,
  cloneClipData,
  ensureMainClipsTimelineStarts,
  normalizeMainClipsOrderAndOverlap,
  getTotalDuration,
  pushUndo
} from './state.js';
import { scheduleAutoSaveDraft } from './storage.js';
import { renderFrame } from './renderer.js';

let timelineHooks = {
  togglePlay: () => {},
  seekTo: () => {},
  requestVideoSeek: () => {},
  syncVideoElements: () => {},
  createClonedVideoElement: () => null,
  ensureAudioNode: () => null,
  renderDrawer: () => {},
  updateTabsUI: () => {},
  setDrawerCollapsed: () => {},
  addNewSubtitle: () => {}
};

export function registerTimelineHooks(hooks) {
  Object.assign(timelineHooks, hooks);
}

let activeTrim = null;
let multiDragState = null;
let longPressTimer = null;
let reorderState = null;
let isDraggingTimeline = false;
let timelineWasDragged = false;
let dragStartX = 0;
let dragStartScrollLeft = 0;
let marqueeSelectState = null;

export function getActiveTrim() { return activeTrim; }
export function getReorderState() { return reorderState; }

function cancelLongPress() {
  if (longPressTimer) {
    clearTimeout(longPressTimer);
    longPressTimer = null;
  }
}

export function setMarqueeMode(enabled) {
  state.marqueeMode = Boolean(enabled);
  const btn = document.getElementById('toggleMarqueeBtn');
  const area = document.getElementById('timelineScroll');
  if (btn) {
    btn.textContent = state.marqueeMode ? '✚ 框選模式:開' : '⬚ 框選模式:關';
    btn.classList.toggle('marquee-active', state.marqueeMode);
  }
  if (area) {
    area.classList.toggle('marquee-mode', state.marqueeMode);
  }
}

export function getAllTimelineEntities() {
  ensureMainClipsTimelineStarts();
  const list = [];
  state.clips.forEach(c => list.push({ id: c.id, kind: 'main', item: c, trackId: 'main' }));
  state.pipTracks.forEach(tr => tr.clips.forEach(p => list.push({ id: p.id, kind: 'pip', item: p, trackId: tr.id })));
  state.audioClips.forEach(a => list.push({ id: a.id, kind: 'audio', item: a, trackId: 'audio' }));
  state.subtitles.forEach(s => list.push({ id: s.id, kind: 'sub', item: s, trackId: 'sub' }));
  return list;
}

export function findTimelineEntityById(id) {
  if (!id) return null;
  return getAllTimelineEntities().find(e => e.id === id) || null;
}

export function expandSelectionWithLinkedGroups(baseIds) {
  const all = getAllTimelineEntities();
  const idSet = new Set(baseIds.filter(Boolean));
  const groupIds = new Set();
  all.forEach(ent => {
    if (idSet.has(ent.id) && ent.item.groupId) groupIds.add(ent.item.groupId);
  });
  if (groupIds.size > 0) {
    all.forEach(ent => {
      if (ent.item.groupId && groupIds.has(ent.item.groupId)) idSet.add(ent.id);
    });
  }
  return Array.from(idSet);
}

export function getCurrentEffectiveSelectedIds() {
  if (state.multiSelectedIds && state.multiSelectedIds.length > 0) {
    const allIds = new Set(getAllTimelineEntities().map(e => e.id));
    const valid = state.multiSelectedIds.filter(id => allIds.has(id));
    if (valid.length > 0) return expandSelectionWithLinkedGroups(valid);
  }
  let primaryId = null;
  if (state.lastSelectedType === 'sub' && state.selectedSubId) primaryId = state.selectedSubId;
  else if (state.lastSelectedType === 'audio' && state.selectedAudioId) primaryId = state.selectedAudioId;
  else if ((state.lastSelectedType === 'pip' || state.lastSelectedType === 'clip') && state.selectedClipId) primaryId = state.selectedClipId;
  return primaryId ? expandSelectionWithLinkedGroups([primaryId]) : [];
}

export function updateDeleteButtonLabel() {
  const btn = document.getElementById('deleteSelectedBtn');
  if (!btn) return;
  const effectiveIds = getCurrentEffectiveSelectedIds();
  if (effectiveIds.length > 1) {
    btn.innerHTML = `🗑️ 刪除(${effectiveIds.length})`;
    return;
  }
  if (state.lastSelectedType === 'sub' && state.selectedSubId) btn.innerHTML = '🗑️ 刪字幕';
  else if (state.lastSelectedType === 'audio' && state.selectedAudioId) btn.innerHTML = '🗑️ 刪音軌';
  else if (state.lastSelectedType === 'pip') btn.innerHTML = '🗑️ 刪畫中畫';
  else btn.innerHTML = '🗑️ 刪片段';
}

export function updateGroupButtonUI() {
  const btn = document.getElementById('groupLinkBtn');
  if (!btn) return;
  const ids = getCurrentEffectiveSelectedIds();
  const entities = ids.map(id => findTimelineEntityById(id)).filter(Boolean);
  const groupSet = new Set(entities.map(e => e.item.groupId).filter(Boolean));

  btn.classList.remove('group-ready', 'group-linked');
  if (entities.length >= 2 && groupSet.size === 1 && entities.every(e => e.item.groupId === Array.from(groupSet)[0])) {
    btn.innerHTML = `🔓 解除群組 (${entities.length})`;
    btn.classList.add('group-linked');
  } else if (entities.length >= 2) {
    btn.innerHTML = `🔗 鎖定群組 (${entities.length})`;
    btn.classList.add('group-ready');
  } else if (entities.length === 1 && entities[0].item.groupId) {
    btn.innerHTML = '🔓 解除群組';
    btn.classList.add('group-linked');
  } else {
    btn.innerHTML = '🔗 群組/連結';
  }
}

export function toggleGroupLinkSelection() {
  const ids = getCurrentEffectiveSelectedIds();
  const entities = ids.map(id => findTimelineEntityById(id)).filter(Boolean);
  if (entities.length === 0) {
    return showToast('請先開啟「框選模式」（或按住 Shift 點選）多個素材');
  }

  const groupSet = new Set(entities.map(e => e.item.groupId).filter(Boolean));
  const isAlreadySingleLinkedGroup = entities.length >= 2 && groupSet.size === 1 && entities.every(e => e.item.groupId === Array.from(groupSet)[0]);

  if (isAlreadySingleLinkedGroup || (entities.length === 1 && entities[0].item.groupId)) {
    pushUndo();
    const targetGid = Array.from(groupSet)[0];
    getAllTimelineEntities().forEach(ent => {
      if (ent.item.groupId === targetGid) ent.item.groupId = null;
    });
    updateGroupButtonUI();
    renderTimeline();
    scheduleAutoSaveDraft();
    showToast('已解除群組連動，各素材可獨立移動 🔓');
    return;
  }

  if (entities.length < 2) {
    return showToast('請至少框選或 Shift 多選 2 個以上素材再鎖定群組 🔗');
  }

  pushUndo();
  const newGroupId = 'grp-' + Date.now() + '-' + Math.random().toString(36).slice(2, 6);
  entities.forEach(ent => { ent.item.groupId = newGroupId; });
  state.multiSelectedIds = entities.map(e => e.id);
  if (state.marqueeMode) setMarqueeMode(false);
  updateGroupButtonUI();
  renderTimeline();
  scheduleAutoSaveDraft();
  showToast(`已將 ${entities.length} 個素材鎖定為群組連動 🔗`);
}

export function collectSnapTargetsMulti(excludeSet) {
  ensureMainClipsTimelineStarts();
  const points = new Set([0, roundSec(state.currentTime)]);
  state.clips.forEach(c => {
    if (excludeSet.has(c.id)) return;
    const s = c.start || 0;
    points.add(roundSec(s));
    points.add(roundSec(s + c.duration));
  });
  state.pipTracks.forEach(tr => {
    tr.clips.forEach(p => {
      if (excludeSet.has(p.id)) return;
      points.add(roundSec(p.start || 0));
      points.add(roundSec((p.start || 0) + p.duration));
    });
  });
  state.audioClips.forEach(a => {
    if (excludeSet.has(a.id)) return;
    points.add(roundSec(a.start || 0));
    points.add(roundSec((a.start || 0) + a.duration));
  });
  state.subtitles.forEach(s => {
    if (excludeSet.has(s.id)) return;
    points.add(roundSec(s.start));
    points.add(roundSec(s.start + s.duration));
  });
  return Array.from(points);
}

export function collectSnapTargets(excludeId = null) {
  return collectSnapTargetsMulti(new Set(excludeId ? [excludeId] : []));
}

export function snapTimeValue(rawSec, excludeId = null) {
  const clamped = Math.max(0, rawSec);
  if (!state.snapEnabled || state.snapThresholdPx <= 0) return roundSec(clamped);
  const thresholdSec = state.snapThresholdPx / state.pxPerSec;
  const targets = collectSnapTargets(excludeId);
  let bestTarget = clamped;
  let minDiff = thresholdSec;
  for (const t of targets) {
    const diff = Math.abs(clamped - t);
    if (diff <= minDiff) { minDiff = diff; bestTarget = t; }
  }
  return roundSec(bestTarget);
}

function computeGroupDeltaWithSnapAndBoundary(rawDeltaSec, leadOrigStart, leadDuration, memberEntries) {
  let minMemberOrigStart = Infinity;
  const excludeIds = new Set();
  memberEntries.forEach(m => {
    if (m.origStart < minMemberOrigStart) minMemberOrigStart = m.origStart;
    excludeIds.add(m.id);
  });
  if (!isFinite(minMemberOrigStart)) minMemberOrigStart = 0;

  const minAllowedDelta = roundSec(-minMemberOrigStart);
  let delta = roundSec(Math.max(minAllowedDelta, rawDeltaSec));

  if (state.snapEnabled && state.snapThresholdPx > 0) {
    const thresholdSec = state.snapThresholdPx / state.pxPerSec;
    const targets = collectSnapTargetsMulti(excludeIds);
    const leadStartAfter = leadOrigStart + delta;
    const leadEndAfter = leadStartAfter + leadDuration;

    let bestSnapDelta = delta;
    let minDiff = thresholdSec;

    for (const t of targets) {
      const diffStart = Math.abs(leadStartAfter - t);
      if (diffStart <= minDiff) {
        const candidate = roundSec(t - leadOrigStart);
        if (candidate >= minAllowedDelta) {
          minDiff = diffStart;
          bestSnapDelta = candidate;
        }
      }
      const diffEnd = Math.abs(leadEndAfter - t);
      if (diffEnd <= minDiff) {
        const candidate = roundSec(t - (leadOrigStart + leadDuration));
        if (candidate >= minAllowedDelta) {
          minDiff = diffEnd;
          bestSnapDelta = candidate;
        }
      }
    }
    delta = bestSnapDelta;
  }

  return roundSec(Math.max(minAllowedDelta, delta));
}

function formatClipLabel(clip, prefix = '') {
  const trimTag = (clip.trimStart || 0) > 0.05 ? ` [裁${(clip.trimStart).toFixed(1)}s]` : '';
  const speedTag = Math.abs(clip.speed - 1.0) > 0.01 ? ` ${clip.speed > 1 ? '⚡' : '🐢'}${clip.speed}x` : '';
  const muteTag = clip.muted ? ' 🔇' : (Math.abs((clip.audioGain ?? 1) - 1) > 0.05 ? ` 🔊${Math.round(clip.audioGain * 100)}%` : '');
  return `${prefix}${clip.name}${muteTag}${speedTag}${trimTag} (${clip.duration.toFixed(1)}s)`;
}

function formatAudioClipLabel(aClip) {
  const trimTag = (aClip.trimStart || 0) > 0.05 ? ` [裁${(aClip.trimStart).toFixed(1)}s]` : '';
  const muteTag = aClip.muted ? '🔇' : (aClip.isAI ? `🎙️ ${Math.round((aClip.gain ?? 1) * 100)}%` : `🎵 ${Math.round((aClip.gain ?? 1) * 100)}%`);
  const srcTag = aClip.fromVideo ? '[影轉音] ' : '';
  return `${muteTag} ${srcTag}${aClip.name}${trimTag} (${aClip.duration.toFixed(1)}s)`;
}

function attachTrimEvents(handleEl, type, item, edge, blockEl, labelEl, isPip = false) {
  handleEl.addEventListener('pointerdown', (e) => {
    e.stopPropagation(); e.preventDefault(); cancelLongPress();
    if (state.isPlaying) timelineHooks.togglePlay(false);
    pushUndo();
    handleEl.setPointerCapture(e.pointerId); handleEl.classList.add('active');
    activeTrim = { type, isPip, item, edge, startX: e.clientX, origTrimStart: item.trimStart || 0, origStart: item.start || 0, origDur: item.duration, handleEl, blockEl, labelEl };
    if ((type === 'clip' || type === 'pip') && item.mediaEl?.tagName === 'VIDEO') {
      timelineHooks.requestVideoSeek(item.mediaEl, edge === 'left' ? (item.trimStart || 0) : (item.trimStart || 0) + item.duration * item.speed - 0.02);
    }
    renderFrame();
  });

  handleEl.addEventListener('pointermove', (e) => {
    if (!activeTrim || activeTrim.handleEl !== handleEl) return;
    e.stopPropagation();
    const rawDeltaSec = (e.clientX - activeTrim.startX) / state.pxPerSec;

    if (activeTrim.type === 'clip' || activeTrim.type === 'pip') {
      const maxTotal = item.maxDuration || 120, spd = item.speed || 1.0;
      if (edge === 'left') {
        if (isPip) {
          const targetStart = snapTimeValue(activeTrim.origStart + rawDeltaSec, item.id);
          const clampedDelta = Math.max(-activeTrim.origStart, Math.min(activeTrim.origDur - 0.2, targetStart - activeTrim.origStart));
          item.start = roundSec(activeTrim.origStart + clampedDelta);
          item.trimStart = roundSec(Math.max(0, activeTrim.origTrimStart + clampedDelta * spd));
          item.duration = roundSec(activeTrim.origDur - clampedDelta);
        } else {
          const targetStart = snapTimeValue(activeTrim.origStart + rawDeltaSec, item.id);
          const minStart = Math.max(0, activeTrim.origStart - (activeTrim.origTrimStart / spd));
          const maxStart = activeTrim.origStart + activeTrim.origDur - 0.2;
          const clampedStart = roundSec(Math.max(minStart, Math.min(maxStart, targetStart)));
          const delta = roundSec(clampedStart - activeTrim.origStart);
          item.start = clampedStart;
          item.trimStart = roundSec(Math.max(0, activeTrim.origTrimStart + delta * spd));
          item.duration = roundSec(activeTrim.origDur - delta);
        }
        if (item.mediaEl?.tagName === 'VIDEO') timelineHooks.requestVideoSeek(item.mediaEl, item.trimStart);
      } else {
        const maxAvailDur = item.mediaType === 'image' ? 120 : Math.max(0.2, (maxTotal - (item.trimStart || 0)) / spd);
        const targetEnd = snapTimeValue(activeTrim.origStart + activeTrim.origDur + rawDeltaSec, item.id);
        item.duration = roundSec(Math.max(0.2, Math.min(maxAvailDur, targetEnd - (item.start || 0))));
        if (item.mediaEl?.tagName === 'VIDEO') timelineHooks.requestVideoSeek(item.mediaEl, (item.trimStart || 0) + item.duration * spd - 0.02);
      }
      if (blockEl) {
        blockEl.style.left = Math.round((item.start || 0) * state.pxPerSec) + 'px';
        blockEl.style.width = Math.round(item.duration * state.pxPerSec) + 'px';
      }
      if (labelEl) labelEl.textContent = formatClipLabel(item);
      renderFrame();
    } else if (activeTrim.type === 'audio') {
      const maxTotal = item.maxDuration || 300;
      if (edge === 'left') {
        const targetStart = snapTimeValue(activeTrim.origStart + rawDeltaSec, item.id);
        const clampedDelta = roundSec(Math.max(-Math.min(activeTrim.origStart, activeTrim.origTrimStart), Math.min(activeTrim.origDur - 0.2, targetStart - activeTrim.origStart)));
        item.start = roundSec(Math.max(0, activeTrim.origStart + clampedDelta));
        item.trimStart = roundSec(Math.max(0, activeTrim.origTrimStart + clampedDelta));
        item.duration = roundSec(activeTrim.origDur - clampedDelta);
      } else {
        const targetEnd = snapTimeValue(activeTrim.origStart + activeTrim.origDur + rawDeltaSec, item.id);
        item.duration = roundSec(Math.max(0.2, Math.min(Math.max(0.2, maxTotal - (item.trimStart || 0)), targetEnd - item.start)));
      }
      if (blockEl) { blockEl.style.left = Math.round((item.start || 0) * state.pxPerSec) + 'px'; blockEl.style.width = Math.round(item.duration * state.pxPerSec) + 'px'; }
      if (labelEl) labelEl.textContent = formatAudioClipLabel(item);
      renderFrame();
    } else if (activeTrim.type === 'sub') {
      if (edge === 'right') {
        item.duration = roundSec(Math.max(0.3, snapTimeValue(activeTrim.origStart + activeTrim.origDur + rawDeltaSec, item.id) - item.start));
      } else {
        const targetStart = snapTimeValue(activeTrim.origStart + rawDeltaSec, item.id);
        const shift = roundSec(Math.max(-activeTrim.origStart, Math.min(activeTrim.origDur - 0.3, targetStart - activeTrim.origStart)));
        item.start = roundSec(activeTrim.origStart + shift);
        item.duration = roundSec(activeTrim.origDur - shift);
      }
      if (blockEl) { blockEl.style.left = Math.round(item.start * state.pxPerSec) + 'px'; blockEl.style.width = Math.round(item.duration * state.pxPerSec) + 'px'; }
      if (labelEl) labelEl.textContent = `${item.orientation === 'vertical' ? '[直]' : '[橫]'} ${item.text} (${item.duration.toFixed(1)}s)`;
      renderFrame();
    }
  });

  const finishTrim = (e) => {
    if (!activeTrim || activeTrim.handleEl !== handleEl) return;
    e.stopPropagation(); handleEl.classList.remove('active');
    if (activeTrim.type === 'clip' && !activeTrim.isPip) normalizeMainClipsOrderAndOverlap();
    activeTrim = null;
    showToast(`已精準裁切長度：${item.duration.toFixed(2)} 秒`);
    renderTimeline();
    timelineHooks.renderDrawer();
    timelineHooks.syncVideoElements(true);
    renderFrame();
    scheduleAutoSaveDraft();
  };
  handleEl.addEventListener('pointerup', finishTrim);
  handleEl.addEventListener('pointercancel', finishTrim);
}

function selectSingleOrShiftEntity(e, ent) {
  if (e.shiftKey) {
    const cur = new Set(getCurrentEffectiveSelectedIds());
    if (cur.has(ent.id)) {
      if (ent.item.groupId) {
        getAllTimelineEntities().forEach(x => { if (x.item.groupId === ent.item.groupId) cur.delete(x.id); });
      } else {
        cur.delete(ent.id);
      }
    } else {
      cur.add(ent.id);
    }
    state.multiSelectedIds = expandSelectionWithLinkedGroups(Array.from(cur));
  } else {
    state.multiSelectedIds = expandSelectionWithLinkedGroups([ent.id]);
  }

  if (ent.kind === 'main') {
    state.selectedClipId = ent.id;
    state.lastSelectedType = 'clip';
  } else if (ent.kind === 'pip') {
    state.selectedClipId = ent.id;
    state.lastSelectedType = 'pip';
  } else if (ent.kind === 'audio') {
    state.selectedAudioId = ent.id;
    state.lastSelectedType = 'audio';
    state.activeTab = 'audio';
    timelineHooks.updateTabsUI();
  } else if (ent.kind === 'sub') {
    state.selectedSubId = ent.id;
    state.lastSelectedType = 'sub';
    state.activeTab = 'text';
    timelineHooks.setDrawerCollapsed(false);
    timelineHooks.updateTabsUI();
  }
  updateDeleteButtonLabel();
  updateGroupButtonUI();
}

function beginEntityMultiOrGroupDrag(e, leadEnt) {
  if (e.target.closest('.trim-handle') || e.target.closest('.eye-btn') || e.target.closest('.trans-node') || activeTrim || reorderState) return;
  e.stopPropagation();
  if (state.isPlaying) timelineHooks.togglePlay(false);

  const prevEffective = getCurrentEffectiveSelectedIds();
  if (!e.shiftKey && !prevEffective.includes(leadEnt.id)) {
    state.multiSelectedIds = expandSelectionWithLinkedGroups([leadEnt.id]);
  } else if (e.shiftKey) {
    selectSingleOrShiftEntity(e, leadEnt);
  }

  if (leadEnt.kind === 'main') { state.selectedClipId = leadEnt.id; state.lastSelectedType = 'clip'; }
  else if (leadEnt.kind === 'pip') { state.selectedClipId = leadEnt.id; state.lastSelectedType = 'pip'; }
  else if (leadEnt.kind === 'audio') { state.selectedAudioId = leadEnt.id; state.lastSelectedType = 'audio'; }
  else if (leadEnt.kind === 'sub') { state.selectedSubId = leadEnt.id; state.lastSelectedType = 'sub'; }

  const memberIds = getCurrentEffectiveSelectedIds();
  const memberEntries = memberIds.map(id => {
    const found = findTimelineEntityById(id);
    if (!found) return null;
    return {
      id: found.id,
      kind: found.kind,
      item: found.item,
      origStart: found.item.start || 0,
      duration: found.item.duration || 1
    };
  }).filter(Boolean);

  const leadMember = memberEntries.find(m => m.id === leadEnt.id) || memberEntries[0];

  multiDragState = {
    leadId: leadEnt.id,
    leadOrigStart: leadMember ? leadMember.origStart : (leadEnt.item.start || 0),
    leadDuration: leadMember ? leadMember.duration : (leadEnt.item.duration || 1),
    startX: e.clientX,
    startY: e.clientY,
    moved: false,
    undoPushed: false,
    memberEntries
  };

  if (memberEntries.length === 1 && (leadEnt.kind === 'main' || leadEnt.kind === 'pip')) {
    startClipLongPress(e, leadEnt.item, leadEnt.kind, leadEnt.trackId);
  }
}

function startClipLongPress(e, clip, sourceType, sourceTrackId = null) {
  if (e.target.closest('.trim-handle') || e.target.closest('.eye-btn') || activeTrim) return;
  cancelLongPress();
  const startX = e.clientX, startY = e.clientY;
  const timelineScroll = document.getElementById('timelineScroll');
  longPressTimer = setTimeout(() => {
    if (multiDragState && multiDragState.moved) return;
    multiDragState = null;
    isDraggingTimeline = false;
    if (timelineScroll) timelineScroll.classList.remove('grabbing');
    if (sourceType === 'main' && timelineScroll) timelineScroll.scrollLeft = 0;
    pushUndo();
    reorderState = { clipId: clip.id, sourceType, sourceTrackId, startX, startY, origStart: clip.start || 0 };
    if (sourceType === 'main') {
      state.selectedClipId = clip.id; state.lastSelectedType = 'clip';
      if (clip.mediaEl?.tagName === 'VIDEO') timelineHooks.requestVideoSeek(clip.mediaEl, clip.trimStart || 0);
      showToast(`全局縮略排序（共 ${state.clips.length} 段）：左右拖改順序，往上拖轉畫中畫 ↔️↕️`);
    } else {
      state.selectedClipId = clip.id; state.lastSelectedType = 'pip';
      showToast('已啟動畫中畫跨軌模式：往上/下拖可切換軌道層級 ↕️');
    }
    updateDeleteButtonLabel();
    if (navigator.vibrate) navigator.vibrate(25);
    renderTimeline(); renderFrame();
  }, 480);
}

function createTrackHeaderControl(labelText, labelColor, isVisible, onToggle) {
  const wrap = document.createElement('div'); wrap.className = 'track-controls';
  const eyeBtn = document.createElement('button'); eyeBtn.type = 'button'; eyeBtn.className = 'eye-btn';
  eyeBtn.textContent = isVisible ? '👁️' : '🙈';
  eyeBtn.onclick = (e) => { e.stopPropagation(); onToggle(); };
  const badge = document.createElement('span'); badge.className = 'track-badge'; badge.style.color = labelColor; badge.textContent = labelText;
  wrap.appendChild(eyeBtn); wrap.appendChild(badge);
  return wrap;
}

function appendGroupBadgeIfNeeded(el, item) {
  if (item && item.groupId) {
    const badge = document.createElement('span');
    badge.className = 'group-chain-badge';
    badge.textContent = '🔗';
    badge.title = '已鎖定為群組連動（點擊「🔓 解除群組」可分開）';
    el.appendChild(badge);
  }
}

export function renderTimeline() {
  const timelineScroll = document.getElementById('timelineScroll');
  if (!timelineScroll) return;
  ensureMainClipsTimelineStarts();
  const isCompactMainReorder = Boolean(reorderState && reorderState.sourceType === 'main');
  timelineScroll.classList.toggle('compact-reorder-mode', isCompactMainReorder);
  const pps = state.pxPerSec, total = getTotalDuration(), displaySec = Math.max(total + 15, 20), totalPx = Math.round(displaySec * pps);
  const timelineInner = document.getElementById('timelineInner');
  timelineInner.style.width = !isCompactMainReorder ? `calc(${totalPx}px + 100vw)` : '100%';

  const effectiveSelectedSet = new Set(getCurrentEffectiveSelectedIds());
  const showMultiHighlight = effectiveSelectedSet.size > 1;

  const ruler = document.getElementById('ruler');
  ruler.style.width = totalPx + 'px'; ruler.innerHTML = '';
  const step = pps < 25 ? 5 : (pps < 40 ? 2 : (pps > 110 ? 0.5 : 1));
  for (let s = 0; s <= Math.ceil(displaySec); s += step) {
    const mark = document.createElement('div'); mark.style.position = 'absolute'; mark.style.left = Math.round(s * pps) + 'px';
    mark.textContent = Number.isInteger(s) ? `${s}s` : `${s.toFixed(1)}s`;
    ruler.appendChild(mark);
  }

  const sidebar = document.getElementById('trackSidebarOverlay'); sidebar.innerHTML = '';
  const container = document.getElementById('tracksContainer'); container.innerHTML = '';

  state.pipTracks.forEach((pTrack, tIdx) => {
    const isVis = pTrack.visible !== false;
    sidebar.appendChild(createTrackHeaderControl(`頂層${tIdx + 1}`, '#d8b4fe', isVis, () => {
      pushUndo(); pTrack.visible = !isVis; renderTimeline(); timelineHooks.syncVideoElements(true); renderFrame(); scheduleAutoSaveDraft();
    }));
    const row = document.createElement('div'); row.className = 'track-row pip-track' + (isVis ? '' : ' track-hidden');
    row.dataset.trackKind = 'pip'; row.dataset.trackId = pTrack.id;
    if (pTrack.clips.length === 0) {
      const hint = document.createElement('div'); hint.className = 'empty-track-hint';
      hint.textContent = `＋ 匯入畫中畫素材（或長按下方影片往上拖至此層）`;
      hint.onclick = (e) => { e.stopPropagation(); if (!timelineWasDragged) { window._targetPipTrackId = pTrack.id; document.getElementById('pipFileInput').click(); } };
      row.appendChild(hint);
    } else {
      pTrack.clips.forEach(pClip => {
        const isSel = pClip.id === state.selectedClipId && state.lastSelectedType === 'pip';
        const isMulti = showMultiHighlight && effectiveSelectedSet.has(pClip.id);
        const el = document.createElement('div');
        el.className = 'clip-block pip-clip' + (isSel ? ' selected' : '') + (isMulti ? ' multi-selected' : '') + (reorderState?.clipId === pClip.id ? ' reordering' : '');
        el.dataset.clipId = pClip.id;
        el.dataset.entityId = pClip.id;
        el.style.left = Math.round((pClip.start || 0) * pps) + 'px'; el.style.width = Math.round(pClip.duration * pps) + 'px';
        const lh = document.createElement('div'); lh.className = 'trim-handle left';
        const lb = document.createElement('span'); lb.className = 'clip-label'; lb.textContent = formatClipLabel(pClip);
        const rh = document.createElement('div'); rh.className = 'trim-handle right';
        attachTrimEvents(lh, 'pip', pClip, 'left', el, lb, true); attachTrimEvents(rh, 'pip', pClip, 'right', el, lb, true);
        el.appendChild(lh); el.appendChild(lb); el.appendChild(rh);
        appendGroupBadgeIfNeeded(el, pClip);
        el.addEventListener('pointerdown', (e) => beginEntityMultiOrGroupDrag(e, { id: pClip.id, kind: 'pip', item: pClip, trackId: pTrack.id }));
        (pClip.keyframes || []).forEach(kf => { const d = document.createElement('div'); d.className = 'kf-diamond'; d.style.left = Math.round(kf.t * pps) + 'px'; el.appendChild(d); });
        row.appendChild(el);
      });
    }
    container.appendChild(row);
  });

  const isMainVis = state.trackVisibility.main !== false;
  sidebar.appendChild(createTrackHeaderControl('主軌', '#93c5fd', isMainVis, () => {
    pushUndo(); state.trackVisibility.main = !isMainVis; renderTimeline(); timelineHooks.syncVideoElements(true); renderFrame(); scheduleAutoSaveDraft();
  }));
  const vTrack = document.createElement('div'); vTrack.id = 'mainVideoTrack';
  vTrack.className = 'track-row main-track' + (isMainVis ? '' : ' track-hidden'); vTrack.dataset.trackKind = 'main';
  if (state.clips.length === 0) {
    const emptyBtn = document.createElement('div'); emptyBtn.className = 'empty-track-hint'; emptyBtn.textContent = '＋ 點此匯入主影片／圖片';
    emptyBtn.onclick = (e) => { e.stopPropagation(); if (!timelineWasDragged) document.getElementById('videoFileInput').click(); };
    vTrack.appendChild(emptyBtn);
  } else {
    const availW = Math.max(240, timelineScroll.clientWidth - 88);
    const compactW = Math.max(46, Math.min(92, Math.floor((availW - (state.clips.length - 1) * 8) / state.clips.length)));
    state.clips.forEach((clip, idx) => {
      const isSel = clip.id === state.selectedClipId && state.lastSelectedType === 'clip';
      const isMulti = showMultiHighlight && effectiveSelectedSet.has(clip.id);
      const el = document.createElement('div');
      if (isCompactMainReorder) {
        el.className = 'clip-block compact-card' + (reorderState?.clipId === clip.id ? ' reordering' : '');
        el.dataset.clipId = clip.id; el.style.width = compactW + 'px';
        el.innerHTML = `<span class="compact-num">#${idx + 1}</span><span class="compact-sub">${clip.duration.toFixed(1)}s</span>`;
      } else {
        el.className = 'clip-block main-abs' + (isSel ? ' selected' : '') + (isMulti ? ' multi-selected' : '') + (reorderState?.clipId === clip.id ? ' reordering' : '');
        el.dataset.clipId = clip.id;
        el.dataset.entityId = clip.id;
        el.style.left = Math.round((clip.start || 0) * pps) + 'px';
        el.style.width = Math.round(clip.duration * pps) + 'px';
        const lh = document.createElement('div'); lh.className = 'trim-handle left';
        const lb = document.createElement('span'); lb.className = 'clip-label'; lb.textContent = formatClipLabel(clip, `#${idx + 1} `);
        const rh = document.createElement('div'); rh.className = 'trim-handle right';
        attachTrimEvents(lh, 'clip', clip, 'left', el, lb, false); attachTrimEvents(rh, 'clip', clip, 'right', el, lb, false);
        el.appendChild(lh); el.appendChild(lb); el.appendChild(rh);
        appendGroupBadgeIfNeeded(el, clip);
        el.addEventListener('pointerdown', (e) => beginEntityMultiOrGroupDrag(e, { id: clip.id, kind: 'main', item: clip, trackId: 'main' }));
        (clip.keyframes || []).forEach(kf => { const d = document.createElement('div'); d.className = 'kf-diamond'; d.style.left = Math.round(kf.t * pps) + 'px'; el.appendChild(d); });
        if (idx < state.clips.length - 1) {
          const trBtn = document.createElement('div'); trBtn.className = 'trans-node';
          trBtn.textContent = (TRANSITIONS.find(t => t.id === clip.transitionAfter) || TRANSITIONS[0]).icon;
          trBtn.onclick = (e) => {
            e.stopPropagation(); if (timelineWasDragged || reorderState) return;
            pushUndo();
            const next = TRANSITIONS[(TRANSITIONS.findIndex(t => t.id === clip.transitionAfter) + 1) % TRANSITIONS.length];
            clip.transitionAfter = next.id; showToast(`已切換轉場：${next.name}`);
            renderTimeline(); renderFrame(); scheduleAutoSaveDraft();
          };
          el.appendChild(trBtn);
        }
      }
      vTrack.appendChild(el);
    });
  }
  container.appendChild(vTrack);

  const isAudVis = state.trackVisibility.audio !== false;
  sidebar.appendChild(createTrackHeaderControl('音軌', '#6ee7b7', isAudVis, () => {
    pushUndo(); state.trackVisibility.audio = !isAudVis; renderTimeline(); timelineHooks.syncVideoElements(true); scheduleAutoSaveDraft();
  }));
  const aTrack = document.createElement('div'); aTrack.className = 'track-row audio-track' + (isAudVis ? '' : ' track-hidden');
  if (state.audioClips.length === 0) {
    const emptyAudio = document.createElement('div'); emptyAudio.className = 'empty-track-hint';
    emptyAudio.textContent = '＋ 點此插入音樂、AI 配音或「匯入影片轉音軌」';
    emptyAudio.onclick = (e) => { e.stopPropagation(); if (!timelineWasDragged) { state.activeTab = 'audio'; timelineHooks.setDrawerCollapsed(false); timelineHooks.updateTabsUI(); timelineHooks.renderDrawer(); } };
    aTrack.appendChild(emptyAudio);
  } else {
    state.audioClips.forEach(aClip => {
      const isSel = aClip.id === state.selectedAudioId && state.lastSelectedType === 'audio';
      const isMulti = showMultiHighlight && effectiveSelectedSet.has(aClip.id);
      const aEl = document.createElement('div');
      aEl.className = 'audio-clip-block' + (isSel ? ' selected' : '') + (isMulti ? ' multi-selected' : '') + (reorderState?.clipId === aClip.id ? ' reordering' : '');
      aEl.dataset.audioId = aClip.id;
      aEl.dataset.entityId = aClip.id;
      aEl.style.left = Math.round((aClip.start || 0) * pps) + 'px'; aEl.style.width = Math.round(aClip.duration * pps) + 'px';
      const lh = document.createElement('div'); lh.className = 'trim-handle left';
      const lb = document.createElement('span'); lb.className = 'clip-label'; lb.textContent = formatAudioClipLabel(aClip);
      const rh = document.createElement('div'); rh.className = 'trim-handle right';
      attachTrimEvents(lh, 'audio', aClip, 'left', aEl, lb, false); attachTrimEvents(rh, 'audio', aClip, 'right', aEl, lb, false);
      aEl.appendChild(lh); aEl.appendChild(lb); aEl.appendChild(rh);
      appendGroupBadgeIfNeeded(aEl, aClip);
      aEl.addEventListener('pointerdown', (e) => beginEntityMultiOrGroupDrag(e, { id: aClip.id, kind: 'audio', item: aClip, trackId: 'audio' }));
      aTrack.appendChild(aEl);
    });
  }
  container.appendChild(aTrack);

  const isSubVis = state.trackVisibility.sub !== false;
  sidebar.appendChild(createTrackHeaderControl('字幕', '#f9a8d4', isSubVis, () => {
    pushUndo(); state.trackVisibility.sub = !isSubVis; renderTimeline(); renderFrame(); scheduleAutoSaveDraft();
  }));
  const sTrack = document.createElement('div'); sTrack.className = 'track-row' + (isSubVis ? '' : ' track-hidden');
  if (state.subtitles.length === 0) {
    const emptySub = document.createElement('div'); emptySub.className = 'empty-track-hint'; emptySub.textContent = '＋ 點此新增字幕（支援 .srt 匯入 / 直橫 / AI 配音）';
    emptySub.onclick = (e) => { e.stopPropagation(); if (!timelineWasDragged) timelineHooks.addNewSubtitle(); };
    sTrack.appendChild(emptySub);
  } else {
    state.subtitles.forEach(sub => {
      const isSel = sub.id === state.selectedSubId && state.lastSelectedType === 'sub';
      const isMulti = showMultiHighlight && effectiveSelectedSet.has(sub.id);
      const el = document.createElement('div');
      el.className = 'sub-block' + (isSel ? ' selected' : '') + (isMulti ? ' multi-selected' : '');
      el.dataset.subId = sub.id;
      el.dataset.entityId = sub.id;
      el.style.left = Math.round(sub.start * pps) + 'px'; el.style.width = Math.round(sub.duration * pps) + 'px';
      const lh = document.createElement('div'); lh.className = 'trim-handle left';
      const lb = document.createElement('span'); lb.className = 'clip-label'; lb.textContent = `${sub.orientation === 'vertical' ? '[直]' : '[橫]'} ${sub.text} (${sub.duration.toFixed(1)}s)`;
      const rh = document.createElement('div'); rh.className = 'trim-handle right';
      attachTrimEvents(lh, 'sub', sub, 'left', el, lb); attachTrimEvents(rh, 'sub', sub, 'right', el, lb);
      el.appendChild(lh); el.appendChild(lb); el.appendChild(rh);
      appendGroupBadgeIfNeeded(el, sub);
      el.addEventListener('pointerdown', (e) => beginEntityMultiOrGroupDrag(e, { id: sub.id, kind: 'sub', item: sub, trackId: 'sub' }));
      sTrack.appendChild(el);
    });
  }
  container.appendChild(sTrack);
}

let lastSplitTimestamp = 0;
export function splitAtPlayhead() {
  const now = Date.now();
  if (now - lastSplitTimestamp < 320) return;
  lastSplitTimestamp = now;
  if (state.isPlaying) timelineHooks.togglePlay(false);

  const playheadRect = document.getElementById('playheadLine').getBoundingClientRect();
  const playheadCenterX = playheadRect.left + playheadRect.width / 2;

  if (state.lastSelectedType === 'audio' && state.selectedAudioId) {
    const idx = state.audioClips.findIndex(a => a.id === state.selectedAudioId);
    if (idx !== -1) {
      const a = state.audioClips[idx], blockEl = document.querySelector(`.audio-clip-block[data-audio-id="${a.id}"]`);
      const leftDur = blockEl ? roundSec((playheadCenterX - blockEl.getBoundingClientRect().left) / state.pxPerSec) : roundSec(state.currentTime - (a.start || 0));
      if (leftDur > 0.1 && leftDur < a.duration - 0.1) {
        pushUndo();
        const rightDur = roundSec(a.duration - leftDur), exactCutGlobalSec = roundSec((a.start || 0) + leftDur), exactRightTrimStart = roundSec((a.trimStart || 0) + leftDur);
        a.duration = leftDur;
        let newEl;
        if (a.mediaEl.tagName === 'VIDEO') newEl = timelineHooks.createClonedVideoElement(a.mediaEl.src, exactRightTrimStart);
        else { newEl = new Audio(a.mediaEl.src); newEl.preload = 'auto'; timelineHooks.ensureAudioNode(newEl); newEl.onloadedmetadata = () => { newEl.currentTime = exactRightTrimStart; }; }
        const clone = { ...a, groupId: null, id: 'aud-' + Date.now(), name: a.name + '(切)', start: exactCutGlobalSec, trimStart: exactRightTrimStart, duration: rightDur, mediaEl: newEl };
        state.audioClips.splice(idx + 1, 0, clone); state.selectedAudioId = clone.id;
        state.multiSelectedIds = [clone.id];
        renderTimeline(); timelineHooks.renderDrawer(); timelineHooks.seekTo(exactCutGlobalSec); scheduleAutoSaveDraft();
        showToast(`已精準在 ${exactCutGlobalSec.toFixed(2)}s 分割音軌 ✂️`); return;
      }
    }
  }

  if (state.lastSelectedType === 'pip' && state.selectedClipId) {
    for (const tr of state.pipTracks) {
      const idx = tr.clips.findIndex(p => p.id === state.selectedClipId);
      if (idx !== -1) {
        const p = tr.clips[idx], blockEl = document.querySelector(`.clip-block[data-clip-id="${p.id}"]`);
        const leftDur = blockEl ? roundSec((playheadCenterX - blockEl.getBoundingClientRect().left) / state.pxPerSec) : roundSec(state.currentTime - (p.start || 0));
        if (leftDur > 0.1 && leftDur < p.duration - 0.1) {
          pushUndo();
          const rightDur = roundSec(p.duration - leftDur), exactCutGlobalSec = roundSec((p.start || 0) + leftDur), exactRightTrimStart = roundSec((p.trimStart || 0) + leftDur * (p.speed || 1.0));
          p.duration = leftDur;
          const rightMediaEl = p.mediaEl?.tagName === 'VIDEO' ? timelineHooks.createClonedVideoElement(p.mediaEl.src, exactRightTrimStart) : p.mediaEl;
          const clone = { ...cloneClipData(p), groupId: null, id: 'pip-' + Date.now(), name: p.name + '(切)', start: exactCutGlobalSec, trimStart: exactRightTrimStart, duration: rightDur, mediaEl: rightMediaEl };
          tr.clips.splice(idx + 1, 0, clone); state.selectedClipId = clone.id;
          state.multiSelectedIds = [clone.id];
          updateDeleteButtonLabel(); updateGroupButtonUI(); renderTimeline(); timelineHooks.renderDrawer(); timelineHooks.seekTo(exactCutGlobalSec); scheduleAutoSaveDraft();
          showToast(`已精準在 ${exactCutGlobalSec.toFixed(2)}s 分割畫中畫 ✂️`); return;
        }
      }
    }
  }

  ensureMainClipsTimelineStarts();
  for (let i = 0; i < state.clips.length; i++) {
    const c = state.clips[i], cStart = c.start || 0;
    const blockEl = document.querySelector(`#mainVideoTrack .clip-block[data-clip-id="${c.id}"]`), blockRect = blockEl ? blockEl.getBoundingClientRect() : null;
    const isVisuallyInside = blockRect ? (playheadCenterX > blockRect.left + 4 && playheadCenterX < blockRect.right - 4) : (state.currentTime > cStart + 0.1 && state.currentTime < cStart + c.duration - 0.1);
    if (isVisuallyInside) {
      const leftDur = blockRect ? roundSec((playheadCenterX - blockRect.left) / state.pxPerSec) : roundSec(state.currentTime - cStart);
      if (leftDur > 0.1 && leftDur < c.duration - 0.1) {
        pushUndo();
        const rightDur = roundSec(c.duration - leftDur), exactRightTrimStart = roundSec((c.trimStart || 0) + leftDur * (c.speed || 1.0)), exactCutGlobalSec = roundSec(cStart + leftDur);
        c.duration = leftDur;
        const rightMediaEl = c.mediaEl?.tagName === 'VIDEO' ? timelineHooks.createClonedVideoElement(c.mediaEl.src, exactRightTrimStart) : c.mediaEl;
        const clone = { ...cloneClipData(c), groupId: null, id: 'clip-' + Date.now(), name: c.name + '(切)', start: exactCutGlobalSec, trimStart: exactRightTrimStart, duration: rightDur, mediaEl: rightMediaEl };
        state.clips.splice(i + 1, 0, clone); state.selectedClipId = clone.id; state.lastSelectedType = 'clip';
        state.multiSelectedIds = [clone.id];
        updateDeleteButtonLabel(); updateGroupButtonUI(); renderTimeline(); timelineHooks.renderDrawer(); timelineHooks.seekTo(exactCutGlobalSec); scheduleAutoSaveDraft();
        showToast(`已精準在 ${exactCutGlobalSec.toFixed(2)}s 分割（無偏移）✂️`); return;
      }
    }
  }
  showToast('請將白色播放線停在片段或音軌中間再按下分割');
}

export function initTimelineInteractions() {
  const timelineScroll = document.getElementById('timelineScroll');
  const marqueeBoxEl = document.getElementById('marqueeBox');
  const toggleMarqueeBtn = document.getElementById('toggleMarqueeBtn');
  const groupLinkBtn = document.getElementById('groupLinkBtn');
  const toggleSnapBtn = document.getElementById('toggleSnapBtn');
  const snapStrengthRange = document.getElementById('snapStrengthRange');
  const zoomRange = document.getElementById('timelineZoomRange');
  const splitBtn = document.getElementById('splitBtn');

  if (splitBtn) splitBtn.onclick = splitAtPlayhead;
  if (groupLinkBtn) groupLinkBtn.onclick = toggleGroupLinkSelection;

  if (toggleMarqueeBtn) {
    toggleMarqueeBtn.onclick = () => {
      const next = !state.marqueeMode;
      setMarqueeMode(next);
      if (!next && state.multiSelectedIds.length > 0) {
        state.multiSelectedIds = [];
        updateDeleteButtonLabel();
        updateGroupButtonUI();
        renderTimeline();
      }
      showToast(next
        ? '已開啟框選模式（鼠標已變十字）：在時間軸空白處拖曳框選多軌素材 ✚'
        : '已切回時間軸拖動預覽模式（按住空白處左右拖動播放時間）🖐️'
      );
    };
  }

  if (toggleSnapBtn && snapStrengthRange) {
    toggleSnapBtn.onclick = () => {
      state.snapEnabled = !state.snapEnabled;
      toggleSnapBtn.textContent = state.snapEnabled ? '🧲 磁吸:開' : '🧲 磁吸:關';
      toggleSnapBtn.classList.toggle('snap-on', state.snapEnabled);
      snapStrengthRange.disabled = !state.snapEnabled;
      showToast(state.snapEnabled ? `已開啟軌道磁吸對齊（靈敏度 ${state.snapThresholdPx}px）🧲` : '已關閉軌道磁吸（自由無段微調）');
    };

    snapStrengthRange.oninput = (e) => {
      state.snapThresholdPx = parseInt(e.target.value, 10);
      if (!state.snapEnabled) {
        state.snapEnabled = true;
        toggleSnapBtn.textContent = '🧲 磁吸:開';
        toggleSnapBtn.classList.add('snap-on');
      }
      showToast(`磁吸吸附範圍：${state.snapThresholdPx}px`);
    };
  }

  if (zoomRange && timelineScroll) {
    zoomRange.addEventListener('input', (e) => {
      const anchorTime = state.currentTime;
      state.pxPerSec = parseInt(e.target.value, 10);
      renderTimeline();
      timelineScroll.scrollLeft = Math.round(anchorTime * state.pxPerSec);
    });
  }

  if (!timelineScroll) return;

  timelineScroll.addEventListener('scroll', () => {
    const sidebar = document.getElementById('trackSidebarOverlay');
    if (sidebar) sidebar.style.transform = `translateY(${-timelineScroll.scrollTop}px)`;
  }, { passive: true });

  function getTimelineInnerCoords(clientX, clientY) {
    const innerRect = document.getElementById('timelineInner').getBoundingClientRect();
    return { x: clientX - innerRect.left, y: clientY - innerRect.top };
  }

  timelineScroll.addEventListener('pointerdown', (e) => {
    if (
      e.target.closest('.trim-handle') ||
      e.target.closest('.eye-btn') ||
      e.target.closest('[data-entity-id]') ||
      e.target.closest('.empty-track-hint') ||
      activeTrim || reorderState || multiDragState
    ) return;

    if (state.isPlaying) timelineHooks.togglePlay(false);

    if (state.marqueeMode && !e.target.closest('#ruler') && e.button === 0) {
      e.preventDefault();
      const pt = getTimelineInnerCoords(e.clientX, e.clientY);
      marqueeSelectState = { startX: pt.x, startY: pt.y, curX: pt.x, curY: pt.y, hasDragged: false };
      marqueeBoxEl.style.left = pt.x + 'px';
      marqueeBoxEl.style.top = pt.y + 'px';
      marqueeBoxEl.style.width = '0px';
      marqueeBoxEl.style.height = '0px';
      marqueeBoxEl.style.display = 'block';
      return;
    }

    isDraggingTimeline = true;
    timelineWasDragged = false;
    dragStartX = e.clientX;
    dragStartScrollLeft = timelineScroll.scrollLeft;
    timelineScroll.classList.add('grabbing');
  });

  window.addEventListener('pointermove', (e) => {
    if (longPressTimer && !reorderState && multiDragState && Math.hypot(e.clientX - multiDragState.startX, e.clientY - multiDragState.startY) > 6) {
      cancelLongPress();
    }

    if (multiDragState && !reorderState) {
      const dxPx = e.clientX - multiDragState.startX;
      if (!multiDragState.moved && Math.abs(dxPx) > 4) {
        multiDragState.moved = true;
        cancelLongPress();
        if (!multiDragState.undoPushed) {
          pushUndo();
          multiDragState.undoPushed = true;
        }
        renderTimeline();
      }
      if (multiDragState.moved) {
        e.preventDefault();
        const rawDeltaSec = dxPx / state.pxPerSec;
        const appliedDelta = computeGroupDeltaWithSnapAndBoundary(
          rawDeltaSec,
          multiDragState.leadOrigStart,
          multiDragState.leadDuration,
          multiDragState.memberEntries
        );

        multiDragState.memberEntries.forEach(m => {
          m.item.start = roundSec(Math.max(0, m.origStart + appliedDelta));
          const el = document.querySelector(`[data-entity-id="${m.id}"]`);
          if (el) el.style.left = Math.round(m.item.start * state.pxPerSec) + 'px';
        });
        renderFrame();
      }
      return;
    }

    if (reorderState) {
      e.preventDefault();
      const trackEls = document.querySelectorAll('#tracksContainer .track-row[data-track-kind]');
      trackEls.forEach(el => el.classList.remove('drop-target'));
      let hoveredTrackEl = null;
      trackEls.forEach(el => {
        const rect = el.getBoundingClientRect();
        if (e.clientY >= rect.top - 8 && e.clientY <= rect.bottom + 8) { hoveredTrackEl = el; el.classList.add('drop-target'); }
      });

      if (reorderState.sourceType === 'pip') {
        const tr = state.pipTracks.find(t => t.id === reorderState.sourceTrackId);
        const pClip = tr?.clips.find(c => c.id === reorderState.clipId);
        if (pClip) {
          pClip.start = snapTimeValue(reorderState.origStart + (e.clientX - reorderState.startX) / state.pxPerSec, pClip.id);
          const blockEl = document.querySelector(`.clip-block[data-clip-id="${pClip.id}"]`);
          if (blockEl) blockEl.style.left = Math.round(pClip.start * state.pxPerSec) + 'px';
          renderFrame();
        }
      }

      if (reorderState.sourceType === 'main' && (!hoveredTrackEl || hoveredTrackEl.dataset.trackKind === 'main')) {
        const curIdx = state.clips.findIndex(c => c.id === reorderState.clipId);
        const clipEls = document.querySelectorAll('#mainVideoTrack .clip-block');
        if (curIdx > 0 && clipEls[curIdx - 1] && e.clientX < clipEls[curIdx - 1].getBoundingClientRect().left + clipEls[curIdx - 1].getBoundingClientRect().width / 2) {
          [state.clips[curIdx - 1], state.clips[curIdx]] = [state.clips[curIdx], state.clips[curIdx - 1]];
          renderTimeline(); renderFrame();
        } else if (curIdx >= 0 && curIdx < state.clips.length - 1 && clipEls[curIdx + 1] && e.clientX > clipEls[curIdx + 1].getBoundingClientRect().left + clipEls[curIdx + 1].getBoundingClientRect().width / 2) {
          [state.clips[curIdx + 1], state.clips[curIdx]] = [state.clips[curIdx], state.clips[curIdx + 1]];
          renderTimeline(); renderFrame();
        }
      }
      return;
    }

    if (marqueeSelectState) {
      e.preventDefault();
      const pt = getTimelineInnerCoords(e.clientX, e.clientY);
      marqueeSelectState.curX = pt.x;
      marqueeSelectState.curY = pt.y;

      const left = Math.min(marqueeSelectState.startX, pt.x);
      const top = Math.min(marqueeSelectState.startY, pt.y);
      const width = Math.abs(pt.x - marqueeSelectState.startX);
      const height = Math.abs(pt.y - marqueeSelectState.startY);

      if (width > 5 || height > 5) marqueeSelectState.hasDragged = true;

      marqueeBoxEl.style.left = left + 'px';
      marqueeBoxEl.style.top = top + 'px';
      marqueeBoxEl.style.width = width + 'px';
      marqueeBoxEl.style.height = height + 'px';

      if (marqueeSelectState.hasDragged) {
        const innerRect = document.getElementById('timelineInner').getBoundingClientRect();
        const boxScreenLeft = innerRect.left + left;
        const boxScreenRight = boxScreenLeft + width;
        const boxScreenTop = innerRect.top + top;
        const boxScreenBottom = boxScreenTop + height;

        const hitIds = [];
        document.querySelectorAll('[data-entity-id]').forEach(el => {
          const r = el.getBoundingClientRect();
          const overlaps = !(r.right < boxScreenLeft || r.left > boxScreenRight || r.bottom < boxScreenTop || r.top > boxScreenBottom);
          if (overlaps) hitIds.push(el.dataset.entityId);
        });

        const expanded = expandSelectionWithLinkedGroups(hitIds);
        state.multiSelectedIds = expanded;
        const effectiveSet = new Set(expanded);
        const showMulti = effectiveSet.size > 1;
        document.querySelectorAll('[data-entity-id]').forEach(el => {
          el.classList.toggle('multi-selected', showMulti && effectiveSet.has(el.dataset.entityId));
        });
        updateDeleteButtonLabel();
        updateGroupButtonUI();
      }
      return;
    }

    if (!isDraggingTimeline || activeTrim || reorderState) return;
    const dx = e.clientX - dragStartX;
    if (Math.abs(dx) > 5) timelineWasDragged = true;
    const nextScroll = Math.max(0, dragStartScrollLeft - dx);
    timelineScroll.scrollLeft = nextScroll;
    const t = roundSec(Math.max(0, Math.min(getTotalDuration(), nextScroll / state.pxPerSec)));
    state.currentTime = t;
    const curLabel = document.getElementById('curTimeLabel');
    if (curLabel) curLabel.textContent = formatTime(t);
    timelineHooks.syncVideoElements(true);
    renderFrame();
  }, { passive: false });

  const handleGlobalPointerUp = (e) => {
    cancelLongPress();

    if (multiDragState) {
      const wasMoved = multiDragState.moved;
      const count = multiDragState.memberEntries.length;
      const hasMainClip = multiDragState.memberEntries.some(m => m.kind === 'main');
      multiDragState = null;

      if (wasMoved) {
        if (hasMainClip) normalizeMainClipsOrderAndOverlap();
        updateDeleteButtonLabel();
        updateGroupButtonUI();
        renderTimeline();
        timelineHooks.renderDrawer();
        timelineHooks.syncVideoElements(true);
        renderFrame();
        scheduleAutoSaveDraft();
        if (count > 1) showToast(`已同步平移 ${count} 個素材並保持相對間距 ✅`);
      } else {
        updateDeleteButtonLabel();
        updateGroupButtonUI();
        renderTimeline();
        timelineHooks.renderDrawer();
        renderFrame();
      }
    }

    if (reorderState) {
      const movedId = reorderState.clipId, wasMainReorder = reorderState.sourceType === 'main';
      const dropEl = document.querySelector('#tracksContainer .track-row.drop-target');
      const targetKind = dropEl?.dataset.trackKind, targetTrackId = dropEl?.dataset.trackId;
      let draggedClip = null;

      if (reorderState.sourceType === 'main') {
        const idx = state.clips.findIndex(c => c.id === reorderState.clipId);
        if (idx !== -1 && targetKind === 'pip') draggedClip = state.clips.splice(idx, 1)[0];
      } else if (reorderState.sourceType === 'pip') {
        const srcTr = state.pipTracks.find(t => t.id === reorderState.sourceTrackId);
        const idx = srcTr ? srcTr.clips.findIndex(c => c.id === reorderState.clipId) : -1;
        if (idx !== -1 && (targetKind === 'main' || (targetKind === 'pip' && targetTrackId !== reorderState.sourceTrackId))) draggedClip = srcTr.clips.splice(idx, 1)[0];
      }

      if (draggedClip) {
        if (targetKind === 'pip') {
          const destTrack = state.pipTracks.find(t => t.id === targetTrackId) || state.pipTracks[0];
          draggedClip.start = roundSec(Math.max(0, state.currentTime));
          destTrack.clips.push(draggedClip);
          state.lastSelectedType = 'pip'; state.selectedClipId = draggedClip.id;
          state.multiSelectedIds = expandSelectionWithLinkedGroups([draggedClip.id]);
          showToast(`已移至「${destTrack.name}」🖼️`);
        } else if (targetKind === 'main') {
          draggedClip.start = roundSec(Math.max(0, state.currentTime));
          state.clips.push(draggedClip);
          normalizeMainClipsOrderAndOverlap();
          state.lastSelectedType = 'clip'; state.selectedClipId = draggedClip.id;
          state.multiSelectedIds = expandSelectionWithLinkedGroups([draggedClip.id]);
          showToast('已移回主影片軌道 🎞️');
        }
      } else if (e && e.clientY < timelineScroll.getBoundingClientRect().top + 24 && reorderState.sourceType === 'main') {
        const idx = state.clips.findIndex(c => c.id === reorderState.clipId);
        if (idx !== -1) {
          const moved = state.clips.splice(idx, 1)[0], layerNum = state.pipTracks.length + 1;
          state.pipTracks.unshift({ id: 'pip-track-' + Date.now(), name: `畫中畫 L${layerNum} (最頂層)`, visible: true, clips: [{ ...moved, start: roundSec(Math.max(0, state.currentTime)) }] });
          state.lastSelectedType = 'pip'; state.selectedClipId = moved.id;
          state.multiSelectedIds = expandSelectionWithLinkedGroups([moved.id]);
          showToast(`已自動新增最上層畫中畫軌道 L${layerNum} ✨`);
        }
      }

      reorderState = null;
      updateDeleteButtonLabel();
      updateGroupButtonUI();
      renderTimeline();
      timelineHooks.renderDrawer();
      scheduleAutoSaveDraft();

      if (wasMainReorder && !draggedClip) {
        let cursor = 0;
        state.clips.forEach(c => { c.start = roundSec(cursor); cursor += c.duration; });
        const movedClip = state.clips.find(c => c.id === movedId);
        timelineHooks.seekTo(movedClip ? (movedClip.start || 0) : 0);
        showToast('已完成片段順序調整 ✅');
      } else {
        timelineHooks.syncVideoElements(true);
        renderFrame();
      }
    }

    if (marqueeSelectState) {
      const wasDragged = marqueeSelectState.hasDragged;
      marqueeSelectState = null;
      marqueeBoxEl.style.display = 'none';

      if (!wasDragged) {
        state.multiSelectedIds = [];
      } else if (state.multiSelectedIds.length > 0) {
        showToast(`已框選 ${state.multiSelectedIds.length} 個素材，拖曳其中任一項目可同步平移 ↔️`);
      }
      updateDeleteButtonLabel();
      updateGroupButtonUI();
      renderTimeline();
      return;
    }

    if (isDraggingTimeline) {
      isDraggingTimeline = false;
      timelineScroll.classList.remove('grabbing');
      setTimeout(() => { timelineWasDragged = false; }, 30);
    }
  };

  window.addEventListener('pointerup', handleGlobalPointerUp);
  window.addEventListener('pointercancel', handleGlobalPointerUp);

  const ruler = document.getElementById('ruler');
  if (ruler) {
    ruler.addEventListener('click', (e) => {
      if (!timelineWasDragged && !reorderState) {
        timelineHooks.seekTo((e.clientX - e.currentTarget.getBoundingClientRect().left) / state.pxPerSec);
      }
    });
  }
  timelineScroll.addEventListener('wheel', (e) => {
    if (!reorderState && e.shiftKey) {
      e.preventDefault();
      timelineScroll.scrollLeft += e.deltaY;
    }
  }, { passive: false });
}
