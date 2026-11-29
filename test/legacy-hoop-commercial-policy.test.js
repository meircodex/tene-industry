'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const commercial = require('../modules/steel-rebar/shape-commercial');
const { buildOrderCommercialSummary, classifyOrderItem } = require('../services/orderCommercialSummary');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

function legacySnapshot(sides = [150, 340, 1290, 340, 1290, 150]) {
  return {
    family: 'bars', shapeType: 's10',
    catalogIdentity: { source: 'builtin', id: 's10', itemCode: '10', version: 1 },
    billingPolicy: { version: 1, lines: ['material_by_steel_type', 'cutting_kg', 'bending_kg'], cuttingMode: 'always' },
    data: { sides, angles: [90, 90, 90, 90, 90], diameter: 10 },
  };
}

test('six-side builtin hoop gets unit processing for new and manually recognized items', () => {
  for (const shape of [{ id: 's10' }, { shapeType: 's10' }, { presetId: 's10' }]) {
    const policy = commercial.defaultPolicy({ ...shape, family: 'bars', sides: [150, 200, 400, 200, 400, 150] });
    assert.deepEqual(policy.lines, ['material_by_steel_type', 'cutting_kg', 'bending_kg', 'hoops_units']);
  }
});

test('legacy hoop resolution is pure and idempotent and retains dynamic material basis', () => {
  const snapshot = legacySnapshot();
  const before = structuredClone(snapshot);
  const resolved = commercial.resolvePolicy(snapshot);
  assert.equal(resolved.correction, 'builtin_s10_hoop_units_v1');
  assert.deepEqual(snapshot, before);
  assert.deepEqual(commercial.resolvePolicy({ ...snapshot, billingPolicy: resolved.policy }).policy, resolved.policy);
  assert.deepEqual(commercial.resolvedLines(resolved.policy, { steelType: 'smooth' }),
    ['smooth_rebar_kg', 'cutting_kg', 'bending_kg', 'hoops_units']);
});

test('all three legacy hoop variants contribute 78 units while weight and processing stay unchanged', () => {
  const variants = [[150, 340, 1290, 340, 1290, 150], [150, 240, 1240, 240, 1240, 150], [100, 290, 390, 290, 390, 100]];
  const rows = variants.map((sides, index) => ({
    id: index + 1, shape_name: 'צורה 10', diameter: 10, quantity: 26,
    total_length_mm: sides.reduce((sum, value) => sum + value, 0), total_weight: 20 + index,
    shape_snapshot_json: JSON.stringify(legacySnapshot(sides)),
  }));
  const before = structuredClone(rows);
  const summary = buildOrderCommercialSummary(rows);
  for (const key of ['processed_rebar_kg', 'cutting_kg', 'bending_kg']) {
    assert.equal(summary.lines.find(line => line.key === key).value, 63);
  }
  const hoops = summary.lines.find(line => line.key === 'hoops_units');
  assert.equal(hoops.value, 78);
  assert.equal(hoops.contributors.length, 3);
  assert.ok(hoops.contributors.every(row => row.billing_policy_correction === 'builtin_s10_hoop_units_v1'));
  assert.equal(summary.material_weight_kg, 63);
  assert.equal(summary.item_count, 3);
  assert.deepEqual(rows, before);
});

