/* SolverPlug popup. */
const $ = (id) => document.getElementById(id);
const PRESET_MODELS = ['deepseek-flash', 'deepseek-v4-pro'];
const TOGGLES = ['typos', 'skipAnswered', 'showNotes', 'readImages', 'doubleCheck', 'autoAdvance', 'backsweep', 'showAssistant'];
const DETAILS = ['myName', 'myEmail', 'myId', 'myClass'];
const THINKING_HINTS = {
  off: 'Answers directly with minimal reasoning.',
  low: 'Balances response time and reasoning.',
  high: 'Spends more time reasoning through complex questions.',
};

const els = Object.fromEntries(
  [
    'formView', 'askView', 'tableView', 'formWorkspace', 'askWorkspace', 'tableWorkspace', 'reviewFilter', 'attachImage', 'imageFile',
    'app', 'mainScreen', 'settings', 'settingsToggle', 'settingsBack', 'keyNotice', 'apiKey', 'toggleKey', 'checkKey',
    'keyResult', 'model', 'customModel', 'thinking', 'thinkingHint', 'extra', 'platform', 'formTitle', 'formMeta',
    'fill', 'nextFill', 'rescan', 'status', 'pasteText', 'pasteImages', 'solvePaste', 'pasteResult', 'pasteAnswer',
    'askWithTable', 'askTableChip', 'askTableLabel', 'detachTable', 'copyAnswer', 'diagnostics', 'answersBox', 'answers', 'answersSummary', 'askHint',
    ...TOGGLES, ...DETAILS,
  ].map((id) => [id, $(id)]),
);

let tabId = null;
let onForm = false;
let busy = false;
let answersExpanded = false;
const IS_MAC = /Mac/i.test(navigator.platform || navigator.userAgent);

const save = (values) => chrome.storage.local.set(values);

/* ---------- status line ---------- */

// progress: 0..1 while filling, or null while it can't tell (the button shows a shimmer then)
function setStatus(text, kind = '', progress = null) {
  busy = kind === 'busy';
  if (busy && typeof progress === 'number') els.fill.style.setProperty('--p', Math.max(0, Math.min(1, progress)).toFixed(3));
  if (!busy) els.fill.style.setProperty('--p', '0');
  els.fill.classList.toggle('indet', busy && typeof progress !== 'number');
  els.status.className = `status ${kind}${text ? ' has-text' : ''}`;
  const span = els.status.querySelector('.status-text');
  if (span.textContent !== (text || '')) {
    span.textContent = text || '';
    span.style.animation = 'none';
    void span.offsetWidth; // restart the fade for each new message
    span.style.animation = '';
  }
  els.fill.classList.toggle('busy', busy);
  els.fill.querySelector('.label').textContent = busy ? 'Working…' : 'Fill this page';
  els.fill.disabled = !onForm || busy;
  els.nextFill.disabled = !onForm || els.nextFill.hidden || busy;
}

/* ---------- screens ---------- */

function openSettings(open) {
  els.settings.inert = !open;
  els.mainScreen.inert = open;
  els.app.classList.toggle('settings-open', open);
  els.settings.setAttribute('aria-hidden', String(!open));
  els.mainScreen.setAttribute('aria-hidden', String(open));
  els.settingsToggle.setAttribute('aria-expanded', String(open));
  const focus = open ? (els.apiKey.value ? els.settingsBack : els.apiKey) : els.settingsToggle;
  focus.focus({ preventScroll: true });
}

function showWorkspace(view) {
  for (const name of ['form','ask','table']) {
    els[name + 'Workspace'].hidden = name !== view;
    els[name + 'View'].setAttribute('aria-pressed', String(name === view));
  }
}
for (const name of ['form','ask','table']) {
  els[name + 'View'].addEventListener('click', () => showWorkspace(name));
}

// The frosted bar gets a hairline once content scrolls under it.
for (const screen of [els.mainScreen, els.settings]) {
  screen.addEventListener('scroll', () => screen.classList.toggle('scrolled', screen.scrollTop > 2), { passive: true });
}

