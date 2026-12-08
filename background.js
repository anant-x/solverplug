/* SolverPlug background service worker: talks to the DeepSeek API. */
importScripts('shared.js', 'cost-tables.js');

const API_BASE = 'https://api.deepseek.com';
const CHUNK_SIZE = 12; // questions per API request (chunks run in parallel, so big pages stay fast)
const MAX_CHUNK_IMAGES = 8; // pictures per API request

// Move anyone still on a retired model name (see shared.js) over to deepseek-flash.
chrome.storage.local.get('model').then(({ model }) => {
  if (model && SP_LEGACY_MODELS[model]) chrome.storage.local.set({ model: SP_LEGACY_MODELS[model] });
});

const SYSTEM_PROMPT = `you fill out online forms and quizzes. you get the questions as json and reply with ONLY a json object, nothing else:
{"answers":[{"id":<question id>,"why":"<one short line of reasoning>","answer":<answer>}]}

for every question first write "why": one short line (max 25 words) working out the answer, then give "answer". the why is never shown in the form.
add "unsure":true to an answer only when you really could not work it out and are guessing (missing information, an unreadable picture, a question that could mean several things). the user checks those.

answer format by question type:
- multiple_choice, dropdown: one option string copied exactly from "options"
- checkboxes: an array of option strings copied exactly from "options" (pick every correct one)
- grid: an object mapping every row to one column string, copied exactly from "rows" and "columns"
- checkbox_grid: an object mapping every row to an array of column strings
- ranking: an array with EVERY option string copied exactly, in the correct order (first item = rank 1 / step 1). if it asks to order them by labels like A, B, C, D (or 1, 2, 3, 4) the first item is whatever A is, the second is B, and so on
- number: just the number, digits only (a minus sign or decimal point is fine), no units, $, % or words, e.g. 20 or 3.5
- date: the date as YYYY-MM-DD
- time: the time as 24-hour HH:MM
- duration: hours:minutes:seconds, e.g. 1:30:00
- "other": true means the question also has an "Other" box. if none of the options fits at all, answer with your own short text and it goes in that box. prefer a listed option whenever one fits
- "validation_error" means the form rejected "previous_answer" with that message. give a new answer that satisfies the message exactly (length, number range, format such as an email or a whole number), still answering the question. ignore the written-answer style rules where they clash with it
- a "scale" field gives what the ends of a rating scale mean (e.g. "1 = not at all likely … 5 = extremely likely"). read it before picking, never assume which end is good
- short_text, paragraph: a written answer in the style below. if a short_text answer is a number or amount, give just the number (e.g. 20 not 20 dollars or $20) unless the question asks for the unit

style for written answers (short_text and paragraph), follow this strictly:
- all lowercase, no punctuation at all: no periods, commas, apostrophes, question marks, colons or quotes
- short and concise. short_text is a few words. paragraph is one or two quick sentences, around 10 to 35 words, just the key point
- slightly messy like a student typing fast: casual wording, run on sentences, sometimes drop little words like "the", now and then use shorthand like bc or w or &, write dont its thats without apostrophes
- never restate the question, no intro like "the answer is", no emojis, no lists
- it still has to be correct and actually answer the question
- write it in the language the question is written in

pictures:
- pictures from the form are attached after the questions, each labelled "image N". a question's "images" lists the pictures that belong to it (a graph, diagram, table, or the whole question as a picture)
- an option like "option 2 [image 3]" is a picture answer, image 3 shows that option. still copy the whole option string exactly
- "page_images" are pictures elsewhere on the page that may give context
- read graphs and diagrams carefully: axis labels and units, the scale, where curves cross, which labelled areas sit where. work the answer out from the picture, dont guess from the wording
- labelled curves: follow each curve along to its own letter (labels usually sit at a curve's end, check which line actually reaches each letter). first note each curve's shape (keeps falling, u-shaped, steepest, highest, lowest), then decide what it is. for picture questions the why can be up to 60 words
- tables: read every cell, including the last column and cells right next to a border line. in the why write down the numbers you use (e.g. each row's value) before working out the answer
- if "image_texts" is given instead of the pictures, it is text read off them with ocr and can have small mistakes
- if a question is only a picture and nothing is attached or readable, make your best guess

formulas:
- formulas are written out in a linear form: x_i is x sub i, x^2 is a power, ∑_{i=a}^{b}(...) is a sum from i=a to b, (a)/(b) is a fraction, $...$ is latex. "[formula, see image N]" means the formula is shown in that picture. "[formula]" is a formula that could not be read at all, make your best guess
- a question's "description" holds text shown under its title, often the formula or data the question is about. when several questions share the same wording, the description is what makes them different, so read it carefully
- check every part of a formula: which terms are subtracted from which, the signs, and the limits of sums

context:
- "section" is the text of the part of the form a question sits in (a case study, scenario, passage or instructions). it applies to that question and every later question until a new "section" appears. use it to know which market, good, person or situation the question is about
- the form title and description apply to every question
- "earlier_answers" lists answers already given on earlier pages of this form. stay consistent with them (the same opinions, the same facts about the respondent)
- "previous_question" is the question just before this one when it isnt in this list (e.g. it was on an earlier page), with the answer given. use it and any pictures attached for questions that build on it

rules:
- be as accurate as you can, think carefully about every question
- read each question slowly. watch exact technical terms and words like NOT, EXCEPT, LEAST, MOST
- answer from the point of view of the person, market or thing the question is about, not a different one
- if a question asks for personal info you cannot know (name, email, student id, class, period, teacher, phone, address, birthday, school etc) use null as the answer
- opinion, feedback, rating and survey questions have no right answer (satisfaction, agree or disagree, how likely, rate 1 to 5, stars, how often, preferences). answer like a real respondent who is fairly happy: mostly the second best or best choice (4 of 5 stars, agree more often than strongly agree, 8 or 9 out of 10), a little variety across rows of a grid, and never contradict an earlier answer. if the user's extra instructions say what they think, follow those instead
- for a "how often" or "how many hours" survey question pick a typical, believable value
- give an answer for every question id you receive`;

