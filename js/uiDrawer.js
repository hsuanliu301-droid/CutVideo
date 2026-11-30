import {
  state,
  FREE_FONTS,
  SUBTITLE_ANIMS,
  SUB_COLOR_SWATCHES,
  FILTER_PRESETS,
  SPEED_PRESETS,
  BLEND_MODES,
  MASK_TYPES,
  PETAL_COLORS,
  showToast,
  saveVoiceConfig,
  normalizeSubtitleObject,
  computeSubtitleBgCss,
  getSelectedVisualClip,
  getClipLocalTime,
  getInterpolatedTransform,
  addManualKeyframeAtCurrentTime,
  updateClipActiveTransform,
  pushUndo
} from './state.js';
import { scheduleAutoSaveDraft } from './storage.js';
import { renderFrame } from './renderer.js';
import { renderTimeline, splitAtPlayhead } from './timeline.js';
import {
  refreshSystemVoices,
  getAvailableSystemVoices,
  speakWithBrowserTTS,
  fetchClonedVoiceBlob,
  generateVoiceFromSubtitles,
  generateVoiceAndSubtitlesFromScript,
  applyMediaAudioGain,
  extractAudioFromClip
} from './audioVoice.js';

let drawerHooks = {
  applyClipSpeed: () => {},
  deleteCurrentSelected: () => {},
  addNewSubtitle: () => {},
  applySubtitleStyleToAll: () => {},
  seekTo: () => {},
  togglePlay: () => {}
};

export function registerDrawerHooks(hooks) {
  Object.assign(drawerHooks, hooks);
}

export function setDrawerCollapsed(collapsed) {
  state.drawerCollapsed = collapsed;
  const bottomDrawer = document.getElementById('bottomDrawer');
  const icon = document.getElementById('drawerToggleIcon');
  const text = document.getElementById('drawerToggleText');
  if (bottomDrawer) bottomDrawer.classList.toggle('collapsed', collapsed);
  if (icon) icon.textContent = collapsed ? '🔼' : '🔽';
  if (text) text.textContent = collapsed ? '展開' : '收起';
}

export function updateTabsUI() {
  document.querySelectorAll('.nav-tab').forEach(t => {
    t.classList.toggle('active', t.dataset.tab === state.activeTab && !state.drawerCollapsed);
  });
}

export function initDrawerTabs() {
  const toggleBtn = document.getElementById('toggleDrawerBtn');
  if (toggleBtn) toggleBtn.onclick = () => setDrawerCollapsed(!state.drawerCollapsed);

  document.querySelectorAll('.nav-tab').forEach(tab => {
    tab.onclick = () => {
      if (state.activeTab === tab.dataset.tab && !state.drawerCollapsed) {
        setDrawerCollapsed(true);
        updateTabsUI();
        return;
      }
      state.activeTab = tab.dataset.tab;
      setDrawerCollapsed(false);
      updateTabsUI();
      renderDrawer();
    };
  });
}

