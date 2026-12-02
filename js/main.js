import {
  state,
  FREE_FONTS,
  roundSec,
  formatTime,
  showToast,
  createDefaultClipProps,
  createDefaultSubtitleProps,
  cloneClipData,
  ensureMainClipsTimelineStarts,
  normalizeMainClipsOrderAndOverlap,
  getTotalDuration,
  getActiveVisualClipAtCurrentTime,
  getSelectedVisualClip,
  getClipLocalTime,
  getInterpolatedTransform,
  updateClipActiveTransform,
  pushUndo,
  applyStateSnapshot,
  updateHistoryButtonsUI,
  getUndoStack,
  getRedoStack
} from './state.js';

import {
  registerStorageHooks,
  saveMediaBlobToDB,
  scheduleAutoSaveDraft,
  restoreDraftFromDB,
  downloadBlobAsFile,
  initProjectFileHandlers
} from './storage.js';

import {
  registerRendererHooks,
  getSelectionBoxHandles,
  renderFrame
} from './renderer.js';

import {
  registerTimelineHooks,
  getActiveTrim,
  getReorderState,
  expandSelectionWithLinkedGroups,
  getCurrentEffectiveSelectedIds,
  updateDeleteButtonLabel,
  updateGroupButtonUI,
  toggleGroupLinkSelection,
  renderTimeline,
  splitAtPlayhead,
  initTimelineInteractions
} from './timeline.js';

import {
  registerAudioVoiceHooks,
  getAudioCtx,
  getExportMixDest,
  ensureAudioNode,
  applyMediaAudioGain,
  clearSpokenSubIds,
  checkAutoSpeakSubtitles,
  initSrtImportHandler
} from './audioVoice.js';

import {
  registerDrawerHooks,
  setDrawerCollapsed,
  updateTabsUI,
  initDrawerTabs,
  renderDrawer
} from './uiDrawer.js';

const canvas = document.getElementById('previewCanvas');
const ctx = canvas.getContext('2d');
const timelineScroll = document.getElementById('timelineScroll');
const stageWrap = document.getElementById('stageWrap');
const stageResizer = document.getElementById('stageResizer');
const videoDecodePool = document.getElementById('videoDecodePool');

// ====== 隱藏視訊解碼池 ======
function mountVideoToDecodePool(vid) {
  if (!vid || vid.tagName !== 'VIDEO') return;
  if (!vid.parentNode) {
    vid.style.width = '2px';
    vid.style.height = '2px';
    vid.style.objectFit = 'contain';
    videoDecodePool.appendChild(vid);
  }
  if ('requestVideoFrameCallback' in vid && !vid._rvfcBound) {
    vid._rvfcBound = true;
    const onFrame = () => {
      if (state.isPlaying && !state.isExporting) renderFrame();
      if (vid.isConnected) vid.requestVideoFrameCallback(onFrame);
    };
    vid.requestVideoFrameCallback(onFrame);
  }
}

function requestVideoSeek(vid, targetTime) {
  if (!vid || vid.tagName !== 'VIDEO') return;
  mountVideoToDecodePool(vid);
  const dur = (vid.duration && isFinite(vid.duration)) ? vid.duration : 999;
  const clamped = Math.max(0.01, Math.min(dur - 0.01, targetTime));
  if (vid.seeking) { vid._pendingSeekTime = clamped; return; }
  if (Math.abs(vid.currentTime - clamped) < 0.008) { if (!state.isExporting) renderFrame(); return; }
  vid._pendingSeekTime = null;
  vid.currentTime = clamped;
}

function seekMediaAndWaitReady(vid, targetTime, timeoutMs = 350) {
  return new Promise((resolve) => {
    if (!vid || vid.tagName !== 'VIDEO') return resolve();
    mountVideoToDecodePool(vid);
    const dur = (vid.duration && isFinite(vid.duration)) ? vid.duration : 999;
    const clamped = Math.max(0.01, Math.min(dur - 0.01, targetTime));

    if (!vid.seeking && Math.abs(vid.currentTime - clamped) <= 0.025 && vid.readyState >= 2) {
      return resolve();
    }

    let settled = false;
    const finish = () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      vid.removeEventListener('seeked', onReady);
      vid.removeEventListener('loadeddata', onReady);
      vid.removeEventListener('canplay', onReady);
      resolve();
    };
    const onReady = () => finish();
    const timer = setTimeout(finish, timeoutMs);

    vid.addEventListener('seeked', onReady, { once: true });
    vid.addEventListener('loadeddata', onReady, { once: true });
    vid.addEventListener('canplay', onReady, { once: true });

    try {
      vid._pendingSeekTime = null;
      if (Math.abs(vid.currentTime - clamped) > 0.01) {
        vid.currentTime = clamped;
      } else if (vid.readyState >= 2 && !vid.seeking) {
        finish();
      }
    } catch (_) {
      finish();
    }
  });
}

function createClonedVideoElement(srcUrl, initialSeekTime) {
  const vid = document.createElement('video');
  vid.src = srcUrl;
  vid.preload = 'auto';
  vid.playsInline = true;
  vid.setAttribute('playsinline', '');
  vid.setAttribute('webkit-playsinline', '');
  mountVideoToDecodePool(vid);
  ensureAudioNode(vid);

  vid.onloadeddata = () => requestVideoSeek(vid, initialSeekTime);
  vid.onseeked = () => {
    if (!state.isExporting) renderFrame();
    if (typeof vid._pendingSeekTime === 'number') {
      const nextT = vid._pendingSeekTime;
      vid._pendingSeekTime = null;
      if (Math.abs(vid.currentTime - nextT) > 0.008) vid.currentTime = nextT;
    }
  };
  vid.load();
  return vid;
}

// ====== 軟同步機制（實作 Native Free-Run，徹底放開硬體解碼權） ======
function syncVideoElements(immediate = false) {
  if (getActiveTrim()) return;
  ensureMainClipsTimelineStarts();
  const syncTolerance = state.isPlaying ? 0.35 : 0.12;
  const isMainVis = state.trackVisibility.main !== false;

  state.clips.forEach(c => {
    if (c.mediaEl?.tagName === 'VIDEO') {
      mountVideoToDecodePool(c.mediaEl);
      c.mediaEl.playbackRate = c.speed || 1.0;
      applyMediaAudioGain(c.mediaEl, c.muted || !isMainVis, c.audioGain ?? 1.0);
      const cStart = c.start || 0;
      if (state.currentTime >= cStart && state.currentTime < cStart + c.duration) {
        const targetT = Math.max(0.01, (c.trimStart || 0) + (state.currentTime - cStart) * c.speed);
        
        // 【優化點】：播放中 (isPlaying === true) 絕對不寫入 currentTime 避免打斷硬體管線
        if (immediate) {
          requestVideoSeek(c.mediaEl, targetT);
        } else if (!state.isPlaying && Math.abs(c.mediaEl.currentTime - targetT) > syncTolerance) {
          c.mediaEl.currentTime = targetT;
        }

        if (state.isPlaying && c.mediaEl.paused && !c.mediaEl.ended) c.mediaEl.play().catch(() => {});
      } else {
        if (!c.mediaEl.paused) c.mediaEl.pause();
      }
    }
  });

  state.pipTracks.forEach(tr => {
    const isPipVis = tr.visible !== false;
    tr.clips.forEach(pClip => {
      if (pClip.mediaEl?.tagName === 'VIDEO') {
        mountVideoToDecodePool(pClip.mediaEl);
        pClip.mediaEl.playbackRate = pClip.speed || 1.0;
        applyMediaAudioGain(pClip.mediaEl, pClip.muted || !isPipVis, pClip.audioGain ?? 1.0);
        const pStart = pClip.start || 0;
        if (state.currentTime >= pStart && state.currentTime < pStart + pClip.duration) {
          const targetT = Math.max(0.01, (pClip.trimStart || 0) + (state.currentTime - pStart) * pClip.speed);
          
          if (immediate) requestVideoSeek(pClip.mediaEl, targetT);
          else if (!state.isPlaying && Math.abs(pClip.mediaEl.currentTime - targetT) > syncTolerance) pClip.mediaEl.currentTime = targetT;
          
          if (state.isPlaying && pClip.mediaEl.paused && !pClip.mediaEl.ended) pClip.mediaEl.play().catch(() => {});
        } else {
          if (!pClip.mediaEl.paused) pClip.mediaEl.pause();
        }
      }
    });
  });

  const isAudVis = state.trackVisibility.audio !== false;
  const audTolerance = state.isPlaying ? 0.35 : 0.15;
  state.audioClips.forEach(aClip => {
    if (!aClip.mediaEl) return;
    if (aClip.mediaEl.tagName === 'VIDEO') mountVideoToDecodePool(aClip.mediaEl);
    applyMediaAudioGain(aClip.mediaEl, aClip.muted || !isAudVis, aClip.gain ?? 1.0);
    const aStart = aClip.start || 0;
    if (state.currentTime >= aStart && state.currentTime < aStart + aClip.duration) {
      const targetT = Math.max(0.01, (aClip.trimStart || 0) + (state.currentTime - aStart));
      
      if (!state.isPlaying && Math.abs(aClip.mediaEl.currentTime - targetT) > audTolerance) {
        aClip.mediaEl.currentTime = Math.min(aClip.mediaEl.duration || 999, targetT);
      }
      if (state.isPlaying && aClip.mediaEl.paused) aClip.mediaEl.play().catch(() => {});
    } else {
      if (!aClip.mediaEl.paused) aClip.mediaEl.pause();
    }
  });

  if (state.background.mode === 'custom' && state.background.mediaEl?.tagName === 'VIDEO') {
    const bgVid = state.background.mediaEl;
    mountVideoToDecodePool(bgVid);
    bgVid.muted = true;
    const targetT = state.currentTime % (bgVid.duration || 10);
    if (immediate) requestVideoSeek(bgVid, targetT);
    if (state.isPlaying && bgVid.paused) bgVid.play().catch(() => {});
  }
}

