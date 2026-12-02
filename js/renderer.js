import {
  state,
  hexToRgb,
  adjustColorBrightness,
  formatTime,
  normalizeSubtitleObject,
  computeSubtitleBgCss,
  ensureMainClipsTimelineStarts,
  getTotalDuration,
  getActiveVisualClipAtCurrentTime,
  getClipLocalTime,
  getInterpolatedTransform
} from './state.js';

const PARTICLE_SEEDS = Array.from({ length: 150 }, (_, i) => ({
  x0: ((i * 73) % 100) / 100,
  y0: ((i * 37) % 100) / 100,
  speedMul: 0.65 + ((i * 19) % 70) / 100,
  sizeMul: 0.55 + ((i * 29) % 95) / 100,
  depthLayer: (i % 7 === 0) ? 1.35 : ((i % 3 === 0) ? 1.0 : 0.78),
  gravityMul: 0.7 + ((i * 41) % 60) / 100,
  windDir: (i % 2 === 0 ? 1 : -1) * (0.4 + ((i * 23) % 60) / 100),
  phase: (i * 1.7) % (Math.PI * 2),
  swayAmp: 0.02 + ((i * 13) % 40) / 1000,
  rotSpeed: ((i % 2 === 0 ? 1 : -1) * (1.2 + (i % 5) * 0.4))
}));

const offCanvas = document.createElement('canvas');
const offCtx = offCanvas.getContext('2d', { willReadFrequently: true });
const sharpCanvas = document.createElement('canvas');
const sharpCtx = sharpCanvas.getContext('2d', { willReadFrequently: true });
const maskCanvas = document.createElement('canvas');
const maskCtx = maskCanvas.getContext('2d');
const spotBlurCanvas = document.createElement('canvas');
const spotBlurCtx = spotBlurCanvas.getContext('2d');

let rendererHooks = {
  getActiveTrim: () => null,
  getReorderState: () => null
};

export function registerRendererHooks(hooks) {
  Object.assign(rendererHooks, hooks);
}

export function applySharpenToSource(sourceEl, srcW, srcH, sharpVal) {
  const amount = Math.max(0, Math.min(100, sharpVal || 0)) / 100;
  if (amount <= 0.005) return sourceEl;

  const maxDim = state.isExporting ? 1440 : 640;
  const scale = Math.min(1, maxDim / Math.max(srcW, srcH));
  const w = Math.max(4, Math.round(srcW * scale));
  const h = Math.max(4, Math.round(srcH * scale));

  sharpCanvas.width = w;
  sharpCanvas.height = h;
  sharpCtx.clearRect(0, 0, w, h);
  sharpCtx.drawImage(sourceEl, 0, 0, w, h);

  const imgData = sharpCtx.getImageData(0, 0, w, h);
  const src = imgData.data;
  const out = new Uint8ClampedArray(src);
  const strength = amount * 1.35;
  const rowStride = w * 4;

  for (let y = 1; y < h - 1; y++) {
    let idx = y * rowStride + 4;
    for (let x = 1; x < w - 1; x++) {
      const a = src[idx + 3];
      if (a > 0) {
        const up = idx - rowStride;
        const down = idx + rowStride;
        const left = idx - 4;
        const right = idx + 4;

        const r = src[idx];
        const g = src[idx + 1];
        const b = src[idx + 2];

        const blurR = (src[up] + src[down] + src[left] + src[right]) * 0.25;
        const blurG = (src[up + 1] + src[down + 1] + src[left + 1] + src[right + 1]) * 0.25;
        const blurB = (src[up + 2] + src[down + 2] + src[left + 2] + src[right + 2]) * 0.25;

        out[idx]     = r + (r - blurR) * strength;
        out[idx + 1] = g + (g - blurG) * strength;
        out[idx + 2] = b + (b - blurB) * strength;
      }
      idx += 4;
    }
  }

  imgData.data.set(out);
  sharpCtx.putImageData(imgData, 0, 0);
  return sharpCanvas;
}

let selfieSeg = null, latestSegMask = null, segBusy = false;
export function initAISegmentation() {
  if (selfieSeg || typeof SelfieSegmentation === 'undefined') return;
  try {
    selfieSeg = new SelfieSegmentation({
      locateFile: (file) => `https://cdn.jsdelivr.net/npm/@mediapipe/selfie_segmentation/${file}`
    });
    selfieSeg.setOptions({ modelSelection: 1, selfieMode: false });
    selfieSeg.onResults((results) => {
      latestSegMask = results.segmentationMask;
      segBusy = false;
      if (!state.isExporting) renderFrame();
    });
  } catch (err) {}
}

export function runAISegmentation(sourceEl) {
  initAISegmentation();
  if (!selfieSeg || segBusy || !sourceEl) return;
  if (sourceEl.tagName === 'VIDEO' && sourceEl.readyState < 2) return;
  segBusy = true;
  selfieSeg.send({ image: sourceEl }).catch(() => { segBusy = false; });
}

export function computeClipStageRects(clip, localT, W, H, isPipLayer) {
  const sf = state.renderScaleFactor || 1;
  const el = clip.mediaEl;
  const isVideo = el && el.tagName === 'VIDEO';
  const srcW = isVideo ? (el.videoWidth || 360) : (el?.naturalWidth || 360);
  const srcH = isVideo ? (el.videoHeight || 640) : (el?.naturalHeight || 640);
  const baseRatio = srcW / srcH, canvasRatio = W / H;
  let baseW = W, baseH = H;
  if (baseRatio > canvasRatio) { baseH = H; baseW = H * baseRatio; }
  else { baseW = W; baseH = W / baseRatio; }
  if (isPipLayer) { baseW *= 0.58; baseH *= 0.58; }

  const tr = getInterpolatedTransform(clip, localT);
  const dispW = baseW * (tr.scaleX ?? 1), dispH = baseH * (tr.scaleY ?? 1);
  const cx = W / 2 + (tr.x || 0) * sf, cy = H / 2 + (tr.y || 0) * sf;
  const crop = clip.crop || { left: 0, right: 0, top: 0, bottom: 0 };
  const fullLeft = cx - dispW / 2, fullTop = cy - dispH / 2;
  const cropLeft = fullLeft + dispW * crop.left, cropTop = fullTop + dispH * crop.top;
  const cropW = dispW * Math.max(0.05, 1 - crop.left - crop.right);
  const cropH = dispH * Math.max(0.05, 1 - crop.top - crop.bottom);
  return { baseW, baseH, dispW, dispH, cx, cy, fullLeft, fullTop, cropLeft, cropTop, cropW, cropH, tr, crop };
}

