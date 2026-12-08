/* SolverPlug offscreen page: prepares pictures for DeepSeek, and reads text out of them with Tesseract
   (runs locally) when the model can't take images. */
/* global Tesseract */

const LIB = chrome.runtime.getURL('lib/tesseract/');
let workerPromise = null;

function createWorker(core) {
  return Tesseract.createWorker('eng', 1, {
    workerPath: `${LIB}worker.min.js`,
    corePath: `${LIB}${core}`,
    langPath: `${LIB}lang`,
    workerBlobURL: false,
    cacheMethod: 'none',
    gzip: true,
  });
}

function getWorker() {
  if (!workerPromise) {
    workerPromise = createWorker('tesseract-core-simd-lstm.wasm.js')
      .catch(() => createWorker('tesseract-core-lstm.wasm.js')) // browsers without wasm SIMD
      .catch((err) => {
        workerPromise = null;
        throw err;
      });
  }
  return workerPromise;
}

async function loadBlob(msg) {
  if (msg.dataUrl) return (await fetch(msg.dataUrl)).blob();
  let res;
  try {
    const url = new URL(msg.src);
    if (url.protocol !== 'https:' || url.username || url.password) throw new Error('invalid image URL');
    res = await fetch(url.href, { credentials: 'omit', referrerPolicy: 'no-referrer', redirect: 'error' });
  } catch {
    throw new Error('fetch-failed');
  }
  if (!res.ok) throw new Error(`download failed (http ${res.status})`);
  const blob = await res.blob();
  if (!blob.type.startsWith('image/')) throw new Error('not an image');
  return blob;
}

// Crops (for screenshots) and upscales small images, which makes OCR a lot more accurate.
// prepare() enlarges small pictures for DeepSeek, and those copies are what come back here to be read.
// Tesseract reads a blurry 3x enlargement badly (whole columns go missing), so OCR measures a picture at
// the size it had before it was enlarged.
const enlarged = new Map(); // prepared data URL -> how much prepare() enlarged it
function rememberEnlarged(dataUrl, scale) {
  if (scale <= 1) return;
  enlarged.set(dataUrl, scale);
  if (enlarged.size > 60) enlarged.delete(enlarged.keys().next().value);
}

async function toCanvas(blob, crop, shrink = 1) {
  const bitmap = await decode(blob);
  const sx = crop ? Math.max(0, Math.round(crop.x)) : 0;
  const sy = crop ? Math.max(0, Math.round(crop.y)) : 0;
  const sw = crop ? Math.min(bitmap.width - sx, Math.round(crop.w)) : bitmap.width;
  const sh = crop ? Math.min(bitmap.height - sy, Math.round(crop.h)) : bitmap.height;
  if (sw < 4 || sh < 4) throw new Error('image too small');
  const ow = sw / shrink, oh = sh / shrink;
  const scale = Math.min(3, Math.max(1, 1600 / ow), 2400 / Math.max(ow,oh));
  const w = Math.round(ow * scale);
  const h = Math.round(oh * scale);
  const pad = Math.round(Math.max(24, Math.min(w, h) * 0.1)); // text touching the edge reads badly
  const canvas = document.createElement('canvas');
  canvas.width = w + pad * 2;
  canvas.height = h + pad * 2;
  const ctx = canvas.getContext('2d');
  ctx.fillStyle = '#fff'; // white border, and transparent PNGs read better on white
  ctx.fillRect(0, 0, canvas.width, canvas.height);
  ctx.imageSmoothingQuality = 'high';
  ctx.drawImage(bitmap, sx, sy, sw, sh, pad, pad, w, h);
  bitmap.close();
  return canvas;
}

// Pictures sent to DeepSeek: cropped (screenshots), capped at 1280px, small ones scaled up a little.
const MAX_SIDE = 1280;
// Decodes any image the browser can show (createImageBitmap can't do SVG, an <img> can).
async function decode(blob) {
  try {
    return await createImageBitmap(blob);
  } catch {
    const url = URL.createObjectURL(blob);
    try {
      const img = new Image();
      img.src = url;
      await img.decode();
      const w = img.naturalWidth || 800;
      const h = img.naturalHeight || 600;
      return await createImageBitmap(img, { resizeWidth: w, resizeHeight: h });
    } finally {
      URL.revokeObjectURL(url);
    }
  }
}

