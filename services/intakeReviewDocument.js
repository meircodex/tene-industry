'use strict';

const { createHash } = require('node:crypto');
const { VALID_DIAMETERS, intakeWeightHundredths } = require('../modules/steel-rebar/weights');
const { resolveExternalShapeCode } = require('./externalShapeCodeMap');
const { getShapeTemplateByInternalCode } = require('./shapeTemplateRegistry');
const { listMachines } = require('./intakeConfiguration');

const SHAPES = new Map([
  ...['100', 'S1', 'STRAIGHT', 'STRAIGHT BAR', 'STRAIGHT_BAR', 'ישר', 'מוט ישר'].map(code => [code, [1, 1]]),
  ...['L', 'L SHAPE', 'L_BAR', 'צורת ר'].map(code => [code, [2, 2]]),
  ...['U', 'U SHAPE', 'U_BAR', 'OPEN_U_BAR', 'צורת ח'].map(code => [code, [3, 3]]),
]);
const EDIT_FIELDS = ['mark', 'diameter', 'shapeCode', 'sides', 'angles', 'quantity', 'lengthMm',
  'acceptCalculatedWeight', 'preferredMachineId', 'grade', 'pinDiameterMm', 'outerDimensions'];

function number(value) {
  if (value === '' || value === null || value === undefined || typeof value === 'boolean') return null;
  const numeric = Number(value);
  return Number.isFinite(numeric) ? numeric : null;
}

function shapeRange(code, sourceSystem) {
  const known = SHAPES.get(code.toUpperCase());
  if (known) return known;
  const mapping = resolveExternalShapeCode({ sourceSystem, externalCode: code });
  const validation = (mapping.template || getShapeTemplateByInternalCode(code))?.validation;
  return validation ? [validation.minSegments, validation.maxSegments] : null;
}

function toReviewRow(item, index, parsed) {
  const shapeCode = String(item.externalShapeCode || item.external_shape_code || item.shape_code
    || item.shapeCode || item.shape_name || item.shapeName || item.shape || item.shape_type || '');
  const sourceSystem = item.sourceSystem || item.source_system || parsed.source_identity?.source_system;
  const shape = shapeRange(shapeCode, sourceSystem);
  const segments = Array.isArray(item.segments) ? item.segments : [];
  const lengthMm = number(item.total_length_mm ?? item.length_mm ?? item.length
    ?? (item.total_length_cm == null ? null : Number(item.total_length_cm) * 10));
  const sides = (Array.isArray(item.sides) && item.sides.length
    ? item.sides
    : segments.map(segment => segment.length_mm ?? segment.lengthMm ?? (segment.length_cm != null ? Number(segment.length_cm) * 10 : segment.length))).map(number);
  if (!sides.length && shape?.[1] === 1 && lengthMm > 0) sides.push(lengthMm);
  const angles = (Array.isArray(item.angles) ? item.angles
    : segments.slice(0, -1).map(segment => segment.angle_deg ?? segment.bendAfterDeg ?? segment.angleDeg ?? segment.angle)).map(number);
  const values = {
    mark: String(item.intake_review_mark ?? item.item_number ?? item.mark ?? item.sku ?? index + 1),
    diameter: number(item.diameter ?? item.diameter_mm),
    shapeCode, sides, angles,
    quantity: number(item.quantity ?? item.qty ?? item.pcs),
    lengthMm,
    acceptCalculatedWeight: item.intake_review_calculated_weight === true,
    preferredMachineId: number(item.intake_review_machine_id),
    grade: String(item.material_grade ?? item.steel_grade ?? item.grade ?? ''),
    pinDiameterMm: number(item.pin_diameter_mm ?? item.bending_pin_diameter_mm),
    outerDimensions: item.dimension_basis === 'outer',
  };
  const issues = [];
  if (!VALID_DIAMETERS.includes(values.diameter)) issues.push('הקוטר חסר או אינו בקבוצת הקטרים הנתמכים');
  if (!shape) issues.push('קוד הצורה אינו מזוהה. יש לבחור או להזין קוד מוכר');
  else if (sides.length < shape[0] || sides.length > shape[1] || sides.some(side => !(side > 0))) {
    issues.push('מספר המידות אינו תואם לקוד הצורה, או שחסרה מידה');
  } else if (angles.length !== sides.length - 1 || angles.some(angle => angle === null || Math.abs(angle) > 360)) {
    issues.push('חסרות זוויות תקינות בין הצלעות');
  }
  if (!Number.isSafeInteger(values.quantity) || values.quantity <= 0) issues.push('יש להזין כמות שלמה וחיובית');
  if (!(lengthMm > 0)) issues.push('יש להשלים אורך למוט');
  else if (shape?.[1] === 1 && sides.length === 1 && sides[0] > 0 && Math.abs(sides[0] - lengthMm) > 0.001) {
    issues.push('האורך למוט ישר אינו תואם למידה שלו');
  }
  const hundredths = intakeWeightHundredths(values);
  const originalWeightKg = number(item.fields?.weight_kg?.value ?? item.extracted_weight_kg ?? item.weight_kg ?? item.target_weight_kg);
  if (originalWeightKg !== null && hundredths !== null && !values.acceptCalculatedWeight
      && Math.abs(originalWeightKg - hundredths / 100) > 0.005 + 1e-9) {
    issues.push('המשקל שחולץ אינו תואם לאורך, לקוטר ולכמות. יש לבדוק את הנתונים או לאשר את המשקל המחושב');
  }
  return {
    index, ...values, issues, geometryValid: !!shape && sides.length >= shape[0] && sides.length <= shape[1]
      && sides.every(side => side > 0) && angles.length === sides.length - 1
      && angles.every(angle => angle !== null && Math.abs(angle) <= 360),
    weightKg: hundredths === null ? null : hundredths / 100, originalWeightKg,
    sourceRef: item.source_ref || item.source_reference || null,
    operation: ({ mesh: 'mesh', piles: 'pile' })[(item.shapeSnapshot || item.shape_snapshot)?.family]
      || (shape?.[1] === 1 ? 'cutting' : 'bending'),
    dimensionBasis: values.outerDimensions ? 'outer' : null,
    pinnedMachineId: number(item.intake_review_approved_machine_id),
    pinnedMachineName: item.intake_review_approved_machine_name || null,
  };
}