function seekTo(sec) {
  state.currentTime = roundSec(Math.max(0, Math.min(getTotalDuration(), sec)));
  if (timelineScroll) timelineScroll.scrollLeft = Math.round(state.currentTime * state.pxPerSec);
  syncVideoElements(true);
  renderFrame();
}

function applyClipSpeed(clip, newSpeed, saveUndo = true) {
  if (!clip) return;
  const clampedSpeed = Math.max(0.25, Math.min(4.0, Math.round(newSpeed * 100) / 100));
  if (Math.abs(clip.speed - clampedSpeed) < 0.001) return;
  if (saveUndo) pushUndo();
  const sourceSpan = clip.duration * clip.speed;
  clip.speed = clampedSpeed;
  clip.duration = roundSec(Math.max(0.25, sourceSpan / clampedSpeed));
  if (clip.mediaEl && clip.mediaEl.tagName === 'VIDEO') clip.mediaEl.playbackRate = clampedSpeed;
  normalizeMainClipsOrderAndOverlap();
  renderTimeline();
  renderDrawer();
  syncVideoElements(true);
  renderFrame();
  scheduleAutoSaveDraft();
}

function addNewSubtitle() {
  pushUndo();
  const newSub = createDefaultSubtitleProps({
    start: roundSec(state.currentTime),
    duration: 3.0
  });
  state.subtitles.push(newSub);
  state.selectedSubId = newSub.id;
  state.lastSelectedType = 'sub';
  state.activeTab = 'text';
  state.multiSelectedIds = [newSub.id];
  setDrawerCollapsed(false);
  updateTabsUI();
  updateDeleteButtonLabel();
  updateGroupButtonUI();
  renderTimeline();
  renderDrawer();
  renderFrame();
  scheduleAutoSaveDraft();
}

function applySubtitleStyleToAll(sourceSub) {
  if (!sourceSub || state.subtitles.length <= 1) {
    return showToast('目前僅有 1 段字幕，無需批量套用');
  }
  pushUndo();
  const styleSnapshot = {
    orientation: sourceSub.orientation,
    x: sourceSub.x,
    y: sourceSub.y,
    size: sourceSub.size,
    font: sourceSub.font,
    color: sourceSub.color,
    strokeEnabled: sourceSub.strokeEnabled,
    stroke: sourceSub.stroke,
    strokeWidth: sourceSub.strokeWidth,
    shadowEnabled: sourceSub.shadowEnabled,
    shadowColor: sourceSub.shadowColor,
    shadowBlur: sourceSub.shadowBlur,
    shadowOffset: sourceSub.shadowOffset,
    bgMode: sourceSub.bgMode,
    bgColor: sourceSub.bgColor,
    bg: sourceSub.bg,
    anim: sourceSub.anim,
    animDur: sourceSub.animDur
  };
  state.subtitles.forEach(s => {
    if (s.id !== sourceSub.id) {
      Object.assign(s, styleSnapshot);
    }
  });
  renderTimeline();
  renderDrawer();
  renderFrame();
  scheduleAutoSaveDraft();
  showToast(`已將此樣式、動畫與位置套用至全部 ${state.subtitles.length} 段字幕 ✨`);
}

function deleteCurrentSelected() {
  const effectiveIds = getCurrentEffectiveSelectedIds();
  if (effectiveIds.length > 1) {
    pushUndo();
    const delSet = new Set(effectiveIds);
    state.clips.forEach(c => { if (delSet.has(c.id) && c.mediaEl?.tagName === 'VIDEO') c.mediaEl.pause(); });
    state.clips = state.clips.filter(c => !delSet.has(c.id));
    state.pipTracks.forEach(tr => {
      tr.clips.forEach(p => { if (delSet.has(p.id) && p.mediaEl?.tagName === 'VIDEO') p.mediaEl.pause(); });
      tr.clips = tr.clips.filter(p => !delSet.has(p.id));
    });
    state.audioClips.forEach(a => { if (delSet.has(a.id) && a.mediaEl) a.mediaEl.pause(); });
    state.audioClips = state.audioClips.filter(a => !delSet.has(a.id));
    state.subtitles = state.subtitles.filter(s => !delSet.has(s.id));

    state.multiSelectedIds = [];
    state.selectedClipId = state.clips[0]?.id || null;
    state.selectedSubId = state.subtitles[0]?.id || null;
    state.selectedAudioId = state.audioClips[0]?.id || null;
    state.lastSelectedType = state.selectedClipId ? 'clip' : (state.selectedSubId ? 'sub' : 'audio');
    updateDeleteButtonLabel();
    updateGroupButtonUI();
    renderTimeline();
    renderDrawer();
    renderFrame();
    scheduleAutoSaveDraft();
    showToast(`已刪除 ${effectiveIds.length} 個已選取素材 🗑️`);
    return;
  }

  if (state.lastSelectedType === 'sub' && state.selectedSubId) {
    const target = state.subtitles.find(s => s.id === state.selectedSubId);
    if (target) {
      pushUndo();
      state.subtitles = state.subtitles.filter(s => s.id !== target.id);
      state.selectedSubId = state.subtitles[0]?.id || null;
      state.lastSelectedType = state.selectedSubId ? 'sub' : 'clip';
      state.multiSelectedIds = [];
      updateDeleteButtonLabel();
      updateGroupButtonUI();
      showToast('已刪除選取字幕 🗑️');
      renderTimeline();
      renderDrawer();
      renderFrame();
      scheduleAutoSaveDraft();
      return;
    }
  }
  if (state.lastSelectedType === 'audio' && state.selectedAudioId) {
    const target = state.audioClips.find(a => a.id === state.selectedAudioId);
    if (target) {
      pushUndo();
      if (target.mediaEl) target.mediaEl.pause();
      state.audioClips = state.audioClips.filter(a => a.id !== target.id);
      state.selectedAudioId = state.audioClips[0]?.id || null;
      state.lastSelectedType = state.selectedAudioId ? 'audio' : 'clip';
      state.multiSelectedIds = [];
      updateDeleteButtonLabel();
      updateGroupButtonUI();
      showToast('已刪除選取音軌片段 🗑️');
      renderTimeline();
      renderDrawer();
      scheduleAutoSaveDraft();
      return;
    }
  }
  if (state.lastSelectedType === 'pip' && state.selectedClipId) {
    for (const tr of state.pipTracks) {
      const found = tr.clips.find(c => c.id === state.selectedClipId);
      if (found) {
        pushUndo();
        if (found.mediaEl?.tagName === 'VIDEO') found.mediaEl.pause();
        tr.clips = tr.clips.filter(c => c.id !== found.id);
        state.selectedClipId = state.clips[0]?.id || null;
        state.lastSelectedType = 'clip';
        state.multiSelectedIds = [];
        updateDeleteButtonLabel();
        updateGroupButtonUI();
        showToast('已刪除畫中畫素材 🗑️');
        renderTimeline();
        renderDrawer();
        renderFrame();
        scheduleAutoSaveDraft();
        return;
      }
    }
  }
  if (state.clips.length > 0 && state.selectedClipId) {
    const found = state.clips.find(c => c.id === state.selectedClipId);
    if (found?.mediaEl?.tagName === 'VIDEO') found.mediaEl.pause();
    pushUndo();
    state.clips = state.clips.filter(c => c.id !== state.selectedClipId);
    state.selectedClipId = state.clips[0]?.id || null;
    state.multiSelectedIds = [];
    updateDeleteButtonLabel();
    updateGroupButtonUI();
    showToast('已刪除影片片段 🗑️');
    renderTimeline();
    renderDrawer();
    renderFrame();
    scheduleAutoSaveDraft();
    return;
  }
  showToast('請先點選要刪除的片段、音軌或字幕');
}

