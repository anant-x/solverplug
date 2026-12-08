const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const event = { addListener() {} };
const load = (file, globals) => vm.runInNewContext(
  fs.readFileSync(path.join(__dirname, '..', file), 'utf8') + '\n({ readImage: typeof readImage === "function" ? readImage : null, loadBlob: typeof loadBlob === "function" ? loadBlob : null });',
  globals,
);

test('the active form capture is routed to the crop worker', async () => {
  const tab = { id: 8, windowId: 1, url: 'https://docs.google.com/forms/d/example/viewform' };
  let activeChecks = 0;
  const chrome = {
    commands: { onCommand: event },
    storage: { local: { get: async () => ({}) } },
    runtime: {
      onMessage: event, onConnect: event, getContexts: async () => [{}],
      sendMessage: async job => ({ dataUrl: job.dataUrl, crop: job.crop }),
    },
    tabs: {
      query: async () => { activeChecks++; return [tab]; },
      captureVisibleTab: async () => 'data:image/png;base64,example',
    },
  };
  const worker = load('background.js', { chrome, importScripts() {} });
  const crop = { x: 1, y: 2, w: 20, h: 20 };
  const image = await worker.readImage({ capture: crop }, { tab }, 'prepare');
  assert.equal(image.dataUrl, 'data:image/png;base64,example');
  assert.equal(image.crop, crop);
  assert.equal(activeChecks, 2);
});

test('extension fallback downloads a public HTTPS image without user credentials or referrer', async () => {
  let request;
  const reader = load('offscreen.js', {
    URL,
    chrome: { runtime: { getURL: x => x, onMessage: event } },
    fetch: async (...args) => {
      request = args;
      return { ok: true, blob: async () => ({ type: 'image/png' }) };
    },
  });
  const src = 'https://images.example.org/chart.png';
  assert.equal((await reader.loadBlob({ src })).type, 'image/png');
  assert.equal(request[0], src);
  assert.equal(request[1].credentials, 'omit');
  assert.equal(request[1].referrerPolicy, 'no-referrer');
  assert.equal(request[1].redirect, 'error');
});
