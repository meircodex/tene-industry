'use strict';

const { rebarKgPerMeter, intakeWeightHundredths } = require('./weights');

function checksum(prefix) {
  return 96 - ([...prefix].reduce((sum, character) => sum + character.charCodeAt(0), 0) % 32);
}

function parseLinearGeometry(fields) {
  if (!fields.length || fields.length % 2) return null;
  const sides = [];
  const angles = [];
  for (let i = 0; i < fields.length; i += 2) {
    const length = /^l(\d+)$/.exec(fields[i]);
    const turn = /^w(-?\d+)$/.exec(fields[i + 1]);
    if (!length || !turn || Number(length[1]) <= 0 || Math.abs(Number(turn[1])) > 180) return null;
    sides.push(Number(length[1]));
    angles.push(Number(turn[1]));
  }
  if (angles.pop() !== 0) return null;
  return { sides, angles };
}

function readNumber(value) {
  return /^-?\d+(?:[.,]\d+)?$/.test(value) ? Number(value.replace(',', '.')) : NaN;
}

function parseBF2D(line) {
  const [, first, ...fields] = line.split('@');
  const item = { project: first.startsWith('Hj') ? first.slice(2) : '' };

  // שדות הגיאומטריה והמחברים יכולים להשתמש שוב במפתחות מהכותרת.
  const blockStart = fields.findIndex(field => /^[A-Z]/.test(field));
  const headerFields = blockStart < 0 ? fields : fields.slice(0, blockStart);
  const firstBlock = fields[blockStart];
  if (firstBlock && /^[GMA]/.test(firstBlock) &&
      !/^Gl[\d.,]+@w0@C\d+@$/.test(fields.slice(blockStart).join('@'))) {
    item.shape_code = 'BF2D';
  }
  if (firstBlock?.startsWith('G')) {
    const geometry = [firstBlock.slice(1)];
    for (const field of fields.slice(blockStart + 1)) {
      if (/^[A-Z]/.test(field) || field === '') break;
      geometry.push(field);
    }
    Object.assign(item, parseLinearGeometry(geometry));
  }
  const check = /^(.*@C)(\d+)@$/.exec(line);
  if (check) item.checksum_valid = checksum(check[1]) === Number(check[2]);

  for (const field of headerFields) {
    const value = field.slice(1);
    switch (field[0]) {
      case 'j': item.project = value; break;
      case 'p': item.mark = value; break;
      case 'l': item.total_length = readNumber(value); break;
      case 'n': item.quantity = readNumber(value); break;
      case 'd': item.diameter = readNumber(value); break;
      case 'g': item.grade = value; break;
      case 'r': item.drawing = value; break;
      case 'i': item.revision = value; break;
      case 'e': item.declared_weight_per_unit = readNumber(value); break;
      case 's': item.pin_diameter_mm = readNumber(value); break;
    }
  }

  return item;
}

/**
 * פרסר BVBS — פורמט תקני גרמני/ישראלי לקבצי כיפוף ברזל.
 * מקור: routes/bvbs.js — הועבר לכאן כדי שיהיה שייך למודול הפלדה.
 */
function parseBVBSLine(line) {
  line = line.trim();
  if (line.startsWith('BF2D@H')) return withWeights(parseBF2D(line));
  if (!line.startsWith('@')) return null;

  const item = {};
  const parts = line.split('^');

  for (const part of parts) {
    if (!part || part === '!' || part.startsWith('@')) continue;

    const m = part.match(/^([a-zA-Z]+)(.+)$/);
    if (!m) {
      // בלוק גיאומטריה [A 500 B 1800 ...]
      const geoM = part.match(/\[([^\]]+)\]/);
      if (geoM) {
        const legs = [];
        const tokens = geoM[1].trim().split(/\s+/);
        for (let i = 0; i < tokens.length - 1; i += 2) {
          const label = tokens[i];
          const len = parseFloat(tokens[i + 1]);
          if (!isNaN(len)) legs.push({ label, length: len });
        }
        item.legs  = legs;
        item.sides = legs.map(l => l.length);
      }
      continue;
    }

    const [, key, val] = m;
    switch (key.toLowerCase()) {
      case 'd':  item.diameter     = readNumber(val); break;
      case 'l':  item.total_length = readNumber(val); break;
      case 'n':  item.mark         = val; break;
      case 'p':  item.quantity     = readNumber(val); break;
      case 'a':  item.shape_code   = val; break;
      case 'r':
        item.grade_code = val;
        item.grade = val === '1' ? 'B500B' : val === '2' ? 'B500C' : 'B500B';
        break;
      case 'w':
        if (!item.angles) item.angles = [];
        item.angles.push(parseFloat(val));
        break;
    }
  }

  return withWeights(item);
}

function withWeights(item) {
  if (!Number.isFinite(item.diameter) || item.diameter <= 0 ||
      !Number.isFinite(item.total_length) || item.total_length <= 0 ||
      !Number.isSafeInteger(item.quantity) || item.quantity <= 0) return null;

  const kgPerM = rebarKgPerMeter(item.diameter);
  item.weight_per_unit = (item.total_length / 1000) * kgPerM;
  item.total_weight    = item.weight_per_unit * item.quantity;
  const hundredths = intakeWeightHundredths({ diameter: item.diameter, lengthMm: item.total_length, quantity: item.quantity });
  if (hundredths !== null && item.checksum_valid !== undefined) item.calculated_weight_kg = hundredths / 100;
  return Number.isFinite(item.total_weight) && item.total_weight > 0 ? item : null;
}

