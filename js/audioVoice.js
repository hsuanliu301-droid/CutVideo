import {
  state,
  roundSec,
  showToast,
  saveVoiceConfig,
  createDefaultSubtitleProps,
  ensureMainClipsTimelineStarts,
  pushUndo
} from './state.js';
import { saveMediaBlobToDB, scheduleAutoSaveDraft } from './storage.js';
import { renderFrame } from './renderer.js';
import {
  renderTimeline,
  updateDeleteButtonLabel,
  updateGroupButtonUI,
  expandSelectionWithLinkedGroups
} from './timeline.js';

let audioVoiceHooks = {
  seekTo: () => {},
  togglePlay: () => {},
  renderDrawer: () => {},
  updateTabsUI: () => {},
  syncVideoElements: () => {},
  createClonedVideoElement: () => null
};

export function registerAudioVoiceHooks(hooks) {
  Object.assign(audioVoiceHooks, hooks);
}

let sharedAudioCtx = null;
let exportMixDest = null;

export function getAudioCtx() {
  if (!sharedAudioCtx) {
    const AudioCtx = window.AudioContext || window.webkitAudioContext;
    if (AudioCtx) {
      sharedAudioCtx = new AudioCtx();
      exportMixDest = sharedAudioCtx.createMediaStreamDestination();
    }
  }
  if (sharedAudioCtx && sharedAudioCtx.state === 'suspended') {
    sharedAudioCtx.resume().catch(() => {});
  }
  return sharedAudioCtx;
}

export function getExportMixDest() {
  return exportMixDest;
}

export function ensureAudioNode(mediaEl) {
  if (!mediaEl || mediaEl._gainNode) return mediaEl?._gainNode;
  const actx = getAudioCtx();
  if (!actx) return null;
  try {
    const src = actx.createMediaElementSource(mediaEl);
    const gainNode = actx.createGain();
    src.connect(gainNode);
    gainNode.connect(actx.destination);
    if (exportMixDest) gainNode.connect(exportMixDest);
    mediaEl._gainNode = gainNode;
    return gainNode;
  } catch (err) {
    return null;
  }
}

export function applyMediaAudioGain(mediaEl, muted, gainValue) {
  if (!mediaEl) return;
  mediaEl.muted = Boolean(muted);
  const effectiveGain = muted ? 0 : Math.max(0, Math.min(3.0, gainValue ?? 1.0));
  const gNode = ensureAudioNode(mediaEl);
  if (gNode && sharedAudioCtx) {
    gNode.gain.setValueAtTime(effectiveGain, sharedAudioCtx.currentTime);
    mediaEl.volume = 1.0;
  } else {
    mediaEl.volume = Math.min(1.0, effectiveGain);
  }
}

let availableSystemVoices = [];
const spokenSubIdsThisRun = new Set();

export function getAvailableSystemVoices() {
  return availableSystemVoices;
}

export function clearSpokenSubIds() {
  spokenSubIdsThisRun.clear();
}

export function refreshSystemVoices() {
  if (!('speechSynthesis' in window)) return;
  const list = window.speechSynthesis.getVoices();
  if (list && list.length > 0) {
    availableSystemVoices = [...list].sort((a, b) => {
      const aZh = a.lang.toLowerCase().includes('zh') ? 0 : 1;
      const bZh = b.lang.toLowerCase().includes('zh') ? 0 : 1;
      return aZh - bZh;
    });
    if (!state.voiceConfig.browserVoiceURI && availableSystemVoices.length > 0) {
      const twVoice = availableSystemVoices.find(v => v.lang.toLowerCase().includes('tw')) || availableSystemVoices[0];
      state.voiceConfig.browserVoiceURI = twVoice.voiceURI;
    }
  }
}

if ('speechSynthesis' in window) {
  refreshSystemVoices();
  window.speechSynthesis.onvoiceschanged = () => {
    refreshSystemVoices();
    if (state.activeTab === 'voice') audioVoiceHooks.renderDrawer();
  };
}

export function speakWithBrowserTTS(text) {
  if (!('speechSynthesis' in window) || !text) return;
  window.speechSynthesis.cancel();
  const utter = new SpeechSynthesisUtterance(text);
  utter.rate = state.voiceConfig.rate || 1.0;
  utter.lang = 'zh-TW';
  if (state.voiceConfig.browserVoiceURI) {
    const matched = availableSystemVoices.find(v => v.voiceURI === state.voiceConfig.browserVoiceURI);
    if (matched) utter.voice = matched;
  }
  window.speechSynthesis.speak(utter);
}