// Sent only when the form looks like economics, so other forms don't carry rules they don't need.
const ECON_NOTES = `economics notes:
- watch exact terms: complement in production vs complement in consumption, substitute in production vs in consumption, normal vs inferior good, change in demand vs change in quantity demanded
- formulas: P−MC vs MB−P, MB−MC vs MC−MB are different. a sum from Q_e+1 up to Q covers the units past the efficient quantity Q_e, from Q+1 up to Q_e the units short of it
- standard shapes: average fixed cost keeps falling the whole way and never turns up. marginal cost is the steep u that cuts average variable cost and average total cost at their lowest points. average total cost sits above average variable cost and the gap between them (= average fixed cost) shrinks as output rises. marginal revenue lies below a downward sloping demand curve
- a competitive firm's supply: it produces where P = MC (the last unit where MC is still at or below P), but in the short run only if P covers average variable cost at that output (P >= minimum AVC). if P is below minimum AVC it shuts down and supplies 0. it keeps producing at a loss if P is between AVC and ATC. in the long run it needs P >= ATC or it exits
- long run with a choice of plant, machine or scale: long-run average cost at each output is the LOWEST short-run average cost in that row (across every plant). the long-run equilibrium price in a competitive market is the minimum of those long-run average costs, and the efficient scale is the output where it happens`;

const ECON_WORDS = /\b(econom\w*|demand|supply|supplied|market|equilibrium|elasticit\w*|marginal|revenue|profit|costs?|avc|atc|tvc|mc|mr|monopol\w*|oligopol\w*|surplus|deadweight|tax(es)?|subsid\w*|tariff|gdp|inflation|price ceiling|price floor|firms?|externalit\w*|utility|opportunity cost)\b/i;

function looksLikeEconomics(...texts) {
  return ECON_WORDS.test(texts.flat().filter(Boolean).join(' ').slice(0, 40000));
}

function systemPromptFor(form, questions) {
  const text = [form.title, form.description, ...questions.flatMap(q => [q.question, q.description, q.section, q.options, q.previous_question])];
  let prompt = SYSTEM_PROMPT;
  if (looksLikeEconomics(text.map(t => Array.isArray(t) ? t.join(' ') : t))) prompt += '\n\n' + ECON_NOTES;
  if (questions.some(q => q.cost_task)) prompt += '\n' + TABLE_INSTRUCTIONS;
  return prompt;
}

/* ---------- messaging ---------- */

chrome.runtime.onConnect.addListener((port) => {
  if (port.name !== 'solve') return;
  const controller = new AbortController();
  let open = true;
  port.onDisconnect.addListener(() => {
    open = false;
    controller.abort();
  });
  const send = (msg) => {
    if (open) port.postMessage(msg);
  };
  port.onMessage.addListener(async (msg) => {
    if (msg.type !== 'solve' && msg.type !== 'solve-text') return; // 'ping' messages only keep this worker awake
    const progress = (text, step = null) => send({ type: 'progress', text, step });
    try {
      if (msg.type === 'solve') {
        send({ type: 'result', ...await solveQuestions(msg.payload, progress, controller.signal) });
      } else {
        send({ type: 'result', text: await solvePastedText(msg.text, msg.images, progress, controller.signal, msg.table) });
      }
    } catch (err) {
      if (!controller.signal.aborted) send({ type: 'error', error: err.message || String(err) });
    }
  });
});

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  if (msg.target === 'offscreen') return false; // meant for the OCR page
  if (msg.type === 'check-key') {
    checkKey(msg.apiKey).then(sendResponse, (err) => sendResponse({ ok: false, error: err.message }));
    return true;
  }
  if (msg.type === 'ocr' || msg.type === 'image') {
    const job = msg.type === 'ocr' ? 'ocr' : 'prepare';
    readImage(msg, sender, job).then(sendResponse, (err) => sendResponse({ error: err.message || String(err) }));
    return true;
  }
  return false;
});

/* ---------- pictures (sent to DeepSeek, or read with OCR as a fallback) ---------- */

let creatingOffscreen = null;

async function ensureOffscreen() {
  const existing = await chrome.runtime.getContexts({ contextTypes: ['OFFSCREEN_DOCUMENT'] });
  if (existing.length) return;
  if (!creatingOffscreen) {
    creatingOffscreen = chrome.offscreen
      .createDocument({
        url: 'offscreen.html',
        reasons: ['WORKERS'],
        justification: 'Prepares question pictures for DeepSeek and reads text from them (OCR) so they can be answered.',
      })
      .catch((err) => {
        if (!/single offscreen/i.test(err.message)) throw err;
      })
      .finally(() => (creatingOffscreen = null));
  }
  await creatingOffscreen;
}