export function drawVisualClip(targetCtx, clip, localT, W, H, isPipLayer) {
  const el = clip.mediaEl;
  if (!el) return;
  const isVideo = el.tagName === 'VIDEO';
  if (isVideo && (el.error || el.readyState < 1 || el.videoWidth === 0)) return;
  if (!isVideo && (!el.complete || el.naturalWidth === 0)) return;

  const isFastPlay = state.isPlaying && !state.isExporting;
  const srcW = isVideo ? el.videoWidth : el.naturalWidth;
  const srcH = isVideo ? el.videoHeight : el.naturalHeight;
  let drawSource = el;

  if (clip.cutout && clip.cutout.mode !== 'none') {
    const procW = Math.min(isFastPlay ? 320 : 480, srcW), procH = Math.round(procW * (srcH / srcW));
    offCanvas.width = procW; offCanvas.height = procH;
    offCtx.clearRect(0, 0, procW, procH);
    offCtx.drawImage(el, 0, 0, procW, procH);

    if (clip.cutout.mode === 'chroma') {
      const imgData = offCtx.getImageData(0, 0, procW, procH), data = imgData.data;
      const targetRgb = hexToRgb(clip.cutout.keyColor || '#00ff00');
      const tol = clip.cutout.tolerance || 65, smooth = Math.max(1, clip.cutout.smoothness || 15);
      for (let i = 0; i < data.length; i += 4) {
        const dr = data[i] - targetRgb.r, dg = data[i + 1] - targetRgb.g, db = data[i + 2] - targetRgb.b;
        const dist = Math.sqrt(dr * dr + dg * dg + db * db);
        if (dist < tol) data[i + 3] = 0;
        else if (dist < tol + smooth) data[i + 3] = Math.round(data[i + 3] * ((dist - tol) / smooth));
      }
      offCtx.putImageData(imgData, 0, 0);
      drawSource = offCanvas;
    } else if (clip.cutout.mode === 'ai') {
      runAISegmentation(el);
      if (latestSegMask) {
        offCtx.globalCompositeOperation = 'destination-in';
        offCtx.drawImage(latestSegMask, 0, 0, procW, procH);
        offCtx.globalCompositeOperation = 'source-over';
        drawSource = offCanvas;
      }
    }
  }

  const col = { b: 100, c: 100, s: 100, warm: 0, sharp: 0, ...(clip.color || {}) };
  if (col.sharp > 0 && !isFastPlay) {
    const curW = drawSource.width || drawSource.videoWidth || drawSource.naturalWidth || srcW;
    const curH = drawSource.height || drawSource.videoHeight || drawSource.naturalHeight || srcH;
    drawSource = applySharpenToSource(drawSource, curW, curH, col.sharp);
  }

  const rects = computeClipStageRects(clip, localT, W, H, isPipLayer);
  const { dispW, dispH, cx, cy, tr, crop } = rects;
  const sf = state.renderScaleFactor || 1;

  targetCtx.save();
  targetCtx.imageSmoothingEnabled = !isFastPlay;
  if (!isFastPlay) targetCtx.imageSmoothingQuality = 'high';
  targetCtx.globalAlpha = clip.opacity !== undefined ? clip.opacity : 1.0;
  targetCtx.globalCompositeOperation = clip.blendMode || 'source-over';
  targetCtx.translate(cx, cy);
  targetCtx.rotate(((tr.rot || 0) * Math.PI) / 180);

  const fadeIn = clip.fadeIn || { type: 'none', dur: 0.8 };
  const fadeOut = clip.fadeOut || { type: 'none', dur: 0.8 };
  const timeRemaining = clip.duration - localT;

  let animBrightnessMul = 1.0;
  let animContrastMul = 1.0;
  let animBlurPx = 0;

  if (fadeIn.type !== 'none' && localT < fadeIn.dur) {
    const progress = Math.max(0, Math.min(1, localT / Math.max(0.05, fadeIn.dur)));
    const inv = 1 - progress;
    if (fadeIn.type === 'exposure-up') {
      animBrightnessMul *= (1 + inv * 2.2);
      animContrastMul *= (1 - inv * 0.45);
    } else if (fadeIn.type === 'blur-focus') {
      animBlurPx += inv * 24 * sf;
    }
  }

  if (fadeOut.type !== 'none' && timeRemaining < fadeOut.dur) {
    const progress = Math.max(0, Math.min(1, 1 - (timeRemaining / Math.max(0.05, fadeOut.dur))));
    if (fadeOut.type === 'exposure-down') {
      animBrightnessMul *= Math.max(0, 1 - progress);
      animContrastMul *= (1 + progress * 0.35);
    } else if (fadeOut.type === 'blur-defocus') {
      animBlurPx += progress * 24 * sf;
    }
  }

  const finalB = Math.max(0, col.b * animBrightnessMul);
  const finalC = Math.max(0, col.c * animContrastMul);
  const blurPart = animBlurPx > 0.05 ? ` blur(${animBlurPx.toFixed(1)}px)` : '';
  targetCtx.filter = `brightness(${finalB.toFixed(1)}%) contrast(${finalC.toFixed(1)}%) saturate(${col.s}%) sepia(${col.warm > 0 ? col.warm * 0.6 : 0}%) hue-rotate(${col.warm < 0 ? col.warm * 0.8 : 0}deg)${blurPart}`;

  const isEditingCrop = (!state.isPlaying && !state.isExporting && state.canvasBoxMode === 'crop' && clip.id === state.selectedClipId);
  if (isEditingCrop) {
    targetCtx.save(); targetCtx.globalAlpha = 0.26;
    targetCtx.drawImage(drawSource, -dispW / 2, -dispH / 2, dispW, dispH);
    targetCtx.restore();
  }

  const cLeftLocal = -dispW / 2 + dispW * crop.left, cTopLocal = -dispH / 2 + dispH * crop.top;
  const cWLocal = dispW * Math.max(0.05, 1 - crop.left - crop.right);
  const cHLocal = dispH * Math.max(0.05, 1 - crop.top - crop.bottom);
  targetCtx.beginPath();
  targetCtx.rect(cLeftLocal, cTopLocal, cWLocal, cHLocal);
  targetCtx.clip();

  const mask = clip.mask || { type: 'none', feather: 12, penPoints: [] };
  if (mask.type !== 'none') {
    targetCtx.beginPath();
    if (mask.type === 'circle') {
      targetCtx.arc(cLeftLocal + cWLocal / 2, cTopLocal + cHLocal / 2, Math.min(cWLocal, cHLocal) * 0.45, 0, Math.PI * 2);
      targetCtx.clip();
    } else if (mask.type === 'roundrect') {
      targetCtx.roundRect(cLeftLocal, cTopLocal, cWLocal, cHLocal, 24 * sf);
      targetCtx.clip();
    } else if (mask.type === 'feather') {
      maskCanvas.width = Math.max(10, Math.round(dispW)); maskCanvas.height = Math.max(10, Math.round(dispH));
      maskCtx.clearRect(0, 0, maskCanvas.width, maskCanvas.height);
      maskCtx.drawImage(drawSource, 0, 0, maskCanvas.width, maskCanvas.height);
      const fPx = Math.min(maskCanvas.width * 0.4, (mask.feather || 20) * 1.8 * sf);
      maskCtx.globalCompositeOperation = 'destination-in';
      const gradH = maskCtx.createLinearGradient(0, 0, maskCanvas.width, 0);
      gradH.addColorStop(0, 'rgba(0,0,0,0)'); gradH.addColorStop(Math.min(0.49, fPx / maskCanvas.width), 'rgba(0,0,0,1)');
      gradH.addColorStop(Math.max(0.51, 1 - fPx / maskCanvas.width), 'rgba(0,0,0,1)'); gradH.addColorStop(1, 'rgba(0,0,0,0)');
      maskCtx.fillStyle = gradH; maskCtx.fillRect(0, 0, maskCanvas.width, maskCanvas.height);
      const gradV = maskCtx.createLinearGradient(0, 0, 0, maskCanvas.height);
      gradV.addColorStop(0, 'rgba(0,0,0,0)'); gradV.addColorStop(Math.min(0.49, fPx / maskCanvas.height), 'rgba(0,0,0,1)');
      gradV.addColorStop(Math.max(0.51, 1 - fPx / maskCanvas.height), 'rgba(0,0,0,1)'); gradV.addColorStop(1, 'rgba(0,0,0,0)');
      maskCtx.fillStyle = gradV; maskCtx.fillRect(0, 0, maskCanvas.width, maskCanvas.height);
      maskCtx.globalCompositeOperation = 'source-over';
      drawSource = maskCanvas;
    } else if (mask.type === 'pen' && mask.penPoints && mask.penPoints.length >= 3) {
      mask.penPoints.forEach((pt, idx) => {
        const px = (pt.x - 0.5) * dispW, py = (pt.y - 0.5) * dispH;
        if (idx === 0) targetCtx.moveTo(px, py); else targetCtx.lineTo(px, py);
      });
      targetCtx.closePath(); targetCtx.clip();
    }
  }

  targetCtx.drawImage(drawSource, -dispW / 2, -dispH / 2, dispW, dispH);

  if ((fadeIn.type === 'black' || fadeIn.type === 'white') && localT < fadeIn.dur) {
    const alpha = Math.max(0, Math.min(1, 1 - (localT / Math.max(0.05, fadeIn.dur))));
    targetCtx.filter = 'none';
    targetCtx.fillStyle = fadeIn.type === 'white' ? `rgba(255,255,255,${alpha})` : `rgba(0,0,0,${alpha})`;
    targetCtx.fillRect(-dispW / 2, -dispH / 2, dispW, dispH);
  }

  if ((fadeOut.type === 'black' || fadeOut.type === 'white') && timeRemaining < fadeOut.dur) {
    const alpha = Math.max(0, Math.min(1, 1 - (timeRemaining / Math.max(0.05, fadeOut.dur))));
    targetCtx.filter = 'none';
    targetCtx.fillStyle = fadeOut.type === 'white' ? `rgba(255,255,255,${alpha})` : `rgba(0,0,0,${alpha})`;
    targetCtx.fillRect(-dispW / 2, -dispH / 2, dispW, dispH);
  }
  targetCtx.restore();

  if (!state.isExporting && state.penEditMode && clip.id === state.selectedClipId && mask.type === 'pen') {
    targetCtx.save(); targetCtx.translate(cx, cy);
    if (mask.penPoints.length > 0) {
      targetCtx.strokeStyle = '#ffcc33'; targetCtx.lineWidth = 2; targetCtx.beginPath();
      mask.penPoints.forEach((pt, idx) => {
        const px = (pt.x - 0.5) * dispW, py = (pt.y - 0.5) * dispH;
        if (idx === 0) targetCtx.moveTo(px, py); else targetCtx.lineTo(px, py);
      });
      if (mask.penPoints.length >= 3) targetCtx.closePath();
      targetCtx.stroke();
      mask.penPoints.forEach((pt) => {
        const px = (pt.x - 0.5) * dispW, py = (pt.y - 0.5) * dispH;
        targetCtx.fillStyle = '#ff3b7f'; targetCtx.beginPath(); targetCtx.arc(px, py, 5, 0, Math.PI * 2); targetCtx.fill();
        targetCtx.strokeStyle = '#fff'; targetCtx.lineWidth = 1.5; targetCtx.stroke();
      });
    }
    targetCtx.restore();
  }
}