function routeMachine(row, machines, locked) {
  const routable = row.geometryValid && VALID_DIAMETERS.includes(row.diameter) && row.lengthMm > 0;
  const candidates = !routable ? [] : machines.filter(machine => (
    machine.type === row.operation || (row.operation === 'cutting' && machine.type === 'bending')
  ) && row.diameter >= machine.minDiameter && row.diameter <= machine.maxDiameter && row.lengthMm > 0
    && row.lengthMm <= machine.maxLengthMm);
  candidates.sort((a, b) => Number(b.type === row.operation) - Number(a.type === row.operation) || a.id - b.id);
  const requested = (locked ? row.pinnedMachineId : null) || row.preferredMachineId;
  const machine = requested === null ? candidates[0] : candidates.find(candidate => candidate.id === requested);
  if (!machine && routable) {
    row.issues.push(requested ? 'המכונה שנבחרה אינה זמינה או אינה מתאימה לקוטר, לאורך ולסוג העבודה'
      : 'אין מכונה פעילה שמתאימה לקוטר, לאורך ולסוג העבודה');
  }
  return { ...row, machineId: machine?.id ?? (locked ? row.pinnedMachineId : null),
    machineName: machine?.name ?? (locked ? row.pinnedMachineName : null),
    machineFormat: machine?.format ?? null, machineOptions: candidates };
}

function engineeringReview(parsed, { machines, locked = false } = {}) {
  const rows = (Array.isArray(parsed.items) ? parsed.items : []).map((item, i) => toReviewRow(item || {}, i, parsed));
  const hundredthsByDiameter = new Map();
  for (const row of rows) {
    const hundredths = intakeWeightHundredths(row);
    if (hundredths !== null) {
      hundredthsByDiameter.set(row.diameter, (hundredthsByDiameter.get(row.diameter) ?? 0) + hundredths);
    }
  }
  return {
    rows: machines ? rows.map(row => routeMachine(row, machines, locked)) : rows,
    totals: [...hundredthsByDiameter].sort(([left], [right]) => left - right)
      .map(([diameter, hundredths]) => ({ diameter, weightKg: hundredths / 100 })),
  };
}

function reviewedOrderInput(parsed, rows) {
  return { ...parsed, items: rows.map(row => {
    const item = { ...parsed.items[row.index] };
    // The operator-reviewed geometry is authoritative at this point. Keep
    // the source codes for evidence on the document and out of OCR remapping.
    for (const key of ['externalShapeCode', 'externalCode', 'shapeCode', 'rawShapeCode',
      'external_shape_code', 'external_code', 'shape_code', 'raw_shape_code']) delete item[key];
    if (item.source && typeof item.source === 'object') {
      const { externalShapeCode, externalCode, ...source } = item.source;
      item.source = source;
    }
    return {
      ...item, source_item_number: row.mark,
      shape_name: row.sides.length === 1 ? 'straight_bar' : row.shapeCode,
      diameter: row.diameter, quantity: row.quantity, total_length_mm: row.lengthMm,
      sides: row.sides, angles: row.angles,
      segments: row.sides.map((length_mm, i) => ({ length_mm, angle_deg: row.angles[i] ?? null })),
    };
  }) };
}