// msg: { src } image URL, { dataUrl } image data, or { capture: {x,y,w,h} } to screenshot part of the tab.
// type 'prepare' returns { dataUrl } sized for DeepSeek, 'ocr' returns { text }.
async function readImage(msg, sender, type = 'ocr') {
  await ensureOffscreen();
  const job = { target: 'offscreen', type, table: !!msg.table };
  if (msg.capture) {
    const tab = sender.tab;
    if (tab?.id == null) throw new Error('no tab to capture');
    const captureFormTab = async () => {
      const [active] = await chrome.tabs.query({ active: true, windowId: tab.windowId });
      return active?.id === tab.id && active.url === tab.url;
    };
    if (!await captureFormTab()) throw new Error('form tab is no longer active');
    job.dataUrl = await chrome.tabs.captureVisibleTab(tab.windowId, { format: 'png' });
    if (!await captureFormTab()) throw new Error('form tab changed during capture');
    job.crop = msg.capture;
  } else if (msg.dataUrl) {
    job.dataUrl = msg.dataUrl;
  } else {
    job.src = msg.src;
  }
  const res = await chrome.runtime.sendMessage(job);
  if (!res) throw new Error('ocr page did not answer');
  return res;
}

chrome.commands.onCommand.addListener(async (command) => {
  if (command !== 'solve-form') return;
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  if (tab?.id != null) chrome.tabs.sendMessage(tab.id, { type: 'fill' }).catch(() => {});
});

// Set when the model refused pictures, so later requests go straight to OCR text (until the worker restarts).
const textOnlyModels = new Set();

// A row that local OCR damaged can't be calculated here, but DeepSeek can read the picture itself, and the table
// it copies out is checked by the same calculation. A text-only model would only see the same damaged OCR text.
const modelSeesPictures = (settings) => !!settings.apiKey.trim() && !textOnlyModels.has(spModelName(settings.model));

// One OCR job per picture per solve, even if a follow-up is in another chunk.
function pictureReader() {
  const cache = new Map();
  return (img) => {
    if (!cache.has(img.id)) {
      cache.set(img.id, readImage({ dataUrl: img.dataUrl, table: true }, {}, 'ocr')
        .catch(() => ({ text: '' })));
    }
    return cache.get(img.id);
  };
}

async function imageTexts(images, readPicture) {
  const entries = await Promise.all(images.map(async img => {
    const { text, table } = await readPicture(img);
    let value = text || '(could not be read)';
    if (table?.verifiedFor === 'plant_price') {
      const minima = table.rows.map(row=>Math.min(...row.map(CostTables.number)));
      value += '\nLowest average cost per output row: ' + minima.join(', ');
    } else if (table) {
      value += '\nColumn-aligned table: ' + JSON.stringify(table);
    }
    return [img.id, value];
  }));
  return Object.fromEntries(entries);
}

// A user message with pictures after the text, each labelled so the questions can refer to them.
function withImages(text, images) {
  if (!images.length) return text;
  const parts = [{ type: 'text', text }];
  for (const img of images) {
    parts.push({ type: 'text', text: `${img.id}:` });
    parts.push({ type: 'image_url', image_url: { url: img.dataUrl } });
  }
  return parts;
}

const refusedImages = (err) => err && [400, 422].includes(err.status) && /image|vision|multimodal|image_url|content.*(?:string|array)/i.test(err.detail || err.message);

// Asks with the pictures attached; if the model won't take images, asks again with their OCR text.
async function chatWithImages(settings, system, text, images, signal, onThinking, options, readPicture = pictureReader()) {
  const model = spModelName(settings.model);
  if (images.length && !textOnlyModels.has(model)) {
    try {
      return await chat(settings, [{ role: 'system', content: system }, { role: 'user', content: withImages(text, images) }], signal, onThinking, options);
    } catch (err) {
      if (!refusedImages(err)) throw err;
      textOnlyModels.add(model);
      console.warn('[solverplug] model refused pictures, using ocr text instead:', err.message);
    }
  }
  let full = text;
  if (images.length) {
    const texts = await imageTexts(images, readPicture);
    full += `\nimage_texts (text read off the pictures with ocr, the pictures themselves could not be sent): ${JSON.stringify(texts)}`;
  }
  return chat(settings, [{ role: 'system', content: system }, { role: 'user', content: full }], signal, onThinking, options);
}

/* ---------- solving ---------- */

const TABLE_INSTRUCTIONS = `For a question marked "cost_task", return "cost_table":{"columns":[...],"rows":[[...],...]}. Copy every row and column of the relevant source, including the rightmost plant. Use q, avc, tvc, tc, mc, atc for firm headings and one "plant" per plant cost column. Use null for unreadable cells. If the table is missing, return null for cost_table and answer. Never reconstruct figures from marked options, feedback or your own estimates. A previous question may supply the table. Use the current question's price. For discrete supply compare P*Q minus variable cost for every row and Q=0. For long-run equilibrium price compare every plant at every output.`;