test('explicit policies, other products and non-hoop geometry are never recovered', () => {
  const variants = [
    shape => { shape.catalogIdentity.source = 'shared'; },
    shape => { shape.catalogIdentity.version = 2; },
    shape => { shape.catalogIdentity.id = 'custom'; },
    shape => { shape.catalogIdentity.itemCode = '99'; },
    shape => { delete shape.catalogIdentity; },
    shape => { shape.shapeType = 'bench_bar'; },
    shape => { shape.family = 'piles'; },
    shape => { shape.data.is3d = true; },
    shape => { shape.data.sides[3] = 350; },
    shape => { shape.data.sides[0] = 0; },
    shape => { shape.data.sides[0] = '150'; },
    shape => { shape.data.angles[2] = -90; },
    shape => { shape.data.angles.pop(); },
    shape => { shape.billingPolicy.cuttingMode = 'non_standard'; },
    shape => { shape.billingPolicy.lines.push('chairs_units'); },
    shape => { shape.billingPolicy.lines.splice(2, 1); },
  ];
  for (const mutate of variants) {
    const shape = legacySnapshot(); mutate(shape);
    const before = structuredClone(shape);
    const result = commercial.resolvePolicy(shape);
    assert.equal(result.correction, null, JSON.stringify(shape));
    assert.deepEqual(result.policy, commercial.normalizePolicy(shape.billingPolicy));
    assert.deepEqual(shape, before);
  }
  assert.equal(commercial.resolvePolicy({}).policy, null);
  assert.equal(commercial.resolvePolicy({ billingPolicy: { version: 1, lines: ['unknown'], cuttingMode: 'always' } }).policy, null);
});

test('ordinary U bars have no unit fee and hoops, chairs and rings stay distinct', () => {
  const u = commercial.defaultPolicy({ id: 's3', family: 'bars', sides: [400, 200, 400], angles: [90, 90] });
  assert.deepEqual(u.lines, ['material_by_steel_type', 'cutting_kg', 'bending_kg']);
  for (const [shape, expected] of [[{ id: 's15' }, 'chairs_units'], [{ shapeType: 'ring' }, 'rings_units']]) {
    const policy = commercial.defaultPolicy({ ...shape, family: 'bars' });
    const result = classifyOrderItem({ quantity: 4, total_weight: 5, shape_snapshot_json: JSON.stringify({ billingPolicy: policy }) });
    assert.ok(result.lines.includes(expected));
    assert.ok(!result.lines.includes('hoops_units'));
    assert.equal(result.billingSource, 'saved_shape_policy');
  }
});

test('editing an old hoop and approving it again exports corrected billing and identical geometry', () => {
  const context = {
    IronBendSteelRebarShapes: require('../modules/steel-rebar/shapes'),
    window: {
      IronBendShapeCommercial: commercial,
      IronBendDisplayUnits: require('../public/display-units'),
      IronBendSteelRebarShapes: require('../modules/steel-rebar/shapes'),
    },
    console,
    localStorage: { getItem() { return null; }, setItem() {}, removeItem() {} },
  };
  vm.createContext(context);
  for (const file of ['services/shapeSnapshot.js', 'public/shape-editor.js']) {
    vm.runInContext(fs.readFileSync(path.join(__dirname, '..', file), 'utf8'), context);
  }
  const snapshot = legacySnapshot();
  const shape = { ...snapshot, ...snapshot.data, diameter: 10, presetId: 's10', presetName: 'צורה 10' };
  const result = context.buildShapeDataContractV2(shape);
  assert.ok(result.billingPolicy.lines.includes('hoops_units'));
  assert.deepEqual(Array.from(result.data.sides), snapshot.data.sides);
  assert.deepEqual(Array.from(result.data.angles), snapshot.data.angles);
  assert.equal(result.calculated.totalLengthMm, 3560);
  assert.ok(!snapshot.billingPolicy.lines.includes('hoops_units'));
});

test('intake normalization preserves the recovered hoop fee in its new snapshot', () => {
  const snapshot = legacySnapshot();
  const { normalizeIntakeItem } = require('../services/intakeWorkflow');
  const result = normalizeIntakeItem({
    diameter: 10, quantity: 26, total_length_mm: 3560,
    sides: snapshot.data.sides, angles: snapshot.data.angles,
    shape_name: 'צורה 10', shapeSnapshot: snapshot,
  });
  assert.ok(result.shapeSnapshot.billingPolicy.lines.includes('hoops_units'));
  assert.deepEqual(result.shapeSnapshot.data.sides, snapshot.data.sides);
  assert.equal(result.qty, 26);
  assert.equal(result.diameter, 10);
});

