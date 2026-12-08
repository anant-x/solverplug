const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const context = vm.createContext({});
for (const name of ['cost-tables.js', 'table-editor.js']) {
  vm.runInContext(fs.readFileSync(path.join(__dirname, '..', name), 'utf8'), context);
}
const { cost, text } = vm.runInContext('({cost:CostTables,text:TableText})', context);

test('spreadsheet imports preserve cells, quotes and grouped quantities', () => {
  const csv = '\uFEFFOutput,Small plant,Large plant\r\n"10,000",11,12\r\n"20,000",13,9\r\n';
  const plant = cost.analyze(text.read(csv));
  assert.equal(plant.rows[1].q, 20000);
  assert.equal(plant.equilibrium, 9);
  assert.equal(text.read('Q;TVC\n1;60\n2;90').rows[1][1], '90');
  assert.throws(() => text.read('Q,TVC\n1,60,80\n2,90'), /row 1 needs 2/);
  assert.throws(() => text.read('Q,TVC\n"1,60\n2,90'), /closing quotation/);
});

test('what-if calculation separates profit from revenue less variable cost', () => {
  const source = text.read('Q\tTVC\tTC\n0\t0\t100\n1\t60\t160\n2\t100\t200');
  const firm = cost.analyze(source);
  assert.equal(firm.shutdown, 50);
  assert.equal(firm.breakeven, 100);
  const high = cost.supplyAt(firm, 105);
  assert.deepEqual([...high.quantities], [2]);
  assert.equal(high.best, 110);
  assert.equal(high.rows[2].profit, 10);
  assert.equal(high.rows[0].profit, -100);
  assert.deepEqual([...cost.supplyAt(firm,50).quantities], [0,2]);
  assert.deepEqual([...cost.supplyAt(firm,30).quantities], [0]);
  assert.equal(cost.supplyAt(firm,NaN), null);
  const tcOnly = cost.analyze(text.read('Q\tTC\n1\t120\n2\t160'));
  assert.equal(tcOnly.breakeven, 80);
  assert.equal(cost.supplyAt(tcOnly,100), null);
});

test('shutdown and break-even question types use different cost columns', () => {
  const table = text.read('Q\tAVC\tATC\n1\t80\t180\n2\t65\t115\n3\t70\t103');
  for (const [stem,expected] of [
    ["Using the table, what is the firm's shutdown price?", '$65'],
    ['At what price will the firm break even?', '$103'],
  ]) {
    assert.equal(cost.decide(stem, cost.kind(stem,'cost table'), table, ['$80','$65','$103']).answer, expected);
  }
  assert.match(cost.analyze(text.read('Q\tTVC\n1\t?\n2\t100')).error, /row 1/);
});