function costTask(q, columns = q.cost_table?.columns) {
  if (!['multiple_choice','dropdown','short_text','number'].includes(q.type)) return null;
  return CostTables.kind(q.question + ' ' + (q.description || ''), [q.section, q.previous_question].join(' '), columns);
}

function tableImages(q, form, images) {
  return imagesFor([q], q.images?.length ? {} : form, images);
}

function calculate(q, table) {
  return CostTables.decide(q.question + ' ' + (q.description || ''), q.cost_task, table, q.options);
}

const MODEL_KEY_HINT = 'This question needs DeepSeek. Add an API key in Settings to solve it.';
const PASTE_PROMPT = `you answer quiz and homework questions that the user pastes in. the paste can hold one or several questions, sometimes with answer options.
for each question:
- multiple choice, true/false, select all: give the correct option(s) exactly as written, with the letter if the options have letters, e.g. "b) mitochondria"
- written or free response: all lowercase, no punctuation at all, short and concise (one or two quick sentences max), slightly messy like a student typing fast, dont restate the question
- maths or calculations: just the final answer, plus at most a couple of very short steps if really needed
if there are several questions, put each answer on its own line numbered like "1. answer", in the same order. no extra commentary and no markdown.`;

async function solvePastedText(text, images, onProgress, signal, editedTable = null) {
  const settings = await chrome.storage.local.get(SP_DEFAULTS);
  const pasted = String(text || '').trim();
  const pics = (Array.isArray(images) ? images : []).slice(0, 6).map((dataUrl, i) => ({ id: `image ${i + 1}`, dataUrl }));
  if (!pasted && !pics.length) throw new Error('paste a question first');
  onProgress('Checking the question…');
  const readPicture = pictureReader();
  // A single screenshot can contain a form, a table, options and old feedback.
  // Read only the stem for the calculation. A follow-up may share a table
  // attached in the same paste, even if the pictures are in a different order.
  if (editedTable) {
    const checked = CostTables.analyze(editedTable);
    if (checked.error) throw new Error(checked.error);
  }
  const possibleTableQuestion = CostTables.kind(pasted, 'cost table with plant and firm schedules');
  const source = pics.length && (!pasted || possibleTableQuestion) ? await Promise.all(pics.map(readPicture)) : [];
  const columns = editedTable?.columns || source.flatMap(item => item.table?.columns || item.tableColumns || []);
  const items = pasted ? [{ stem:pasted, index:-1 }] : source.map((s,index) => ({
    stem:(s.text || '').split(/feedback\s*:/i)[0], index,
  }));
  const questions = items.map(item => ({ ...item, type:CostTables.kind(item.stem, '', columns) }))
    .filter(item => item.type || !source[item.index]?.table || item.stem.includes('?'));
  const canSplit = questions.every(q => source[q.index]?.tableIssue || (q.stem.match(/\?/g) || []).length <= 1);
  if (canSplit && questions.some(q=>q.type)) {
    const answers = [];
    for (const {stem, type, index} of questions) {
      if (!type) {
        if (!settings.apiKey.trim()) { answers.push(MODEL_KEY_HINT); continue; }
        try {
          answers.push(await askGeneralPaste(settings, stem, [pics[index]], editedTable, onProgress, signal, readPicture));
        } catch (error) {
          if (signal.aborted) throw error;
          answers.push(error.message);
        }
        continue;
      }
      const previous = /previous|above|same table/i.test(stem);
      let table = editedTable || source[index]?.table;
      const issue = !table && (source[index]?.tableIssue ||
        ((pasted || previous || questions.length === 1) && type !== 'plant_price' && source.find(s => s.tableIssue)?.tableIssue));
      if (issue && !modelSeesPictures(settings)) { answers.push(issue); continue; }
      if (!table && !issue && (pasted || previous || questions.length === 1)) {
        const matches = source.map(s => s.table).filter(t => t && (t.columns.includes('plant') === (type === 'plant_price')));
        if (matches.length === 1) table = matches[0];
      }
      const checked = CostTables.decide(stem, type, table);
      if (checked.answer !== null) {
        answers.push((type === 'firm_supply' ? '' : '$') + checked.answer);
        continue;
      }
      if (table) { answers.push(checked.why); continue; }
      if (!issue && previous && pics.length <= 1 && !table && !/\d\s+\d/.test(stem.split('?').at(-1))) {
        answers.push('Please include the cost table from the previous question so I can check the quantity.');
        continue;
      }
      if (!settings.apiKey.trim()) {
        answers.push('Open Cost tables to import or edit the figures, then choose Ask about this table.');
        continue;
      }
      const attached = pasted || questions.length === 1 ? pics : (previous ? pics.slice(Math.max(0,index-1),index+1) : pics.slice(index,index+1));
      const question = { id:1, type:'short_text', question:stem, cost_task:type, images:attached.map(pic=>pic.id) };
      const result = await askChunk(settings, {}, [question], attached, signal, () => {}, null, readPicture);
      answers.push(result.answers[1] == null ? (issue ? issue + ' ' : '') + result.reasons[1] : (type === 'firm_supply' ? '' : '$') + result.answers[1]);
    }
    return answers.map((v,i) => answers.length === 1 ? v : (i+1) + '. ' + v).join('\n');
  }
  return askGeneralPaste(settings, pasted, pics, editedTable, onProgress, signal, readPicture);
}