export function checkAutoSpeakSubtitles() {
  if (!state.isPlaying || state.isExporting || state.voiceConfig.engine !== 'browser' || !state.voiceConfig.autoSyncPlayback || state.trackVisibility.sub === false) return;
  state.subtitles.forEach(sub => {
    if (state.currentTime >= sub.start && state.currentTime <= sub.start + sub.duration && !spokenSubIdsThisRun.has(sub.id)) {
      spokenSubIdsThisRun.add(sub.id);
      speakWithBrowserTTS(sub.text);
    }
  });
}

export async function fetchClonedVoiceBlob(text) {
  const vc = state.voiceConfig;
  if (!vc.apiKey) throw new Error('請先貼上 API Key 才能使用克隆聲音生成');
  const cleanText = text.replace(/\|/g, '，').trim();

  if (vc.provider === 'elevenlabs') {
    const vid = vc.voiceId || '21m00Tcm4TlvDq8ikWAM';
    const res = await fetch(`https://api.elevenlabs.io/v1/text-to-speech/${encodeURIComponent(vid)}`, {
      method: 'POST',
      headers: { 'xi-api-key': vc.apiKey.trim(), 'Content-Type': 'application/json' },
      body: JSON.stringify({ text: cleanText, model_id: 'eleven_multilingual_v2' })
    });
    if (!res.ok) throw new Error(`ElevenLabs 錯誤 (${res.status})：請檢查金鑰與 Voice ID`);
    return await res.blob();
  } else {
    const voiceName = vc.voiceId || 'nova';
    const res = await fetch('https://api.openai.com/v1/audio/speech', {
      method: 'POST',
      headers: { 'Authorization': `Bearer ${vc.apiKey.trim()}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ model: 'tts-1', input: cleanText, voice: voiceName })
    });
    if (!res.ok) throw new Error(`OpenAI TTS 錯誤 (${res.status})：請檢查 API Key`);
    return await res.blob();
  }
}

export function attachAudioBlobToTimeline(blob, labelName, startSec, linkedSub = null) {
  return new Promise((resolve) => {
    const fileId = 'file-ai-' + Date.now() + Math.random();
    saveMediaBlobToDB(fileId, blob);
    const url = URL.createObjectURL(blob);
    const audioEl = new Audio(url);
    audioEl.preload = 'auto';
    ensureAudioNode(audioEl);

    audioEl.onloadedmetadata = () => {
      const realDur = (audioEl.duration && isFinite(audioEl.duration)) ? roundSec(audioEl.duration) : 2.5;
      const id = 'aud-ai-' + Date.now() + Math.random();
      state.audioClips.push({
        id, groupId: linkedSub?.groupId || null, fileId, origFileName: labelName.slice(0, 14) + '.mp3', name: labelName.slice(0, 14),
        fromVideo: false, isAI: true, start: roundSec(startSec), trimStart: 0,
        duration: realDur, maxDuration: realDur, gain: 1.15, muted: false, mediaEl: audioEl
      });
      if (linkedSub && realDur > linkedSub.duration) {
        linkedSub.duration = realDur;
      }
      state.selectedAudioId = id;
      resolve(realDur);
    };
  });
}

export async function generateVoiceFromSubtitles() {
  if (state.subtitles.length === 0) return showToast('目前沒有字幕，請先匯入 .srt、新增字幕或使用下方「方案B」輸入講稿');
  const vc = state.voiceConfig;
  pushUndo();

  if (vc.engine === 'browser') {
    vc.autoSyncPlayback = true;
    saveVoiceConfig();
    audioVoiceHooks.renderDrawer();
    showToast(`已綁定 ${state.subtitles.length} 段字幕，按下播放鍵即自動依時間軸朗讀 🎙️`);
    audioVoiceHooks.seekTo(state.subtitles[0].start);
    audioVoiceHooks.togglePlay(true);
    return;
  }

  try {
    for (let i = 0; i < state.subtitles.length; i++) {
      const sub = state.subtitles[i];
      showToast(`正在合成克隆語音 (${i + 1}/${state.subtitles.length})：${sub.text.slice(0, 10)}...`);
      const blob = await fetchClonedVoiceBlob(sub.text);
      await attachAudioBlobToTimeline(blob, sub.text, sub.start, sub);
    }
    state.lastSelectedType = 'audio';
    updateDeleteButtonLabel();
    updateGroupButtonUI();
    renderTimeline();
    audioVoiceHooks.renderDrawer();
    renderFrame();
    scheduleAutoSaveDraft();
    showToast(`已完成 ${state.subtitles.length} 段配音並自動延長對應字幕條 ✅`);
  } catch (err) {
    showToast(err.message);
  }
}

export async function generateVoiceAndSubtitlesFromScript() {
  const raw = (state.voiceConfig.scriptDraft || '').trim();
  if (!raw) return showToast('請先在文字框輸入講稿（一行一句）');
  const lines = raw.split(/\n+/).map(l => l.trim()).filter(Boolean);
  if (lines.length === 0) return;

  pushUndo();
  let cursorSec = roundSec(state.currentTime);
  const vc = state.voiceConfig;

  if (vc.engine === 'browser') {
    lines.forEach((line, idx) => {
      const estDur = roundSec(Math.max(1.5, line.length * 0.28 / (vc.rate || 1)));
      state.subtitles.push(createDefaultSubtitleProps({
        id: 'sub-ai-' + Date.now() + idx,
        text: line,
        start: cursorSec,
        duration: estDur
      }));
      cursorSec = roundSec(cursorSec + estDur + 0.15);
    });
    vc.autoSyncPlayback = true;
    saveVoiceConfig();
    renderTimeline();
    audioVoiceHooks.renderDrawer();
    renderFrame();
    scheduleAutoSaveDraft();
    showToast(`已生成 ${lines.length} 段同步字幕，按播放鍵自動朗讀 🎙️`);
    return;
  }

  try {
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i];
      showToast(`正在生成講稿配音 (${i + 1}/${lines.length})...`);
      const blob = await fetchClonedVoiceBlob(line);
      const subObj = createDefaultSubtitleProps({
        id: 'sub-ai-' + Date.now() + i,
        text: line,
        start: cursorSec,
        duration: 1.5
      });
      state.subtitles.push(subObj);
      const actualDur = await attachAudioBlobToTimeline(blob, line, cursorSec, subObj);
      cursorSec = roundSec(cursorSec + actualDur + 0.15);
    }
    renderTimeline();
    audioVoiceHooks.renderDrawer();
    renderFrame();
    scheduleAutoSaveDraft();
    showToast(`已批次生成 ${lines.length} 段克隆語音與同步字幕 ✅`);
  } catch (err) {
    showToast(err.message);
  }
}

export function extractAudioFromClip(clip, isPip) {
  if (!clip || !clip.mediaEl || clip.mediaEl.tagName !== 'VIDEO') return showToast('請先選取一段影片再分離音軌');
  pushUndo();
  const audEl = audioVoiceHooks.createClonedVideoElement(clip.mediaEl.src, clip.trimStart || 0);
  ensureMainClipsTimelineStarts();
  let startSec = clip.start || 0;
  const id = 'aud-' + Date.now() + Math.random();
  state.audioClips.push({
    id, groupId: clip.groupId || null, fileId: clip.fileId || null, origFileName: clip.origFileName || clip.name, name: clip.name,
    fromVideo: true, start: roundSec(startSec), trimStart: roundSec(clip.trimStart || 0), duration: roundSec(clip.duration),
    maxDuration: clip.maxDuration || 300, gain: clip.audioGain ?? 1.0, muted: false, mediaEl: audEl
  });
  clip.muted = true;
  state.selectedAudioId = id;
  state.lastSelectedType = 'audio';
  state.activeTab = 'audio';
  state.multiSelectedIds = expandSelectionWithLinkedGroups([id]);
  audioVoiceHooks.updateTabsUI();
  updateDeleteButtonLabel();
  updateGroupButtonUI();
  renderTimeline();
  audioVoiceHooks.renderDrawer();
  audioVoiceHooks.syncVideoElements(true);
  scheduleAutoSaveDraft();
  showToast('已從影片分離出獨立音軌（原影片已自動靜音）🎵');
}

// ====== 標準 .srt 解析與智慧多行分段引擎 ======
async function decodeSubtitleFileSmart(file) {
  const buf = await file.arrayBuffer();
  let text = '';
  try {
    text = new TextDecoder('utf-8', { fatal: true }).decode(buf);
  } catch (_) {
    try {
      text = new TextDecoder('big5').decode(buf);
    } catch (__) {
      text = new TextDecoder('utf-8').decode(buf);
    }
  }
  return text.replace(/^\uFEFF/, '');
}

function parseSrtTimeToSec(timeStr) {
  const m = timeStr.trim().match(/^(\d{1,2})[:：](\d{2})[:：](\d{2})[,.，．](\d{1,3})$/);
  if (!m) return null;
  const hours = parseInt(m[1], 10);
  const mins = parseInt(m[2], 10);
  const secs = parseInt(m[3], 10);
  const ms = parseInt(m[4].padEnd(3, '0').slice(0, 3), 10);
  return roundSec(hours * 3600 + mins * 60 + secs + ms / 1000);
}

function splitMultiLineSrtBlock(startSec, endSec, lines) {
  const cleanLines = lines.map(l => l.trim()).filter(Boolean);
  const totalDur = Math.max(0.5, roundSec(endSec - startSec));
  if (cleanLines.length <= 1 || totalDur < 1.0) {
    return [{
      text: cleanLines.join(' ') || '字幕',
      start: roundSec(startSec),
      duration: totalDur
    }];
  }

  const weights = cleanLines.map(l => Math.max(1, Array.from(l).length));
  const sumW = weights.reduce((a, b) => a + b, 0);
  const rawSegments = [];
  let cursor = roundSec(startSec);

  cleanLines.forEach((lineText, idx) => {
    const isLast = idx === cleanLines.length - 1;
    const segDur = isLast
      ? roundSec(Math.max(0.5, startSec + totalDur - cursor))
      : roundSec(totalDur * (weights[idx] / sumW));
    rawSegments.push({ text: lineText, start: cursor, duration: segDur });
    cursor = roundSec(cursor + segDur);
  });

  const merged = [];
  for (const seg of rawSegments) {
    if (seg.duration < 0.5 && merged.length > 0) {
      const prev = merged[merged.length - 1];
      prev.text = `${prev.text} ${seg.text}`;
      prev.duration = roundSec(prev.duration + seg.duration);
    } else {
      merged.push({ ...seg });
    }
  }
  if (merged.length >= 2 && merged[0].duration < 0.5) {
    const second = merged[1];
    second.text = `${merged[0].text} ${second.text}`;
    second.start = merged[0].start;
    second.duration = roundSec(second.duration + merged[0].duration);
    merged.shift();
  }
  return merged;
}

export function parseSrtContentToSubtitles(srtText) {
  const normalized = srtText
    .replace(/^\uFEFF/, '')
    .replace(/\r\n/g, '\n')
    .replace(/\r/g, '\n')
    .trim();
  if (!normalized) return [];

  const blocks = normalized.split(/\n\s*\n+/);
  const generated = [];
  const timeRangeRegex = /(\d{1,2}[:：]\d{2}[:：]\d{2}[,.，．]\d{1,3})\s*(?:-->|—>|->|－>)\s*(\d{1,2}[:：]\d{2}[:：]\d{2}[,.，．]\d{1,3})/;

  blocks.forEach((block, bIdx) => {
    const lines = block.split('\n').map(l => l.trim()).filter(Boolean);
    if (lines.length < 2) return;

    let timeLineIdx = -1;
    let timeMatch = null;
    for (let i = 0; i < Math.min(3, lines.length); i++) {
      const m = lines[i].match(timeRangeRegex);
      if (m) {
        timeLineIdx = i;
        timeMatch = m;
        break;
      }
    }
    if (timeLineIdx === -1 || !timeMatch) return;

    const startSec = parseSrtTimeToSec(timeMatch[1]);
    const endSec = parseSrtTimeToSec(timeMatch[2]);
    if (startSec === null || endSec === null || endSec <= startSec) return;

    const textLines = lines
      .slice(timeLineIdx + 1)
      .map(l => l.replace(/<[^>]+>/g, '').replace(/\{\\[^}]+\}/g, '').trim())
      .filter(Boolean);
    if (textLines.length === 0) return;

    const splitSubs = splitMultiLineSrtBlock(startSec, endSec, textLines);

    splitSubs.forEach((item, sIdx) => {
      generated.push(createDefaultSubtitleProps({
        id: `sub-srt-${Date.now()}-${bIdx}-${sIdx}`,
        text: item.text,
        start: item.start,
        duration: item.duration
      }));
    });
  });

  return generated;
}

export function initSrtImportHandler() {
  const srtFileInput = document.getElementById('srtFileInput');
  if (!srtFileInput) return;
  srtFileInput.onchange = async (e) => {
    const file = e.target.files[0];
    e.target.value = '';
    if (!file) return;
    try {
      const text = await decodeSubtitleFileSmart(file);
      const parsedSubs = parseSrtContentToSubtitles(text);
      if (parsedSubs.length === 0) {
        return showToast('無法解析 .srt 時間軸，請確認檔案內含標準 00:00:00,000 --> 00:00:04,000 格式');
      }
      pushUndo();
      state.subtitles = state.subtitles.concat(parsedSubs).sort((a, b) => a.start - b.start);
      state.selectedSubId = parsedSubs[0].id;
      state.lastSelectedType = 'sub';
      state.multiSelectedIds = [parsedSubs[0].id];
      updateDeleteButtonLabel();
      updateGroupButtonUI();
      renderTimeline();
      audioVoiceHooks.renderDrawer();
      renderFrame();
      scheduleAutoSaveDraft();
      showToast(`已成功匯入 ${parsedSubs.length} 段 .srt 字幕，可設定樣式並批量套用 ✅`);
    } catch (err) {
      console.error('SRT import error:', err);
      showToast('讀取 .srt 檔案失敗，請確認檔案未損毀');
    }
  };
}
