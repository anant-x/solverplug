// Run with node --test tests/cost-tables.test.cjs from the extension directory.
const test = require('node:test');
const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const { join } = require('node:path');
const vm = require('node:vm');
const source = readFileSync(join(__dirname, '..', 'cost-tables.js'), 'utf8');
const solver = vm.runInNewContext(source + '\nCostTables');

const schedule = {
  columns: ['Pairs of shoes', 'AVC', 'TVC', 'TC', 'MC', 'ATC'],
  rows: [
    [1, 600, 600, 1600, 600, 1600],
    [2, 550, 1100, 2100, 500, 1050],
    [3, 560, 1680, 2680, 580, 893.3333],
    [4, 590, 2360, 3360, 680, 840],
    [5, 640, 3200, 4200, 840, 840],
    [6, 700, 4200, 5200, 1000, 866.6667],
    [7, 775, 5425, 6425, 1225, 917.8571],
    [8, 870, 6960, 7960, 1535, 995],
  ],
};

test('supply at the current price includes the shutdown alternative', () => {
  for (const [price, quantity] of [['1,050', '6'], ['500', '0'], ['590', '3']]) {
    const stem = 'Following from the table in the previous question, if P=$' + price + ', what is the quantity supplied of this firm?';
    assert.equal(solver.decide(stem, solver.kind(stem), schedule).answer, quantity);
  }
});

test('long-run price includes the far-right plant at every output', () => {
  const table = {
    columns: ['Q', 'Small plant', 'Medium plant', 'Large plant'],
    rows: [[10000,13,18,22],[20000,10,15,18],[30000,11,13,15],[40000,12,10,12],
      [50000,16,13,9],[60000,20,17,12],[70000,25,22,14]],
  };
  const stem = 'The table lists three different machines. What is the long-run equilibrium price?';
  const solve = () => solver.decide(stem, solver.kind(stem), table, ['$9', '$10', '$11', '$12']).answer;
  assert.equal(solve(), '$9');
  table.rows[4][3] = 14;
  assert.equal(solve(), '$10');
  table.rows[4][3] = null;
  assert.equal(solve(), null);
  const truncated = {columns:table.columns.slice(0,3),rows:table.rows.map(row=>row.slice(0,3))};
  assert.equal(solver.decide(stem, solver.kind(stem), truncated).answer, null);
});

test('ties, inconsistent cells and unavailable options need review', () => {
  assert.equal(solver.decide('P=$840', 'firm_supply', schedule).answer, null);
  assert.equal(solver.decide('P=$1050', 'firm_supply', schedule, ['1','2','3']).answer, null);
  const inconsistent = structuredClone(schedule);
  inconsistent.rows[5][2] = 4100;
  assert.equal(solver.decide('P=$1050', 'firm_supply', inconsistent).answer, null);
});