function undoLastAction() {
  const undoStack = getUndoStack();
  const redoStack = getRedoStack();
  if (undoStack.length === 0) return showToast('目前沒有可撤回的上一步');
  if (state.isPlaying) togglePlay(false);
  redoStack.push({
    clips: state.clips.map(cloneClipData),
    pipTracks: state.pipTracks.map(tr => ({ ...tr, visible: tr.visible !== false, clips: tr.clips.map(cloneClipData) })),
    subtitles: JSON.parse(JSON.stringify(state.subtitles)),
    audioClips: state.audioClips.map(a => ({ ...a })),
    trackVisibility: { ...state.trackVisibility },
    background: { ...state.background },
    effects: JSON.parse(JSON.stringify(state.effects)),
    selectedClipId: state.selectedClipId, selectedSubId: state.selectedSubId,
    selectedAudioId: state.selectedAudioId, lastSelectedType: state.lastSelectedType,
    multiSelectedIds: [...(state.multiSelectedIds || [])],
    currentTime: state.currentTime
  });
  applyStateSnapshot(undoStack.pop());
  updateHistoryButtonsUI();
  updateDeleteButtonLabel();
  updateGroupButtonUI();
  renderTimeline();
  renderDrawer();
  syncVideoElements(true);
  renderFrame();
  scheduleAutoSaveDraft();
  showToast(`已返回上一步（剩餘可撤回 ${undoStack.length} 步）↩️`);
}

function redoNextAction() {
  const undoStack = getUndoStack();
  const redoStack = getRedoStack();
  if (redoStack.length === 0) return showToast('目前已是最新編輯狀態');
  if (state.isPlaying) togglePlay(false);
  undoStack.push({
    clips: state.clips.map(cloneClipData),
    pipTracks: state.pipTracks.map(tr => ({ ...tr, visible: tr.visible !== false, clips: tr.clips.map(cloneClipData) })),
    subtitles: JSON.parse(JSON.stringify(state.subtitles)),
    audioClips: state.audioClips.map(a => ({ ...a })),
    trackVisibility: { ...state.trackVisibility },
    background: { ...state.background },
    effects: JSON.parse(JSON.stringify(state.effects)),
    selectedClipId: state.selectedClipId, selectedSubId: state.selectedSubId,
    selectedAudioId: state.selectedAudioId, lastSelectedType: state.lastSelectedType,
    multiSelectedIds: [...(state.multiSelectedIds || [])],
    currentTime: state.currentTime
  });
  applyStateSnapshot(redoStack.pop());
  updateHistoryButtonsUI();
  updateDeleteButtonLabel();
  updateGroupButtonUI();
  renderTimeline();
  renderDrawer();
  syncVideoElements(true);
  renderFrame();
  scheduleAutoSaveDraft();
  showToast(`已前進下一步（剩餘可重做 ${redoStack.length} 步）↪️`);
}

// ====== 顯示窗高度與框線操作模式 ======
function setCanvasBoxMode(mode) {
  state.canvasBoxMode = mode;
  document.getElementById('modeTransformBtn')?.classList.toggle('active', mode === 'transform');
  document.getElementById('modeCropBtn')?.classList.toggle('crop-active', mode === 'crop');
  renderFrame();
}

document.getElementById('modeTransformBtn').onclick = () => {
  setCanvasBoxMode('transform');
  showToast('已切換為「自由拉伸寬高／移動」模式（藍框）↔️');
};
document.getElementById('modeCropBtn').onclick = () => {
  setCanvasBoxMode('crop');
  showToast('已切換為「框線裁剪畫面」模式（黃虛線框）✂️');
};

function setStageHeight(px) {
  const maxH = Math.round(window.innerHeight * 0.68);
  const clamped = Math.max(120, Math.min(maxH, px));
  document.documentElement.style.setProperty('--stage-height', clamped + 'px');
  document.querySelectorAll('.stage-size-btn').forEach(b => {
    b.classList.toggle('active', Math.abs(parseInt(b.dataset.h, 10) - clamped) < 15);
  });
}
document.querySelectorAll('.stage-size-btn').forEach(btn => {
  btn.onclick = () => setStageHeight(parseInt(btn.dataset.h, 10));
});

let resizingStage = false, resizeStartY = 0, resizeStartH = 230;
stageResizer.addEventListener('pointerdown', (e) => {
  e.preventDefault();
  resizingStage = true;
  resizeStartY = e.clientY;
  resizeStartH = stageWrap.getBoundingClientRect().height;
  stageResizer.classList.add('active');
  stageResizer.setPointerCapture(e.pointerId);
});
stageResizer.addEventListener('pointermove', (e) => {
  if (resizingStage) setStageHeight(resizeStartH + (e.clientY - resizeStartY));
});
const endStageResize = () => {
  if (!resizingStage) return;
  resizingStage = false;
  stageResizer.classList.remove('active');
};
stageResizer.addEventListener('pointerup', endStageResize);
stageResizer.addEventListener('pointercancel', endStageResize);

// ====== 畫布互動（拖曳移動、拉伸縮放、裁剪、鋼筆錨點、滴管取色、字幕定位） ======
let draggingCanvasItem = null;

function isPointInsideVisibleSubtitle(normX, normY) {
  if (state.trackVisibility.sub === false) return null;
  const activeSubs = state.subtitles.filter(s => state.currentTime >= s.start && state.currentTime <= s.start + s.duration);
  if (activeSubs.length === 0) return null;
  const ordered = [...activeSubs].sort((a, b) => (a.id === state.selectedSubId ? -1 : b.id === state.selectedSubId ? 1 : 0));
  for (const sub of ordered) {
    if (Math.abs(normX - sub.x) <= 0.36 && Math.abs(normY - sub.y) <= 0.08) {
      return sub;
    }
  }
  return null;
}

function updateSubPos(e, sub) {
  const rect = canvas.getBoundingClientRect();
  sub.x = Math.max(0.05, Math.min(0.95, (e.clientX - rect.left) / rect.width));
  sub.y = Math.max(0.05, Math.min(0.95, (e.clientY - rect.top) / rect.height));
  renderFrame();
}