async function askGeneralPaste(settings, pasted, pics, editedTable, onProgress, signal, readPicture) {
  if (!settings.apiKey.trim()) throw new Error(MODEL_KEY_HINT);
  const extra = settings.extraInstructions.trim();
  let thinking = false;
  const userText = (pasted || '(the question is in the attached picture)').slice(0, 20000) +
    (editedTable ? '\nAttached cost table (user-edited numbers): ' + JSON.stringify(editedTable) : '') +
    (pics.length ? `\n(${pics.length} picture${pics.length === 1 ? '' : 's'} attached: read them carefully, including any graph)` : '');
  const reply = await chatWithImages(
    settings,
    PASTE_PROMPT + (!editedTable && !looksLikeEconomics(pasted) ? '' : '\nFor economic cost tables, compute supply at the CURRENT price by maximizing price times quantity minus variable cost, including shutdown at zero. For long-run equilibrium price take the lowest average cost across EVERY plant and output. Ignore previous radio selections and feedback. If you cannot read the required data, ask for a clearer table.') + (extra ? `\nextra instructions from the user: ${extra}` : ''),
    userText,
    pics,
    signal,
    () => {
      if (!thinking) onProgress('DeepSeek is thinking…');
      thinking = true;
    },
    { json: false }, readPicture,
  );
  return reply.trim() || 'deepseek sent back an empty answer, try again';
}

async function solveQuestions(payload, onProgress, signal) {
  const settings = await chrome.storage.local.get(SP_DEFAULTS);

  const { form } = payload;
  const readPicture = pictureReader();
  const images = Array.isArray(payload.images) ? payload.images : [];
  const questions = await Promise.all(payload.questions.map(async q => {
    let type = costTask(q);
    // A generic supply question can get its only cost headings from the attached picture.
    if (!type && !q.cost_table && images.length && costTask(q, ['Q', 'TVC', 'Plant'])) {
      const reads = await Promise.all(tableImages(q, form, images).map(readPicture));
      type = costTask(q, reads.flatMap(r => r.table?.columns || r.tableColumns || []));
    }
    return { ...q, cost_task: type || undefined };
  }));
  const chunks = chunkQuestions(questions);

  onProgress(`checking questions (${questions.length} question${questions.length === 1 ? '' : 's'})…`);
  let thinkingShown = false;
  const onThinking = () => {
    if (thinkingShown) return;
    thinkingShown = true;
    onProgress('DeepSeek is thinking…');
  };

  // Live progress: count the answers as they stream in, across all chunks.
  const got = chunks.map(() => 0);
  let shown = 0;
  const step = () => {
    const done = got.reduce((a, b) => a + b, 0);
    if (done === shown) return;
    shown = done;
    onProgress(`answering ${done} of ${questions.length}…`, { done, total: questions.length });
  };
  const results = await Promise.all(
    chunks.map(async (chunk, i) => {
      const onContent = (content) => {
        got[i] = Math.min(chunk.length, (content.match(/"answer"\s*:/g) || []).length);
        step();
      };
      const answers = {}, reasons = {}, remaining = [], tableIssues = {}, unsure = [];
      for (const q of chunk) {
        if (q.cost_task) {
          const attached = tableImages(q, form, images);
          const reads = q.cost_table ? [] : await Promise.all(attached.map(readPicture));
          const damaged = reads.find(r => r.tableIssue);
          if (damaged && q.cost_task !== 'plant_price') {
            if (!modelSeesPictures(settings)) {
              answers[q.id] = null; reasons[q.id] = damaged.tableIssue;
              continue;
            }
            tableIssues[q.id] = damaged.tableIssue;
            remaining.push(q);
            continue;
          }
          const sources = q.cost_table ? [q.cost_table] : reads.map(r => r.table).filter(Boolean);
          if (sources.length === 1) {
            const checked = calculate(q, sources[0]);
            answers[q.id] = checked.answer; reasons[q.id] = checked.why;
            continue;
          }
          // Previous-question summaries may contain answer options even when the table is missing.
          const previousText = (q.previous_question || '').split(/\s*\|\s*(?:options|answered):/i)[0];
          const evidence = [q.question, q.description, q.section, previousText].join(' ')
            .replace(/\b(?:market price|price|P)\s*(?:is|of|=|at)?\s*\$?\s*\d[\d,]*(?:\.\d+)?/gi, '');
          if (!attached.length && !/\d/.test(evidence)) {
            answers[q.id] = null;
            reasons[q.id] = 'Include the complete cost table so this answer can be checked.';
            continue;
          }
        }
        remaining.push(q);
      }
      let providerError = '';
      if (remaining.length && settings.apiKey.trim()) {
        try {
          const result = await askChunk(settings, form, remaining, imagesFor(remaining, form, images), signal, onThinking, onContent, readPicture);
          Object.assign(answers, result.answers);
          Object.assign(reasons, result.reasons);
          unsure.push(...(result.unsure || []));
          for (const [id, issue] of Object.entries(tableIssues)) {
            if (answers[id] == null && reasons[id]) reasons[id] = issue + ' ' + reasons[id];
          }
        } catch (error) {
          if (signal.aborted) throw error;
          providerError = error.message || 'DeepSeek could not finish these questions.';
        }
      }
      for (const q of remaining) {
        if (Object.hasOwn(answers, q.id)) continue;
        answers[q.id] = null;
        reasons[q.id] = providerError || (settings.apiKey.trim() ? 'DeepSeek returned no answer to this question.' : MODEL_KEY_HINT);
      }
      got[i] = chunk.length;
      step();
      return { answers, reasons, providerError, unsure };
    }),
  );

  const answers = Object.assign({}, ...results.map((r) => r.answers));
  const reasons = Object.assign({}, ...results.map((r) => r.reasons));
  const failed = results.find(r => r.providerError);
  if (failed && !Object.values(answers).some(a => a != null)) throw new Error(failed.providerError);
  let unsure = results.flatMap(r => r.unsure);
  let doubleChecked = 0;
  const changed = [];
  if (settings.doubleCheck && settings.apiKey.trim()) {
    const check = questions.filter(q => worthDoubleChecking(q, answers[q.id]));
    if (check.length) {
      onProgress(`double-checking ${check.length} answer${check.length === 1 ? '' : 's'}…`);
      // Asked again, separately, with more reasoning. Agreement clears a guess; disagreement takes the
      // more careful answer and flags it for you.
      const strong = { ...settings, thinking: settings.thinking === 'max' ? 'max' : 'high' };
      const second = await Promise.all(chunkQuestions(check).map(chunk =>
        askChunk(strong, form, chunk, imagesFor(chunk, form, images), signal, () => {}, null, readPicture)
          .catch((err) => { if (signal.aborted) throw err; return null; })));
      for (const r of second) {
        if (!r) continue;
        for (const [id, again] of Object.entries(r.answers)) {
          const q = check.find(x => String(x.id) === id);
          if (!q || again == null) continue;
          doubleChecked++;
          if (sameAnswer(q, answers[id], again)) {
            if (!r.unsure.includes(id)) unsure = unsure.filter(u => u !== id);
            continue;
          }
          changed.push(id);
          reasons[id] = `Double-check disagreed: first answer was ${shortAnswer(answers[id])}. ${r.reasons[id] || ''}`.trim().slice(0, 300);
          answers[id] = again;
          unsure.push(id);
        }
      }
    }
  }
  for (const q of questions) {
    const key = String(q.id);
    if ((q.type === 'short_text' || q.type === 'paragraph') && typeof answers[key] === 'string' && !q.validation_error) {
      answers[key] = styleText(answers[key], { typos: settings.typos });
    }
  }
  const needsTableReview = questions.some(q => q.cost_task && answers[q.id] == null);
  unsure = [...new Set(unsure)].filter(id => answers[id] != null);
  return { answers, reasons, needsTableReview, unsure, doubleChecked, changed };
}