function parseBVBS(content) {
  const lines = content.split(/\r?\n/);
  const items = [];
  const header = {};

  for (const line of lines) {
    const t = line.trim();
    if (!t) continue;

    if (t.startsWith('@1') || t.startsWith('@2')) {
      const parts = t.split('^');
      for (const p of parts) {
        const m = p.match(/^([A-Za-z]+)(.+)$/);
        if (!m) continue;
        if (m[1].toLowerCase() === 'bs') header.project  = m[2];
        if (m[1].toLowerCase() === 'kd') header.customer = m[2];
        if (m[1].toLowerCase() === 'da') header.date     = m[2];
      }
      continue;
    }

    const item = parseBVBSLine(t);
    if (item) {
      if (item.project && !header.project) header.project = item.project;
      delete item.project;
      items.push(item);
    }
  }

  return {
    header,
    items,
    total_weight: items.reduce((s, i) => s + i.total_weight, 0),
  };
}

function validateExportRow(row) {
  const weight = intakeWeightHundredths(row);
  if (weight === null) throw new RangeError('קוטר, אורך או כמות אינם תקינים לייצוא');
  if (!Array.isArray(row.sides) || !row.sides.length || row.sides.some(side => !Number.isFinite(side) || side <= 0)
      || !Array.isArray(row.angles) || row.angles.length !== row.sides.length - 1
      || row.angles.some(angle => !Number.isFinite(angle) || Math.abs(angle) > 360)) {
    throw new RangeError('מידות הצורה או הזוויות אינן תקינות לייצוא');
  }
  return weight;
}

function asciiField(value) {
  const field = String(value ?? '');
  if (/[^\x20-\x7e]|@/.test(field)) throw new RangeError('שדות הטקסט ב־BVBS חייבים להכיל תווי ASCII וללא סימן @');
  return field;
}

function exportBVBS(rows, { version } = {}) {
  if (!['2.0', '3.0'].includes(version)) throw new RangeError('גרסת ייצוא המכונה אינה נתמכת');
  if (!Array.isArray(rows) || !rows.length) throw new RangeError('אין שורות לייצוא');
  return rows.map(row => {
    validateExportRow(row);
    if (!Number.isSafeInteger(row.lengthMm) || row.sides.some(side => !Number.isSafeInteger(side))
      || row.angles.some(angle => !Number.isInteger(angle) || Math.abs(angle) > 180)) {
      throw new RangeError('ייצוא BVBS מחייב אורכים וזוויות במספרים שלמים');
    }
    if (!row.mark || !row.grade) throw new RangeError('יש להשלים סימון ודרגת פלדה לייצוא BVBS');
    const bent = row.sides.length > 1;
    if (bent && (row.dimensionBasis !== 'outer' || !Number.isSafeInteger(row.pinDiameterMm) || row.pinDiameterMm <= 0)) {
      throw new RangeError('למוט מכופף יש לאשר מידות חיצוניות ולהשלים קוטר פין');
    }
    if (row.geometryType !== undefined && row.geometryType !== 'bar2d') throw new RangeError('הגיאומטריה אינה נתמכת בייצוא BF2D');
    // BVBS 2.0 and 3.0 share this BF2D syntax. The 3.0 additions for
    // couplers and threads are outside the supported linear-bar subset.
    const singleKg = (row.lengthMm / 1000) * (row.diameter ** 2 / 162);
    const fields = [
      'BF2D', 'Hj' + asciiField(row.project), 'r' + asciiField(row.drawing), 'i' + asciiField(row.revision),
      'p' + asciiField(row.mark), 'l' + row.lengthMm, 'n' + row.quantity,
      'e' + Number(singleKg.toFixed(8)), 'd' + row.diameter, 'g' + asciiField(row.grade),
      's' + (bent ? row.pinDiameterMm : 0), 'v',
      ...row.sides.flatMap((side, i) => [(i === 0 ? 'G' : '') + 'l' + side, 'w' + (row.angles[i] ?? 0)]),
      'C',
    ];
    const prefix = fields.join('@');
    return prefix + checksum(prefix) + '@\r\n';
  }).join('');
}

function csvText(value) {
  const text = String(value ?? '');
  const safe = /^[\s]*[=+@-]/.test(text) ? "'" + text : text;
  if (/[\r\n\u0000]/.test(safe)) throw new RangeError('סימון או קוד צורה מכילים תו שאינו נתמך בייצוא');
  return '"' + safe.replaceAll('"', '""') + '"';
}

function exportMachineBatch(rows, format) {
  if (format === 'bvbs-2.0' || format === 'bvbs-3.0') {
    return { content: exportBVBS(rows, { version: format.slice(5) }), extension: 'abs', contentType: 'application/octet-stream' };
  }
  if (format !== 'csv') throw new RangeError('פורמט ייצוא המכונה אינו נתמך');
  if (!Array.isArray(rows) || !rows.length) throw new RangeError('אין שורות לייצוא');
  const header = 'mark,shape_code,diameter_mm,quantity,length_mm,weight_kg,sides_mm,angles_deg';
  const records = rows.map(row => {
    const weight = validateExportRow(row);
    if (!row.mark || !row.shapeCode) throw new RangeError('יש להשלים סימון וקוד צורה לייצוא');
    return [csvText(row.mark), csvText(row.shapeCode), row.diameter, row.quantity, row.lengthMm,
      (weight / 100).toFixed(2), csvText(row.sides.join(';')), '"' + row.angles.join(';') + '"'].join(',');
  });
  return { content: [header, ...records, ''].join('\r\n'), extension: 'csv', contentType: 'text/csv; charset=utf-8' };
}

module.exports = { parseBVBS, parseBVBSLine, exportBVBS, exportMachineBatch, checksum };