canvas.addEventListener('pointerdown', (e) => {
  e.preventDefault();
  e.stopPropagation();
  if (state.isPlaying) togglePlay(false);
  try { canvas.setPointerCapture(e.pointerId); } catch (_) {}

  const rect = canvas.getBoundingClientRect();
  const normX = (e.clientX - rect.left) / rect.width, normY = (e.clientY - rect.top) / rect.height;
  const canvasX = normX * canvas.width, canvasY = normY * canvas.height;
  const sel = getActiveVisualClipAtCurrentTime() || getSelectedVisualClip();

  if (state.eyedropperMode && sel) {
    pushUndo();
    const px = ctx.getImageData(Math.round(canvasX), Math.round(canvasY), 1, 1).data;
    sel.clip.cutout.keyColor = '#' + [px[0], px[1], px[2]].map(v => v.toString(16).padStart(2, '0')).join('');
    state.eyedropperMode = false;
    showToast(`已吸取去背顏色：${sel.clip.cutout.keyColor}`);
    renderDrawer();
    renderFrame();
    scheduleAutoSaveDraft();
    return;
  }

  if (state.penEditMode && sel) {
    pushUndo();
    if (!sel.clip.mask.penPoints) sel.clip.mask.penPoints = [];
    sel.clip.mask.penPoints.push({ x: normX, y: normY });
    showToast(`已加入第 ${sel.clip.mask.penPoints.length} 個鋼筆錨點`);
    renderDrawer();
    renderFrame();
    scheduleAutoSaveDraft();
    return;
  }

  if (sel) {
    state.selectedClipId = sel.clip.id;
    state.lastSelectedType = sel.isPip ? 'pip' : 'clip';

    const localT = getClipLocalTime(sel.clip, sel.isPip);
    const boxInfo = getSelectionBoxHandles(sel, canvas.width, canvas.height);
    if (boxInfo) {
      let hitHandleId = null;
      let minDist = 26;
      for (const h of boxInfo.handles) {
        const d = Math.hypot(canvasX - h.x, canvasY - h.y);
        if (d <= minDist) {
          minDist = d;
          hitHandleId = h.id;
        }
      }
      if (!hitHandleId) {
        const { box } = boxInfo;
        const edgePad = 16;
        const withinX = canvasX >= box.left - edgePad && canvasX <= box.right + edgePad;
        const withinY = canvasY >= box.top - edgePad && canvasY <= box.bottom + edgePad;
        if (withinY && Math.abs(canvasX - box.left) <= edgePad) hitHandleId = 'w';
        else if (withinY && Math.abs(canvasX - box.right) <= edgePad) hitHandleId = 'e';
        else if (withinX && Math.abs(canvasY - box.top) <= edgePad) hitHandleId = 'n';
        else if (withinX && Math.abs(canvasY - box.bottom) <= edgePad) hitHandleId = 's';
      }

      if (hitHandleId) {
        pushUndo();
        draggingCanvasItem = {
          type: 'handle', mode: state.canvasBoxMode, handleId: hitHandleId, clip: sel.clip, isPip: sel.isPip, localT,
          startX: e.clientX, startY: e.clientY, origTr: { ...getInterpolatedTransform(sel.clip, localT) },
          origRects: { ...boxInfo.rects }, origCrop: { ...(sel.clip.crop || { left: 0, right: 0, top: 0, bottom: 0 }) }
        };
        renderTimeline();
        renderFrame();
        return;
      }
    }
  }

  const hitSub = isPointInsideVisibleSubtitle(normX, normY);
  if (hitSub && state.activeTab === 'text') {
    pushUndo();
    state.selectedSubId = hitSub.id;
    state.lastSelectedType = 'sub';
    draggingCanvasItem = { type: 'sub', sub: hitSub };
    updateDeleteButtonLabel();
    updateSubPos(e, hitSub);
    return;
  }

  if (sel) {
    pushUndo();
    const localT = getClipLocalTime(sel.clip, sel.isPip);
    const curTr = getInterpolatedTransform(sel.clip, localT);
    draggingCanvasItem = {
      type: 'move', clip: sel.clip, isPip: sel.isPip, localT,
      startX: e.clientX, startY: e.clientY, origX: curTr.x, origY: curTr.y
    };
    updateDeleteButtonLabel();
    renderTimeline();
    renderFrame();
  } else {
    showToast('請先匯入主影片或畫中畫素材，即可在畫布上自由移動與裁切');
  }
});

window.addEventListener('pointermove', (e) => {
  if (!draggingCanvasItem) return;
  e.preventDefault();
  const rect = canvas.getBoundingClientRect();
  const scaleRatioX = canvas.width / rect.width, scaleRatioY = canvas.height / rect.height;
  if (draggingCanvasItem.type === 'sub') {
    updateSubPos(e, draggingCanvasItem.sub);
  } else if (draggingCanvasItem.type === 'move') {
    updateClipActiveTransform(draggingCanvasItem.clip, draggingCanvasItem.localT, {
      x: draggingCanvasItem.origX + (e.clientX - draggingCanvasItem.startX) * scaleRatioX,
      y: draggingCanvasItem.origY + (e.clientY - draggingCanvasItem.startY) * scaleRatioY
    });
    if (state.activeTab === 'keyframe') renderDrawer();
    renderFrame();
  } else if (draggingCanvasItem.type === 'handle') {
    const dx = (e.clientX - draggingCanvasItem.startX) * scaleRatioX, dy = (e.clientY - draggingCanvasItem.startY) * scaleRatioY;
    const { handleId, clip, localT, origTr, origRects, origCrop } = draggingCanvasItem;
    if (draggingCanvasItem.mode === 'transform') {
      let nextScaleX = origTr.scaleX ?? 1, nextScaleY = origTr.scaleY ?? 1;
      if (handleId.length === 2) {
        const uniformMul = Math.max(0.1, 1 + ((dx * (handleId.includes('e') ? 1 : -1)) / origRects.baseW + (dy * (handleId.includes('s') ? 1 : -1)) / origRects.baseH));
        nextScaleX = Math.max(0.1, Math.min(5.0, (origTr.scaleX ?? 1) * uniformMul));
        nextScaleY = Math.max(0.1, Math.min(5.0, (origTr.scaleY ?? 1) * uniformMul));
      } else {
        if (handleId === 'e') nextScaleX = Math.max(0.08, Math.min(5.0, (origTr.scaleX ?? 1) + (dx * 2) / origRects.baseW));
        if (handleId === 'w') nextScaleX = Math.max(0.08, Math.min(5.0, (origTr.scaleX ?? 1) - (dx * 2) / origRects.baseW));
        if (handleId === 's') nextScaleY = Math.max(0.08, Math.min(5.0, (origTr.scaleY ?? 1) + (dy * 2) / origRects.baseH));
        if (handleId === 'n') nextScaleY = Math.max(0.08, Math.min(5.0, (origTr.scaleY ?? 1) - (dy * 2) / origRects.baseH));
      }
      updateClipActiveTransform(clip, localT, { scaleX: nextScaleX, scaleY: nextScaleY });
      if (state.activeTab === 'keyframe') renderDrawer();
      renderFrame();
    } else if (draggingCanvasItem.mode === 'crop') {
      if (!clip.crop) clip.crop = { left: 0, right: 0, top: 0, bottom: 0 };
      const dw = Math.max(10, origRects.dispW), dh = Math.max(10, origRects.dispH);
      if (handleId.includes('w')) clip.crop.left = Math.max(0, Math.min(0.9 - origCrop.right, origCrop.left + dx / dw));
      if (handleId.includes('e')) clip.crop.right = Math.max(0, Math.min(0.9 - origCrop.left, origCrop.right - dx / dw));
      if (handleId.includes('n')) clip.crop.top = Math.max(0, Math.min(0.9 - origCrop.bottom, origCrop.top + dy / dh));
      if (handleId.includes('s')) clip.crop.bottom = Math.max(0, Math.min(0.9 - origCrop.top, origCrop.bottom - dy / dh));
      renderFrame();
    }
  }
}, { passive: false });

const finishCanvasDrag = (e) => {
  if (!draggingCanvasItem) return;
  try { if (e && typeof e.pointerId === 'number') canvas.releasePointerCapture(e.pointerId); } catch (_) {}
  draggingCanvasItem = null;
  renderDrawer();
  scheduleAutoSaveDraft();
};
window.addEventListener('pointerup', finishCanvasDrag);
window.addEventListener('pointercancel', finishCanvasDrag);

