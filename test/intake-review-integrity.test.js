'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');
const {
  VALID_DIAMETERS,
  intakeWeightHundredths,
} = require('../modules/steel-rebar/weights');
const { formatIntakeUnit } = require('../public/display-units');
const { engineeringReview } = require('../services/intakeReviewDocument');
const { parsed } = require('./fixtures/intake-review/document');

// Synthetic examples for the guard. The two individually rounded rows weigh
// 0.02 kg each, while rounding their combined raw weight would give 0.03 kg.
const example = Object.freeze({ diameter: 8, lengthMm: 40, quantity: 1, weightKg: 0.02 });

function checkWeights(rows, totals) {
  const expectedTotals = new Map();
  for (const row of rows) {
    assert.ok(VALID_DIAMETERS.includes(row.diameter), `invalid diameter ${row.diameter}`);
    const rawKg = row.diameter ** 2 / 162 * (row.lengthMm / 1000) * row.quantity;
    // Half of 0.01 kg is the maximum rounding error. Allow only a tiny
    // floating-point margin and require the nearest hundredth as well.
    const expectedHundredths = Math.round(rawKg * 100);
    assert.ok(Math.abs(row.weightKg - rawKg) <= 0.005 + 1e-9, 'row weight outside tolerance');
    assert.equal(row.weightKg, expectedHundredths / 100, 'row weight must be rounded to hundredths');
    expectedTotals.set(row.diameter, (expectedTotals.get(row.diameter) ?? 0) + expectedHundredths);
  }
  assert.deepEqual(totals, Object.fromEntries([...expectedTotals].map(([diameter, value]) => [diameter, value / 100])), 'diameter totals must sum individually rounded rows');
}

test('integrity guard rejects synthetic examples containing weight, rounding and diameter defects', () => {
  assert.throws(() => checkWeights([{ ...example, weightKg: 0.5 }], {}), /outside tolerance/);
  assert.throws(() => checkWeights([{ ...example, weightKg: 0.016 }], {}), /rounded to hundredths/);
  assert.throws(() => checkWeights([{ ...example, diameter: 13 }], {}), /invalid diameter 13/);
  assert.throws(() => checkWeights([example, example], { 8: 0.03 }), /individually rounded rows/);
  checkWeights([example, example], { 8: 0.04 });
});

test('intake weights use the requested formula and reject invalid inputs', () => {
  const rows = [example, example, { diameter: 12, lengthMm: 2400, quantity: 20 }, { diameter: 5.5, lengthMm: 6000, quantity: 1 }];
  const totals = new Map();
  const calculated = rows.map(row => {
    const hundredths = intakeWeightHundredths(row);
    totals.set(row.diameter, (totals.get(row.diameter) ?? 0) + hundredths);
    return { ...row, weightKg: hundredths / 100 };
  });
  checkWeights(calculated, Object.fromEntries([...totals].map(([diameter, value]) => [diameter, value / 100])));
  for (const row of [{ ...example, diameter: 13 }, { ...example, quantity: 1.5 }, { ...example, lengthMm: 0 }]) {
    assert.equal(intakeWeightHundredths(row), null);
  }
});

test('intake units use a closed set and Hebrew gershayim', () => {
  for (const unit of ['lb', 'מ\u05f4ת', 'מ"מ', 'mm ']) {
    assert.throws(() => formatIntakeUnit(unit), /unsupported intake unit/);
  }
  assert.equal(formatIntakeUnit('mm'), 'מ\u05f4מ');
  assert.equal(formatIntakeUnit('kg'), 'ק\u05f4ג');
});

test('intake engineering output blocks mismatched and unknown shapes and aggregates only calculated weights', () => {
  const { rows, totals } = engineeringReview(parsed);
  assert.deepEqual(rows.map(row => row.issues.length), [0, 1, 1, 1]);
  assert.match(rows[1].issues[0], /המשקל שחולץ אינו תואם/);
  assert.match(rows[2].issues[0], /קוטר/);
  assert.equal(rows[2].weightKg, null);
  assert.match(rows[3].issues[0], /קוד הצורה אינו מזוהה/);
  assert.equal(rows[3].geometryValid, false);
  checkWeights(rows.filter(row => row.weightKg !== null), Object.fromEntries(totals.map(row => [row.diameter, row.weightKg])));

  const fixtures = [
    ['100', [30, 10], [90]], ['L', [40], []], ['U', [30, 10], [90]], ['X-UNKNOWN', [40], []],
  ];
  for (const [shape_name, sides, angles] of fixtures) {
    const { rows: [row] } = engineeringReview({ items: [{ shape_name, sides, angles, diameter: 8, quantity: 1, total_length_mm: 40 }] });
    assert.equal(row.geometryValid, false, shape_name);
    assert.match(row.issues[0], /מספר המידות|קוד הצורה/);
  }
  const row = { shape_name: '100', sides: [40], diameter: 8, quantity: 1, total_length_mm: 40 };
  assert.deepEqual(engineeringReview({ items: [row, row] }).totals, [{ diameter: 8, weightKg: 0.04 }]);
});