async function prepare(msg) {
  const bitmap = await decode(await loadBlob(msg));
  const crop = msg.crop;
  const sx = crop ? Math.max(0, Math.round(crop.x)) : 0;
  const sy = crop ? Math.max(0, Math.round(crop.y)) : 0;
  const sw = crop ? Math.min(bitmap.width - sx, Math.round(crop.w)) : bitmap.width;
  const sh = crop ? Math.min(bitmap.height - sy, Math.round(crop.h)) : bitmap.height;
  if (sw < 4 || sh < 4) throw new Error('image too small');
  const longest = Math.max(sw, sh);
  // Enlarge small pictures for legibility and cap large ones before transmission.
  const scale = longest > MAX_SIDE ? MAX_SIDE / longest : longest < 900 ? Math.min(3, 1000 / longest) : 1;
  const canvas = document.createElement('canvas');
  canvas.width = Math.max(1, Math.round(sw * scale));
  canvas.height = Math.max(1, Math.round(sh * scale));
  const ctx = canvas.getContext('2d');
  ctx.fillStyle = '#fff'; // transparent pictures go on white
  ctx.fillRect(0, 0, canvas.width, canvas.height);
  ctx.imageSmoothingQuality = 'high';
  ctx.drawImage(bitmap, sx, sy, sw, sh, 0, 0, canvas.width, canvas.height);
  bitmap.close();
  let dataUrl = canvas.toDataURL('image/png'); // sharp lines and text for graphs
  if (dataUrl.length > 1500000) dataUrl = canvas.toDataURL('image/jpeg', 0.88);
  rememberEnlarged(dataUrl, scale);
  return { dataUrl, width: canvas.width, height: canvas.height };
}

function canvasOf(width, height) {
  const canvas = document.createElement('canvas');
  canvas.width = width;
  canvas.height = height;
  const ctx = canvas.getContext('2d', { willReadFrequently: true });
  ctx.fillStyle = '#fff';
  ctx.fillRect(0, 0, width, height);
  return ctx;
}