// ====== 畫布比例切換 ======
function applyCanvasResolutionForRatio(ratio, exportQualityMode = null) {
  if (!exportQualityMode) {
    state.renderScaleFactor = 1;
    if (ratio === '9:16') { canvas.width = 360; canvas.height = 640; canvas.style.aspectRatio = '9 / 16'; }
    else if (ratio === '16:9') { canvas.width = 640; canvas.height = 360; canvas.style.aspectRatio = '16 / 9'; }
    else { canvas.width = 480; canvas.height = 480; canvas.style.aspectRatio = '1 / 1'; }
    return;
  }
  if (exportQualityMode === '4k') {
    if (ratio === '9:16') { canvas.width = 2160; canvas.height = 3840; state.renderScaleFactor = 6; }
    else if (ratio === '16:9') { canvas.width = 3840; canvas.height = 2160; state.renderScaleFactor = 6; }
    else { canvas.width = 2160; canvas.height = 2160; state.renderScaleFactor = 4.5; }
  } else {
    if (ratio === '9:16') { canvas.width = 1080; canvas.height = 1920; state.renderScaleFactor = 3; }
    else if (ratio === '16:9') { canvas.width = 1920; canvas.height = 1080; state.renderScaleFactor = 3; }
    else { canvas.width = 1080; canvas.height = 1080; state.renderScaleFactor = 2.25; }
  }
}

document.querySelectorAll('.ratio-btn').forEach(btn => {
  btn.onclick = () => {
    document.querySelectorAll('.ratio-btn').forEach(b => b.classList.remove('active'));
    btn.classList.add('active');
    state.ratio = btn.dataset.ratio;
    applyCanvasResolutionForRatio(state.ratio, null);
    renderFrame();
    scheduleAutoSaveDraft();
  };
});

// ====== 媒體檔案匯入 ======
function loadMediaFile(file, onReady) {
  const fileId = 'file-' + Date.now() + '-' + Math.random().toString(36).slice(2, 8);
  saveMediaBlobToDB(fileId, file);
  const url = URL.createObjectURL(file);
  if (file.type.startsWith('image/')) {
    const img = new Image();
    img.onload = () => onReady({ fileId, origFileName: file.name, mediaEl: img, mediaType: 'image', duration: 5.0, maxDuration: 120 });
    img.src = url;
  } else {
    const vid = document.createElement('video');
    vid.src = url;
    vid.preload = 'auto';
    vid.playsInline = true;
    vid.setAttribute('playsinline', '');
    vid.setAttribute('webkit-playsinline', '');
    mountVideoToDecodePool(vid);
    ensureAudioNode(vid);
    vid.onloadeddata = () => {
      if (vid._imported) return;
      vid._imported = true;
      requestVideoSeek(vid, 0.01);
      const realDur = (vid.duration && isFinite(vid.duration)) ? roundSec(vid.duration) : 10;
      onReady({ fileId, origFileName: file.name, mediaEl: vid, mediaType: 'video', duration: realDur, maxDuration: realDur });
    };
    vid.onseeked = () => {
      if (!state.isExporting) renderFrame();
      if (typeof vid._pendingSeekTime === 'number') {
        const nextT = vid._pendingSeekTime;
        vid._pendingSeekTime = null;
        if (Math.abs(vid.currentTime - nextT) > 0.008) vid.currentTime = nextT;
      }
    };
    vid.load();
  }
}

document.getElementById('videoFileInput').onchange = (e) => {
  const files = Array.from(e.target.files);
  if (files.length > 0) pushUndo();
  files.forEach(file => loadMediaFile(file, ({ fileId, origFileName, mediaEl, mediaType, duration, maxDuration }) => {
    ensureMainClipsTimelineStarts();
    const lastEnd = state.clips.reduce((max, c) => Math.max(max, (c.start || 0) + c.duration), 0);
    const id = 'clip-' + Date.now() + Math.random();
    state.clips.push(createDefaultClipProps({ id, fileId, origFileName, name: file.name.slice(0, 12), start: roundSec(lastEnd), duration, maxDuration, mediaEl, mediaType }));
    state.selectedClipId = id;
    state.lastSelectedType = 'clip';
    state.multiSelectedIds = [id];
    updateDeleteButtonLabel();
    updateGroupButtonUI();
    renderTimeline();
    renderDrawer();
    renderFrame();
    scheduleAutoSaveDraft();
    showToast(`已匯入主軌：${file.name}`);
  }));
  e.target.value = '';
};

document.getElementById('pipFileInput').onchange = (e) => {
  const files = Array.from(e.target.files);
  if (files.length > 0) pushUndo();
  const targetTrack = state.pipTracks.find(t => t.id === window._targetPipTrackId) || state.pipTracks[0];
  files.forEach(file => loadMediaFile(file, ({ fileId, origFileName, mediaEl, mediaType, duration, maxDuration }) => {
    const id = 'pip-' + Date.now() + Math.random();
    targetTrack.clips.push(createDefaultClipProps({ id, fileId, origFileName, name: file.name.slice(0, 12), start: roundSec(state.currentTime), duration, maxDuration, mediaEl, mediaType }));
    state.selectedClipId = id;
    state.lastSelectedType = 'pip';
    state.multiSelectedIds = [id];
    updateDeleteButtonLabel();
    updateGroupButtonUI();
    renderTimeline();
    renderDrawer();
    renderFrame();
    scheduleAutoSaveDraft();
    showToast(`已匯入畫中畫：${file.name}`);
  }));
  e.target.value = '';
};

document.getElementById('bgFileInput').onchange = (e) => {
  const file = e.target.files[0];
  if (!file) return;
  pushUndo();
  loadMediaFile(file, ({ fileId, mediaEl, mediaType }) => {
    if (mediaType === 'video') { mediaEl.loop = true; mediaEl.muted = true; }
    state.background = { ...state.background, mode: 'custom', mediaEl, mediaType, mediaName: file.name, mediaFileId: fileId };
    renderDrawer();
    renderFrame();
    scheduleAutoSaveDraft();
    showToast(`已套用自訂底板：${file.name}`);
  });
  e.target.value = '';
};

document.getElementById('audioFileInput').onchange = (e) => {
  const files = Array.from(e.target.files);
  if (files.length > 0) pushUndo();
  files.forEach(file => {
    const fileId = 'file-aud-' + Date.now() + '-' + Math.random().toString(36).slice(2, 8);
    saveMediaBlobToDB(fileId, file);
    const audioEl = new Audio(URL.createObjectURL(file));
    audioEl.preload = 'auto';
    ensureAudioNode(audioEl);
    audioEl.onloadedmetadata = () => {
      const id = 'aud-' + Date.now() + Math.random();
      const realDur = (audioEl.duration && isFinite(audioEl.duration)) ? roundSec(audioEl.duration) : 15;
      state.audioClips.push({ id, groupId: null, fileId, origFileName: file.name, name: file.name.slice(0, 14), fromVideo: false, start: roundSec(state.currentTime), trimStart: 0, duration: realDur, maxDuration: realDur, gain: 1.0, muted: false, mediaEl: audioEl });
      state.selectedAudioId = id;
      state.lastSelectedType = 'audio';
      state.multiSelectedIds = [id];
      updateDeleteButtonLabel();
      updateGroupButtonUI();
      renderTimeline();
      renderDrawer();
      scheduleAutoSaveDraft();
      showToast(`已插入音樂音軌：${file.name} 🎵`);
    };
  });
  e.target.value = '';
};

document.getElementById('videoToAudioInput').onchange = (e) => {
  const files = Array.from(e.target.files);
  if (files.length > 0) pushUndo();
  files.forEach(file => {
    const fileId = 'file-v2a-' + Date.now() + '-' + Math.random().toString(36).slice(2, 8);
    saveMediaBlobToDB(fileId, file);
    const vidAud = createClonedVideoElement(URL.createObjectURL(file), 0.01);
    vidAud.onloadedmetadata = () => {
      const id = 'aud-' + Date.now() + Math.random();
      const realDur = (vidAud.duration && isFinite(vidAud.duration)) ? roundSec(vidAud.duration) : 15;
      state.audioClips.push({ id, groupId: null, fileId, origFileName: file.name, name: file.name.slice(0, 14), fromVideo: true, start: roundSec(state.currentTime), trimStart: 0, duration: realDur, maxDuration: realDur, gain: 1.0, muted: false, mediaEl: vidAud });
      state.selectedAudioId = id;
      state.lastSelectedType = 'audio';
      state.multiSelectedIds = [id];
      updateDeleteButtonLabel();
      updateGroupButtonUI();
      renderTimeline();
      renderDrawer();
      scheduleAutoSaveDraft();
      showToast(`已將影片轉成獨立音軌：${file.name} 🎬➡️🎵`);
    };
  });
  e.target.value = '';
};