export function getSelectionBoxHandles(selObj, W, H) {
  if (!selObj) return null;
  const localT = getClipLocalTime(selObj.clip, selObj.isPip);
  const rects = computeClipStageRects(selObj.clip, localT, W, H, selObj.isPip);
  const { cropLeft, cropTop, cropW, cropH } = rects;
  const rawRight = cropLeft + cropW, rawBottom = cropTop + cropH;

  const inset = 8;
  const visLeft = Math.max(inset, Math.min(W - inset - 24, cropLeft));
  const visTop = Math.max(inset, Math.min(H - inset - 24, cropTop));
  const visRight = Math.max(visLeft + 24, Math.min(W - inset, rawRight));
  const visBottom = Math.max(visTop + 24, Math.min(H - inset, rawBottom));
  const visWidth = visRight - visLeft;
  const visHeight = visBottom - visTop;
  const midX = visLeft + visWidth / 2;
  const midY = visTop + visHeight / 2;

  return {
    box: { left: visLeft, top: visTop, right: visRight, bottom: visBottom, width: visWidth, height: visHeight, midX, midY },
    rects,
    handles: [
      { id: 'nw', x: visLeft, y: visTop }, { id: 'n', x: midX, y: visTop }, { id: 'ne', x: visRight, y: visTop },
      { id: 'e', x: visRight, y: midY }, { id: 'se', x: visRight, y: visBottom }, { id: 's', x: midX, y: visBottom },
      { id: 'sw', x: visLeft, y: visBottom }, { id: 'w', x: visLeft, y: midY }
    ]
  };
}