function updateKeyNotice() {
  els.keyNotice.hidden = !!els.apiKey.value.trim();
}

/* ---------- segmented controls ---------- */

function segmented(root, onChange) {
  const thumb = root.querySelector('.seg-thumb');
  const buttons = [...root.querySelectorAll('button')];
  const api = {
    value: null,
    set(value, animate = true) {
      const i = Math.max(0, buttons.findIndex((b) => b.dataset.value === value));
      api.value = buttons[i].dataset.value;
      buttons.forEach((b, j) => b.setAttribute('aria-checked', String(i === j)));
      if (!animate) thumb.style.transition = 'none';
      thumb.style.width = `calc((100% - 4px) / ${buttons.length})`;
      thumb.style.transform = `translateX(${i * 100}%)`;
      if (!animate) requestAnimationFrame(() => (thumb.style.transition = ''));
    },
  };
  buttons.forEach((b) =>
    b.addEventListener('click', () => {
      if (b.dataset.value === api.value) return;
      api.set(b.dataset.value);
      onChange(api.value);
    }),
  );
  return api;
}

const modelControl = segmented(els.model, (value) => {
  const custom = value === '__custom';
  els.customModel.hidden = !custom;
  if (!custom) save({ model: value });
  else if (els.customModel.value.trim()) save({ model: els.customModel.value.trim() });
  else els.customModel.focus();
});

const thinkingControl = segmented(els.thinking, (value) => {
  els.thinkingHint.textContent = THINKING_HINTS[value];
  save({ thinking: value });
});

async function send(message) {
  if (tabId == null) throw new Error('no tab');
  return chrome.tabs.sendMessage(tabId, message);
}

/* ---------- detected form card ---------- */

function showInfo(info) {
  onForm = !!info;
  for (const b of [els.rescan, els.diagnostics]) b.disabled = !onForm;
  if (!info) {
    els.platform.textContent = 'Current tab';
    els.platform.className = 'chip';
    els.nextFill.hidden = true;
    els.fill.hidden = true;
    showAnswers([]);
    els.formTitle.textContent = 'No form on this tab';
    els.formTitle.removeAttribute('title');
    els.formMeta.textContent = 'Open Google Forms or Microsoft Forms, or switch to Ask anything.';
    setStatus('');
    return;
  }
  els.fill.hidden = false;
  els.nextFill.hidden = !/multi/i.test(info.pageKind);
  els.platform.textContent = info.platform;
  els.platform.className = `chip${/microsoft/i.test(info.platform) ? ' ms' : ''}`;
  els.formTitle.textContent = info.title || 'Untitled form';
  els.formTitle.title = info.title || '';
  const pages = /multi/i.test(info.pageKind) ? 'More pages ahead' : 'Final page';
  els.formMeta.textContent = `${info.count} question${info.count === 1 ? '' : 's'} · ${pages}`;
  if (info.status) setStatus(info.status.text, info.busy ? 'busy' : info.status.kind, info.status.progress);
  else setStatus('');
  showAnswers(info.busy ? [] : info.answers);
}

/* ---------- what happened to each question on the page ---------- */

const STATE_TEXT = { ok: 'Answered', guess: 'A guess, check this one', you: 'Left for you to do' };

let lastAnswers = [];
let reviewOnly = false;
els.reviewFilter.addEventListener('click', () => {
  reviewOnly = !reviewOnly;
  answersExpanded = false;
  showAnswers(lastAnswers);
});

