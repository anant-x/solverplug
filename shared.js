// Settings defaults, shared by the background worker, content script and popup.
// eslint-disable-next-line no-unused-vars, no-var
var SP_DEFAULTS = {
  apiKey: '',
  model: 'deepseek-flash', // cheapest DeepSeek model
  thinking: 'low', // off | low | high: how hard the model reasons before answering
  extraInstructions: '',
  typos: true, // occasional typo in longer written answers
  skipAnswered: true, // leave questions you already answered alone
  showAssistant: true, // floating assistant on form pages
  assistantCorner: 'br', // where the floating assistant sits: br, bl, tr or tl
  showNotes: true, // "✓ answer" note under each filled question
  autoAdvance: false, // go to the next page and keep filling without asking
  readImages: true, // send the form's pictures and graphs to DeepSeek (OCR if the model can't take images)
  backsweep: true, // after the last page, go back through every page, fill anything missed, return
  doubleCheck: false, // ask quiz questions twice (the second time with more reasoning) and flag disagreements
  // Your own details: typed into matching questions (name, email, ID, class) on this device, never sent to DeepSeek.
  myName: '',
  myEmail: '',
  myId: '',
  myClass: '',
};

// deepseek-chat / deepseek-reasoner were retired on 2026-07-24 (they were deepseek-flash without/with thinking).
// eslint-disable-next-line no-unused-vars, no-var
var SP_LEGACY_MODELS = { 'deepseek-chat': 'deepseek-flash', 'deepseek-reasoner': 'deepseek-flash' };

// eslint-disable-next-line no-unused-vars
function spModelName(model) {
  const m = String(model || '').trim() || SP_DEFAULTS.model;
  return SP_LEGACY_MODELS[m] || m;
}