// Splits questions into requests by count, keeping the pictures per request down so each one stays quick.
function chunkQuestions(questions) {
  const chunks = [];
  let current = [];
  let currentImages = new Set();
  for (const q of questions) {
    const ids = questionImageIds(q);
    const grown = new Set([...currentImages, ...ids]);
    if (current.length && (current.length >= CHUNK_SIZE || grown.size > MAX_CHUNK_IMAGES)) {
      chunks.push(current);
      current = [];
      currentImages = new Set();
    }
    current.push(q);
    ids.forEach((id) => currentImages.add(id));
  }
  if (current.length) chunks.push(current);
  return chunks;
}

// Options that read like a survey answer, not a right-or-wrong one.
const OPINION_OPTION = /\b(?:agree|disagree|neutral|satisf\w*|dissatisf\w*|likely|unlikely|excellent|often|sometimes|rarely|important|prefer|happy|unhappy|not sure)\b/i;

// Questions with one right answer, where asking twice can catch a slip. Ratings, opinions, questions
// about you, written answers and calculated table answers are left alone.
function worthDoubleChecking(q, answer) {
  if (answer == null || q.cost_task || q.scale || q.validation_error) return false;
  if (/\byou(?:rs?|rself)?\b/i.test(q.question || '')) return false;
  const options = (q.options || []).map(o => typeof o === 'string' ? o : JSON.stringify(o));
  const opinions = options.filter(o => OPINION_OPTION.test(o)).length;
  if (opinions >= 2 && opinions * 2 >= options.length) return false;
  if (['multiple_choice', 'dropdown', 'checkboxes', 'number'].includes(q.type)) return true;
  // Short written answers only when they are a number ("12", "3.5 kg", "$40").
  return q.type === 'short_text' && /^[^\p{L}]*\d[\d,.]*\s*[\p{L}%$°]{0,8}$/u.test(String(answer).trim());
}

function sameAnswer(q, a, b) {
  const norm = (x) => String(x ?? '').toLowerCase().replace(/[^\p{L}\p{N}.]+/gu, ' ').replace(/\.(?!\d)/g, '').trim();
  if (q.type === 'number' || q.type === 'short_text' || (typeof a === 'number' && typeof b === 'number')) {
    const x = parseFloat(String(a).replace(/[^\d.-]/g, '')), y = parseFloat(String(b).replace(/[^\d.-]/g, ''));
    if (Number.isFinite(x) && Number.isFinite(y)) return Math.abs(x - y) <= 1e-6 * Math.max(1, Math.abs(x));
  }
  if (Array.isArray(a) || Array.isArray(b)) {
    const set = (v) => [...new Set((Array.isArray(v) ? v : [v]).map(norm))].sort().join('|');
    return set(a) === set(b);
  }
  return norm(a) === norm(b);
}

