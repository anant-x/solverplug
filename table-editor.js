// Copy/paste from spreadsheets uses tabs. CSV imports support quoted thousands
// separators and escaped quotes. Numeric validation belongs to CostTables.
const TableText = (() => {
  function read(text) {
    if (text.length > 100000) throw new Error('Use a table under 100,000 characters.');
    const lines = text.replace(/^\uFEFF/, '').split(/\r\n|[\r\n]/).filter(line=>line.trim());
    if (lines.length < 3) throw new Error('Include a header and at least two data rows.');
    if (lines.length > 201) throw new Error('Use up to 200 data rows.');
    const separator = ['\t', ',', ';', '|'].find(c=>lines[0].includes(c));
    function cells(line) {
      if (!separator) return line.trim().split(/\s+/);
      const result = [];
      let field = '', quoted = false;
      for (let i = 0; i < line.length; i++) {
        const char = line[i];
        if (char === '"') {
          if (quoted && line[i+1] === '"') { field += '"'; i++; }
          else quoted = !quoted;
        } else if (char === separator && !quoted) { result.push(field.trim()); field = ''; }
        else field += char;
      }
      if (quoted) throw new Error('A quoted cell is missing its closing quotation mark.');
      result.push(field.trim());
      return result;
    }
    const [columns, ...rows] = lines.map(cells);
    if (columns.length < 2 || columns.length > 20) throw new Error('Use between 2 and 20 columns.');
    const bad = rows.findIndex(r=>r.length !== columns.length);
    if (bad >= 0) throw new Error('Data row ' + (bad+1) + ' needs ' + columns.length + ' cells. Use tabs or quote commas inside CSV cells.');
    return { columns, rows };
  }
  function fromOCR(table) {
    let plant = 0;
    const headers = table.columns.map(c => c === 'plant' ? 'Plant ' + (++plant) : c.toUpperCase());
    return [headers,...table.rows].map(r=>r.join('\t')).join('\n');
  }
  return { read, fromOCR };
})();