// Tight columns and small serif digits often disappear in page-wide OCR. Put
// each column on the same baseline with a generous gutter before recognition.
async function readGrid(source, worker) {
  const { width, height } = source;
  const raw = source.getContext('2d').getImageData(0, 0, width, height);
  if (eraseRules(raw.data, width, height)) source.getContext('2d').putImageData(raw, 0, 0);
  const layout = findTableLayout(raw.data, width, height);
  if (!layout) return null;
  const h = layout.header;
  const zoom = Math.min(5, 1800 / h.w);
  const header = canvasOf(Math.ceil(h.w*zoom)+32, Math.ceil(h.h*zoom)+32);
  header.drawImage(source,h.x,h.y,h.w,h.h,16,16,h.w*zoom,h.h*zoom);
  const result = await worker.recognize(header.canvas, { tessedit_pageseg_mode: '6' });
  const title = result.data.text;
  const count = layout.rows[0].length;
  // Header rows containing numbers can mean a missing cell split the table.
  if (/\b\d{2,}\b/.test(title)) return null;
  const plant = /\bplant\b/i.test(title) && (title.match(/\bAC\b/gi) || []).length === count-1;
  const cells = layout.rows.map(row => plant ? row.slice(1) : row);
  const columns = plant ? cells[0].map(() => 'plant') : firmTextColumns(title);
  if (!columns || columns.length !== cells[0].length) return null;
  const glyphHeight = Math.max(...cells.map(row => row[0].h));
  const sourceCtx = source.getContext('2d');
  const glyphs = cells.map(row => row.map(c => {
    const w = c.w + 2, h = c.h + 2;
    const tile = canvasOf(w,h);
    const image = sourceCtx.getImageData(c.x-1, c.y-1, w, h);
    let darkest = 255;
    const levels = new Uint8ClampedArray(w*h);
    for (let i=0; i<levels.length; i++) {
      levels[i] = (image.data[4*i] + image.data[4*i+1] + image.data[4*i+2])/3;
      darkest = Math.min(darkest, levels[i]);
    }
    const ink = new Uint8Array(w);
    for (let i=0; i<levels.length; i++) {
      const v = 255*(levels[i]-darkest)/Math.max(1,255-darkest);
      image.data[4*i] = image.data[4*i+1] = image.data[4*i+2] = v;
      if (v < 164) ink[i%w] = 1;
    }
    tile.putImageData(image,0,0);
    const runs = ink.reduce((n,on,i) => n + (on && !ink[i-1] ? 1 : 0), 0);
    return { canvas:tile.canvas, runs };
  }));

  async function readNumbers(scale) {
    const prefixWidth = plant ? Math.round(0.85*glyphHeight*scale) : 0;
    const gutter = Math.max(42, Math.round(glyphHeight*scale*1.6));
    const widths = cells[0].map((_,i) => Math.ceil((Math.max(...cells.map(row=>row[i].w))+2)*scale)+gutter+prefixWidth);
    const lineHeight = Math.ceil((glyphHeight+2)*scale)+25;
    const sheet = canvasOf(32+widths.reduce((a,b)=>a+b), 30+cells.length*lineHeight);
    sheet.font = Math.round(glyphHeight*scale*1.2) + 'px Georgia, serif';
    sheet.textBaseline = 'top';
    let y = 15;
    for (const [j,row] of cells.entries()) {
      let x = 16;
      for (let i=0;i<row.length;i++) {
        const c=row[i], w=c.w+2, h=c.h+2;
        if (plant) {
          sheet.fillStyle = '#333';
          sheet.fillText('$', x, y);
        }
        sheet.drawImage(glyphs[j][i].canvas, x+prefixWidth,y,w*scale,h*scale);
        x+=widths[i];
      }
      y+=lineHeight;
    }
    const { data } = await worker.recognize(sheet.canvas, {
      tessedit_pageseg_mode: '6', preserve_interword_spaces: '1',
      tessedit_char_whitelist: plant ? '$0123456789.,- ' : '0123456789.,- ',
    });
    const rows = data.text.trim().split(/\n+/).map(line=>line.trim().split(/\s+/));
    if (rows.length !== cells.length || rows.some(row=>row.length !== columns.length)) return null;
    return rows.map((row,j) => row.map((cell,i) => {
      if (plant && (!/^\$\d/.test(cell) || cell.slice(1).length < glyphs[j][i].runs)) return null;
      return cell.replace(/^\$/, '');
    }));
  }
  const scale = Math.min(7, 37 / glyphHeight);
  if (!plant) {
    // One misread digit can still look consistent, so keep a table only when two reads at different sizes agree.
    const first = await readNumbers(scale);
    if (!first) return null;
    const second = await readNumbers(scale*1.14);
    return second && JSON.stringify(first) === JSON.stringify(second) ? { columns, rows: first } : null;
  }
  // Require two complete reads of each row to agree on its minimum. A
  // misplaced currency marker invalidates that cell for the current pass.
  const seen = cells.map(() => new Set());
  const confirmed = cells.map(() => null);
  for (const factor of [1, 1.14, 0.86, 1.3]) {
    const rows = await readNumbers(scale*factor);
    if (!rows) continue;
    rows.forEach((row,i) => {
      if (row.some(v => v === null || !/^\d[\d,]*(?:\.\d+)?$/.test(v))) return;
      const lowest = Math.min(...row.map(v => Number(v.replaceAll(',', ''))));
      if (seen[i].has(lowest)) confirmed[i] = row;
      seen[i].add(lowest);
    });
    if (confirmed.every(Boolean)) return { columns, rows:confirmed, verifiedFor:'plant_price' };
  }
  return null;
}

// Require a whole header. A mention of "MC" in the question cannot establish column order.
function firmTextColumns(line) {
  // OCR often reads the "$" in "($)" as S, 8, 5 or 9, sometimes as two of them ("($5)", "(S$)").
  const headings = line.toUpperCase().replace(/\(\s*(?:[$S589]{1,2}|UNITS?)\s*\)|[|]/g, ' ')
    .replace(/\b(?:OUTPUT|QUANTITY)\s*(?:\(Q\)|,\s*Q\b)/g, 'Q')
    .replace(/\b(?:PAIRS? OF SHOES|OUTPUT|QUANTITY|UNITS?)\b/g, 'Q')
    .replace(/\bAVERAGE VARIABLE COSTS?\b/g, 'AVC').replace(/\b(?:TOTAL )?VARIABLE COSTS?\b/g, 'TVC')
    .replace(/\bAVERAGE TOTAL COSTS?\b/g, 'ATC').replace(/\bTOTAL COSTS?\b/g, 'TC')
    .replace(/\bMARGINAL COSTS?\b/g, 'MC').trim().split(/\s+/);
  if (!headings.includes('Q') || headings.length < 2 || new Set(headings).size !== headings.length ||
      !headings.every(h => /^(Q|AVC|TVC|TC|MC|ATC)$/.test(h))) return null;
  return headings.map(h => h === 'Q' ? 'q' : h);
}