function showAnswers(list) {
  lastAnswers = list || [];
  if (!list || !list.length) {
    els.answersBox.hidden = true;
    return;
  }
  els.answersBox.hidden = false;
  const done = list.filter((a) => a.state === 'ok').length;
  const left = list.length - done;
  els.answersSummary.textContent = left ? `${done} done · ${left} to check` : `All ${done} done`;
  els.answersSummary.className = `title-meta${left ? ' warn' : ' good'}`;
  if (!left) reviewOnly = false;
  els.reviewFilter.hidden = !left;
  els.reviewFilter.setAttribute('aria-pressed', String(reviewOnly));
  els.reviewFilter.textContent = reviewOnly ? 'Show all answers' : 'Show only questions to check';
  const visible = reviewOnly ? list.filter(a => a.state !== 'ok') : list;
  const all = answersExpanded || visible.length <= 6;
  const rows = (all ? visible : visible.slice(0, 5)).map((a, n) => {
    const row = document.createElement('button');
    row.type = 'button';
    row.className = `cell answer ${a.state}`;
    row.style.animationDelay = `${Math.min(n, 8) * 35}ms`;
    row.title = 'Show it on the form';
    const icon = document.createElement('span');
    icon.className = 'a-icon';
    icon.setAttribute('aria-hidden', 'true');
    const text = document.createElement('span');
    text.className = 'a-text';
    const q = document.createElement('span');
    q.className = 'a-q';
    q.textContent = a.q;
    const ans = document.createElement('span');
    ans.className = 'a-a';
    ans.textContent = a.a ? a.a.replace(/\s*\n\s*/g, ' · ') : STATE_TEXT[a.state] || '';
    text.append(q, ans);
    if (a.why && a.why !== a.a) {
      const why = document.createElement('small');
      why.className = 'review-reason';
      why.textContent = a.why;
      text.append(why);
    }
    const chev = document.createElement('span');
    chev.className = 'chev';
    chev.setAttribute('aria-hidden', 'true');
    chev.textContent = '›';
    row.append(icon, text, chev);
    row.addEventListener('click', () => send({ type: 'reveal', i: a.i }).catch(() => {}));
    return row;
  });
  if (!all) {
    const more = document.createElement('button');
    more.type = 'button';
    more.className = 'cell more';
    more.textContent = `Show all ${visible.length}`;
    more.addEventListener('click', () => {
      answersExpanded = true;
      showAnswers(list);
    });
    rows.push(more);
  }
  els.answers.replaceChildren(...rows);
}

async function detect(type = 'get-info') {
  try {
    showInfo(await send({ type }));
  } catch {
    showInfo(null);
  }
}

/* ---------- load ---------- */

async function load() {
  const s = await chrome.storage.local.get(SP_DEFAULTS);
  if (SP_LEGACY_MODELS[s.model]) {
    s.model = spModelName(s.model); // retired name -> deepseek-flash
    save({ model: s.model });
  }
  els.apiKey.value = s.apiKey;
  if (PRESET_MODELS.includes(s.model)) {
    modelControl.set(s.model, false);
  } else {
    modelControl.set('__custom', false);
    els.customModel.hidden = false;
    els.customModel.value = s.model;
  }
  const thinking = ['off', 'low', 'high'].includes(s.thinking) ? s.thinking : 'low';
  thinkingControl.set(thinking, false);
  els.thinkingHint.textContent = THINKING_HINTS[thinking];
  els.extra.value = s.extraInstructions;
  for (const key of DETAILS) els[key].value = s[key] || '';
  for (const key of TOGGLES) els[key].checked = !!s[key];
  updateKeyNotice();
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  tabId = tab ? tab.id : null;
  await Promise.all([detect(), tableWorkspace.restore(tabId)]);
}

/* ---------- page actions ---------- */

els.fill.addEventListener('click', async () => {
  try {
    await send({ type: 'fill' });
    setStatus('Working…', 'busy');
  } catch {
    showInfo(null);
  }
});

els.nextFill.addEventListener('click', async () => {
  try {
    await send({ type: 'next-fill' });
    setStatus('Going to the next page…', 'busy');
  } catch {
    showInfo(null);
  }
});

els.rescan.addEventListener('click', async () => {
  els.rescan.classList.remove('spinning');
  void els.rescan.offsetWidth;
  els.rescan.classList.add('spinning');
  await detect('rescan');
  if (onForm && !busy) setStatus('Rescanned.', 'done');
});

els.diagnostics.addEventListener('click', async () => {
  try {
    const { text } = await send({ type: 'diagnostics' });
    await navigator.clipboard.writeText(text);
    setStatus('Diagnostics copied. Paste them to whoever is helping you fix detection.', 'done');
  } catch (err) {
    setStatus(`Couldn't copy diagnostics: ${err.message}`, 'error');
  }
});