function ensureIntakeReviewDocumentSchema(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS intake_document_versions (
      intake_id INTEGER NOT NULL REFERENCES intake_log(id) ON DELETE CASCADE,
      version INTEGER NOT NULL,
      parsed_data TEXT NOT NULL,
      locked_at TEXT,
      order_id INTEGER REFERENCES orders(id) ON DELETE SET NULL,
      PRIMARY KEY (intake_id, version)
    );
    CREATE TABLE IF NOT EXISTS intake_document_edits (
      id INTEGER PRIMARY KEY,
      intake_id INTEGER NOT NULL,
      version INTEGER NOT NULL,
      item_index INTEGER NOT NULL,
      before_json TEXT NOT NULL,
      after_json TEXT NOT NULL,
      actor_id TEXT,
      actor_name TEXT NOT NULL,
      reason TEXT NOT NULL,
      edited_at TEXT NOT NULL,
      FOREIGN KEY (intake_id, version) REFERENCES intake_document_versions(intake_id, version) ON DELETE CASCADE
    );
    CREATE INDEX IF NOT EXISTS intake_document_edits_document ON intake_document_edits(intake_id, id);
  `);
}

function parseDocument(data) {
  try {
    const parsed = JSON.parse(data || '{}');
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
  } catch {
    return {};
  }
}

function reviewError(message, statusCode = 422) {
  return Object.assign(new Error(message), { statusCode });
}

function createIntakeReviewDocumentService(db) {
  function current(row) {
    const saved = db.prepare('SELECT * FROM intake_document_versions WHERE intake_id=? ORDER BY version DESC LIMIT 1').get(row.id);
    const externalApproval = row.order_id && (!saved || (saved.version === 1 && !saved.order_id));
    const data = externalApproval ? row.parsed_data : saved?.parsed_data ?? row.parsed_data;
    const locked = Boolean(externalApproval || saved?.locked_at);
    const version = saved?.version ?? 1;
    const latestEdit = db.prepare('SELECT MAX(id) AS id FROM intake_document_edits WHERE intake_id=?').get(row.id).id;
    const machines = listMachines(db);
    const token = createHash('sha256').update(JSON.stringify([version, data, locked, row.order_id, row.status, latestEdit, machines])).digest('hex');
    const parsed = parseDocument(data);
    if (!parsed.source_identity && row.source_system) parsed.source_identity = { source_system: row.source_system, external_id: row.external_id };
    return { parsed, locked, version, token, machines };
  }

  function saveVersion(row, version, parsed, orderId = null) {
    db.prepare(`
      INSERT INTO intake_document_versions (intake_id,version,parsed_data,locked_at,order_id)
      VALUES (?,?,?,?,?)
      ON CONFLICT(intake_id,version) DO UPDATE SET parsed_data=excluded.parsed_data,
        locked_at=excluded.locked_at, order_id=excluded.order_id
      WHERE intake_document_versions.locked_at IS NULL
    `).run(row.id, version, JSON.stringify(parsed), orderId ? new Date().toISOString() : null, orderId);
  }

  function verifyToken(context, token) {
    if (context.token !== token) throw reviewError('גרסת המסמך השתנתה. יש לרענן את המסך ולבדוק את הגרסה העדכנית', 409);
  }

  function detail(row) {
    const context = current(row);
    const { rows, totals } = engineeringReview(context.parsed, context);
    const journal = db.prepare(`
      SELECT version,item_index,actor_name,edited_at,reason,before_json,after_json
      FROM intake_document_edits WHERE intake_id=? ORDER BY id DESC
    `).all(row.id).map(({ before_json, after_json, ...edit }) => ({
      ...edit, before: parseDocument(before_json), after: parseDocument(after_json),
    }));
    return { ...context, rows, totals, journal };
  }

  function edit(row, body, actor) {
    const context = current(row);
    verifyToken(context, body.token);
    if (row.status === 'rejected') throw reviewError('הקליטה נדחתה', 409);
    const index = body.index;
    const item = context.parsed.items?.[index];
    if (!Number.isSafeInteger(index) || index < 0 || !item) throw reviewError('שורת הקליטה לא נמצאה', 404);
    const reason = String(body.reason || '').trim();
    if (!reason || reason.length > 500) throw reviewError('יש להזין סיבה לתיקון באורך של עד חמש מאות תווים');
    const oldRow = toReviewRow(item, index, context.parsed);
    const input = body.values || {};
    if (!Array.isArray(input.sides) || !Array.isArray(input.angles)
        || input.sides.length > 50 || input.angles.length > 49) throw reviewError('יש להזין מידות וזוויות תקינות');
    const values = {
      mark: String(input.mark ?? '').trim().slice(0, 120),
      diameter: number(input.diameter),
      shapeCode: String(input.shapeCode ?? '').trim().slice(0, 100),
      sides: input.sides.map(number), angles: input.angles.map(number),
      quantity: number(input.quantity), lengthMm: number(input.lengthMm),
      acceptCalculatedWeight: input.acceptCalculatedWeight === true,
      preferredMachineId: number(input.preferredMachineId),
      grade: String(input.grade ?? oldRow.grade).trim().slice(0, 80),
      pinDiameterMm: number(input.pinDiameterMm),
      outerDimensions: input.outerDimensions === true,
    };
    if (values.preferredMachineId !== null && values.preferredMachineId !== oldRow.preferredMachineId
        && !context.machines.some(machine => machine.id === values.preferredMachineId)) {
      throw reviewError('המכונה שנבחרה אינה פעילה');
    }
    const fields = EDIT_FIELDS.filter(field => JSON.stringify(oldRow[field]) !== JSON.stringify(values[field]));
    if (!fields.length) throw reviewError('לא הוזן שינוי לשורה');
    const version = context.version + Number(context.locked);
    if (context.locked && row.order_id) saveVersion(row, context.version, context.parsed, row.order_id);
    const patched = {
      ...item,
      intake_review_mark: values.mark,
      item_number: values.mark,
      diameter: values.diameter, diameter_mm: values.diameter,
      externalShapeCode: values.shapeCode, shape_name: values.shapeCode,
      sides: values.sides, angles: values.angles,
      segments: values.sides.map((length_mm, i) => ({ length_mm, angle_deg: values.angles[i] ?? null })),
      quantity: values.quantity, qty: values.quantity,
      total_length_mm: values.lengthMm, length_mm: values.lengthMm, length: values.lengthMm,
      intake_review_calculated_weight: values.acceptCalculatedWeight,
      intake_review_machine_id: values.preferredMachineId,
      material_grade: values.grade, pin_diameter_mm: values.pinDiameterMm,
      dimension_basis: values.outerDimensions ? 'outer' : null,
    };
    if (fields.some(field => ['shapeCode', 'sides', 'angles', 'diameter', 'lengthMm'].includes(field))) {
      delete patched.shapeSnapshot;
      delete patched.shape_snapshot;
      delete patched.shape_id;
      delete patched.shapeId;
      patched.requires_shape_edit = false;
    }
    const parsed = { ...context.parsed, items: context.parsed.items.map((entry, i) => i === index ? patched : entry) };
    saveVersion(row, version, parsed);
    const pick = record => Object.fromEntries(fields.map(field => [field, record[field]]));
    db.prepare(`
      INSERT INTO intake_document_edits
        (intake_id,version,item_index,before_json,after_json,actor_id,actor_name,reason,edited_at)
      VALUES (?,?,?,?,?,?,?,?,?)
    `).run(row.id, version, index, JSON.stringify(pick(oldRow)), JSON.stringify(pick(values)),
      actor.id == null ? null : String(actor.id), actor.name, reason, new Date().toISOString());
    return detail(row);
  }

  function forApproval(row, token) {
    const context = current(row);
    verifyToken(context, token);
    if (row.status === 'rejected') throw reviewError('הקליטה נדחתה', 409);
    if (row.order_id) return context;
    const { rows } = engineeringReview(context.parsed, context);
    const issues = rows.flatMap(item => item.issues.map(issue => `שורה ${item.index + 1} — ${issue}`));
    if (issues.length) throw reviewError(issues.join('\n'));
    const approvedParsed = { ...context.parsed, items: context.parsed.items.map((item, i) => ({
      ...item, intake_review_approved_machine_id: rows[i].machineId, intake_review_approved_machine_name: rows[i].machineName,
    })) };
    return { ...context, approvedParsed, orderInput: reviewedOrderInput(context.parsed, rows),
      assignments: rows.map(row => row.machineId) };
  }

  return { current, detail, edit, forApproval, saveVersion };
}

module.exports = { createIntakeReviewDocumentService, ensureIntakeReviewDocumentSchema, engineeringReview };
