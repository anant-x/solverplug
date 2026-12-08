// One calculation engine serves form answers and the editable cost-table workspace.
const CostTables = (() => {
  const clean = s => String(s ?? '').toLowerCase().replace(/[-–—]/g, ' ').replace(/\s+/g, ' ').trim();
  const review = why => ({ answer: null, why });
  const nearly = (a, b) => Number.isFinite(a) && Number.isFinite(b) && Math.abs(a-b) <= Math.max(1e-9, 8*Number.EPSILON*Math.max(Math.abs(a), Math.abs(b)));
  const display = n => String(Number(n.toFixed(6)));

  function number(cell) {
    if (typeof cell === 'number') return Number.isFinite(cell) ? cell : NaN;
    const s = String(cell ?? '').trim().replace(/^\$\s*/, '').replace(/−/g, '-');
    if (!/^[+-]?(?:\d+|\d{1,3}(?:,\d{3})+)(?:\.\d+)?$/.test(s)) return NaN;
    const n = Number(s.replaceAll(',', ''));
    return Number.isFinite(n) ? n : NaN;
  }

  function kind(question, context = '', columns = []) {
    const s = clean(question);
    const details = clean([question, context, ...columns].join(' '));
    if (!columns.length && !/\b(table|schedule|previous question|avc|tvc|atc|short run ac)\b/.test(details)) return null;
    if (/\blong run equilibrium price\b/.test(s) && /\b(plants?|machines?|scales?|average costs?|srac|lrac)\b/.test(details)) return 'plant_price';
    if (/\b(quantity (?:is )?supplied|quantity (?:will|would|should) (?:this|the) firm (?:supply|produce)|how many .*?(?:supply|produce))\b/.test(s) &&
        !/\b(long run|market supply|monopol\w*|tax|subsidy|price ceiling)\b/.test(s)) {
      if (columns.some(c => ['avc','tvc','atc','mc','tc'].includes(columnName(c)))) return 'firm_supply';
      if (columns.some(c => /\bprice\b/i.test(c))) return null;
      if (/\b(firm|avc|tvc|atc|mc|tc|fc)\b/.test(details) || /\bcosts?\b/.test(s)) return 'firm_supply';
    }
    if (/\bat what (?:market )?price (?:does|will|would|should) (?:the|this) firm shut down\b/.test(s)) return 'shutdown_price';
    if (/\bat what (?:market )?price (?:does|will|would) (?:the|this) firm break even\b/.test(s)) return 'breakeven_price';
    if (/\b(?:what is|find|calculate|determine) (?:(?:the |this )?firm.s |the |its )?(?:short run )?(?:shutdown|shut down) price\b/.test(s)) return 'shutdown_price';
    if (/\b(?:what is|find|calculate|determine) (?:(?:the |this )?firm.s |the |its )?(?:break even|breakeven) price\b/.test(s)) return 'breakeven_price';
    return null;
  }

  function columnName(value) {
    const s = clean(value);
    if (/\b(plant|machine|srac|short run ac|short run average cost)\b/.test(s)) return 'plant';
    if (/\b(avc|average variable costs?)\b/.test(s)) return 'avc';
    if (/\b(tvc|vc|(?:total )?variable costs?)\b/.test(s)) return 'tvc';
    if (/\b(atc|average total costs?)\b/.test(s)) return 'atc';
    if (/\b(tc|total costs?)\b/.test(s)) return 'tc';
    if (/\b(mc|marginal costs?)\b/.test(s)) return 'mc';
    if (/\b(q|output|quantity|pairs?|units)\b/.test(s)) return 'q';
    return '';
  }

  function analyze(table) {
    const error = message => ({ error: message });
    if (!Array.isArray(table?.columns) || !Array.isArray(table?.rows) || table.rows.length < 2) {
      return error('Include the column headings and at least two data rows.');
    }
    const cols = table.columns.map(columnName);
    if (table.rows.some(row => !Array.isArray(row) || row.length !== cols.length)) return error('Each row needs one cell per column.');
    const plants = cols.flatMap((col, i) => col === 'plant' ? [i] : []);
    if (plants.length) {
      if (plants.length < 2 || cols.filter(c => c === 'q').length > 1 || cols.some(c => c !== 'q' && c !== 'plant')) {
        return error('Give each plant its own average-cost column, such as Small plant and Large plant.');
      }
      const qi = cols.indexOf('q');
      const rows = [];
      for (const [i, row] of table.rows.entries()) {
        const costs = plants.map(j => number(row[j]));
        if (costs.some(n => !Number.isFinite(n) || n < 0)) return error('Check the plant costs in data row ' + (i + 1) + '.');
        const q = qi < 0 ? null : number(row[qi]);
        if (qi >= 0 && (!Number.isFinite(q) || q <= 0 || (i && q <= rows[i-1].q))) {
          return error('Check the output in data row ' + (i + 1) + '. Outputs must be positive and increasing.');
        }
        rows.push({ q, costs, minimum: Math.min(...costs) });
      }
      return { type: 'plant', rows, plants, equilibrium: Math.min(...rows.map(row => row.minimum)) };
    }
    if (!cols.includes('q') || !cols.some(c => ['avc','tc','tvc','mc','atc'].includes(c))) {
      return error('Include Q or Output and a cost column such as TVC, AVC or TC.');
    }
    if (cols.some((c,i) => c && cols.indexOf(c) !== i)) return error('Each firm cost column needs a distinct heading.');
    const get = (r,c) => number(r[cols.indexOf(c)]);
    let fixed = null;
    let previousQ = 0, previousVC = 0;
    const rows = [];
    for (const [i,row] of table.rows.entries()) {
      const q = get(row,'q');
      const issue = message => error('Data row ' + (i+1) + ': ' + message);
      if (!Number.isFinite(q) || q < 0 || (i && q <= previousQ)) return issue('outputs must be numeric and increasing.');
      if (q === 0) {
        if (cols.includes('tc')) fixed = get(row,'tc');
        if (fixed !== null && (!Number.isFinite(fixed) || fixed < 0)) return issue('check the total cost at zero output.');
        if (cols.includes('tvc') && get(row,'tvc') !== 0) return issue('variable cost at zero output must be zero.');
        continue;
      }
      const costs = Object.fromEntries(['tvc','avc','tc','mc','atc'].filter(c => cols.includes(c)).map(c => [c,get(row,c)]));
      if (Object.values(costs).some(n => !Number.isFinite(n) || n < 0)) return issue('a cost is missing or unreadable.');
      const step = q - previousQ;
      const total = costs.tc ?? (costs.atc === undefined ? null : costs.atc * q);
      if (costs.tc !== undefined && costs.atc !== undefined) {
        const fractional = String(row[cols.indexOf('atc')]).split('.')[1] || '';
        const rounding = 0.5 * 10 ** -fractional.length;
        if (Math.abs(costs.tc/q - costs.atc) > rounding + 1e-8) return issue('total cost divided by output disagrees with ATC.');
      }
      let variable = costs.tvc ?? (costs.avc === undefined ? null : costs.avc*q);
      if (variable === null && total !== null && fixed !== null) variable = total - fixed;
      if (variable === null && costs.mc !== undefined && step === 1 && previousVC !== null) variable = previousVC + costs.mc;
      if (variable !== null) {
        if (!Number.isFinite(variable) || variable < 0) return issue('check variable cost.');
        if (costs.avc !== undefined && Math.abs(variable/q - costs.avc) > 0.051) return issue('TVC divided by output disagrees with AVC.');
        if (costs.mc !== undefined && step === 1 && previousVC !== null && Math.abs(variable-previousVC-costs.mc) > 0.11) return issue('the change in variable cost disagrees with MC.');
        if (costs.tc !== undefined) {
          if (fixed === null) fixed = total - variable;
          if (fixed < 0 || Math.abs(total - variable - fixed) > 0.051*q) return issue('total and variable cost imply inconsistent fixed cost.');
        }
      }
      rows.push({ q, variable, total, avc: variable === null ? null : variable/q, atc: total === null ? null : total/q });
      previousQ = q;
      previousVC = variable;
    }
    if (!rows.length) return error('Include a positive output.');
    const minimum = key => rows.every(r => Number.isFinite(r[key])) ? Math.min(...rows.map(r=>r[key])) : null;
    return { type:'firm', rows, fixed, shutdown:minimum('avc'), breakeven:minimum('atc') };
  }

  function supplyAt(analysis, price) {
    if (analysis.type !== 'firm' || analysis.shutdown === null || !Number.isFinite(price) || price < 0) return null;
    const rows = [{ q:0, revenue:0, variable:0, margin:0, profit:analysis.fixed === null ? null : -analysis.fixed }];
    for (const row of analysis.rows) {
      const revenue = price*row.q;
      rows.push({ q:row.q, revenue, variable:row.variable, margin:revenue-row.variable, profit:row.total === null ? null : revenue-row.total });
    }
    if (rows.some(r=>!Number.isFinite(r.margin))) return null;
    const best = Math.max(...rows.map(r=>r.margin));
    return { rows, best, quantities:rows.filter(r=>nearly(r.margin,best)).map(r=>r.q) };
  }

  function decide(question, type, table, options) {
    const a = analyze(table);
    if (a.error) return review(a.error);
    let value, why;
    if (type === 'plant_price' && a.type === 'plant') {
      const named = clean(question).match(/\b(two|three|four|five|six|\d+) (?:different )?(?:machines|plants)\b/);
      const counts = { two:2, three:3, four:4, five:5, six:6 };
      if (named && a.plants.length !== (counts[named[1]] || Number(named[1]))) return review('Include every plant named in the question.');
      value = a.equilibrium;
      why = 'Lowest average costs by output: ' + a.rows.map(r=>display(r.minimum)).join(', ') + '. The minimum is $' + display(value) + '.';
    } else if (type === 'firm_supply' && a.type === 'firm') {
      const prices = [...String(question).matchAll(/\b(?:market\s+price|price|P)\s*(?:is|of|=|at)\s*\$?\s*(\d+(?:,\d{3})*(?:\.\d+)?)/gi)];
      if (prices.length !== 1) return review('The question needs one identifiable market price.');
      const supply = supplyAt(a, number(prices[0][1]));
      if (!supply) return review('Include variable cost, or enough information to derive it at each output.');
      if (supply.quantities.length > 1) return { ...review('Quantities ' + supply.quantities.join(' and ') + ' earn the same profit. Check the tie rule.'), calculated:true };
      value = supply.quantities[0];
      why = value ? 'At Q = '+value+', revenue less variable cost is $'+display(supply.best)+', the highest of the listed outputs.'
        : 'Price is below the minimum AVC of $'+display(a.shutdown)+'. Shutting down gives the best return.';
    } else if (a.type === 'firm' && (type === 'shutdown_price' || type === 'breakeven_price')) {
      const shutdown = type === 'shutdown_price';
      value = shutdown ? a.shutdown : a.breakeven;
      if (value === null) return review('The table needs enough information to calculate ' + (shutdown ? 'variable' : 'total') + ' cost.');
      why = 'The minimum ' + (shutdown ? 'average variable' : 'average total') + ' cost is $' + display(value) + '.';
    } else return review('This question needs a different cost table.');
    if (!options) return { answer:display(value), why };
    const exact = options.filter(o => nearly(number(String(o).replace(/^\s*\(?[a-z][).:]\s*/i,'')), value));
    return exact.length === 1 ? { answer:exact[0], why } : { ...review('The calculated value, '+display(value)+', has no unique matching option.'), calculated:true };
  }
  return { kind, decide, number, analyze, supplyAt, display };
})();