export function drawSelectionOverlay(targetCtx, W, H) {
  if (state.isPlaying || state.isExporting || state.penEditMode) return;
  const selObj = getActiveVisualClipAtCurrentTime();
  if (!selObj) return;
  const info = getSelectionBoxHandles(selObj, W, H);
  if (!info) return;
  const { box, handles } = info;
  const isCrop = state.canvasBoxMode === 'crop';
  targetCtx.save();
  targetCtx.strokeStyle = isCrop ? '#ffcc33' : '#38bdf8';
  targetCtx.lineWidth = 2;
  if (isCrop) targetCtx.setLineDash([6, 4]);
  targetCtx.strokeRect(box.left, box.top, box.width, box.height);
  targetCtx.setLineDash([]);
  handles.forEach(h => {
    const isEdgeMid = (h.id === 'n' || h.id === 's' || h.id === 'e' || h.id === 'w');
    targetCtx.fillStyle = isCrop ? '#ffcc33' : (isEdgeMid ? '#2ce6c3' : '#38bdf8');
    targetCtx.beginPath();
    if (isEdgeMid && !isCrop) {
      const rw = (h.id === 'n' || h.id === 's') ? 16 : 7, rh = (h.id === 'e' || h.id === 'w') ? 16 : 7;
      targetCtx.roundRect(h.x - rw / 2, h.y - rh / 2, rw, rh, 3);
    } else { targetCtx.arc(h.x, h.y, 6, 0, Math.PI * 2); }
    targetCtx.fill(); targetCtx.strokeStyle = '#090a0d'; targetCtx.lineWidth = 1.5; targetCtx.stroke();
  });
  targetCtx.restore();
}

