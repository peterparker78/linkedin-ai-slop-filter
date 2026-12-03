const DEFAULTS = {
  enabled: true,
  highThreshold: 55,
  lowThreshold: 25,
  model: 'qwen2.5:3b',
  claudeApiKey: '',
  hideAds: true,
};

const $ = (id) => document.getElementById(id);

chrome.storage.local.get(DEFAULTS, (settings) => {
  $('enabled').checked = settings.enabled;
  $('hideAds').checked = settings.hideAds;
  $('highThreshold').value = settings.highThreshold;
  $('lowThreshold').value = settings.lowThreshold;
  $('claudeApiKey').value = settings.claudeApiKey;

  chrome.runtime.sendMessage({ type: 'ollamaStatus' }, (status) => {
    const dot = $('ollamaDot');
    const text = $('ollamaText');
    const modelSelect = $('model');
    if (status && status.running) {
      dot.className = 'dot on';
      text.textContent = 'running';
      const models = status.models.length ? status.models : [settings.model];
      for (const name of models) {
        const opt = document.createElement('option');
        opt.value = name;
        opt.textContent = name;
        modelSelect.append(opt);
      }
      if (!models.includes(settings.model)) {
        const opt = document.createElement('option');
        opt.value = settings.model;
        opt.textContent = `${settings.model} (not pulled)`;
        modelSelect.append(opt);
      }
      modelSelect.value = settings.model;
    } else {
      dot.className = 'dot off';
      text.textContent = 'not running';
      const opt = document.createElement('option');
      opt.value = settings.model;
      opt.textContent = settings.model;
      modelSelect.append(opt);
      modelSelect.value = settings.model;
    }
  });
});

try {
  chrome.storage.session.get({ hiddenCount: 0 }, (r) => {
    $('hiddenCount').textContent = (r && r.hiddenCount) || 0;
  });
} catch {
  $('hiddenCount').textContent = '–'; // storage.session unavailable
}

$('enabled').addEventListener('change', (e) => {
  chrome.storage.local.set({ enabled: e.target.checked });
});

$('hideAds').addEventListener('change', (e) => {
  chrome.storage.local.set({ hideAds: e.target.checked });
});

$('model').addEventListener('change', (e) => {
  chrome.storage.local.set({ model: e.target.value });
});

$('claudeApiKey').addEventListener('change', (e) => {
  chrome.storage.local.set({ claudeApiKey: e.target.value.trim() });
});

for (const id of ['highThreshold', 'lowThreshold']) {
  $(id).addEventListener('change', (e) => {
    const value = Number(e.target.value);
    if (Number.isFinite(value)) chrome.storage.local.set({ [id]: value });
  });
}