// The fallback is for a single clean text grid. Keep a damaged row visible as a
// review issue so a surviving prefix cannot become the schedule for a calculation.
function tableFromText(text) {
  const lines = text.split('\n').map(l => l.trim()).filter(Boolean);
  const at = lines.findIndex(line => firmTextColumns(line));
  if (at < 0) return { table: null };
  const columns = firmTextColumns(lines[at]);
  const body = lines.slice(at + 1);
  const footer = body.findIndex(line => /^(?:answer choices|options|feedback)\s*:/i.test(line));
  if (footer >= 0 && body.slice(footer + 1).some(line => /\d[\d.,]*[\s|]+\$?\d/.test(line))) {
    return { table: null, tableColumns: columns, tableIssue: 'More figures follow the answer choices or feedback. Crop to the complete table.' };
  }
  const rows = [];
  for (const line of footer < 0 ? body : body.slice(0, footer)) {
    const cells = line.replace(/^\|\s*|\s*\|$/g, '').split(/\s*\|\s*|\s+/);
    // A dash is how tables leave MC, AVC and ATC empty at zero output; the calculation ignores those cells there.
    if (cells.length !== columns.length || !cells.every(c => /^(?:\$?(?:\d+|\d{1,3}(?:,\d{3})+)(?:\.\d+)?|[-–—])$/.test(c))) {
      return { table: null, tableColumns: columns, tableIssue: 'Check data row ' + (rows.length + 1) +
        ' in the source image. Crop to the complete table or paste its cells in Cost tables.' };
    }
    rows.push(cells.map(c => c.replace(/^\$/, '')));
  }
  if (rows.length < 2) return { table: null, tableColumns: columns, tableIssue: 'Include the complete table with at least two data rows.' };
  return { table: { columns, rows } };
}

async function ocr(msg) {
  const blob = await loadBlob(msg);
  const worker = await getWorker();
  const shrink = (msg.dataUrl && enlarged.get(msg.dataUrl)) || 1;
  const canvas = await toCanvas(blob, msg.crop, shrink);
  let { data } = await worker.recognize(canvas, { tessedit_pageseg_mode:'6', preserve_interword_spaces:'1' });
  if (data.confidence < 70) {
    // A ruled table (cell borders) read as one block turns the rules into letters ("oun | me con | owcen").
    // Reading it as a column of lines, at about its own size, copes with the rules.
    const bitmap = await decode(blob);
    const c = msg.crop;
    const sx = c ? Math.max(0, Math.round(c.x)) : 0, sy = c ? Math.max(0, Math.round(c.y)) : 0;
    const sw = c ? Math.min(bitmap.width - sx, Math.round(c.w)) : bitmap.width;
    const sh = c ? Math.min(bitmap.height - sy, Math.round(c.h)) : bitmap.height;
    const scale = Math.min(2, Math.max(1, 1000 / (sw / shrink))) / shrink;
    const lines = canvasOf(Math.round(sw*scale) + 60, Math.round(sh*scale) + 60);
    lines.imageSmoothingQuality = 'high';
    lines.drawImage(bitmap, sx, sy, sw, sh, 30, 30, sw*scale, sh*scale);
    bitmap.close();
    const second = (await worker.recognize(lines.canvas, { tessedit_pageseg_mode:'4', preserve_interword_spaces:'1' })).data;
    if (second.confidence > data.confidence) data = second;
  }
  const text = String(data.text || '').trim();
  let result = { table: null };
  if (msg.table || /\b(?:avc|plant|short.run ac|cost table|cost schedule)\b/i.test(text)) {
    const bitmap = await decode(blob);
    const scale = Math.min(1 / shrink, 2000 / Math.max(bitmap.width, bitmap.height));
    const native = canvasOf(Math.round(bitmap.width*scale), Math.round(bitmap.height*scale));
    native.drawImage(bitmap, 0, 0, native.canvas.width, native.canvas.height);
    bitmap.close();
    // The page text usually holds a clean firm table already; reading cell by cell (several OCR passes) is
    // for plant tables and for tables the page text garbled.
    const fromText = tableFromText(text);
    const grid = fromText.table ? null : await readGrid(native.canvas, worker);
    result = grid ? { table: grid } : fromText;
  }
  return { ...result, text: text.slice(0, 10000), confidence: Math.round(data.confidence || 0) };
}

// Recognition options are mutable inside a Tesseract worker. Serialize jobs.
let ocrQueue = Promise.resolve();
chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
  if (msg.target !== 'offscreen') return false;
  if (msg.type === 'ocr' || msg.type === 'prepare') {
    const pending = msg.type === 'ocr' ? ocrQueue.then(() => ocr(msg)) : prepare(msg);
    if (msg.type === 'ocr') ocrQueue = pending.catch(() => {});
    pending.then(sendResponse, (err) => sendResponse({ error: err.message || String(err) }));
    return true;
  }
  return false;
});