export function renderAtmosphereEffects(targetCtx, W, H, t) {
  const fx = state.effects, sf = state.renderScaleFactor || 1;
  const isFastPlay = state.isPlaying && !state.isExporting;

  if (fx.spotlight && fx.spotlight.enabled) {
    const sp = fx.spotlight;
    const fxPx = sp.focusX * W;
    const fyPx = sp.focusY * H;
    const spreadHalfW = W * sp.spread;
    const darkness = sp.darkness ?? 0.72;
    const intensity = sp.intensity ?? 1.25;
    const beamTopX = fxPx - Math.tan((sp.angle * Math.PI) / 180) * (fyPx + H * 0.12);

    spotBlurCanvas.width = W;
    spotBlurCanvas.height = H;
    spotBlurCtx.clearRect(0, 0, W, H);

    // [Pass 1] - 畫布快取與靜態景深霧化 (動態降級機制)
    spotBlurCtx.save();
    if (!isFastPlay) {
      spotBlurCtx.filter = `blur(${10 * sf}px)`; // 暫停時針對暗角進行模糊處理，營造景深
    }
    spotBlurCtx.drawImage(targetCtx.canvas, 0, 0, W, H);
    spotBlurCtx.restore();

    // [Pass 2] - Darken：鋪上環境色溫的暗色
    spotBlurCtx.save();
    spotBlurCtx.globalCompositeOperation = 'source-over';
    spotBlurCtx.fillStyle = `rgba(0, 5, 20, ${darkness})`;
    spotBlurCtx.fillRect(0, 0, W, H);

    // [Pass 3] - Reveal (挖空)：用 destination-out 移除暗色與模糊，透出高畫質原本影片細節
    spotBlurCtx.globalCompositeOperation = 'destination-out';
    
    // 挖空光束區塊
    const beamGrad = spotBlurCtx.createLinearGradient(beamTopX, -H * 0.08, fxPx, fyPx + spreadHalfW * 0.45);
    beamGrad.addColorStop(0, `rgba(0,0,0,${0.6 * intensity})`);
    beamGrad.addColorStop(1, 'rgba(0,0,0,0)');
    spotBlurCtx.fillStyle = beamGrad;
    spotBlurCtx.beginPath();
    spotBlurCtx.moveTo(beamTopX - spreadHalfW * 0.14, -H * 0.08);
    spotBlurCtx.lineTo(beamTopX + spreadHalfW * 0.14, -H * 0.08);
    spotBlurCtx.quadraticCurveTo((beamTopX + fxPx) * 0.5 + spreadHalfW * 0.75, fyPx * 0.55, fxPx + spreadHalfW * 0.92, fyPx);
    spotBlurCtx.arc(fxPx, fyPx, spreadHalfW * 0.92, 0, Math.PI, false);
    spotBlurCtx.quadraticCurveTo((beamTopX + fxPx) * 0.5 - spreadHalfW * 0.75, fyPx * 0.55, beamTopX - spreadHalfW * 0.14, -H * 0.08);
    spotBlurCtx.fill();

    // 挖空落地聚光區塊
    const revealGrad = spotBlurCtx.createRadialGradient(fxPx, fyPx, spreadHalfW * 0.1, fxPx, fyPx, spreadHalfW * 1.4);
    revealGrad.addColorStop(0, 'rgba(0,0,0,1)');
    revealGrad.addColorStop(0.5, 'rgba(0,0,0,0.85)');
    revealGrad.addColorStop(1, 'rgba(0,0,0,0)');
    spotBlurCtx.fillStyle = revealGrad;
    spotBlurCtx.beginPath();
    spotBlurCtx.arc(fxPx, fyPx, spreadHalfW * 1.4, 0, Math.PI * 2);
    spotBlurCtx.fill();
    spotBlurCtx.restore();

    // 將處理好的 Multi-pass 底層畫回主畫布
    targetCtx.save();
    targetCtx.drawImage(spotBlurCanvas, 0, 0);

    // [Pass 4] - Warm Overlay：真實暖色疊加打光
    const spotColorHex = sp.color || '#ffeedd';
    const sc = hexToRgb(spotColorHex) || {r: 255, g: 238, b: 221};
    
    targetCtx.globalCompositeOperation = 'soft-light'; // 關鍵：使用 soft-light 讓色彩完美融進背景細節
    
    const warmBeam = targetCtx.createLinearGradient(beamTopX, -H * 0.08, fxPx, fyPx + spreadHalfW * 0.5);
    warmBeam.addColorStop(0, `rgba(${sc.r}, ${sc.g}, ${sc.b}, ${0.7 * intensity})`);
    warmBeam.addColorStop(1, 'rgba(0,0,0,0)');
    targetCtx.fillStyle = warmBeam;
    targetCtx.beginPath();
    targetCtx.moveTo(beamTopX - spreadHalfW * 0.12, -H * 0.05);
    targetCtx.lineTo(beamTopX + spreadHalfW * 0.12, -H * 0.05);
    targetCtx.lineTo(fxPx + spreadHalfW * 0.95, fyPx);
    targetCtx.arc(fxPx, fyPx, spreadHalfW * 0.95, 0, Math.PI, false);
    targetCtx.fill();

    const warmSpot = targetCtx.createRadialGradient(fxPx, fyPx, 0, fxPx, fyPx, spreadHalfW * 1.3);
    warmSpot.addColorStop(0, `rgba(${sc.r}, ${sc.g}, ${sc.b}, ${0.9 * intensity})`);
    warmSpot.addColorStop(0.6, `rgba(${sc.r}, ${sc.g}, ${sc.b}, ${0.4 * intensity})`);
    warmSpot.addColorStop(1, 'rgba(0,0,0,0)');
    targetCtx.fillStyle = warmSpot;
    targetCtx.beginPath();
    targetCtx.arc(fxPx, fyPx, spreadHalfW * 1.3, 0, Math.PI * 2);
    targetCtx.fill();

    targetCtx.restore();
  }

  // --- 原本的 Particle 雪花/花瓣渲染邏輯保留不變 ---
  if (fx.particleType !== 'none') {
    const count = Math.min(150, fx.particleDensity || 45);
    const baseSize = (fx.particleSize || 6) * sf;
    const spd = fx.particleSpeed || 1.0;
    const baseHex = fx.petalColor || '#ffb7c5';
    const darkTone = adjustColorBrightness(baseHex, 0.72);
    const lightTone = adjustColorBrightness(baseHex, 1.18);

    targetCtx.save();
    for (let i = 0; i < count; i++) {
      const p = PARTICLE_SEEDS[i];
      const grav = p.gravityMul || 1.0;
      const depth = p.depthLayer || 1.0;
      const cycleProgress = ((p.y0 + t * 0.14 * spd * p.speedMul * (0.85 + depth * 0.15)) % 1.15 + 1.15) % 1.15;
      const accelCurve = cycleProgress * (0.68 + 0.42 * grav * cycleProgress);
      const py = (accelCurve - 0.08) * H;

      const primaryGust = Math.sin(t * 1.85 * spd * p.speedMul + p.phase) * p.swayAmp * W;
      const microTurbulence = Math.cos(t * 3.7 * p.speedMul + p.phase * 1.9) * (p.swayAmp * 0.48) * W;
      const windDrift = t * 0.032 * spd * (p.windDir || 0.5) * W;
      const px = (((p.x0 * W + primaryGust + microTurbulence + windDrift) % W) + W) % W;
      const r = baseSize * p.sizeMul * depth;

      if (fx.particleType === 'snow') {
        const snowGrad = targetCtx.createRadialGradient(px, py, 0, px, py, r);
        snowGrad.addColorStop(0, 'rgba(255,255,255,0.95)');
        snowGrad.addColorStop(0.6, 'rgba(255,255,255,0.55)');
        snowGrad.addColorStop(1, 'rgba(255,255,255,0)');
        targetCtx.fillStyle = snowGrad;
        targetCtx.beginPath();
        targetCtx.arc(px, py, r, 0, Math.PI * 2);
        targetCtx.fill();
      } else if (fx.particleType === 'petal') {
        targetCtx.save();
        targetCtx.translate(px, py);
        const rotAngle = t * p.rotSpeed * Math.max(0.5, spd * 0.85) + p.phase;
        targetCtx.rotate(rotAngle);

        const flipCos = Math.cos(t * 2.6 + p.phase);
        const scaleY = 0.42 + 0.58 * Math.abs(flipCos);
        targetCtx.scale(1, scaleY);

        if (!isFastPlay && depth > 1.2) {
          targetCtx.filter = `blur(${(1.6 * sf).toFixed(1)}px)`;
        }
        if (!isFastPlay) {
          targetCtx.shadowColor = 'rgba(35, 10, 20, 0.36)';
          targetCtx.shadowBlur = 4.5 * sf * depth;
          targetCtx.shadowOffsetX = 1.5 * sf;
          targetCtx.shadowOffsetY = 2.8 * sf;
        }

        const petalGrad = targetCtx.createLinearGradient(0, r, 0, -r);
        if (flipCos >= 0) {
          petalGrad.addColorStop(0, darkTone);
          petalGrad.addColorStop(0.45, baseHex);
          petalGrad.addColorStop(1, lightTone);
        } else {
          petalGrad.addColorStop(0, darkTone);
          petalGrad.addColorStop(0.75, baseHex);
          petalGrad.addColorStop(1, lightTone);
        }

        targetCtx.fillStyle = petalGrad;
        targetCtx.globalAlpha = depth > 1.2 ? 0.82 : 0.92;

        targetCtx.beginPath();
        targetCtx.moveTo(0, r);
        targetCtx.bezierCurveTo(r * 1.05, r * 0.55, r * 0.95, -r * 0.65, r * 0.22, -r * 0.98);
        targetCtx.quadraticCurveTo(0, -r * 0.76, -r * 0.22, -r * 0.98);
        targetCtx.bezierCurveTo(-r * 0.95, -r * 0.65, -r * 1.05, r * 0.55, 0, r);
        targetCtx.closePath();
        targetCtx.fill();

        targetCtx.shadowColor = 'transparent';
        targetCtx.shadowBlur = 0;
        targetCtx.shadowOffsetX = 0;
        targetCtx.shadowOffsetY = 0;

        targetCtx.strokeStyle = 'rgba(255, 255, 255, 0.35)';
        targetCtx.lineWidth = Math.max(0.6, 0.75 * sf);
        targetCtx.stroke();

        targetCtx.beginPath();
        targetCtx.moveTo(0, r * 0.72);
        targetCtx.quadraticCurveTo(r * 0.08, 0, 0, -r * 0.62);
        targetCtx.strokeStyle = 'rgba(255, 255, 255, 0.28)';
        targetCtx.lineWidth = Math.max(0.5, 0.65 * sf);
        targetCtx.stroke();

        targetCtx.restore();
      }
    }
    targetCtx.restore();
  }
}

  if (fx.particleType !== 'none') {
    const count = Math.min(150, fx.particleDensity || 45);
    const baseSize = (fx.particleSize || 6) * sf;
    const spd = fx.particleSpeed || 1.0;
    const baseHex = fx.petalColor || '#ffb7c5';
    const darkTone = adjustColorBrightness(baseHex, 0.72);
    const lightTone = adjustColorBrightness(baseHex, 1.18);

    targetCtx.save();
    for (let i = 0; i < count; i++) {
      const p = PARTICLE_SEEDS[i];
      const grav = p.gravityMul || 1.0;
      const depth = p.depthLayer || 1.0;
      const cycleProgress = ((p.y0 + t * 0.14 * spd * p.speedMul * (0.85 + depth * 0.15)) % 1.15 + 1.15) % 1.15;
      const accelCurve = cycleProgress * (0.68 + 0.42 * grav * cycleProgress);
      const py = (accelCurve - 0.08) * H;

      const primaryGust = Math.sin(t * 1.85 * spd * p.speedMul + p.phase) * p.swayAmp * W;
      const microTurbulence = Math.cos(t * 3.7 * p.speedMul + p.phase * 1.9) * (p.swayAmp * 0.48) * W;
      const windDrift = t * 0.032 * spd * (p.windDir || 0.5) * W;
      const px = (((p.x0 * W + primaryGust + microTurbulence + windDrift) % W) + W) % W;
      const r = baseSize * p.sizeMul * depth;

      if (fx.particleType === 'snow') {
        const snowGrad = targetCtx.createRadialGradient(px, py, 0, px, py, r);
        snowGrad.addColorStop(0, 'rgba(255,255,255,0.95)');
        snowGrad.addColorStop(0.6, 'rgba(255,255,255,0.55)');
        snowGrad.addColorStop(1, 'rgba(255,255,255,0)');
        targetCtx.fillStyle = snowGrad;
        targetCtx.beginPath();
        targetCtx.arc(px, py, r, 0, Math.PI * 2);
        targetCtx.fill();
      } else if (fx.particleType === 'petal') {
        targetCtx.save();
        targetCtx.translate(px, py);
        const rotAngle = t * p.rotSpeed * Math.max(0.5, spd * 0.85) + p.phase;
        targetCtx.rotate(rotAngle);

        const flipCos = Math.cos(t * 2.6 + p.phase);
        const scaleY = 0.42 + 0.58 * Math.abs(flipCos);
        targetCtx.scale(1, scaleY);

        if (!isFastPlay && depth > 1.2) {
          targetCtx.filter = `blur(${(1.6 * sf).toFixed(1)}px)`;
        }
        if (!isFastPlay) {
          targetCtx.shadowColor = 'rgba(35, 10, 20, 0.36)';
          targetCtx.shadowBlur = 4.5 * sf * depth;
          targetCtx.shadowOffsetX = 1.5 * sf;
          targetCtx.shadowOffsetY = 2.8 * sf;
        }

        const petalGrad = targetCtx.createLinearGradient(0, r, 0, -r);
        if (flipCos >= 0) {
          petalGrad.addColorStop(0, darkTone);
          petalGrad.addColorStop(0.45, baseHex);
          petalGrad.addColorStop(1, lightTone);
        } else {
          petalGrad.addColorStop(0, darkTone);
          petalGrad.addColorStop(0.75, baseHex);
          petalGrad.addColorStop(1, lightTone);
        }

        targetCtx.fillStyle = petalGrad;
        targetCtx.globalAlpha = depth > 1.2 ? 0.82 : 0.92;

        targetCtx.beginPath();
        targetCtx.moveTo(0, r);
        targetCtx.bezierCurveTo(r * 1.05, r * 0.55, r * 0.95, -r * 0.65, r * 0.22, -r * 0.98);
        targetCtx.quadraticCurveTo(0, -r * 0.76, -r * 0.22, -r * 0.98);
        targetCtx.bezierCurveTo(-r * 0.95, -r * 0.65, -r * 1.05, r * 0.55, 0, r);
        targetCtx.closePath();
        targetCtx.fill();

        targetCtx.shadowColor = 'transparent';
        targetCtx.shadowBlur = 0;
        targetCtx.shadowOffsetX = 0;
        targetCtx.shadowOffsetY = 0;

        targetCtx.strokeStyle = 'rgba(255, 255, 255, 0.35)';
        targetCtx.lineWidth = Math.max(0.6, 0.75 * sf);
        targetCtx.stroke();

        targetCtx.beginPath();
        targetCtx.moveTo(0, r * 0.72);
        targetCtx.quadraticCurveTo(r * 0.08, 0, 0, -r * 0.62);
        targetCtx.strokeStyle = 'rgba(255, 255, 255, 0.28)';
        targetCtx.lineWidth = Math.max(0.5, 0.65 * sf);
        targetCtx.stroke();

        targetCtx.restore();
      }
    }
    targetCtx.restore();
  }
}