els.keyNotice.addEventListener('click', () => openSettings(true));
els.settingsToggle.addEventListener('click', () => openSettings(!els.app.classList.contains('settings-open')));
els.settingsBack.addEventListener('click', () => openSettings(false));
document.addEventListener('keydown', (e) => {
  if (e.key === 'Escape' && els.app.classList.contains('settings-open')) {
    e.preventDefault();
    openSettings(false);
  }
});

chrome.runtime.onMessage.addListener((msg, sender) => {
  if (msg.type !== 'status' || !sender.tab || sender.tab.id !== tabId) return;
  setStatus(msg.text, msg.kind, msg.progress);
  if (msg.kind === 'busy') showAnswers([]);
  else detect();
});

/* ---------- ask anything: paste questions -> answers ---------- */

const pastedImages = []; // screenshots pasted into the box, sent to DeepSeek as pictures

function showPastedImages() {
  els.pasteImages.replaceChildren(
    ...pastedImages.map((url, i) => {
      const thumb = document.createElement('div');
      thumb.className = 'thumb';
      thumb.style.backgroundImage = `url("${url}")`;
      const remove = document.createElement('button');
      remove.type = 'button';
      remove.title = 'Remove picture';
      remove.setAttribute('aria-label', 'Remove picture');
      remove.textContent = '×';
      remove.addEventListener('click', () => {
        pastedImages.splice(i, 1);
        showPastedImages();
      });
      thumb.append(remove);
      return thumb;
    }),
  );
  els.pasteImages.hidden = !pastedImages.length;
}

let askTable = null;
els.askWithTable.addEventListener('click', () => {
  askTable = tableWorkspace.getTable();
  if (!askTable) return;
  els.askTableLabel.textContent = 'Cost table attached · ' + askTable.rows.length + ' rows';
  els.askTableChip.hidden = false;
  showWorkspace('ask');
  els.pasteText.focus();
});
els.detachTable.addEventListener('click', () => { askTable = null; els.askTableChip.hidden = true; });

function solvePasted(text, images) {
  return new Promise((resolve, reject) => {
    const port = chrome.runtime.connect({ name: 'solve' });
    const ping = setInterval(() => port.postMessage({ type: 'ping' }), 10000);
    const done = (fn, value) => {
      clearInterval(ping);
      port.disconnect();
      fn(value);
    };
    port.onMessage.addListener((msg) => {
      if (msg.type === 'progress') els.solvePaste.textContent = /think/i.test(msg.text) ? 'Thinking…' : 'Solving…';
      else if (msg.type === 'result') done(resolve, msg.text);
      else if (msg.type === 'error') done(reject, new Error(msg.error));
    });
    port.onDisconnect.addListener(() => { clearInterval(ping); reject(new Error('Connection interrupted. Try solving again.')); });
    port.postMessage({ type: 'solve-text', text, images, table:askTable });
  });
}

els.solvePaste.addEventListener('click', async () => {
  const text = els.pasteText.value.trim();
  if (!text && !pastedImages.length) {
    els.pasteText.focus();
    return;
  }
  els.solvePaste.disabled = true;
  els.solvePaste.textContent = 'Solving…';
  try {
    els.pasteAnswer.textContent = await solvePasted(text, [...pastedImages]);
  } catch (err) {
    els.pasteAnswer.textContent = err.message;
  } finally {
    els.pasteResult.hidden = false;
    els.solvePaste.disabled = false;
    els.solvePaste.textContent = 'Solve';
    els.pasteResult.style.animation = 'none';
    void els.pasteResult.offsetWidth;
    els.pasteResult.style.animation = '';
    els.pasteResult.scrollIntoView({ behavior: matchMedia('(prefers-reduced-motion: reduce)').matches ? 'auto' : 'smooth', block: 'nearest' });
  }
});