document.getElementById('fontFileInput').onchange = async (e) => {
  const file = e.target.files[0];
  if (!file) return;
  const fontName = 'CustomFont_' + Date.now();
  const face = new FontFace(fontName, await file.arrayBuffer());
  await face.load();
  document.fonts.add(face);
  FREE_FONTS.unshift({ name: file.name.replace(/\.[^/.]+$/, ''), family: `'${fontName}', sans-serif`, cat: '特色', desc: '本機匯入自訂字體' });
  const sub = state.subtitles.find(s => s.id === state.selectedSubId);
  if (sub) { pushUndo(); sub.font = `'${fontName}', sans-serif`; }
  renderDrawer();
  renderFrame();
  scheduleAutoSaveDraft();
  showToast('自訂字體載入成功！');
  e.target.value = '';
};

// ====== 播放控制迴圈 ======
let lastTs = 0, exportSegmentStopTime = null, exportProgressHook = null;

// ====== 播放控制迴圈 ======
function tick(ts) {
  if (!state.isPlaying || state.isExporting) return;
  if (!lastTs) lastTs = ts;
  const dt = (ts - lastTs) / 1000;
  lastTs = ts;

  // 【優化點】：反轉追蹤邏輯，讓 UI 追著主軌道正在播放的影片 currentTime 跑
  let syncedFromVideo = false;
  for (const c of state.clips) {
    const cStart = c.start || 0;
    if (state.currentTime >= cStart && state.currentTime < cStart + c.duration && c.mediaEl?.tagName === 'VIDEO') {
      if (!c.mediaEl.paused) {
        const realLocal = (c.mediaEl.currentTime - (c.trimStart || 0)) / (c.speed || 1.0);
        state.currentTime = roundSec(cStart + realLocal);
        syncedFromVideo = true;
      }
      break;
    }
  }

  // 若沒遇到影片（例如空檔或純音樂），才依靠 requestAnimationFrame 的 dt 補償
  if (!syncedFromVideo) {
    state.currentTime = roundSec(state.currentTime + dt);
  }

  const targetStop = exportSegmentStopTime !== null ? exportSegmentStopTime : getTotalDuration();
  if (exportProgressHook) exportProgressHook(state.currentTime);
  if (state.currentTime >= targetStop) {
    state.currentTime = exportSegmentStopTime !== null ? targetStop : 0;
    togglePlay(false);
  } else {
    if (timelineScroll) timelineScroll.scrollLeft = Math.round(state.currentTime * state.pxPerSec);
    syncVideoElements(false);
    checkAutoSpeakSubtitles();
    renderFrame();
    requestAnimationFrame(tick);
  }
}

function togglePlay(force) {
  const hasAnyPip = state.pipTracks.some(t => t.clips.length > 0);
  if (state.clips.length === 0 && !hasAnyPip && state.subtitles.length === 0 && state.audioClips.length === 0) {
    return showToast('請先匯入影片、音訊或新增字幕再播放');
  }
  state.isPlaying = typeof force === 'boolean' ? force : !state.isPlaying;
  const playBtn = document.getElementById('playBtn');
  if (playBtn) playBtn.textContent = state.isPlaying ? '⏸' : '▶';

  if (state.isPlaying) {
    getAudioCtx();
    lastTs = 0;
    clearSpokenSubIds();
    syncVideoElements(true);
    checkAutoSpeakSubtitles();
    ensureMainClipsTimelineStarts();
    const isMainVis = state.trackVisibility.main !== false;
    state.clips.forEach(c => {
      if (c.mediaEl?.tagName === 'VIDEO') {
        mountVideoToDecodePool(c.mediaEl);
        c.mediaEl.playbackRate = c.speed || 1.0;
        applyMediaAudioGain(c.mediaEl, c.muted || !isMainVis, c.audioGain ?? 1.0);
        const cStart = c.start || 0;
        if (state.currentTime >= cStart && state.currentTime < cStart + c.duration) c.mediaEl.play().catch(() => {});
      }
    });
    state.pipTracks.forEach(tr => {
      const isPipVis = tr.visible !== false;
      tr.clips.forEach(p => {
        if (p.mediaEl?.tagName === 'VIDEO') {
          mountVideoToDecodePool(p.mediaEl);
          p.mediaEl.playbackRate = p.speed || 1.0;
          applyMediaAudioGain(p.mediaEl, p.muted || !isPipVis, p.audioGain ?? 1.0);
          const pStart = p.start || 0;
          if (state.currentTime >= pStart && state.currentTime < pStart + p.duration) p.mediaEl.play().catch(() => {});
        }
      });
    });
    const isAudVis = state.trackVisibility.audio !== false;
    state.audioClips.forEach(a => {
      if (a.mediaEl) {
        applyMediaAudioGain(a.mediaEl, a.muted || !isAudVis, a.gain ?? 1.0);
        const aStart = a.start || 0;
        if (state.currentTime >= aStart && state.currentTime < aStart + a.duration) {
          a.mediaEl.currentTime = Math.max(0.01, (a.trimStart || 0) + (state.currentTime - aStart));
          a.mediaEl.play().catch(() => {});
        }
      }
    });
    if (state.background.mode === 'custom' && state.background.mediaEl?.tagName === 'VIDEO') {
      mountVideoToDecodePool(state.background.mediaEl);
      state.background.mediaEl.muted = true;
      state.background.mediaEl.play().catch(() => {});
    }
    if (!state.isExporting) requestAnimationFrame(tick);
  } else {
    if ('speechSynthesis' in window) window.speechSynthesis.cancel();
    state.clips.forEach(c => { if (c.mediaEl?.tagName === 'VIDEO') c.mediaEl.pause(); });
    state.pipTracks.forEach(tr => tr.clips.forEach(p => { if (p.mediaEl?.tagName === 'VIDEO') p.mediaEl.pause(); }));
    state.audioClips.forEach(a => { if (a.mediaEl) a.mediaEl.pause(); });
    if (state.background.mediaEl?.tagName === 'VIDEO') state.background.mediaEl.pause();
    renderFrame();
  }
}

document.getElementById('playBtn').onclick = () => {
  exportSegmentStopTime = null;
  exportProgressHook = null;
  togglePlay();
};

document.getElementById('undoBtn').onclick = undoLastAction;
document.getElementById('redoBtn').onclick = redoNextAction;
document.getElementById('deleteSelectedBtn').onclick = deleteCurrentSelected;

document.getElementById('clearAllBtn').onclick = () => {
  pushUndo();
  if ('speechSynthesis' in window) window.speechSynthesis.cancel();
  state.clips.forEach(c => { if (c.mediaEl?.tagName === 'VIDEO') c.mediaEl.pause(); });
  state.audioClips.forEach(a => { if (a.mediaEl) a.mediaEl.pause(); });
  state.clips = [];
  state.pipTracks = [{ id: 'pip-track-1', name: '畫中畫 L1 (頂層)', visible: true, clips: [] }];
  state.subtitles = [];
  state.audioClips = [];
  state.trackVisibility = { main: true, audio: true, sub: true };
  state.selectedClipId = null;
  state.selectedSubId = null;
  state.selectedAudioId = null;
  state.lastSelectedType = 'clip';
  state.multiSelectedIds = [];
  state.currentTime = 0;
  if (timelineScroll) timelineScroll.scrollLeft = 0;
  updateDeleteButtonLabel();
  updateGroupButtonUI();
  renderTimeline();
  renderDrawer();
  renderFrame();
  scheduleAutoSaveDraft();
  showToast('已清空所有軌道（可按「↩️ 上一步」救回）🧹');
};