export function computeSubtitleAnimState(sub, localT) {
  const anim = sub.anim || 'none';
  if (anim === 'none') {
    return { alpha: 1, scale: 1, offsetY: 0, charRatio: 1, wipeRatio: 1 };
  }
  const inDur = Math.min(sub.animDur || 0.35, Math.max(0.12, sub.duration * 0.45));
  const outDur = Math.min(0.22, Math.max(0.08, sub.duration * 0.25));
  const timeLeft = sub.duration - localT;
  const outAlpha = (timeLeft < outDur && anim !== 'typewriter') ? Math.max(0, timeLeft / outDur) : 1;

  if (anim === 'fade') {
    const p = Math.min(1, localT / inDur);
    const eased = p * (2 - p);
    return { alpha: eased * outAlpha, scale: 1, offsetY: 0, charRatio: 1, wipeRatio: 1 };
  }
  if (anim === 'pop') {
    const p = Math.min(1, localT / inDur);
    const c1 = 1.70158;
    const c3 = c1 + 1;
    const scale = p >= 1 ? 1 : 1 + c3 * Math.pow(p - 1, 3) + c1 * Math.pow(p - 1, 2);
    return { alpha: Math.min(1, p * 2.5) * outAlpha, scale: Math.max(0.15, scale), offsetY: 0, charRatio: 1, wipeRatio: 1 };
  }
  if (anim === 'slideUp') {
    const p = Math.min(1, localT / inDur);
    const eased = 1 - Math.pow(1 - p, 3);
    return { alpha: eased * outAlpha, scale: 1, offsetY: (1 - eased) * 26, charRatio: 1, wipeRatio: 1 };
  }
  if (anim === 'typewriter') {
    const typeSpan = Math.max(0.2, Math.min(sub.duration * 0.78, Math.max(inDur * 1.6, Array.from(sub.text || '').length * 0.055)));
    const charRatio = Math.min(1, Math.max(0.05, localT / typeSpan));
    return { alpha: 1, scale: 1, offsetY: 0, charRatio, wipeRatio: 1 };
  }
  if (anim === 'wipe') {
    const p = Math.min(1, localT / inDur);
    const eased = 1 - Math.pow(1 - p, 2.5);
    return { alpha: outAlpha, scale: 1, offsetY: 0, charRatio: 1, wipeRatio: Math.max(0.02, eased) };
  }
  return { alpha: 1, scale: 1, offsetY: 0, charRatio: 1, wipeRatio: 1 };
}

function applySubtitleTextEffects(targetCtx, sub, sf) {
  if (sub.shadowEnabled) {
    targetCtx.shadowColor = sub.shadowColor || '#000000';
    targetCtx.shadowBlur = (sub.shadowBlur ?? 8) * sf;
    const off = (sub.shadowOffset ?? 3) * sf;
    targetCtx.shadowOffsetX = off;
    targetCtx.shadowOffsetY = off;
  } else {
    targetCtx.shadowColor = 'transparent';
    targetCtx.shadowBlur = 0;
    targetCtx.shadowOffsetX = 0;
    targetCtx.shadowOffsetY = 0;
  }
}

function resetCanvasShadow(targetCtx) {
  targetCtx.shadowColor = 'transparent';
  targetCtx.shadowBlur = 0;
  targetCtx.shadowOffsetX = 0;
  targetCtx.shadowOffsetY = 0;
}

