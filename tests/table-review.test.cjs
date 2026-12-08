const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const noop = () => {};
const event = { addListener: noop };
const signal = new AbortController().signal;
const schedule = {
  columns: ['Output', 'Total variable cost'],
  rows: [600, 1100, 1680, 2360, 3200, 4200, 5425, 6960].map((vc, i) => [i + 1, vc]),
};
const question = 'At P=$1050, what quantity is supplied?';
const sourceText = ['Output (Q)  TVC ($)', ...schedule.rows.map(r => r.join(' '))].join('\n');
const options = ['0', '4', '5', '6'];

function load(files, globals) {
  const context = vm.createContext(globals);
  for (const file of files) {
    vm.runInContext(fs.readFileSync(path.join(__dirname, '..', file), 'utf8'), context, { filename: file });
  }
  return context;
}

const reader = load(['offscreen.js'], { chrome: { runtime: { getURL: s => s, onMessage: event } } });

function worker({ key = '', pictures = {}, reply, textOnly = false } = {}) {
  const chrome = {
    storage: { local: { get: async () => ({ apiKey: key, extraInstructions: '', model: 'deepseek-flash' }) } },
    commands: { onCommand: event },
    runtime: { onMessage: event, onConnect: event, getContexts: async () => [{}],
      sendMessage: async msg => pictures[msg.dataUrl] },
  };
  const ctx = load(['shared.js','cost-tables.js','background.js'], { chrome, importScripts: noop });
  if (textOnly) vm.runInContext('textOnlyModels.add(spModelName("deepseek-flash"))', ctx);
  const requests = [];
  ctx.chatWithImages = async (...args) => {
    requests.push(args);
    if (!reply) throw Error('Unexpected model request');
    return reply(...args);
  };
  const images = Object.keys(pictures).map((dataUrl, i) => ({ id: 'image ' + (i + 1), dataUrl }));
  return {
    requests,
    form: (q) => ctx.solveQuestions({
      form: { pageImages: [] }, images, questions: [{ id: 1, type: 'multiple_choice', question, options, ...q }],
    }, noop, signal),
    paste: (text, table) => ctx.solvePastedText(text, Object.keys(pictures), noop, signal, table),
  };
}

test('text OCR preserves the header order and requires every data row', () => {
  const table = reader.tableFromText('Compare MC with price.\nTC Q TVC\n$1,600 1 600\n2100 2 1100\n2680 3 1680').table;
  assert.deepEqual([...table.columns], ['TC', 'q', 'TVC']);
  assert.equal(table.rows[0][0], '1,600');
  assert.equal(reader.tableFromText('Output Total variable cost\n1 600\n2 1100').table.rows.length, 2);
  assert.equal(reader.tableFromText('What is MC?\n1 60\n2 90\n3 120').table, null);
  assert.equal(reader.tableFromText('Q TVC TC MC\n0 0 400 –\n1 600 1000 600\n2 1100 1500 500').table.rows[0][3], '–');
  // OCR misreads of "($)" in the headings
  for (const unit of ['(8)', '(S)', '($5)', '(S$)']) {
    assert.deepEqual([...reader.tableFromText(`Output (Q)  TVC ${unit}  TC ${unit}\n0 0 400\n1 600 1000`).table.columns], ['q', 'TVC', 'TC']);
  }
  assert.equal(reader.tableFromText(sourceText).table.rows.length, 8);
  assert.equal(reader.tableFromText(sourceText + '\nOptions: 0, 4, 5, 6\nFeedback: Try again.').table.rows.length, 8);
  assert.equal(reader.tableFromText(sourceText + '\nOptions:\n9 8000').table, null);
  for (const i of [1, 6, 8]) {
    const lines = sourceText.split('\n');
    lines[i] = i + (i === 8 ? '' : ' ?');
    const result = reader.tableFromText(lines.join('\n'));
    assert.equal(result.table, null);
    assert.match(result.tableIssue, new RegExp('data row ' + i + '\\b'));
  }
});

test('a damaged sixth row reaches review without a key, or a model that cannot see the picture', async () => {
  const damaged = reader.tableFromText(sourceText.replace('6 4200', '6 ?'));
  const service = worker({ pictures: { scan: { ...damaged, text: question } } });
  const form = await service.form({ images: ['image 1'] });
  assert.equal(form.answers[1], null);
  assert.equal(form.needsTableReview, true);
  assert.match(form.reasons[1], /row 6/);
  assert.match(await service.paste(question), /row 6/);
  assert.equal(service.requests.length, 0);
  const textOnly = worker({ key: 'test', textOnly: true, pictures: { scan: { ...damaged, text: question } } });
  assert.match((await textOnly.form({ images: ['image 1'] })).reasons[1], /row 6/);
  assert.match(await textOnly.paste(question), /row 6/);
  assert.equal(textOnly.requests.length, 0);
});