function shortAnswer(a) {
  const text = Array.isArray(a) ? a.join(', ') : String(a);
  return '"' + (text.length > 60 ? text.slice(0, 57) + '…' : text) + '"';
}

// The picture ids a question refers to: its own images, picture options and formulas.
function questionImageIds(q) {
  const ids = new Set(q.images || []);
  const text = JSON.stringify([q.question, q.description, q.options]);
  for (const m of text.matchAll(/\bimage \d+\b/g)) ids.add(m[0]);
  return [...ids];
}

// The pictures a chunk of questions refers to, plus page pictures.
function imagesFor(questions, form, images) {
  const ids = new Set(form.pageImages || []);
  for (const q of questions) questionImageIds(q).forEach((id) => ids.add(id));
  return images.filter((img) => ids.has(img.id));
}

async function askChunk(settings, form, questions, images, signal, onThinking, onContent, readPicture) {
  const lines = [];
  if (form.title) lines.push(`form title: ${form.title}`);
  if (form.description) lines.push(`form description: ${form.description}`);
  const pageImages = (form.pageImages || []).filter((id) => images.some((img) => img.id === id));
  if (pageImages.length) lines.push(`page_images: ${pageImages.join(', ')}`);
  if (settings.extraInstructions.trim()) lines.push(`extra instructions from the user: ${settings.extraInstructions.trim()}`);
  if (Array.isArray(form.earlier) && form.earlier.length) lines.push(`earlier_answers: ${JSON.stringify(form.earlier).slice(0, 2500)}`);
  let lastSection = null;
  const compact = questions.map((q) => {
    const copy = { ...q };
    if (copy.section === lastSection) delete copy.section;
    else lastSection = copy.section;
    return copy;
  });
  lines.push('questions (json):', JSON.stringify(compact, null, 1));
  lines.push('reply with the json object only.');

  let lastError;
  for (let attempt = 0; attempt < 2; attempt++) {
    const prompt = systemPromptFor(form, questions);
    const content = await chatWithImages(settings, prompt, lines.join('\n'), images, signal, onThinking, { onContent }, readPicture);
    try {
      const json = parseJson(content);
      const answers = toAnswerMap(json), reasons = toReasonMap(json), unsure = toUnsureList(json);
      for (const q of questions.filter(q=>q.cost_task)) {
        const item = Array.isArray(json.answers) && json.answers.find(a => String(a?.id) === String(q.id));
        const checked = calculate(q, item?.cost_table);
        const suggested = answers[q.id];
        answers[q.id] = checked.answer;
        reasons[q.id] = checked.why;
        if (checked.answer === null && !checked.calculated && ['string','number'].includes(typeof suggested) && String(suggested).trim()) {
          reasons[q.id] += ' Unverified DeepSeek suggestion: ' + String(suggested).trim().slice(0, 100) + '.';
        }
      }
      return { answers, reasons, unsure };
    } catch (err) {
      lastError = err;
    }
  }
  throw new Error(`deepseek sent back something that wasn't valid json (${lastError.message}), try again`);
}