export function renderFrame() {
  const canvas = document.getElementById('previewCanvas');
  if (!canvas) return;
  const ctx = canvas.getContext('2d');

  ensureMainClipsTimelineStarts();
  const W = canvas.width, H = canvas.height, sf = state.renderScaleFactor || 1;
  const isFastPlay = state.isPlaying && !state.isExporting;
  const activeTrim = rendererHooks.getActiveTrim();
  const reorderState = rendererHooks.getReorderState();

  ctx.imageSmoothingEnabled = !isFastPlay;
  if (!isFastPlay) ctx.imageSmoothingQuality = 'high';
  ctx.clearRect(0, 0, W, H);

  const bg = state.background;
  if (bg.mode === 'solid') {
    ctx.fillStyle = bg.color1 || '#000000'; ctx.fillRect(0, 0, W, H);
  } else if (bg.mode === 'gradient') {
    const grad = ctx.createLinearGradient(0, 0, W, H);
    grad.addColorStop(0, bg.color1 || '#1e1b4b'); grad.addColorStop(1, bg.color2 || '#4c1d95');
    ctx.fillStyle = grad; ctx.fillRect(0, 0, W, H);
  } else if (bg.mode === 'custom' && bg.mediaEl) {
    const el = bg.mediaEl, sw = el.tagName === 'VIDEO' ? el.videoWidth : el.naturalWidth, sh = el.tagName === 'VIDEO' ? el.videoHeight : el.naturalHeight;
    if (sw > 0 && sh > 0) { const r = Math.max(W / sw, H / sh); ctx.drawImage(el, (W - sw * r) / 2, (H - sh * r) / 2, sw * r, sh * r); }
    else { ctx.fillStyle = '#000'; ctx.fillRect(0, 0, W, H); }
  } else { ctx.fillStyle = '#000000'; ctx.fillRect(0, 0, W, H); }

  const isMainVisible = state.trackVisibility.main !== false;
  let activeMainClip = null, mainLocalT = 0, mainIndex = 0;

  if (isMainVisible) {
    if (activeTrim && activeTrim.type === 'clip' && !activeTrim.isPip) {
      activeMainClip = activeTrim.item;
      mainLocalT = activeTrim.edge === 'left' ? 0 : Math.max(0, activeMainClip.duration - 0.02);
      mainIndex = state.clips.indexOf(activeMainClip);
    } else if (reorderState && reorderState.sourceType === 'main') {
      activeMainClip = state.clips.find(c => c.id === reorderState.clipId) || state.clips[0];
      mainLocalT = 0; mainIndex = state.clips.indexOf(activeMainClip);
    } else {
      for (let i = 0; i < state.clips.length; i++) {
        const c = state.clips[i];
        const cStart = c.start || 0;
        if (state.currentTime >= cStart && state.currentTime <= cStart + c.duration) {
          activeMainClip = c; mainLocalT = state.currentTime - cStart; mainIndex = i; break;
        }
      }
    }
  }

  if (bg.mode === 'blur' && activeMainClip && activeMainClip.mediaEl) {
    const el = activeMainClip.mediaEl, sw = el.tagName === 'VIDEO' ? el.videoWidth : el.naturalWidth, sh = el.tagName === 'VIDEO' ? el.videoHeight : el.naturalHeight;
    if (sw > 0 && sh > 0) {
      ctx.save(); ctx.filter = `blur(${(isFastPlay ? 10 : 18) * sf}px) brightness(0.65)`;
      const r = Math.max(W / sw, H / sh) * 1.15;
      ctx.drawImage(el, (W - sw * r) / 2, (H - sh * r) / 2, sw * r, sh * r);
      ctx.restore();
    }
  }

  if (isMainVisible && activeMainClip) {
    drawVisualClip(ctx, activeMainClip, mainLocalT, W, H, false);
    const timeLeft = activeMainClip.duration - mainLocalT;
    if (!activeTrim && !reorderState && timeLeft <= 0.6 && activeMainClip.transitionAfter !== 'none' && mainIndex < state.clips.length - 1) {
      const p = 1 - (timeLeft / 0.6);
      if (activeMainClip.transitionAfter === 'fade') { ctx.fillStyle = `rgba(0,0,0,${p})`; ctx.fillRect(0, 0, W, H); }
      else if (activeMainClip.transitionAfter === 'flash') { ctx.fillStyle = `rgba(255,255,255,${Math.sin(p * Math.PI) * 0.85})`; ctx.fillRect(0, 0, W, H); }
      else if (activeMainClip.transitionAfter === 'zoom') { ctx.strokeStyle = `rgba(255,59,127,${1 - p})`; ctx.lineWidth = 12 * sf * (1 - p); ctx.strokeRect(p * 30 * sf, p * 30 * sf, W - p * 60 * sf, H - p * 60 * sf); }
      else if (activeMainClip.transitionAfter === 'slide') { ctx.fillStyle = '#000'; ctx.fillRect(W * (1 - p), 0, W * p, H); }
    }
  }

  for (let tIdx = state.pipTracks.length - 1; tIdx >= 0; tIdx--) {
    const track = state.pipTracks[tIdx];
    if (track.visible === false) continue;
    track.clips.forEach(pClip => {
      const pStart = pClip.start || 0;
      const isBeingTrimmed = activeTrim && activeTrim.item.id === pClip.id;
      if (isBeingTrimmed || (state.currentTime >= pStart && state.currentTime <= pStart + pClip.duration)) {
        const localT = isBeingTrimmed ? (activeTrim.edge === 'left' ? 0 : Math.max(0, pClip.duration - 0.02)) : (state.currentTime - pStart);
        drawVisualClip(ctx, pClip, localT, W, H, true);
      }
    });
  }

  renderAtmosphereEffects(ctx, W, H, state.currentTime);
  drawSelectionOverlay(ctx, W, H);

  if (state.trackVisibility.sub !== false) {
    state.subtitles.forEach(rawSub => {
      const sub = normalizeSubtitleObject(rawSub);
      if (state.currentTime >= sub.start && state.currentTime <= sub.start + sub.duration) {
        const localT = Math.max(0, state.currentTime - sub.start);
        const animState = computeSubtitleAnimState(sub, localT);

        ctx.save();
        const scaledFontSize = Math.round(sub.size * sf);
        ctx.font = `700 ${scaledFontSize}px ${sub.font}`;
        ctx.textAlign = 'center';
        ctx.textBaseline = 'middle';
        ctx.lineJoin = 'round';
        ctx.lineCap = 'round';

        const sx = sub.x * W;
        const sy = sub.y * H + animState.offsetY * sf;

        ctx.globalAlpha = Math.max(0, Math.min(1, animState.alpha));
        ctx.translate(sx, sy);
        ctx.scale(animState.scale, animState.scale);

        const bgFill = computeSubtitleBgCss(sub);
        const hasStroke = sub.strokeEnabled && (sub.strokeWidth ?? 3) > 0;
        const strokePx = (sub.strokeWidth ?? 3) * sf;

        if (sub.orientation !== 'vertical') {
          const allChars = Array.from(sub.text || '');
          const visibleCount = animState.charRatio < 1 ? Math.max(1, Math.ceil(allChars.length * animState.charRatio)) : allChars.length;
          const displayText = allChars.slice(0, visibleCount).join('');

          const metrics = ctx.measureText(displayText);
          const padX = 14 * sf, padY = 8 * sf;
          const boxW = metrics.width + padX * 2, boxH = scaledFontSize + padY * 2;

          if (animState.wipeRatio < 1) {
            const clipW = (boxW + 24 * sf) * animState.wipeRatio;
            const clipH = boxH + 32 * sf;
            ctx.beginPath();
            ctx.rect(-clipW / 2, -clipH / 2, clipW, clipH);
            ctx.clip();
          }

          if (bgFill && bgFill !== 'transparent') {
            resetCanvasShadow(ctx);
            ctx.fillStyle = bgFill;
            ctx.beginPath();
            ctx.roundRect(-boxW / 2, -boxH / 2, boxW, boxH, 8 * sf);
            ctx.fill();
          }

          applySubtitleTextEffects(ctx, sub, sf);
          if (hasStroke) {
            ctx.lineWidth = strokePx;
            ctx.strokeStyle = sub.stroke || '#000000';
            ctx.strokeText(displayText, 0, 0);
            resetCanvasShadow(ctx);
          }
          ctx.fillStyle = sub.color || '#ffffff';
          ctx.fillText(displayText, 0, 0);
          resetCanvasShadow(ctx);

          if (sub.id === state.selectedSubId && state.lastSelectedType === 'sub' && !state.isPlaying && !state.isExporting) {
            ctx.strokeStyle = '#ff3b7f'; ctx.lineWidth = 1.5; ctx.setLineDash([4, 3]);
            ctx.strokeRect(-boxW / 2 - 4, -boxH / 2 - 4, boxW + 8, boxH + 8);
          }
        } else {
          const rawLines = (sub.text || '').split(/\n|\|/);
          const totalChars = rawLines.reduce((accC, l) => accC + Array.from(l).length, 0);
          let remainingQuota = animState.charRatio < 1 ? Math.max(1, Math.ceil(totalChars * animState.charRatio)) : totalChars;
          const lines = rawLines.map(l => {
            const arr = Array.from(l);
            if (remainingQuota <= 0) return '';
            const take = arr.slice(0, remainingQuota).join('');
            remainingQuota -= arr.length;
            return take;
          }).filter(Boolean);

          const charStep = scaledFontSize * 1.12, colStep = scaledFontSize * 1.3;
          const maxChars = Math.max(...lines.map(l => Array.from(l).length), 1);
          const totalW = Math.max(1, lines.length) * colStep + 18 * sf, totalH = maxChars * charStep + 18 * sf;

          if (animState.wipeRatio < 1) {
            const clipW = totalW + 24 * sf;
            const clipH = (totalH + 24 * sf) * animState.wipeRatio;
            ctx.beginPath();
            ctx.rect(-clipW / 2, -clipH / 2, clipW, clipH);
            ctx.clip();
          }

          if (bgFill && bgFill !== 'transparent') {
            resetCanvasShadow(ctx);
            ctx.fillStyle = bgFill;
            ctx.beginPath();
            ctx.roundRect(-totalW / 2, -totalH / 2, totalW, totalH, 8 * sf);
            ctx.fill();
          }

          lines.forEach((lineStr, colIdx) => {
            const chars = Array.from(lineStr);
            const colX = ((lines.length - 1) / 2 - colIdx) * colStep;
            chars.forEach((ch, rowIdx) => {
              const charY = -((chars.length - 1) / 2 - rowIdx) * charStep;
              applySubtitleTextEffects(ctx, sub, sf);
              if (hasStroke) {
                ctx.lineWidth = strokePx;
                ctx.strokeStyle = sub.stroke || '#000000';
                ctx.strokeText(ch, colX, charY);
                resetCanvasShadow(ctx);
              }
              ctx.fillStyle = sub.color || '#ffffff';
              ctx.fillText(ch, colX, charY);
              resetCanvasShadow(ctx);
            });
          });

          if (sub.id === state.selectedSubId && state.lastSelectedType === 'sub' && !state.isPlaying && !state.isExporting) {
            ctx.strokeStyle = '#ff3b7f'; ctx.lineWidth = 1.5; ctx.setLineDash([4, 3]);
            ctx.strokeRect(-totalW / 2 - 4, -totalH / 2 - 4, totalW + 8, totalH + 8);
          }
        }
        ctx.restore();
      }
    });
  }

  if (!state.isExporting && reorderState && reorderState.sourceType === 'main') {
    ctx.save(); ctx.fillStyle = 'rgba(255, 204, 51, 0.94)'; ctx.beginPath(); ctx.roundRect(10, H - 36, 215, 24, 6); ctx.fill();
    ctx.fillStyle = '#111'; ctx.font = "800 11px 'Noto Sans TC', sans-serif"; ctx.textAlign = 'left'; ctx.textBaseline = 'middle';
    ctx.fillText(`全局排序：第 ${mainIndex + 1} 段 / 共 ${state.clips.length} 段（上拖轉畫中畫）`, 16, H - 24);
    ctx.restore();
  }

  if (!state.isExporting && activeTrim && (activeTrim.type === 'clip' || activeTrim.type === 'pip' || activeTrim.type === 'audio')) {
    const c = activeTrim.item;
    ctx.save(); ctx.fillStyle = activeTrim.type === 'audio' ? 'rgba(20, 184, 166, 0.92)' : 'rgba(255, 59, 127, 0.92)';
    ctx.beginPath(); ctx.roundRect(10, H - 36, 205, 24, 6); ctx.fill();
    ctx.fillStyle = '#fff'; ctx.font = "700 11px 'Noto Sans TC', sans-serif"; ctx.textAlign = 'left'; ctx.textBaseline = 'middle';
    const edgeText = activeTrim.edge === 'left'
      ? `裁切起點：${(c.trimStart || 0).toFixed(2)}s（長 ${c.duration.toFixed(1)}s）`
      : `裁切終點：${((c.trimStart || 0) + c.duration * (c.speed || 1)).toFixed(2)}s（長 ${c.duration.toFixed(1)}s）`;
    ctx.fillText(edgeText, 16, H - 24);
    ctx.restore();
  }

  const curTimeLabel = document.getElementById('curTimeLabel');
  const totTimeLabel = document.getElementById('totTimeLabel');
  if (curTimeLabel) curTimeLabel.textContent = formatTime(state.currentTime);
  if (totTimeLabel) totTimeLabel.textContent = formatTime(getTotalDuration());
}
