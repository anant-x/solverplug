// Drafts contain the editable numbers and price, scoped to the current tab and
// browser session. Importing an image never stores the original picture.
const tableWorkspace = (() => {
  const el = id => document.getElementById(id);
  const input = el('tableText'), price = el('tablePrice'), status = el('tableStatus');
  let storageKey = '', changed = false, importing = false, table = null;
  let writeQueue = Promise.resolve();
  const fmt = n => n == null ? '—' : CostTables.display(n);
  const money = n => n == null ? '—' : '$' + fmt(n);

  function persist() {
    changed = true;
    if (!storageKey) return;
    const key = storageKey;
    const draft = { text:input.value, price:price.value };
    const save = () => draft.text || draft.price ? chrome.storage.session.set({[key]:draft}) : chrome.storage.session.remove(key);
    writeQueue = writeQueue.then(save, save).catch(() => {
      status.textContent = 'This draft could not be saved for reopening.';
    });
  }

  async function restore(tabId) {
    if (tabId == null) return;
    storageKey = 'costDraft:' + tabId;
    try {
      const data = await chrome.storage.session.get(storageKey);
      if (changed) { persist(); return; }
      const draft = data[storageKey];
      if (draft) {
        input.value = String(draft.text || '').slice(0,100000);
        price.value = String(draft.price || '').slice(0,30);
        calculate();
      }
    } catch { status.textContent = 'Session drafts are unavailable.'; }
  }

  function rowsView(headers, rows) {
    const root = el('rowWork');
    root.replaceChildren();
    const header = root.createTHead().insertRow();
    for (const label of headers) {
      const cell = document.createElement('th');
      cell.scope = 'col';
      cell.textContent = label;
      header.append(cell);
    }
    const body = root.createTBody();
    for (const { values, best } of rows) {
      const tr = body.insertRow();
      if (best) tr.className = 'optimal';
      for (const value of values) tr.insertCell().textContent = value;
    }
  }

  function calculate(message = '') {
    status.textContent = message;
    table = null;
    el('tableAnalysis').hidden = true;
    el('clearTable').hidden = !input.value && !price.value;
    if (!input.value.trim()) return;
    try {
      const source = TableText.read(input.value);
      const analysis = CostTables.analyze(source);
      if (analysis.error) throw new Error(analysis.error);
      table = source;
      const plant = analysis.type === 'plant';
      el('priceRow').hidden = plant;
      el('tableAnalysis').hidden = false;
      el('tableWork').hidden = false;
      if (plant) {
        el('calcLabel').textContent = 'Long-run equilibrium price';
        el('calcValue').textContent = money(analysis.equilibrium);
        const hasQ = analysis.rows[0].q !== null;
        const winning = analysis.rows.map((r,i)=>r.minimum === analysis.equilibrium ? fmt(hasQ ? r.q : i+1) : null).filter(Boolean);
        el('calcDetail').textContent = (hasQ ? 'Lowest average cost at output ' : 'Lowest average cost in data row ') + winning.join(', ') + '.';
        const headings = analysis.plants.map(i=>source.columns[i]);
        rowsView([hasQ ? 'Output' : 'Row', ...headings, 'Lowest AC'], analysis.rows.map((r,i)=>({
          best:r.minimum === analysis.equilibrium, values:[fmt(r.q ?? i+1), ...r.costs.map(money), money(r.minimum)],
        })));
      } else {
        const parsed = CostTables.number(price.value);
        const supply = CostTables.supplyAt(analysis, parsed);
        const thresholds = [];
        if (analysis.shutdown !== null) thresholds.push('Shutdown price ' + money(analysis.shutdown));
        if (analysis.breakeven !== null) thresholds.push('Break-even price ' + money(analysis.breakeven));
        el('calcDetail').textContent = thresholds.join(' · ');
        el('calcLabel').textContent = 'Profit-maximizing output';
        if (supply) {
          const tied = supply.quantities.length > 1;
          el('calcValue').textContent = supply.quantities.join(' or ') + (tied ? ' (tie)' : ' units');
          const hasProfit = supply.rows.every(r=>Number.isFinite(r.profit));
          const headings = ['Output','Revenue','Variable cost','Revenue − VC'];
          if (hasProfit) {
            headings.push('Profit');
            const best = supply.rows.find(r=>r.q === supply.quantities[0]);
            el('calcDetail').textContent = ['Profit ' + money(best.profit), ...thresholds].join(' · ');
          }
          rowsView(headings, supply.rows.map(r => {
            const values = [fmt(r.q),money(r.revenue),money(r.variable),money(r.margin)];
            if (hasProfit) values.push(money(r.profit));
            return { best:supply.quantities.includes(r.q), values };
          }));
        } else {
          el('calcValue').textContent = analysis.shutdown === null ? 'Variable cost needed' : price.value.trim() ? 'Check market price' : 'Enter a market price';
          rowsView(['Output','Variable cost','AVC','ATC'], analysis.rows.map(r=>({values:[fmt(r.q),money(r.variable),money(r.avc),money(r.atc)]})));
        }
      }
    } catch (err) { status.textContent = err.message; }
  }

  function edit() { persist(); calculate(); }
  input.addEventListener('input', edit);
  price.addEventListener('input', edit);
  el('clearTable').addEventListener('click', () => {
    input.value = ''; price.value = ''; el('tableWork').open = false;
    edit(); input.focus();
  });
  function lock(locked) {
    importing = locked;
    for (const control of [input, price, el('importTable'), el('clearTable'), el('askWithTable')]) control.disabled = locked;
  }

  async function importFile(file) {
    if (!file || importing) return;
    lock(true);
    try {
      let text, note = '';
      if (file.type.startsWith('image/')) {
        if (file.size > 20*1024*1024) throw new Error('Choose an image smaller than 20 MB.');
        status.textContent = 'Reading the table on this device…';
        const url = await new Promise((resolve,reject) => {
          const reader = new FileReader();
          reader.onload = () => resolve(reader.result);
          reader.onerror = () => reject(new Error('Could not read this image.'));
          reader.readAsDataURL(file);
        });
        const res = await chrome.runtime.sendMessage({ type:'ocr', table:true, dataUrl:url });
        if (!res?.table) throw new Error(res?.tableIssue || 'Could not read a complete cost table. Try cropping to the table or paste spreadsheet cells.');
        text = TableText.fromOCR(res.table);
        note = res.table.verifiedFor === 'plant_price'
          ? 'Row minima were cross-checked. Verify individual plant costs in the source cells before using them for other questions.'
          : 'Check the imported figures against the image. You can edit the source cells above.';
      } else {
        if (file.size > 400000) throw new Error('Choose a CSV or TSV file with up to 200 data rows.');
        text = await file.text();
      }
      // Validate before replacing the user's previous draft.
      const parsed = TableText.read(text);
      const checked = CostTables.analyze(parsed);
      if (checked.error && !file.type.startsWith('image/')) throw new Error(checked.error);
      input.value = text;
      persist(); calculate(note);
    } catch (err) { status.textContent = err.message || 'Import failed.'; }
    finally { lock(false); }
  }
  el('importTable').addEventListener('click', () => el('tableFile').click());
  el('tableFile').addEventListener('change', event => {
    const file = event.target.files[0];
    event.target.value = '';
    importFile(file);
  });
  input.addEventListener('paste', event => {
    const image = Array.from(event.clipboardData?.items || []).find(item=>item.type.startsWith('image/'));
    if (image) { event.preventDefault(); importFile(image.getAsFile()); }
  });
  return { restore, getTable:() => table };
})();