async function chat(settings, messages, signal, onThinking, { json = true, onContent = null } = {}) {
  if (!settings.apiKey.trim()) throw new Error(MODEL_KEY_HINT);
  const model = spModelName(settings.model);
  const body = { model, messages, stream: true };
  const thinking = ['low', 'high', 'max'].includes(settings.thinking) ? settings.thinking : 'off';
  if (/^deepseek/i.test(model)) {
    // DeepSeek thinking mode: on with an effort level, or off (faster, cheaper, allows temperature/json mode)
    body.thinking = { type: thinking === 'off' ? 'disabled' : 'enabled' };
    if (thinking !== 'off') body.reasoning_effort = thinking;
  }
  if (thinking === 'off' || !/^deepseek/i.test(model)) {
    body.temperature = 0.3;
    if (json) body.response_format = { type: 'json_object' };
  }

  const send = async () => {
    try {
      return await fetch(`${API_BASE}/chat/completions`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${settings.apiKey.trim()}`,
        },
        body: JSON.stringify(body),
        signal,
      });
    } catch (err) {
      if (signal.aborted) throw err;
      throw new Error('could not reach deepseek, check your internet connection');
    }
  };
  let res = await send();
  if (!res.ok && (res.status === 400 || res.status === 422) && (body.thinking || body.reasoning_effort)) {
    // model doesn't take the thinking fields: retry with the API's defaults
    delete body.thinking;
    delete body.reasoning_effort;
    res = await send();
  }
  if (!res.ok) {
    const detail = await res.text().catch(() => '');
    throw Object.assign(new Error(apiError(res.status, detail)), { status: res.status, detail });
  }

  // Streaming keeps bytes flowing, so the service worker isn't killed during long thinking answers.
  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  let content = '';
  for (;;) {
    const { value, done } = await reader.read();
    if (done) break;
    buffer += decoder.decode(value, { stream: true });
    let nl;
    while ((nl = buffer.indexOf('\n')) >= 0) {
      const line = buffer.slice(0, nl).trim();
      buffer = buffer.slice(nl + 1);
      if (!line.startsWith('data:')) continue;
      const data = line.slice(5).trim();
      if (!data || data === '[DONE]') continue;
      let json;
      try {
        json = JSON.parse(data);
      } catch {
        continue;
      }
      const delta = json.choices?.[0]?.delta || {};
      if (delta.reasoning_content) onThinking();
      if (delta.content) content += delta.content;
    }
    if (onContent && content) onContent(content);
  }
  return content;
}

function parseJson(text) {
  const t = String(text || '').trim();
  const start = t.indexOf('{');
  const end = t.lastIndexOf('}');
  if (start < 0 || end <= start) throw new Error(t ? 'no json object' : 'empty reply');
  return JSON.parse(t.slice(start, end + 1));
}

function toAnswerMap(obj) {
  const map = {};
  const list = Array.isArray(obj?.answers) ? obj.answers : null;
  if (list) {
    for (const item of list) {
      if (item && item.id !== undefined) map[String(item.id)] = item.answer;
    }
  } else if (obj?.answers && typeof obj.answers === 'object') {
    Object.assign(map, obj.answers);
  } else if (obj && typeof obj === 'object') {
    Object.assign(map, obj);
  }
  if (!Object.keys(map).length) throw new Error('no answers in reply');
  return map;
}

// Ids of answers the model marked as guesses.
function toUnsureList(obj) {
  return Array.isArray(obj?.answers) ? obj.answers.filter(a => a && a.id !== undefined && a.unsure === true).map(a => String(a.id)) : [];
}

function toReasonMap(obj) {
  const map = {};
  if (Array.isArray(obj?.answers)) {
    for (const item of obj.answers) {
      if (item && item.id !== undefined && typeof item.why === 'string') map[String(item.id)] = item.why.slice(0, 300);
    }
  }
  return map;
}

function apiError(status, bodyText) {
  let detail = '';
  try {
    detail = JSON.parse(bodyText)?.error?.message || '';
  } catch {
    /* not json */
  }
  const suffix = detail ? `: ${detail}` : '';
  switch (status) {
    case 401:
      return 'deepseek rejected the api key (401), check it in the extension popup';
    case 402:
      return 'your deepseek account is out of balance (402), top up at platform.deepseek.com';
    case 429:
      return 'deepseek rate limit hit (429), wait a moment and try again';
    case 500:
    case 502:
    case 503:
      return `deepseek's servers are busy (${status}), try again in a moment`;
    default:
      return `deepseek error ${status}${suffix}`;
  }
}

async function checkKey(apiKey) {
  const key = String(apiKey || '').trim();
  if (!key) return { ok: false, error: 'paste a key first' };
  let res;
  try {
    res = await fetch(`${API_BASE}/user/balance`, { headers: { Authorization: `Bearer ${key}` } });
  } catch {
    return { ok: false, error: 'could not reach deepseek' };
  }
  if (!res.ok) return { ok: false, error: apiError(res.status, await res.text().catch(() => '')) };
  const json = await res.json().catch(() => ({}));
  const info = json.balance_infos?.[0];
  return {
    ok: true,
    available: json.is_available !== false,
    balance: info ? `${info.total_balance} ${info.currency}` : null,
  };
}

/* ---------- written-answer styling ---------- */

// Enforces the "lowercase, no punctuation, a bit messy" style no matter what the model sends back.
function styleText(input, { typos }) {
  let s = String(input);
  s = s.replace(/[\r\n\t]+/g, ' ');
  s = s.replace(/[’‘‛'`´]/g, ''); // dont, its, thats
  s = s.replace(/[–—―]/g, ' ');
  s = s.replace(/(?<=\p{L})-(?=\p{L})/gu, ' '); // well-known -> well known
  s = s.replace(/(?<!\d)[.,]|[.,](?!\d)/g, ' '); // keeps 3.14 and 1,000
  s = s.replace(/(?<!\d):|:(?!\d)/g, ' '); // keeps 3:30
  s = s.replace(/[!?;"“”„«»()[\]{}…*_~#|•·¿¡]/g, ' ');
  s = s.replace(/^\s*-+\s+/, ' ').replace(/(?<!\d)\s+-+\s+(?!\d)/g, ' '); // stray dashes, not "5 - 3"
  s = s.toLowerCase().replace(/\s+/g, ' ').trim();
  if (typos) s = addTypo(s);
  return s;
}

// Sometimes swaps two letters inside one longer word. Skipped for short answers so exact-match
// quiz answers (one or two words) don't get broken.
function addTypo(s) {
  const words = s.split(' ');
  if (words.length < 6 || Math.random() < 0.5) return s;
  const candidates = words.map((_, i) => i).filter((i) => /^[a-z]{5,}$/.test(words[i]));
  if (!candidates.length) return s;
  const i = candidates[Math.floor(Math.random() * candidates.length)];
  const w = words[i];
  const j = 1 + Math.floor(Math.random() * (w.length - 3)); // never touches first or last letter
  words[i] = w.slice(0, j) + w[j + 1] + w[j] + w.slice(j + 2);
  return words.join(' ');
}