test('with a key, DeepSeek reads the damaged picture and its copy is checked by the calculation', async () => {
  const damaged = reader.tableFromText(sourceText.replace('6 4200', '6 ?'));
  let transcription = schedule;
  const service = worker({ key: 'test', pictures: { scan: { ...damaged, text: question } },
    reply: () => JSON.stringify({ answers: [{ id: 1, answer: '5', cost_table: transcription }] }) });
  assert.equal((await service.form({ images: ['image 1'] })).answers[1], '6');
  assert.equal(await service.paste(question), '6');
  assert.equal(service.requests.length, 2);
  assert.deepEqual(Array.from(service.requests[0][3], img => img.dataUrl), ['scan']);
  transcription = null;
  const unchecked = await service.form({ images: ['image 1'] });
  assert.equal(unchecked.answers[1], null);
  assert.equal(unchecked.needsTableReview, true);
  assert.match(unchecked.reasons[1], /row 6.*Unverified DeepSeek suggestion: 5/);
  assert.match(await service.paste(question), /row 6.*Unverified DeepSeek suggestion: 5/);
});

test('edited tables and forms with full headings solve offline and preserve market schedules', async () => {
  const offline = worker();
  assert.equal(await offline.paste(question, schedule), '6');
  const result = await offline.form({ cost_table: schedule });
  assert.equal(result.answers[1], '6');
  assert.equal(result.needsTableReview, false);
  assert.equal(offline.requests.length, 0);
  const market = await offline.form({ cost_table: { columns: ['Price','Quantity supplied'], rows: [[10,2],[20,5]] } });
  assert.match(market.reasons[1], /DeepSeek/);
  assert.equal(market.needsTableReview, false);
  const pictured = worker({ pictures: { scan: { table: schedule, text: '' } } });
  assert.equal((await pictured.form({ images: ['image 1'] })).answers[1], '6');
});

test('source-table ties and unmatched options never fall through to the model', async () => {
  const service = worker({ key: 'test' });
  const tie = await service.form({ question: question.replace('1050', '840'), cost_table: schedule });
  assert.equal(tie.answers[1], null);
  assert.equal(tie.needsTableReview, true);
  assert.match(tie.reasons[1], /4 and 5 earn the same profit/);
  const invalid = await service.form({ cost_table: schedule, options: ['0', '4', '5'] });
  assert.equal(invalid.answers[1], null);
  assert.match(invalid.reasons[1], /6.*no unique matching option/);
  assert.equal(service.requests.length, 0);
});

test('a missing previous table cannot be reconstructed from old answer options', async () => {
  const service = worker({ key: 'test' });
  const result = await service.form({
    question: 'Following from the table in the previous question, if P=$500, what is the quantity supplied by this firm?',
    previous_question: 'If P=$1050, what is the quantity supplied? | options: 0 / 4 / 5 / 6 | answered: 6',
    options: ['0','1','2','3'],
  });
  assert.equal(result.answers[1], null);
  assert.match(result.reasons[1], /complete cost table/);
  assert.equal(service.requests.length, 0);
});

test('model transcriptions run through the calculator and unsupported guesses stay in review', async () => {
  let transcription = schedule;
  const service = worker({ key: 'test', pictures: { scan: { text: '', table: null } },
    reply: () => JSON.stringify({ answers: [{ id: 1, answer: '5', cost_table: transcription }] }) });
  const q = { question: 'Using the firm cost table, ' + question, images: ['image 1'] };
  assert.equal((await service.form(q)).answers[1], '6');
  const tie = await service.form({ ...q, question: q.question.replace('1050', '840') });
  assert.equal(tie.answers[1], null);
  assert.match(tie.reasons[1], /4 and 5 earn the same profit/);
  transcription = null;
  const result = await service.form(q);
  assert.equal(result.answers[1], null);
  assert.equal(result.needsTableReview, true);
  assert.match(result.reasons[1], /Unverified DeepSeek suggestion: 5/);
});

test('mixed screenshots keep the local answer and send only the other question to the model', async () => {
  const service = worker({ key: 'test', pictures: {
    table: { text: question, table: schedule },
    general: { text: 'What is the capital of Italy?', table: null },
  }, reply: () => 'Rome' });
  assert.equal(await service.paste(''), '1. 6\n2. Rome');
  assert.equal(service.requests.length, 1);
  assert.deepEqual(Array.from(service.requests[0][3], img => img.dataUrl), ['general']);
});