export function renderDrawer() {
  const container = document.getElementById('drawerContent');
  if (!container) return;
  const selObj = getSelectedVisualClip();
  const clip = selObj?.clip || null;
  const rawSub = state.subtitles.find(s => s.id === state.selectedSubId) || state.subtitles[0];
  const sub = rawSub ? normalizeSubtitleObject(rawSub) : null;
  const aClip = state.audioClips.find(a => a.id === state.selectedAudioId) || state.audioClips[0];
  if (state.activeTab !== 'cutout') { state.penEditMode = false; state.eyedropperMode = false; }

  if (state.activeTab === 'media') {
    container.innerHTML = `
      <div class="action-grid" style="margin-bottom:8px;">
        <button class="box-btn primary" onclick="document.getElementById('videoFileInput').click()">＋ 匯入主影片</button>
        <button class="box-btn purple" id="importPipBtn">＋ 匯入畫中畫</button>
        <button class="box-btn" id="addPipLayerBtn">＋ 新增頂層軌道</button>
      </div>
      <div class="action-grid" style="margin-bottom:8px;">
        <button class="box-btn" id="drawerSplitBtn">✂️ 在此分割</button>
        <button class="box-btn danger" id="delClipBtn">🗑️ 刪除此素材</button>
        <button class="box-btn" id="resetCropBtn">🔄 重設尺寸/裁剪</button>
      </div>
      ${clip ? `
        <div style="font-size:11px; color:var(--text-muted); margin-bottom:4px; display:flex; justify-content:space-between;">
          <span>目前選取：${selObj.isPip ? '【畫中畫】' : '【主軌】'}${clip.name}</span>
          <strong style="color:${clip.speed > 1 ? 'var(--cyan)' : (clip.speed < 1 ? 'var(--gold)' : '#fff')}">${clip.speed}x</strong>
        </div>
        <div class="pill-group">${SPEED_PRESETS.map(sp => `<button class="pill ${Math.abs(clip.speed - sp.val) < 0.01 ? 'active' : ''}" data-speed="${sp.val}">${sp.label}</button>`).join('')}</div>
        <div class="control-row"><label>無段變速</label><input type="range" min="0.25" max="4.0" step="0.05" value="${clip.speed}" id="clipSpeedRange"><span class="val-badge" id="clipSpeedVal">${clip.speed.toFixed(2)}x</span></div>
      ` : `<div style="text-align:center; padding:10px 0; color:var(--text-muted);">點「T 文字直橫 → 匯入 .srt」可自動轉字幕並微調後接續 AI 配音！</div>`}
    `;
    const importPipBtn = document.getElementById('importPipBtn');
    if (importPipBtn) importPipBtn.onclick = () => { window._targetPipTrackId = state.pipTracks[0]?.id; document.getElementById('pipFileInput').click(); };
    const addPipLayerBtn = document.getElementById('addPipLayerBtn');
    if (addPipLayerBtn) addPipLayerBtn.onclick = () => {
      pushUndo(); const layerNum = state.pipTracks.length + 1;
      state.pipTracks.unshift({ id: 'pip-track-' + Date.now(), name: `畫中畫 L${layerNum} (最頂層)`, visible: true, clips: [] });
      renderTimeline(); scheduleAutoSaveDraft(); showToast(`已新增最上層畫中畫軌道 L${layerNum}`);
    };
    const drawerSplitBtn = document.getElementById('drawerSplitBtn');
    if (drawerSplitBtn) drawerSplitBtn.onclick = splitAtPlayhead;
    const delClipBtn = document.getElementById('delClipBtn');
    if (delClipBtn) delClipBtn.onclick = drawerHooks.deleteCurrentSelected;
    const resetCropBtn = document.getElementById('resetCropBtn');
    if (resetCropBtn) resetCropBtn.onclick = () => {
      if (!clip) return; pushUndo();
      clip.baseTransform = { scaleX: 1.0, scaleY: 1.0, x: 0, y: 0, rot: 0 }; clip.crop = { left: 0, right: 0, top: 0, bottom: 0 };
      renderTimeline(); renderDrawer(); renderFrame(); scheduleAutoSaveDraft(); showToast('已重設畫面尺寸、位置與裁剪框');
    };
    if (clip) {
      container.querySelectorAll('.pill[data-speed]').forEach(btn => {
        btn.onclick = () => {
          const spd = parseFloat(btn.dataset.speed);
          drawerHooks.applyClipSpeed(clip, spd, true);
          showToast(`已切換為 ${spd}x 速度`);
        };
      });
      const speedSlider = document.getElementById('clipSpeedRange');
      if (speedSlider) {
        let sliderUndoSaved = false;
        speedSlider.addEventListener('pointerdown', () => { sliderUndoSaved = false; });
        speedSlider.oninput = (e) => { drawerHooks.applyClipSpeed(clip, parseFloat(e.target.value), !sliderUndoSaved); sliderUndoSaved = true; };
      }
    }
  }
  else if (state.activeTab === 'voice') {
    refreshSystemVoices();
    const availableSystemVoices = getAvailableSystemVoices();
    const vc = state.voiceConfig;
    container.innerHTML = `
      <div style="font-size:11px; color:#e9d5ff; font-weight:700; margin-bottom:4px;">1. 選擇 AI 配音聲音來源（雙軌保留）</div>
      <div class="pill-group">
        <button class="pill ${vc.engine === 'browser' ? 'active' : ''}" data-vengine="browser">🆓 免費內建系統語音 (免註冊)</button>
        <button class="pill ${vc.engine === 'clone' ? 'active' : ''}" data-vengine="clone">🧬 自訂 AI 聲音克隆 (匯入你的聲音)</button>
      </div>
      ${vc.engine === 'browser' ? `
        <div class="control-row">
          <label>系統音色</label>
          <select id="sysVoiceSelect">${availableSystemVoices.length > 0 ? availableSystemVoices.map(v => `<option value="${v.voiceURI}" ${v.voiceURI === vc.browserVoiceURI ? 'selected' : ''}>${v.name} (${v.lang})</option>`).join('') : '<option value="">預設繁體中文語音</option>'}</select>
          <button class="chip-btn" id="testSysVoiceBtn">🔊 試聽</button>
        </div>
        <div class="control-row">
          <label>語速倍率</label><input type="range" min="0.6" max="1.6" step="0.05" value="${vc.rate}" id="voiceRateRange"><span class="val-badge">${vc.rate.toFixed(2)}x</span>
          <button class="pill ${vc.autoSyncPlayback ? 'active' : ''}" id="toggleAutoSpeakBtn">${vc.autoSyncPlayback ? '✅ 播放時自動唸字幕' : '⏸️ 暫停朗讀字幕'}</button>
        </div>
      ` : `
        <div class="control-row">
          <label>克隆平台</label>
          <select id="cloneProviderSel" style="max-width:120px;"><option value="elevenlabs" ${vc.provider === 'elevenlabs' ? 'selected' : ''}>ElevenLabs</option><option value="openai" ${vc.provider === 'openai' ? 'selected' : ''}>OpenAI TTS</option></select>
          <input type="password" id="cloneApiKeyInp" value="${vc.apiKey}" placeholder="貼上 API Key...">
        </div>
        <div class="control-row">
          <label>聲音 ID</label><input type="text" id="cloneVoiceIdInp" value="${vc.voiceId}" placeholder="貼上你訓練的 Voice ID (或 nova/alloy)">
          <button class="chip-btn" id="testCloneVoiceBtn">🔊 試聽克隆音</button>
        </div>
      `}
      <div style="font-size:11px; color:#6ee7b7; font-weight:700; margin:6px 0 4px;">2. 生成配音方式（語音長於字幕時自動延長字幕條）</div>
      <div class="control-row"><button class="box-btn primary" style="flex:1;" id="genFromSubsBtn">🎯 方案A：依現有時間軸字幕生成配音 (${state.subtitles.length}段)</button></div>
      <div style="margin-top:4px;">
        <textarea id="voiceScriptTextarea" placeholder="方案B：在此貼上講稿（一行一句），點擊下方按鈕自動連續排好 AI 語音與對應時間的字幕...">${vc.scriptDraft || ''}</textarea>
        <button class="box-btn cyan" style="width:100%; margin-top:5px;" id="genFromScriptBtn">📝 方案B：從上方講稿批次生成「AI 語音 ＋ 同步字幕」</button>
      </div>
    `;
    container.querySelectorAll('[data-vengine]').forEach(btn => { btn.onclick = () => { vc.engine = btn.dataset.vengine; saveVoiceConfig(); renderDrawer(); }; });
    if (vc.engine === 'browser') {
      const sysVoiceSelect = document.getElementById('sysVoiceSelect');
      if (sysVoiceSelect) sysVoiceSelect.onchange = (e) => { vc.browserVoiceURI = e.target.value; saveVoiceConfig(); };
      const testSysVoiceBtn = document.getElementById('testSysVoiceBtn');
      if (testSysVoiceBtn) testSysVoiceBtn.onclick = () => speakWithBrowserTTS(sub ? sub.text : '你好，這是 CutVideo 的免費內建語音旁白測試。');
      const voiceRateRange = document.getElementById('voiceRateRange');
      if (voiceRateRange) voiceRateRange.oninput = (e) => { vc.rate = parseFloat(e.target.value); saveVoiceConfig(); renderDrawer(); };
      const toggleAutoSpeakBtn = document.getElementById('toggleAutoSpeakBtn');
      if (toggleAutoSpeakBtn) toggleAutoSpeakBtn.onclick = () => { vc.autoSyncPlayback = !vc.autoSyncPlayback; saveVoiceConfig(); renderDrawer(); };
    } else {
      const cloneProviderSel = document.getElementById('cloneProviderSel');
      if (cloneProviderSel) cloneProviderSel.onchange = (e) => { vc.provider = e.target.value; saveVoiceConfig(); };
      const cloneApiKeyInp = document.getElementById('cloneApiKeyInp');
      if (cloneApiKeyInp) cloneApiKeyInp.oninput = (e) => { vc.apiKey = e.target.value; saveVoiceConfig(); };
      const cloneVoiceIdInp = document.getElementById('cloneVoiceIdInp');
      if (cloneVoiceIdInp) cloneVoiceIdInp.oninput = (e) => { vc.voiceId = e.target.value; saveVoiceConfig(); };
      const testCloneVoiceBtn = document.getElementById('testCloneVoiceBtn');
      if (testCloneVoiceBtn) testCloneVoiceBtn.onclick = async () => {
        try { showToast('正在合成克隆聲音試聽...'); const blob = await fetchClonedVoiceBlob(sub ? sub.text : '哈囉，這是我的專屬 AI 克隆聲音測試！'); new Audio(URL.createObjectURL(blob)).play(); }
        catch (err) { showToast(err.message); }
      };
    }
    const voiceScriptTextarea = document.getElementById('voiceScriptTextarea');
    if (voiceScriptTextarea) voiceScriptTextarea.oninput = (e) => { vc.scriptDraft = e.target.value; };
    const genFromSubsBtn = document.getElementById('genFromSubsBtn');
    if (genFromSubsBtn) genFromSubsBtn.onclick = generateVoiceFromSubtitles;
    const genFromScriptBtn = document.getElementById('genFromScriptBtn');
    if (genFromScriptBtn) genFromScriptBtn.onclick = generateVoiceAndSubtitlesFromScript;
  }
  else if (state.activeTab === 'fx') {
    const fx = state.effects;
    const sp = fx.spotlight;
    if (typeof sp.blurRadius !== 'number') sp.blurRadius = 14;
    if (typeof sp.intensity !== 'number') sp.intensity = 1.25;
    if (typeof fx.particleSpeed !== 'number') fx.particleSpeed = 1.0;

    const fadeIn = clip?.fadeIn || { type: 'none', dur: 0.8 };
    const fadeOut = clip?.fadeOut || { type: 'none', dur: 0.8 };

    container.innerHTML = `
      ${clip ? `
        <div style="font-size:11px; color:#fda4af; font-weight:700; margin-bottom:4px;">1. 片頭/片尾出入畫動畫（針對：${clip.name}）</div>
        <div class="control-row">
          <label>片頭進場</label>
          <div class="pill-group" style="margin-bottom:0; flex:1;">
            <button class="pill ${fadeIn.type === 'none' ? 'active' : ''}" data-fi="none">無</button>
            <button class="pill ${fadeIn.type === 'black' ? 'active' : ''}" data-fi="black">⬛ 漸黑</button>
            <button class="pill ${fadeIn.type === 'white' ? 'active' : ''}" data-fi="white">⬜ 漸白</button>
            <button class="pill ${fadeIn.type === 'exposure-up' ? 'active' : ''}" data-fi="exposure-up">☀️ 漸亮</button>
            <button class="pill ${fadeIn.type === 'blur-focus' ? 'active' : ''}" data-fi="blur-focus">🌫️ 漸霧</button>
          </div>
          <input type="range" min="0.2" max="3.0" step="0.1" value="${fadeIn.dur}" id="fiDurRange" style="max-width:70px;">
          <span class="val-badge" id="fiDurVal">${fadeIn.dur.toFixed(1)}s</span>
        </div>
        <div class="control-row">
          <label>片尾出場</label>
          <div class="pill-group" style="margin-bottom:0; flex:1;">
            <button class="pill ${fadeOut.type === 'none' ? 'active' : ''}" data-fo="none">無</button>
            <button class="pill ${fadeOut.type === 'black' ? 'active' : ''}" data-fo="black">⬛ 漸黑</button>
            <button class="pill ${fadeOut.type === 'white' ? 'active' : ''}" data-fo="white">⬜ 漸白</button>
            <button class="pill ${fadeOut.type === 'exposure-down' ? 'active' : ''}" data-fo="exposure-down">🌑 漸暗</button>
            <button class="pill ${fadeOut.type === 'blur-defocus' ? 'active' : ''}" data-fo="blur-defocus">🌀 失焦</button>
          </div>
          <input type="range" min="0.2" max="3.0" step="0.1" value="${fadeOut.dur}" id="foDurRange" style="max-width:70px;">
          <span class="val-badge" id="foDurVal">${fadeOut.dur.toFixed(1)}s</span>
        </div>
      ` : ''}
      <div style="font-size:11px; color:#93c5fd; font-weight:700; margin:6px 0 4px;">2. 動態粒子特效（下雪 ＆ 立體飄花瓣 · 重力與景深模擬）</div>
      <div class="pill-group"><button class="pill ${fx.particleType === 'none' ? 'active' : ''}" data-pt="none">無粒子</button><button class="pill ${fx.particleType === 'snow' ? 'active' : ''}" data-pt="snow">❄️ 下雪特效</button><button class="pill ${fx.particleType === 'petal' ? 'active' : ''}" data-pt="petal">🌸 飄花瓣特效</button></div>
      ${fx.particleType !== 'none' ? `
        <div class="control-row">
          <label>粒子大小</label><input type="range" min="2" max="18" step="0.5" value="${fx.particleSize}" id="ptSizeRange"><span class="val-badge" id="ptSizeVal">${fx.particleSize}</span>
          <label style="min-width:34px;">密度</label><input type="range" min="10" max="150" step="5" value="${fx.particleDensity}" id="ptDensRange"><span class="val-badge" id="ptDensVal">${fx.particleDensity}</span>
        </div>
        <div class="control-row">
          <label>落下速度</label><input type="range" min="0.2" max="3.0" step="0.1" value="${fx.particleSpeed}" id="ptSpeedRange"><span class="val-badge" id="ptSpeedVal">${fx.particleSpeed.toFixed(1)}x</span>
        </div>
        ${fx.particleType === 'petal' ? `<div class="pill-group">${PETAL_COLORS.map(pc => `<button class="pill ${fx.petalColor === pc.hex ? 'active' : ''}" data-pcol="${pc.hex}">${pc.name}</button>`).join('')}</div>` : ''}
      ` : ''}
      <div style="font-size:11px; color:#ffcc33; font-weight:700; margin:6px 0 4px;">3. 舞台聚光燈效果（柔和羽化光束 ＆ 外圍景深失焦）</div>
      <div class="control-row"><button class="pill ${sp.enabled ? 'active' : ''}" id="toggleSpotBtn">${sp.enabled ? '🔦 聚光燈：開啟中' : '🔦 開啟舞台聚光燈'}</button>${sp.enabled ? `<label style="min-width:52px;">打光角度</label><input type="range" min="-60" max="60" step="2" value="${sp.angle}" id="spotAngleRange"><span class="val-badge" id="spotAngleVal">${sp.angle}°</span>` : ''}</div>
      ${sp.enabled ? `
        <div class="control-row">
          <label>光圈寬度</label><input type="range" min="0.15" max="0.75" step="0.02" value="${sp.spread}" id="spotSpreadRange">
          <label style="min-width:52px;">環境暗度</label><input type="range" min="0.2" max="0.95" step="0.05" value="${sp.darkness}" id="spotDarkRange">
        </div>
        <div class="control-row">
          <label>光線強度</label><input type="range" min="0.5" max="2.5" step="0.05" value="${sp.intensity}" id="spotIntensityRange"><span class="val-badge" id="spotIntensityVal">${Math.round(sp.intensity * 100)}%</span>
          <label style="min-width:52px;">霧化程度</label><input type="range" min="0" max="32" step="1" value="${sp.blurRadius}" id="spotBlurRange"><span class="val-badge" id="spotBlurVal">${sp.blurRadius}px</span>
        </div>
        <div class="control-row">
          <label>焦點左右</label><input type="range" min="0.05" max="0.95" step="0.02" value="${sp.focusX}" id="spotXRange">
          <label style="min-width:52px;">焦點上下</label><input type="range" min="0.1" max="0.95" step="0.02" value="${sp.focusY}" id="spotYRange">
        </div>
      ` : ''}
    `;
    if (clip) {
      container.querySelectorAll('[data-fi]').forEach(btn => { btn.onclick = () => { pushUndo(); clip.fadeIn.type = btn.dataset.fi; renderTimeline(); renderDrawer(); renderFrame(); scheduleAutoSaveDraft(); }; });
      container.querySelectorAll('[data-fo]').forEach(btn => { btn.onclick = () => { pushUndo(); clip.fadeOut.type = btn.dataset.fo; renderTimeline(); renderDrawer(); renderFrame(); scheduleAutoSaveDraft(); }; });
      const fiDurRange = document.getElementById('fiDurRange');
      if (fiDurRange) fiDurRange.oninput = (e) => { clip.fadeIn.dur = parseFloat(e.target.value); const v = document.getElementById('fiDurVal'); if (v) v.textContent = clip.fadeIn.dur.toFixed(1) + 's'; renderFrame(); scheduleAutoSaveDraft(); };
      const foDurRange = document.getElementById('foDurRange');
      if (foDurRange) foDurRange.oninput = (e) => { clip.fadeOut.dur = parseFloat(e.target.value); const v = document.getElementById('foDurVal'); if (v) v.textContent = clip.fadeOut.dur.toFixed(1) + 's'; renderFrame(); scheduleAutoSaveDraft(); };
    }
    container.querySelectorAll('[data-pt]').forEach(btn => { btn.onclick = () => { pushUndo(); fx.particleType = btn.dataset.pt; renderDrawer(); renderFrame(); scheduleAutoSaveDraft(); }; });
    const ptSizeRange = document.getElementById('ptSizeRange');
    if (ptSizeRange) ptSizeRange.oninput = (e) => { fx.particleSize = parseFloat(e.target.value); const v = document.getElementById('ptSizeVal'); if (v) v.textContent = fx.particleSize; renderFrame(); scheduleAutoSaveDraft(); };
    const ptDensRange = document.getElementById('ptDensRange');
    if (ptDensRange) ptDensRange.oninput = (e) => { fx.particleDensity = parseInt(e.target.value, 10); const v = document.getElementById('ptDensVal'); if (v) v.textContent = fx.particleDensity; renderFrame(); scheduleAutoSaveDraft(); };
    const ptSpeedRange = document.getElementById('ptSpeedRange');
    if (ptSpeedRange) ptSpeedRange.oninput = (e) => { fx.particleSpeed = parseFloat(e.target.value); const v = document.getElementById('ptSpeedVal'); if (v) v.textContent = fx.particleSpeed.toFixed(1) + 'x'; renderFrame(); scheduleAutoSaveDraft(); };
    container.querySelectorAll('[data-pcol]').forEach(btn => { btn.onclick = () => { pushUndo(); fx.petalColor = btn.dataset.pcol; renderDrawer(); renderFrame(); scheduleAutoSaveDraft(); }; });
    const toggleSpotBtn = document.getElementById('toggleSpotBtn');
    if (toggleSpotBtn) toggleSpotBtn.onclick = () => { pushUndo(); sp.enabled = !sp.enabled; renderDrawer(); renderFrame(); scheduleAutoSaveDraft(); };
    if (sp.enabled) {
      const spotAngleRange = document.getElementById('spotAngleRange');
      if (spotAngleRange) spotAngleRange.oninput = (e) => { sp.angle = parseInt(e.target.value, 10); const v = document.getElementById('spotAngleVal'); if (v) v.textContent = sp.angle + '°'; renderFrame(); scheduleAutoSaveDraft(); };
      const spotSpreadRange = document.getElementById('spotSpreadRange');
      if (spotSpreadRange) spotSpreadRange.oninput = (e) => { sp.spread = parseFloat(e.target.value); renderFrame(); scheduleAutoSaveDraft(); };
      const spotDarkRange = document.getElementById('spotDarkRange');
      if (spotDarkRange) spotDarkRange.oninput = (e) => { sp.darkness = parseFloat(e.target.value); renderFrame(); scheduleAutoSaveDraft(); };
      const spotIntensityRange = document.getElementById('spotIntensityRange');
      if (spotIntensityRange) spotIntensityRange.oninput = (e) => { sp.intensity = parseFloat(e.target.value); const v = document.getElementById('spotIntensityVal'); if (v) v.textContent = Math.round(sp.intensity * 100) + '%'; renderFrame(); scheduleAutoSaveDraft(); };
      const spotBlurRange = document.getElementById('spotBlurRange');
      if (spotBlurRange) spotBlurRange.oninput = (e) => { sp.blurRadius = parseInt(e.target.value, 10); const v = document.getElementById('spotBlurVal'); if (v) v.textContent = sp.blurRadius + 'px'; renderFrame(); scheduleAutoSaveDraft(); };
      const spotXRange = document.getElementById('spotXRange');
      if (spotXRange) spotXRange.oninput = (e) => { sp.focusX = parseFloat(e.target.value); renderFrame(); scheduleAutoSaveDraft(); };
      const spotYRange = document.getElementById('spotYRange');
      if (spotYRange) spotYRange.oninput = (e) => { sp.focusY = parseFloat(e.target.value); renderFrame(); scheduleAutoSaveDraft(); };
    }
  }
  else if (state.activeTab === 'keyframe') {
    if (!clip) { container.innerHTML = `<p style="color:var(--text-muted); text-align:center; margin-top:20px;">請先匯入主影片或畫中畫素材，再手動新增關鍵幀 ◆</p>`; return; }
    const localT = getClipLocalTime(clip, selObj.isPip), curTr = getInterpolatedTransform(clip, localT), kfCount = (clip.keyframes || []).length;
    container.innerHTML = `
      <div style="display:flex; justify-content:space-between; align-items:center; margin-bottom:6px;">
        <span style="color:#ffcc33; font-weight:700;">◆ 關鍵幀（已設 ${kfCount} 點）</span>
        <div style="display:flex; gap:5px;"><button class="chip-btn" style="background:rgba(255,204,51,0.2); border-color:#ffcc33; color:#ffcc33;" id="addKfBtn">＋ 打關鍵幀</button><button class="chip-btn danger" id="clearKfBtn">清空關鍵幀</button></div>
      </div>
      <div class="control-row"><label>水平寬度</label><input type="range" min="0.1" max="3.0" step="0.05" value="${curTr.scaleX ?? 1}" id="kfScaleX"><span class="val-badge">${(curTr.scaleX ?? 1).toFixed(2)}x</span><label style="min-width:52px;">垂直高度</label><input type="range" min="0.1" max="3.0" step="0.05" value="${curTr.scaleY ?? 1}" id="kfScaleY"><span class="val-badge">${(curTr.scaleY ?? 1).toFixed(2)}x</span></div>
      <div class="control-row"><label>左右位移</label><input type="range" min="-600" max="600" step="4" value="${curTr.x}" id="kfX"><span class="val-badge">${Math.round(curTr.x)}</span><label style="min-width:52px;">上下位移</label><input type="range" min="-800" max="800" step="4" value="${curTr.y}" id="kfY"><span class="val-badge">${Math.round(curTr.y)}</span></div>
    `;
    const addKfBtn = document.getElementById('addKfBtn');
    if (addKfBtn) addKfBtn.onclick = () => { pushUndo(); addManualKeyframeAtCurrentTime(clip, selObj.isPip); renderTimeline(); renderDrawer(); renderFrame(); scheduleAutoSaveDraft(); showToast(`已在 ${localT.toFixed(1)}s 手動打下關鍵幀 ◆`); };
    const clearKfBtn = document.getElementById('clearKfBtn');
    if (clearKfBtn) clearKfBtn.onclick = () => { pushUndo(); clip.baseTransform = { ...getInterpolatedTransform(clip, localT) }; clip.keyframes = []; renderTimeline(); renderDrawer(); renderFrame(); scheduleAutoSaveDraft(); showToast('已清空所有關鍵幀'); };
    const kfScaleX = document.getElementById('kfScaleX');
    if (kfScaleX) kfScaleX.oninput = (e) => { updateClipActiveTransform(clip, localT, { scaleX: parseFloat(e.target.value) }); renderDrawer(); renderFrame(); scheduleAutoSaveDraft(); };
    const kfScaleY = document.getElementById('kfScaleY');
    if (kfScaleY) kfScaleY.oninput = (e) => { updateClipActiveTransform(clip, localT, { scaleY: parseFloat(e.target.value) }); renderDrawer(); renderFrame(); scheduleAutoSaveDraft(); };
    const kfX = document.getElementById('kfX');
    if (kfX) kfX.oninput = (e) => { updateClipActiveTransform(clip, localT, { x: parseFloat(e.target.value) }); renderDrawer(); renderFrame(); scheduleAutoSaveDraft(); };
    const kfY = document.getElementById('kfY');
    if (kfY) kfY.oninput = (e) => { updateClipActiveTransform(clip, localT, { y: parseFloat(e.target.value) }); renderDrawer(); renderFrame(); scheduleAutoSaveDraft(); };
  }
  else if (state.activeTab === 'cutout') {
    if (!clip) { container.innerHTML = `<p style="color:var(--text-muted); text-align:center; margin-top:20px;">請先匯入並選取主影片或畫中畫，再設定去背、融合與遮罩 🪄</p>`; return; }
    const cut = clip.cutout || { mode: 'none', keyColor: '#00ff00', tolerance: 65, smoothness: 15 }, msk = clip.mask || { type: 'none', feather: 12, penPoints: [] };
    container.innerHTML = `
      <div style="font-size:11px; color:#e9d5ff; font-weight:700; margin-bottom:4px;">1. 雙模式去背（針對：${clip.name}）</div>
      <div class="pill-group"><button class="pill ${cut.mode === 'none' ? 'active' : ''}" data-cut="none">不去背</button><button class="pill ${cut.mode === 'chroma' ? 'active' : ''}" data-cut="chroma">🎨 色度去背</button><button class="pill ${cut.mode === 'ai' ? 'active' : ''}" data-cut="ai">🤖 AI 人像智慧去背</button></div>
      ${cut.mode === 'chroma' ? `<div class="control-row"><label>去背顏色</label><input type="color" value="${cut.keyColor}" id="keyColorPick" style="width:32px; height:24px; border:none; background:none;"><button class="chip-btn" id="eyedropBtn">${state.eyedropperMode ? '🎯 請點畫布取色...' : '💉 畫布滴管取色'}</button><label style="min-width:32px;">容差</label><input type="range" min="10" max="180" value="${cut.tolerance}" id="keyTolRange"></div>` : ''}
      <div style="font-size:11px; color:#93c5fd; font-weight:700; margin:6px 0 4px;">2. 畫中畫融合模式 ＆ 不透明度</div>
      <div class="pill-group">${BLEND_MODES.map(bm => `<button class="pill ${clip.blendMode === bm.id ? 'active' : ''}" data-blend="${bm.id}">${bm.name}</button>`).join('')}</div>
      <div class="control-row"><label>不透明度</label><input type="range" min="0" max="1" step="0.05" value="${clip.opacity ?? 1}" id="clipOpacityRange"><span class="val-badge">${Math.round((clip.opacity ?? 1) * 100)}%</span></div>
      <div style="font-size:11px; color:#ffcc33; font-weight:700; margin:6px 0 4px;">3. 遮罩形狀 ＆ 鋼筆自訂路徑</div>
      <div class="pill-group">${MASK_TYPES.map(mt => `<button class="pill ${msk.type === mt.id ? 'active' : ''}" data-mask="${mt.id}">${mt.name}</button>`).join('')}</div>
      ${msk.type === 'feather' ? `<div class="control-row"><label>羽化柔邊</label><input type="range" min="2" max="60" value="${msk.feather || 20}" id="maskFeatherRange"><span class="val-badge">${msk.feather || 20}</span></div>` : ''}
      ${msk.type === 'pen' ? `<div class="control-row"><button class="chip-btn" style="border-color:var(--gold); color:var(--gold);" id="togglePenBtn">${state.penEditMode ? '✅ 完成鋼筆點選' : '✒️ 繼續點選畫布錨點'}</button><button class="chip-btn danger" id="clearPenBtn">🗑️ 清除路徑 (${(msk.penPoints || []).length}點)</button></div>` : ''}
    `;
    container.querySelectorAll('[data-cut]').forEach(btn => { btn.onclick = () => { pushUndo(); clip.cutout.mode = btn.dataset.cut; renderDrawer(); renderFrame(); scheduleAutoSaveDraft(); }; });
    const keyColorPick = document.getElementById('keyColorPick');
    if (keyColorPick) {
      keyColorPick.oninput = (e) => { clip.cutout.keyColor = e.target.value; renderFrame(); scheduleAutoSaveDraft(); };
      const eyedropBtn = document.getElementById('eyedropBtn');
      if (eyedropBtn) eyedropBtn.onclick = () => { state.eyedropperMode = !state.eyedropperMode; renderDrawer(); };
      const keyTolRange = document.getElementById('keyTolRange');
      if (keyTolRange) keyTolRange.oninput = (e) => { clip.cutout.tolerance = parseInt(e.target.value, 10); renderFrame(); scheduleAutoSaveDraft(); };
    }
    container.querySelectorAll('[data-blend]').forEach(btn => { btn.onclick = () => { pushUndo(); clip.blendMode = btn.dataset.blend; renderDrawer(); renderFrame(); scheduleAutoSaveDraft(); }; });
    const clipOpacityRange = document.getElementById('clipOpacityRange');
    if (clipOpacityRange) clipOpacityRange.oninput = (e) => { clip.opacity = parseFloat(e.target.value); renderDrawer(); renderFrame(); scheduleAutoSaveDraft(); };
    container.querySelectorAll('[data-mask]').forEach(btn => { btn.onclick = () => { pushUndo(); clip.mask.type = btn.dataset.mask; state.penEditMode = (clip.mask.type === 'pen'); renderDrawer(); renderFrame(); scheduleAutoSaveDraft(); }; });
    const maskFeatherRange = document.getElementById('maskFeatherRange');
    if (maskFeatherRange) maskFeatherRange.oninput = (e) => { clip.mask.feather = parseInt(e.target.value, 10); renderDrawer(); renderFrame(); scheduleAutoSaveDraft(); };
    const togglePenBtn = document.getElementById('togglePenBtn');
    if (togglePenBtn) {
      togglePenBtn.onclick = () => { state.penEditMode = !state.penEditMode; renderDrawer(); renderFrame(); };
      const clearPenBtn = document.getElementById('clearPenBtn');
      if (clearPenBtn) clearPenBtn.onclick = () => { pushUndo(); clip.mask.penPoints = []; state.penEditMode = true; renderDrawer(); renderFrame(); scheduleAutoSaveDraft(); };
    }
  }
  else if (state.activeTab === 'canvasbg') {
    const bg = state.background;
    container.innerHTML = `
      <div style="font-size:11px; color:var(--text-muted); margin-bottom:6px;">底板背景設定（雙影片並列或縮小移動後露出的底層背景）</div>
      <div class="pill-group"><button class="pill ${bg.mode === 'solid' ? 'active' : ''}" data-bg="solid">⬛ 純色底板</button><button class="pill ${bg.mode === 'gradient' ? 'active' : ''}" data-bg="gradient">🌈 漸層底板</button><button class="pill ${bg.mode === 'blur' ? 'active' : ''}" data-bg="blur">🌫️ 原片模糊背景</button><button class="pill ${bg.mode === 'custom' ? 'active' : ''}" data-bg="custom">🖼️ 自訂圖片/影片底板</button></div>
      ${bg.mode === 'solid' ? `<div class="control-row"><label>底板顏色</label><input type="color" value="${bg.color1}" id="bgColor1" style="width:44px; height:28px; border:none; background:none;"><button class="chip-btn" id="bgResetBlackBtn">重設純黑</button><button class="chip-btn" id="bgSetWhiteBtn">純白</button></div>` : ''}
      ${bg.mode === 'gradient' ? `<div class="control-row"><label>漸層起訖色</label><input type="color" value="${bg.color1}" id="bgGrad1" style="width:40px; height:28px; border:none; background:none;"><input type="color" value="${bg.color2}" id="bgGrad2" style="width:40px; height:28px; border:none; background:none;"></div>` : ''}
      ${bg.mode === 'custom' ? `<div class="control-row"><button class="box-btn primary" style="flex:1;" onclick="document.getElementById('bgFileInput').click()">＋ 匯入自訂底板圖片或影片</button></div><p style="color:var(--text-muted); font-size:11px; margin:4px 0 0;">目前自訂底板：${bg.mediaName || '尚未匯入檔案'}</p>` : ''}
    `;
    container.querySelectorAll('[data-bg]').forEach(btn => { btn.onclick = () => { pushUndo(); state.background.mode = btn.dataset.bg; if (state.background.mode === 'custom' && !state.background.mediaEl) document.getElementById('bgFileInput').click(); renderDrawer(); renderFrame(); scheduleAutoSaveDraft(); }; });
    const bgColor1 = document.getElementById('bgColor1');
    if (bgColor1) bgColor1.oninput = (e) => { state.background.color1 = e.target.value; renderFrame(); scheduleAutoSaveDraft(); };
    const bgResetBlackBtn = document.getElementById('bgResetBlackBtn');
    if (bgResetBlackBtn) bgResetBlackBtn.onclick = () => { pushUndo(); state.background.color1 = '#000000'; renderDrawer(); renderFrame(); scheduleAutoSaveDraft(); };
    const bgSetWhiteBtn = document.getElementById('bgSetWhiteBtn');
    if (bgSetWhiteBtn) bgSetWhiteBtn.onclick = () => { pushUndo(); state.background.color1 = '#ffffff'; renderDrawer(); renderFrame(); scheduleAutoSaveDraft(); };
    const bgGrad1 = document.getElementById('bgGrad1');
    const bgGrad2 = document.getElementById('bgGrad2');
    if (bgGrad1) bgGrad1.oninput = (e) => { state.background.color1 = e.target.value; renderFrame(); scheduleAutoSaveDraft(); };
    if (bgGrad2) bgGrad2.oninput = (e) => { state.background.color2 = e.target.value; renderFrame(); scheduleAutoSaveDraft(); };
  }
  else if (state.activeTab === 'text') {
    const cats = ['全部', '現代', '手寫', '圓體', '古典', '特色'];
    const filteredFonts = state.fontFilter === '全部' ? FREE_FONTS : FREE_FONTS.filter(f => f.cat === state.fontFilter);
    container.innerHTML = `
      <div class="control-row">
        <button class="chip-btn" style="background:var(--accent); border:none; color:#fff;" id="newSubBtn">＋ 新增字幕</button>
        <button class="chip-btn" style="border-color:var(--cyan); color:var(--cyan);" id="importSrtBtn">📄 匯入 .srt</button>
        ${sub ? `<button class="chip-btn" style="border-color:var(--gold); background:rgba(255,204,51,0.16); color:#fef08a;" id="applyAllSubStyleBtn" title="將目前選取字幕的字體、大小、方向、顏色、外框、陰影、底框、動畫與畫面位置套用到全部字幕">✨ 套用樣式至全部 (${state.subtitles.length})</button>` : ''}
        ${sub ? `<button class="chip-btn" style="border-color:var(--purple); color:#e9d5ff;" id="subToVoiceBtn">🎙️ AI配音</button><button class="chip-btn danger" id="delSubBtn">🗑️</button>` : ''}
      </div>
      <div class="control-row">
        <input type="text" id="subTextInput" value="${sub ? sub.text.replace(/"/g, '&quot;') : ''}" placeholder="${sub ? '輸入文字（直式可用 | 換行，或直接拖曳畫布調整位置）' : '請先點上方「＋ 新增字幕」或「📄 匯入 .srt」'}" ${sub ? '' : 'disabled'}>
      </div>
      ${sub ? `
        <div class="sub-style-card">
          <div class="sub-sec-label">
            <span>1. 字幕出現動畫</span>
            <span style="color:var(--text-muted); font-weight:400;">動畫時長 ${(sub.animDur ?? 0.35).toFixed(2)}s</span>
          </div>
          <div class="pill-group" style="margin-bottom:6px;">
            ${SUBTITLE_ANIMS.map(a => `<button class="pill ${(sub.anim || 'none') === a.id ? 'active' : ''}" data-subanim="${a.id}">${a.name}</button>`).join('')}
          </div>
          ${(sub.anim && sub.anim !== 'none') ? `
            <div class="control-row" style="margin-bottom:2px;">
              <label>動畫速度</label>
              <input type="range" min="0.15" max="1.2" step="0.05" value="${sub.animDur ?? 0.35}" id="subAnimDurRange">
              <span class="val-badge">${(sub.animDur ?? 0.35).toFixed(2)}s</span>
              <button class="chip-btn" id="previewSubAnimBtn">▶ 預覽動畫</button>
            </div>
          ` : ''}
        </div>

        <div class="sub-style-card">
          <div class="sub-sec-label"><span>2. 方向、字級與字體顏色</span></div>
          <div class="control-row">
            <button class="pill ${sub.orientation !== 'vertical' ? 'active' : ''}" id="orientHorizBtn">➡️ 橫式</button>
            <button class="pill ${sub.orientation === 'vertical' ? 'active' : ''}" id="orientVertBtn">⬇️ 直式</button>
            <label style="min-width:34px;">字級</label>
            <input type="range" min="14" max="54" value="${sub.size}" id="subSizeRange">
            <span class="val-badge">${sub.size}</span>
          </div>
          <div class="control-row" style="margin-bottom:2px;">
            <label>字體顏色</label>
            <input type="color" value="${sub.color}" id="subColorPick" style="width:32px; height:24px; border:none; background:none; cursor:pointer;">
            ${SUB_COLOR_SWATCHES.map(hex => `<button type="button" class="swatch-dot ${sub.color.toLowerCase() === hex ? 'active' : ''}" data-subcol="${hex}" style="background:${hex};" title="${hex}"></button>`).join('')}
          </div>
        </div>

        <div class="sub-style-card">
          <div class="sub-sec-label"><span>3. 文字外框、陰影與背景底框</span></div>
          <div class="control-row">
            <button class="pill ${sub.strokeEnabled ? 'active' : ''}" id="toggleSubStrokeBtn">${sub.strokeEnabled ? '✅ 外框：開' : '⬜ 外框：關'}</button>
            ${sub.strokeEnabled ? `
              <input type="color" value="${sub.stroke || '#000000'}" id="subStrokeColorPick" style="width:28px; height:24px; border:none; background:none; cursor:pointer;">
              <label style="min-width:34px;">粗細</label>
              <input type="range" min="1" max="8" step="0.5" value="${sub.strokeWidth ?? 3}" id="subStrokeWidthRange">
              <span class="val-badge">${sub.strokeWidth ?? 3}px</span>
            ` : '<span style="color:var(--text-muted); font-size:11px;">點擊左側開啟文字描邊外框</span>'}
          </div>

          <div class="control-row">
            <button class="pill ${sub.shadowEnabled ? 'active' : ''}" id="toggleSubShadowBtn">${sub.shadowEnabled ? '✅ 陰影：開' : '🌫️ 陰影：關'}</button>
            ${sub.shadowEnabled ? `
              <input type="color" value="${sub.shadowColor || '#000000'}" id="subShadowColorPick" style="width:28px; height:24px; border:none; background:none; cursor:pointer;">
              <label style="min-width:34px;">大小</label>
              <input type="range" min="0" max="24" step="1" value="${sub.shadowBlur ?? 8}" id="subShadowBlurRange">
              <span class="val-badge">${sub.shadowBlur ?? 8}</span>
              <label style="min-width:34px;">偏移</label>
              <input type="range" min="0" max="12" step="1" value="${sub.shadowOffset ?? 3}" id="subShadowOffsetRange">
              <span class="val-badge">${sub.shadowOffset ?? 3}</span>
            ` : '<span style="color:var(--text-muted); font-size:11px;">可切換為柔和投影、調整陰影大小</span>'}
          </div>

          <div class="control-row" style="margin-bottom:2px;">
            <label>背景底框</label>
            <button class="pill ${sub.bgMode === 'none' ? 'active' : ''}" data-subbg="none">無底框</button>
            <button class="pill ${sub.bgMode === 'semi' ? 'active' : ''}" data-subbg="semi">半透明底</button>
            <button class="pill ${sub.bgMode === 'solid' ? 'active' : ''}" data-subbg="solid">純色底</button>
            ${sub.bgMode !== 'none' ? `<input type="color" value="${sub.bgColor || '#000000'}" id="subBgColorPick" style="width:28px; height:24px; border:none; background:none; cursor:pointer;">` : ''}
          </div>
        </div>
      ` : ''}
      <div style="font-size:11px; color:var(--text-muted); margin-bottom:4px;">4. 免費商用字體庫</div>
      <div class="pill-group">${cats.map(c => `<button class="pill ${state.fontFilter === c ? 'active' : ''}" data-cat="${c}">${c}</button>`).join('')}<button class="pill" onclick="document.getElementById('fontFileInput').click()">＋ 本機字體</button></div>
      <div class="font-grid">${filteredFonts.map(f => `<button class="font-card ${sub && sub.font === f.family ? 'active' : ''}" data-family="${f.family.replace(/"/g, '&quot;')}"><span class="sample" style="font-family:${f.family};">${f.name}</span><span class="meta">${f.desc}</span></button>`).join('')}</div>
    `;
    const newSubBtn = document.getElementById('newSubBtn');
    if (newSubBtn) newSubBtn.onclick = drawerHooks.addNewSubtitle;
    const importSrtBtn = document.getElementById('importSrtBtn');
    if (importSrtBtn) importSrtBtn.onclick = () => document.getElementById('srtFileInput').click();
    const applyAllSubStyleBtn = document.getElementById('applyAllSubStyleBtn');
    if (applyAllSubStyleBtn) applyAllSubStyleBtn.onclick = () => drawerHooks.applySubtitleStyleToAll(sub);
    const subToVoiceBtn = document.getElementById('subToVoiceBtn');
    if (subToVoiceBtn) subToVoiceBtn.onclick = () => { state.activeTab = 'voice'; updateTabsUI(); renderDrawer(); };
    const delSubBtn = document.getElementById('delSubBtn');
    if (delSubBtn) delSubBtn.onclick = () => { state.lastSelectedType = 'sub'; drawerHooks.deleteCurrentSelected(); };

    if (sub) {
      const subTextInput = document.getElementById('subTextInput');
      if (subTextInput) subTextInput.oninput = (e) => { sub.text = e.target.value; renderTimeline(); renderFrame(); scheduleAutoSaveDraft(); };

      container.querySelectorAll('[data-subanim]').forEach(btn => {
        btn.onclick = () => {
          pushUndo();
          sub.anim = btn.dataset.subanim;
          renderDrawer();
          drawerHooks.seekTo(sub.start);
          if (sub.anim !== 'none') drawerHooks.togglePlay(true);
          scheduleAutoSaveDraft();
        };
      });
      const subAnimDurRange = document.getElementById('subAnimDurRange');
      if (subAnimDurRange) {
        subAnimDurRange.oninput = (e) => {
          sub.animDur = parseFloat(e.target.value);
          renderDrawer();
          renderFrame();
          scheduleAutoSaveDraft();
        };
      }
      const previewSubAnimBtn = document.getElementById('previewSubAnimBtn');
      if (previewSubAnimBtn) {
        previewSubAnimBtn.onclick = () => {
          drawerHooks.seekTo(sub.start);
          drawerHooks.togglePlay(true);
        };
      }

      const orientHorizBtn = document.getElementById('orientHorizBtn');
      if (orientHorizBtn) orientHorizBtn.onclick = () => { pushUndo(); sub.orientation = 'horizontal'; renderTimeline(); renderDrawer(); renderFrame(); scheduleAutoSaveDraft(); };
      const orientVertBtn = document.getElementById('orientVertBtn');
      if (orientVertBtn) orientVertBtn.onclick = () => { pushUndo(); sub.orientation = 'vertical'; renderTimeline(); renderDrawer(); renderFrame(); scheduleAutoSaveDraft(); };
      const subSizeRange = document.getElementById('subSizeRange');
      if (subSizeRange) subSizeRange.oninput = (e) => { sub.size = parseInt(e.target.value, 10); renderDrawer(); renderFrame(); scheduleAutoSaveDraft(); };
      const subColorPick = document.getElementById('subColorPick');
      if (subColorPick) subColorPick.oninput = (e) => { sub.color = e.target.value; renderDrawer(); renderFrame(); scheduleAutoSaveDraft(); };
      container.querySelectorAll('[data-subcol]').forEach(dot => {
        dot.onclick = () => { pushUndo(); sub.color = dot.dataset.subcol; renderDrawer(); renderFrame(); scheduleAutoSaveDraft(); };
      });

      const toggleSubStrokeBtn = document.getElementById('toggleSubStrokeBtn');
      if (toggleSubStrokeBtn) toggleSubStrokeBtn.onclick = () => {
        pushUndo();
        sub.strokeEnabled = !sub.strokeEnabled;
        renderDrawer(); renderFrame(); scheduleAutoSaveDraft();
      };
      const subStrokeColorPick = document.getElementById('subStrokeColorPick');
      if (subStrokeColorPick) subStrokeColorPick.oninput = (e) => { sub.stroke = e.target.value; renderFrame(); scheduleAutoSaveDraft(); };
      const subStrokeWidthRange = document.getElementById('subStrokeWidthRange');
      if (subStrokeWidthRange) subStrokeWidthRange.oninput = (e) => { sub.strokeWidth = parseFloat(e.target.value); renderDrawer(); renderFrame(); scheduleAutoSaveDraft(); };

      const toggleSubShadowBtn = document.getElementById('toggleSubShadowBtn');
      if (toggleSubShadowBtn) toggleSubShadowBtn.onclick = () => {
        pushUndo();
        sub.shadowEnabled = !sub.shadowEnabled;
        renderDrawer(); renderFrame(); scheduleAutoSaveDraft();
      };
      const subShadowColorPick = document.getElementById('subShadowColorPick');
      if (subShadowColorPick) subShadowColorPick.oninput = (e) => { sub.shadowColor = e.target.value; renderFrame(); scheduleAutoSaveDraft(); };
      const subShadowBlurRange = document.getElementById('subShadowBlurRange');
      if (subShadowBlurRange) subShadowBlurRange.oninput = (e) => { sub.shadowBlur = parseInt(e.target.value, 10); renderDrawer(); renderFrame(); scheduleAutoSaveDraft(); };
      const subShadowOffsetRange = document.getElementById('subShadowOffsetRange');
      if (subShadowOffsetRange) subShadowOffsetRange.oninput = (e) => { sub.shadowOffset = parseInt(e.target.value, 10); renderDrawer(); renderFrame(); scheduleAutoSaveDraft(); };

      container.querySelectorAll('[data-subbg]').forEach(btn => {
        btn.onclick = () => {
          pushUndo();
          sub.bgMode = btn.dataset.subbg;
          sub.bg = computeSubtitleBgCss(sub);
          renderDrawer(); renderFrame(); scheduleAutoSaveDraft();
        };
      });
      const subBgColorPick = document.getElementById('subBgColorPick');
      if (subBgColorPick) subBgColorPick.oninput = (e) => {
        sub.bgColor = e.target.value;
        sub.bg = computeSubtitleBgCss(sub);
        renderFrame(); scheduleAutoSaveDraft();
      };
    }
    container.querySelectorAll('.pill[data-cat]').forEach(btn => { btn.onclick = () => { state.fontFilter = btn.dataset.cat; renderDrawer(); }; });
    container.querySelectorAll('.font-card').forEach(card => {
      card.onclick = () => { if (!sub) return showToast('請先點上方「＋ 新增字幕」'); pushUndo(); sub.font = card.dataset.family; renderDrawer(); renderFrame(); scheduleAutoSaveDraft(); setTimeout(renderFrame, 600); };
    });
  }
  else if (state.activeTab === 'color') {
    if (!clip) { container.innerHTML = `<p style="color:var(--text-muted); text-align:center; margin-top:20px;">請先匯入並選取主影片或畫中畫，再調整調色與銳利度 🎨</p>`; return; }
    if (!clip.color) clip.color = { b: 100, c: 100, s: 100, warm: 0, sharp: 0 };
    if (typeof clip.color.sharp !== 'number') clip.color.sharp = 0;
    const col = clip.color;
    container.innerHTML = `
      <div style="display:flex; align-items:center; justify-content:space-between; gap:6px; margin-bottom:6px;">
        <div class="pill-group" style="margin-bottom:0; flex:1;">${FILTER_PRESETS.map(p => `<button class="pill" data-preset="${p.id}">${p.name}</button>`).join('')}</div>
        <button class="chip-btn" id="resetColorBtn" title="將所有調色與銳利度恢復為預設值">🔄 重設</button>
      </div>
      <div class="control-row"><label>亮度</label><input type="range" min="0" max="200" step="1" value="${col.b}" id="colB"><span class="val-badge" id="colBVal">${col.b}%</span></div>
      <div class="control-row"><label>對比度</label><input type="range" min="0" max="200" step="1" value="${col.c}" id="colC"><span class="val-badge" id="colCVal">${col.c}%</span></div>
      <div class="control-row"><label>飽和度</label><input type="range" min="0" max="200" step="1" value="${col.s}" id="colS"><span class="val-badge" id="colSVal">${col.s}%</span></div>
      <div class="control-row"><label>色溫冷暖</label><input type="range" min="-50" max="50" step="1" value="${col.warm}" id="colW"><span class="val-badge" id="colWVal">${col.warm > 0 ? '+' + col.warm : col.warm}</span></div>
      <div class="control-row"><label>銳利度</label><input type="range" min="0" max="100" step="1" value="${col.sharp}" id="colSharp"><span class="val-badge" id="colSharpVal">${col.sharp}%</span></div>
    `;
    container.querySelectorAll('[data-preset]').forEach(btn => {
      btn.onclick = () => {
        pushUndo();
        const p = FILTER_PRESETS.find(x => x.id === btn.dataset.preset);
        clip.color = { b: p.b, c: p.c, s: p.s, warm: p.warm, sharp: p.sharp ?? 0 };
        renderDrawer(); renderFrame(); scheduleAutoSaveDraft();
      };
    });
    const resetColorBtn = document.getElementById('resetColorBtn');
    if (resetColorBtn) resetColorBtn.onclick = () => {
      pushUndo();
      clip.color = { b: 100, c: 100, s: 100, warm: 0, sharp: 0 };
      renderDrawer(); renderFrame(); scheduleAutoSaveDraft();
      showToast('已重設所有調色與銳利度數值');
    };
    const colorSliderDefs = [
      { id: 'colB', valId: 'colBVal', key: 'b', fmt: v => `${v}%` },
      { id: 'colC', valId: 'colCVal', key: 'c', fmt: v => `${v}%` },
      { id: 'colS', valId: 'colSVal', key: 's', fmt: v => `${v}%` },
      { id: 'colW', valId: 'colWVal', key: 'warm', fmt: v => (v > 0 ? `+${v}` : `${v}`) },
      { id: 'colSharp', valId: 'colSharpVal', key: 'sharp', fmt: v => `${v}%` }
    ];
    colorSliderDefs.forEach(({ id, valId, key, fmt }) => {
      const inp = document.getElementById(id);
      const badge = document.getElementById(valId);
      if (!inp) return;
      let undoSaved = false;
      inp.addEventListener('pointerdown', () => { undoSaved = false; });
      inp.oninput = (e) => {
        if (!undoSaved) { pushUndo(); undoSaved = true; }
        const val = parseInt(e.target.value, 10);
        col[key] = val;
        if (badge) badge.textContent = fmt(val);
        renderFrame();
        scheduleAutoSaveDraft();
      };
    });
  }
  else if (state.activeTab === 'audio') {
    const hasVideoClip = clip && clip.mediaEl?.tagName === 'VIDEO';
    container.innerHTML = `
      <div class="action-grid" style="margin-bottom:8px;">
        <button class="box-btn cyan" onclick="document.getElementById('audioFileInput').click()">🎵 插入音樂檔</button>
        <button class="box-btn primary" onclick="document.getElementById('videoToAudioInput').click()">🎬 匯入影片轉音軌</button>
        <button class="box-btn" id="extractCurVidBtn" ${hasVideoClip ? '' : 'disabled style="opacity:0.4;"'}>📤 分離目前影片音軌</button>
      </div>
      ${hasVideoClip ? `
        <div style="font-size:11px; color:#93c5fd; font-weight:700; margin:4px 0;">🎞️ 影片原聲控制（${clip.name}）</div>
        <div class="control-row"><button class="chip-btn ${clip.muted ? 'danger' : ''}" id="toggleVidMuteBtn">${clip.muted ? '🔇 原聲已靜音' : '🔊 原聲開啟中'}</button><label style="min-width:52px;">原聲增益</label><input type="range" min="0" max="3" step="0.05" value="${clip.audioGain ?? 1}" id="vidGainRange" ${clip.muted ? 'disabled' : ''}><span class="val-badge">${Math.round((clip.audioGain ?? 1) * 100)}%</span></div>
      ` : ''}
      ${aClip ? `
        <div style="font-size:11px; color:#6ee7b7; font-weight:700; margin:6px 0 4px;">🎵 獨立音軌片段控制（${aClip.name}）</div>
        <div class="control-row"><button class="chip-btn ${aClip.muted ? 'danger' : ''}" id="toggleAudMuteBtn">${aClip.muted ? '🔇 音軌已靜音' : '🔊 音軌開啟'}</button><label style="min-width:52px;">音軌增益</label><input type="range" min="0" max="3" step="0.05" value="${aClip.gain ?? 1}" id="audGainRange" ${aClip.muted ? 'disabled' : ''}><span class="val-badge">${Math.round((aClip.gain ?? 1) * 100)}%</span><button class="chip-btn danger" id="delAudClipBtn">🗑️</button></div>
      ` : `<p style="color:var(--text-muted); font-size:11px; text-align:center; margin:8px 0 0;">支援直接匯入音樂、AI 配音或「匯入影片轉音軌」，匯出時自動混音。</p>`}
    `;
    const extractCurVidBtn = document.getElementById('extractCurVidBtn');
    if (extractCurVidBtn && hasVideoClip) extractCurVidBtn.onclick = () => extractAudioFromClip(clip, selObj.isPip);
    if (hasVideoClip) {
      const toggleVidMuteBtn = document.getElementById('toggleVidMuteBtn');
      if (toggleVidMuteBtn) toggleVidMuteBtn.onclick = () => { pushUndo(); clip.muted = !clip.muted; applyMediaAudioGain(clip.mediaEl, clip.muted, clip.audioGain ?? 1.0); renderTimeline(); renderDrawer(); scheduleAutoSaveDraft(); };
      const vidGainRange = document.getElementById('vidGainRange');
      if (vidGainRange) vidGainRange.oninput = (e) => { clip.audioGain = parseFloat(e.target.value); applyMediaAudioGain(clip.mediaEl, clip.muted, clip.audioGain); renderTimeline(); renderDrawer(); scheduleAutoSaveDraft(); };
    }
    if (aClip) {
      const toggleAudMuteBtn = document.getElementById('toggleAudMuteBtn');
      if (toggleAudMuteBtn) toggleAudMuteBtn.onclick = () => { pushUndo(); aClip.muted = !aClip.muted; applyMediaAudioGain(aClip.mediaEl, aClip.muted, aClip.gain ?? 1.0); renderTimeline(); renderDrawer(); scheduleAutoSaveDraft(); };
      const audGainRange = document.getElementById('audGainRange');
      if (audGainRange) audGainRange.oninput = (e) => { aClip.gain = parseFloat(e.target.value); applyMediaAudioGain(aClip.mediaEl, aClip.muted, aClip.gain); renderTimeline(); renderDrawer(); scheduleAutoSaveDraft(); };
      const delAudClipBtn = document.getElementById('delAudClipBtn');
      if (delAudClipBtn) delAudClipBtn.onclick = () => { state.selectedAudioId = aClip.id; state.lastSelectedType = 'audio'; drawerHooks.deleteCurrentSelected(); };
    }
  }
}