// Cmd/Ctrl + Enter solves, like sending a message.
els.askHint.textContent = `Add up to 6 images. ${IS_MAC ? '⌘ + Return' : 'Ctrl + Enter'} to solve.`;
els.pasteText.addEventListener('keydown', (e) => {
  if (e.key === 'Enter' && (e.metaKey || e.ctrlKey) && !els.solvePaste.disabled) {
    e.preventDefault();
    els.solvePaste.click();
  }
});

// Pasting a screenshot into the box attaches it as a picture for DeepSeek to look at (graphs included).
els.pasteText.addEventListener('paste', async (event) => {
  const files = [...(event.clipboardData?.items || [])]
    .filter((i) => i.type.startsWith('image/'))
    .map((i) => i.getAsFile())
    .filter(Boolean);
  if (!files.length) return;
  event.preventDefault();
  await attachFiles(files);
});

els.attachImage.addEventListener('click', () => els.imageFile.click());
els.imageFile.addEventListener('change', async () => {
  const files = Array.from(els.imageFile.files || []);
  els.imageFile.value = '';
  await attachFiles(files);
});

let importing = false;
async function attachFiles(files) {
  if (importing || els.solvePaste.disabled) return;
  importing = true;
  els.solvePaste.disabled = true;
  els.attachImage.disabled = true;
  for (const file of files) {
    if (pastedImages.length >= 6) break;
    try {
      const dataUrl = await new Promise((resolve, reject) => {
        const reader = new FileReader();
        reader.onload = () => resolve(reader.result);
        reader.onerror = () => reject(reader.error);
        reader.readAsDataURL(file);
      });
      const res = await chrome.runtime.sendMessage({ type: 'image', dataUrl }); // resized for DeepSeek
      pastedImages.push(res && res.dataUrl ? res.dataUrl : dataUrl);
    } catch (err) {
      els.pasteText.placeholder = `Couldn't use that picture (${err.message}).`;
    }
  }
  showPastedImages();
  importing = false;
  els.solvePaste.disabled = false;
  els.attachImage.disabled = false;
}

els.copyAnswer.addEventListener('click', async () => {
  await navigator.clipboard.writeText(els.pasteAnswer.textContent);
  els.copyAnswer.textContent = 'Copied ✓';
  setTimeout(() => (els.copyAnswer.textContent = 'Copy'), 1400);
});

/* ---------- settings ---------- */

els.apiKey.addEventListener('input', () => {
  els.keyResult.className = 'key-result';
  els.keyResult.textContent = 'Not checked yet';
  updateKeyNotice();
  save({ apiKey: els.apiKey.value.trim() });
});

els.toggleKey.addEventListener('click', () => {
  const hidden = els.apiKey.type === 'password';
  els.apiKey.type = hidden ? 'text' : 'password';
  els.toggleKey.textContent = hidden ? 'Hide' : 'Show';
  els.toggleKey.setAttribute('aria-label', hidden ? 'Hide key' : 'Show key');
});

els.checkKey.addEventListener('click', async () => {
  els.checkKey.disabled = true;
  els.keyResult.className = 'key-result';
  els.keyResult.textContent = 'Checking…';
  try {
    const res = await chrome.runtime.sendMessage({ type: 'check-key', apiKey: els.apiKey.value });
    if (res?.ok) {
      els.keyResult.className = res.available ? 'key-result ok' : 'key-result bad';
      const balance = res.balance ? ` · ${res.balance}` : '';
      els.keyResult.textContent = (res.available ? 'Key works' : 'Key works, balance empty') + balance;
    } else {
      els.keyResult.className = 'key-result bad';
      els.keyResult.textContent = res?.error || 'Check failed';
    }
  } finally {
    els.checkKey.disabled = false;
  }
});

els.customModel.addEventListener('input', () => {
  const name = els.customModel.value.trim();
  if (name) save({ model: name });
});

els.extra.addEventListener('input', () => save({ extraInstructions: els.extra.value }));
for (const key of DETAILS) els[key].addEventListener('input', () => save({ [key]: els[key].value.trim() }));

for (const key of TOGGLES) {
  els[key].addEventListener('change', () => save({ [key]: els[key].checked }));
}

load();