window.addEventListener('keydown', (e) => {
  const tag = document.activeElement?.tagName;
  if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') return;
  if (e.code === 'Space') { e.preventDefault(); togglePlay(); }
  else if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'g') { e.preventDefault(); toggleGroupLinkSelection(); }
  else if ((e.ctrlKey || e.metaKey) && !e.shiftKey && e.key.toLowerCase() === 'z') { e.preventDefault(); undoLastAction(); }
  else if (((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'y') || ((e.ctrlKey || e.metaKey) && e.shiftKey && e.key.toLowerCase() === 'z')) { e.preventDefault(); redoNextAction(); }
  else if (((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'b') || e.key.toLowerCase() === 's') { e.preventDefault(); splitAtPlayhead(); }
  else if (e.key === 'Delete' || e.key === 'Backspace') { e.preventDefault(); deleteCurrentSelected(); }
  else if (e.key === 'ArrowLeft') { e.preventDefault(); seekTo(state.currentTime - (e.shiftKey ? 1.0 : 0.1)); }
  else if (e.key === 'ArrowRight') { e.preventDefault(); seekTo(state.currentTime + (e.shiftKey ? 1.0 : 0.1)); }
});

// ====== 1080p / 4K 高畫質渲染與匯出引擎 ======
const exportModalBackdrop = document.getElementById('exportModalBackdrop');
const exportOptionsList = document.getElementById('exportOptionsList');
const exportProgressBox = document.getElementById('exportProgressBox');
const exportPercentBig = document.getElementById('exportPercentBig');
const exportProgressText = document.getElementById('exportProgressText');
const exportProgressSub = document.getElementById('exportProgressSub');
const exportProgressFill = document.getElementById('exportProgressFill');

function updateExportQualityUI() {
  const is4K = state.exportQuality === '4k';
  document.getElementById('qCard1080')?.classList.toggle('active', !is4K);
  document.getElementById('qCard4K')?.classList.toggle('active', is4K);
  const qLabel = is4K ? '4K 60fps (45Mbps)' : '1080p 60fps (18Mbps)';
  const segs = collectEditableSegments();
  document.getElementById('fullExportDesc').textContent = `輸出 1 支 ${qLabel} MP4 完整影片檔`;
  document.getElementById('splitCountDesc').textContent = `同時下載 1 支完整影片 ＋ 目前已裁切的 ${segs.length} 份獨立編輯片段（皆為 ${qLabel}）`;
}
document.getElementById('qCard1080').onclick = () => { state.exportQuality = '1080p'; updateExportQualityUI(); };
document.getElementById('qCard4K').onclick = () => { state.exportQuality = '4k'; updateExportQualityUI(); };

function detectBestExportFormat() {
  for (const mime of ['video/mp4;codecs=avc1.42E01E,mp4a.40.2', 'video/mp4;codecs=avc1,mp4a.40.2', 'video/mp4']) {
    if (MediaRecorder.isTypeSupported(mime)) return { mimeType: mime, ext: 'mp4' };
  }
  for (const mime of ['video/webm;codecs=vp9,opus', 'video/webm;codecs=vp8,opus', 'video/webm']) {
    if (MediaRecorder.isTypeSupported(mime)) return { mimeType: mime, ext: 'webm' };
  }
  return { mimeType: '', ext: 'webm' };
}

function collectEditableSegments() {
  ensureMainClipsTimelineStarts();
  const list = [];
  state.clips.forEach((c, idx) => {
    const s = roundSec(c.start || 0);
    list.push({ label: `主軌分段${idx + 1}_${c.name.replace(/[^\w\u4e00-\u9fa5-]/g, '')}`, start: s, end: roundSec(s + c.duration) });
  });
  state.pipTracks.forEach((tr, tIdx) => {
    if (tr.visible === false) return;
    tr.clips.forEach((p, pIdx) => {
      const s = roundSec(p.start || 0);
      list.push({ label: `頂層${tIdx + 1}分段${pIdx + 1}_${p.name.replace(/[^\w\u4e00-\u9fa5-]/g, '')}`, start: s, end: roundSec(s + p.duration) });
    });
  });
  return list;
}

async function prepareAndSyncAllMediaForExportTime(tSec, isPlayingAudio) {
  ensureMainClipsTimelineStarts();
  const seekPromises = [];
  const isMainVis = state.trackVisibility.main !== false;

  for (const c of state.clips) {
    if (c.mediaEl?.tagName === 'VIDEO') {
      mountVideoToDecodePool(c.mediaEl);
      c.mediaEl.playbackRate = c.speed || 1.0;
      applyMediaAudioGain(c.mediaEl, c.muted || !isMainVis, c.audioGain ?? 1.0);
      const cStart = c.start || 0;
      if (tSec >= cStart && tSec < cStart + c.duration) {
        const targetT = Math.max(0.01, (c.trimStart || 0) + (tSec - cStart) * c.speed);
        if (c.mediaEl.paused || Math.abs(c.mediaEl.currentTime - targetT) > 0.18 || c.mediaEl.readyState < 2) {
          seekPromises.push(seekMediaAndWaitReady(c.mediaEl, targetT, 350));
        }
        if (isPlayingAudio && c.mediaEl.paused && !c.mediaEl.ended) {
          c.mediaEl.play().catch(() => {});
        }
      } else {
        if (!c.mediaEl.paused) c.mediaEl.pause();
        if (cStart > tSec && cStart - tSec <= 0.6) {
          const preTarget = Math.max(0.01, c.trimStart || 0);
          if (Math.abs(c.mediaEl.currentTime - preTarget) > 0.05) {
            requestVideoSeek(c.mediaEl, preTarget);
          }
        }
      }
    }
  }

  for (const tr of state.pipTracks) {
    const isPipVis = tr.visible !== false;
    for (const pClip of tr.clips) {
      if (pClip.mediaEl?.tagName === 'VIDEO') {
        mountVideoToDecodePool(pClip.mediaEl);
        pClip.mediaEl.playbackRate = pClip.speed || 1.0;
        applyMediaAudioGain(pClip.mediaEl, pClip.muted || !isPipVis, pClip.audioGain ?? 1.0);
        const pStart = pClip.start || 0;
        if (tSec >= pStart && tSec < pStart + pClip.duration) {
          const targetT = Math.max(0.01, (pClip.trimStart || 0) + (tSec - pStart) * pClip.speed);
          if (pClip.mediaEl.paused || Math.abs(pClip.mediaEl.currentTime - targetT) > 0.18 || pClip.mediaEl.readyState < 2) {
            seekPromises.push(seekMediaAndWaitReady(pClip.mediaEl, targetT, 350));
          }
          if (isPlayingAudio && pClip.mediaEl.paused && !pClip.mediaEl.ended) {
            pClip.mediaEl.play().catch(() => {});
          }
        } else {
          if (!pClip.mediaEl.paused) pClip.mediaEl.pause();
          if (pStart > tSec && pStart - tSec <= 0.6) {
            const preTarget = Math.max(0.01, pClip.trimStart || 0);
            if (Math.abs(pClip.mediaEl.currentTime - preTarget) > 0.05) {
              requestVideoSeek(pClip.mediaEl, preTarget);
            }
          }
        }
      }
    }
  }

  const isAudVis = state.trackVisibility.audio !== false;
  for (const aClip of state.audioClips) {
    if (!aClip.mediaEl) continue;
    if (aClip.mediaEl.tagName === 'VIDEO') mountVideoToDecodePool(aClip.mediaEl);
    applyMediaAudioGain(aClip.mediaEl, aClip.muted || !isAudVis, aClip.gain ?? 1.0);
    const aStart = aClip.start || 0;
    if (tSec >= aStart && tSec < aStart + aClip.duration) {
      const targetT = Math.max(0.01, (aClip.trimStart || 0) + (tSec - aStart));
      if (Math.abs(aClip.mediaEl.currentTime - targetT) > 0.18) {
        try { aClip.mediaEl.currentTime = Math.min(aClip.mediaEl.duration || 999, targetT); } catch (_) {}
      }
      if (isPlayingAudio && aClip.mediaEl.paused) {
        aClip.mediaEl.play().catch(() => {});
      }
    } else {
      if (!aClip.mediaEl.paused) aClip.mediaEl.pause();
    }
  }

  if (state.background.mode === 'custom' && state.background.mediaEl?.tagName === 'VIDEO') {
    const bgVid = state.background.mediaEl;
    mountVideoToDecodePool(bgVid);
    bgVid.muted = true;
    if (isPlayingAudio && bgVid.paused) bgVid.play().catch(() => {});
  }

  if (seekPromises.length > 0) {
    await Promise.all(seekPromises);
  }
}

function recordTimeRangeHighQuality(startSec, endSec, baseFilename, taskIndex, totalTasks) {
  return new Promise(async (resolve) => {
    getAudioCtx();
    const exportMixDest = getExportMixDest();
    const videoStream = canvas.captureStream(60);
    const combinedStream = new MediaStream();
    videoStream.getVideoTracks().forEach(track => combinedStream.addTrack(track));
    if (exportMixDest?.stream) exportMixDest.stream.getAudioTracks().forEach(track => combinedStream.addTrack(track));

    const fmt = detectBestExportFormat(), is4K = state.exportQuality === '4k';
    const recOptions = { videoBitsPerSecond: is4K ? 45000000 : 18000000 };
    if (fmt.mimeType) recOptions.mimeType = fmt.mimeType;

    const recorder = new MediaRecorder(combinedStream, recOptions), chunks = [];
    recorder.ondataavailable = e => { if (e.data.size > 0) chunks.push(e.data); };
    recorder.onstop = () => {
      downloadBlobAsFile(new Blob(chunks, { type: fmt.mimeType || 'video/mp4' }), `${baseFilename}.${fmt.ext}`);
      resolve(fmt.ext);
    };

    const segDur = Math.max(0.1, endSec - startSec);
    const qTag = is4K ? '4K · 60fps' : '1080p · 60fps';

    state.currentTime = startSec;
    if (timelineScroll) timelineScroll.scrollLeft = Math.round(startSec * state.pxPerSec);
    await prepareAndSyncAllMediaForExportTime(startSec, false);
    renderFrame();

    state.isPlaying = true;
    const playBtn = document.getElementById('playBtn');
    if (playBtn) playBtn.textContent = '⏸';
    await prepareAndSyncAllMediaForExportTime(startSec, true);

    recorder.start();
    const wallStartMs = performance.now();
    let cancelled = false;

    const exportLoop = async () => {
      if (cancelled || !state.isPlaying) return;
      const elapsedSec = (performance.now() - wallStartMs) / 1000;
      const curT = roundSec(Math.min(endSec, startSec + elapsedSec));
      state.currentTime = curT;

      const localElapsed = Math.max(0, Math.min(segDur, curT - startSec));
      const overallPct = Math.min(99, Math.round(((taskIndex + localElapsed / segDur) / totalTasks) * 100));
      exportPercentBig.textContent = `${overallPct}%`;
      exportProgressFill.style.width = `${overallPct}%`;
      exportProgressSub.textContent = `本段進度：${formatTime(localElapsed)} / ${formatTime(segDur)}（${qTag} · ${state.ratio} · ${fmt.ext.toUpperCase()}）`;

      await prepareAndSyncAllMediaForExportTime(curT, true);
      renderFrame();

      if (curT >= endSec) {
        cancelled = true;
        togglePlay(false);
        if (recorder.state !== 'inactive') recorder.stop();
      } else {
        requestAnimationFrame(exportLoop);
      }
    };

    requestAnimationFrame(exportLoop);
  });
}

async function runBatchExport(includeSplits) {
  if (state.isExporting) return;
  state.isExporting = true;
  exportOptionsList.style.display = 'none';
  exportProgressBox.style.display = 'block';
  const qMode = state.exportQuality, qLabel = qMode === '4k' ? '4K60' : '1080p60';
  applyCanvasResolutionForRatio(state.ratio, qMode);
  const stamp = new Date().toISOString().slice(11, 19).replace(/:/g, '');
  const segments = includeSplits ? collectEditableSegments() : [], totalTasks = 1 + segments.length;

  exportProgressText.textContent = `正在渲染完整影片 (1 / ${totalTasks})...`;
  const usedExt = await recordTimeRangeHighQuality(0, getTotalDuration(), `CutVideo_完整影片_${qLabel}_${stamp}`, 0, totalTasks);
  for (let i = 0; i < segments.length; i++) {
    const seg = segments[i];
    exportProgressText.textContent = `正在分開存檔裁切片段 (${i + 2} / ${totalTasks})：${seg.label}`;
    await new Promise(r => setTimeout(r, 350));
    await recordTimeRangeHighQuality(seg.start, seg.end, `CutVideo_${seg.label}_${qLabel}_${stamp}`, i + 1, totalTasks);
  }

  exportPercentBig.textContent = '100%';
  exportProgressFill.style.width = '100%';
  applyCanvasResolutionForRatio(state.ratio, null);
  state.isExporting = false;
  state.currentTime = 0;
  if (timelineScroll) timelineScroll.scrollLeft = 0;
  syncVideoElements(true);
  renderFrame();
  exportModalBackdrop.classList.remove('open');
  exportOptionsList.style.display = 'block';
  exportProgressBox.style.display = 'none';
  showToast(includeSplits ? `${qLabel} ${usedExt.toUpperCase()} 全部匯出完成（共 ${totalTasks} 支檔案）📦` : `${qLabel} ${usedExt.toUpperCase()} 完整影片匯出完成！🎬🔊`);
}

document.getElementById('exportBtn').onclick = () => {
  if (state.isPlaying) togglePlay(false);
  updateExportQualityUI();
  document.getElementById('relinkAssetsBox').style.display = 'none';
  exportOptionsList.style.display = 'block';
  exportProgressBox.style.display = 'none';
  exportModalBackdrop.classList.add('open');
};

document.getElementById('closeExportModalBtn').onclick = () => {
  if (state.isExporting) return showToast('正在渲染高畫質影片中，請稍候完成');
  exportModalBackdrop.classList.remove('open');
};

const canExportVideo = () => {
  const hasAnyPip = state.pipTracks.some(t => t.clips.length > 0);
  if (state.clips.length === 0 && !hasAnyPip && state.audioClips.length === 0) {
    showToast('請先匯入影片或音訊再匯出');
    return false;
  }
  if (typeof MediaRecorder === 'undefined') {
    showToast('目前瀏覽器不支援直接錄製匯出，請改用 Chrome 或 Safari 最新版');
    return false;
  }
  return true;
};
document.getElementById('optExportFullOnly').onclick = () => { if (canExportVideo()) runBatchExport(false); };
document.getElementById('optExportFullAndSplits').onclick = () => { if (canExportVideo()) runBatchExport(true); };

// ====== 註冊模組跨檔案勾子並啟動應用 ======
registerStorageHooks({
  createClonedVideoElement,
  ensureAudioNode,
  applyCanvasResolutionForRatio,
  expandSelectionWithLinkedGroups,
  updateDeleteButtonLabel,
  updateGroupButtonUI,
  renderTimeline,
  renderDrawer,
  syncVideoElements,
  renderFrame
});

registerRendererHooks({
  getActiveTrim,
  getReorderState
});

registerTimelineHooks({
  togglePlay,
  seekTo,
  requestVideoSeek,
  syncVideoElements,
  createClonedVideoElement,
  ensureAudioNode,
  renderDrawer,
  updateTabsUI,
  setDrawerCollapsed,
  addNewSubtitle
});

registerAudioVoiceHooks({
  seekTo,
  togglePlay,
  renderDrawer,
  updateTabsUI,
  syncVideoElements,
  createClonedVideoElement
});

registerDrawerHooks({
  applyClipSpeed,
  deleteCurrentSelected,
  addNewSubtitle,
  applySubtitleStyleToAll,
  seekTo,
  togglePlay
});

initProjectFileHandlers();
initTimelineInteractions();
initSrtImportHandler();
initDrawerTabs();

updateHistoryButtonsUI();
updateDeleteButtonLabel();
updateGroupButtonUI();
renderTimeline();
renderDrawer();
renderFrame();
restoreDraftFromDB();
