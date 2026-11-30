'use strict';

const { ensureMachineRegistry } = require('./machineRegistry');
const { VALID_DIAMETERS } = require('../modules/steel-rebar/weights');

const MACHINE_TYPES = Object.freeze(['bending', 'cutting', 'mesh', 'pile']);
const MACHINE_FORMATS = Object.freeze(['bvbs-2.0', 'bvbs-3.0', 'csv']);

function ensureIntakeConfigurationSchema(db) {
  ensureMachineRegistry(db);
  db.exec(`
    CREATE TABLE IF NOT EXISTS intake_channels (
      id INTEGER PRIMARY KEY, name TEXT NOT NULL, type TEXT NOT NULL CHECK(type IN ('imap','whatsapp')),
      connection_key TEXT NOT NULL, config_json TEXT NOT NULL,
      enabled INTEGER NOT NULL CHECK(enabled IN (0,1)), deleted_at TEXT
    );
    CREATE UNIQUE INDEX IF NOT EXISTS intake_live_channel_identity ON intake_channels(type,connection_key)
      WHERE deleted_at IS NULL;
    CREATE TABLE IF NOT EXISTS intake_machine_profiles (
      machine_id INTEGER PRIMARY KEY REFERENCES machines(id),
      type TEXT NOT NULL CHECK(type IN ('bending','cutting','mesh','pile')),
      min_diameter REAL NOT NULL, max_diameter REAL NOT NULL, max_length_mm INTEGER NOT NULL,
      export_format TEXT NOT NULL CHECK(export_format IN ('bvbs-2.0','bvbs-3.0','csv')),
      enabled INTEGER NOT NULL CHECK(enabled IN (0,1))
    );
  `);
}

function invalid(message, statusCode = 422) {
  throw Object.assign(new Error(message), { statusCode });
}

function text(value, limit, message) {
  if (typeof value !== 'string' || !value.trim() || value.length > limit || /[\u0000-\u001f\u007f]/.test(value)) invalid(message);
  return value.trim();
}

function enableValue(value) {
  if (typeof value !== 'boolean') invalid('יש לבחור אם ההגדרה פעילה');
  return Number(value);
}

function positiveInteger(value) {
  if (typeof value !== 'number' && (typeof value !== 'string' || !/^\d+$/.test(value))) return NaN;
  const numeric = Number(value);
  return Number.isSafeInteger(numeric) && numeric > 0 ? numeric : NaN;
}

function secretReference(input, stored, field) {
  const value = input[field] || stored[field];
  if (typeof value !== 'string' || !/^INTAKE_CHANNEL_[A-Z0-9_]{1,64}$/.test(value)) {
    invalid('יש להזין שם של משתנה סביבה ייעודי לכל פרט חיבור סודי');
  }
  return value;
}

function publicChannel(row) {
  const config = JSON.parse(row.config_json);
  const { passwordRef, accessTokenRef, verifyTokenRef, appSecretRef, ...connection } = config;
  return { id: row.id, name: row.name, type: row.type, enabled: !!row.enabled, ...connection };
}

function listChannels(db) {
  return db.prepare('SELECT * FROM intake_channels WHERE deleted_at IS NULL ORDER BY id').all().map(publicChannel);
}

function saveChannel(db, id, input) {
  return db.transaction(() => {
    const old = id == null ? null : db.prepare('SELECT * FROM intake_channels WHERE id=? AND deleted_at IS NULL').get(id);
    if (id != null && !old) invalid('ערוץ הקליטה לא נמצא', 404);
    const stored = old ? JSON.parse(old.config_json) : {};
    const name = text(input.name, 120, 'יש להזין שם תצוגה לערוץ');
    const type = input.type;
    if (!['imap', 'whatsapp'].includes(type) || (old && old.type !== type)) invalid('יש לבחור סוג ערוץ תקין');
    const enabled = enableValue(input.enabled);
    let config;
    let key;
    if (type === 'imap') {
      const host = text(input.host, 253, 'יש להזין שם שרת דואר תקין').toLowerCase();
      const user = text(input.user, 254, 'יש להזין משתמש דואר');
      const folder = text(input.folder || 'INBOX', 180, 'יש להזין שם תיקיית דואר תקין');
      const port = positiveInteger(input.port);
      if (!/^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)*$/i.test(host)
          || !Number.isInteger(port) || port < 1 || port > 65535) invalid('כתובת או פורט של שרת הדואר אינם תקינים');
      config = { host, user, folder, port, passwordRef: secretReference(input, stored, 'passwordRef') };
      key = JSON.stringify([host, port, user, folder]);
    } else {
      const phoneId = text(input.phoneId, 32, 'יש להזין מזהה מספר של וואטסאפ');
      if (!/^\d{3,32}$/.test(phoneId)) invalid('מזהה מספר וואטסאפ חייב להכיל ספרות בלבד');
      const number = text(input.number, 16, 'יש להזין מספר וואטסאפ בינלאומי');
      if (!/^\+[1-9]\d{6,14}$/.test(number)) invalid('יש להזין מספר עם קידומת מדינה');
      config = { phoneId, number };
      for (const field of ['accessTokenRef', 'verifyTokenRef', 'appSecretRef']) config[field] = secretReference(input, stored, field);
      key = phoneId;
    }
    const existing = db.prepare('SELECT id FROM intake_channels WHERE type=? AND connection_key=? AND deleted_at IS NULL').get(type, key);
    if (existing && existing.id !== id) invalid('ערוץ עם פרטי החיבור האלה כבר קיים', 409);
    const json = JSON.stringify(config);
    if (old) db.prepare('UPDATE intake_channels SET name=?,connection_key=?,config_json=?,enabled=? WHERE id=?').run(name, key, json, enabled, id);
    else id = db.prepare('INSERT INTO intake_channels (name,type,connection_key,config_json,enabled) VALUES (?,?,?,?,?)')
      .run(name, type, key, json, enabled).lastInsertRowid;
    return publicChannel({ id, name, type, config_json: json, enabled });
  }).immediate();
}

function deleteChannel(db, id) {
  const removed = db.prepare(`UPDATE intake_channels SET enabled=0, deleted_at=CURRENT_TIMESTAMP, config_json='{}', connection_key=''
    WHERE id=? AND deleted_at IS NULL`).run(id);
  if (!removed.changes) invalid('ערוץ הקליטה לא נמצא', 404);
}

function configuredChannels(db, type) {
  const all = db.prepare('SELECT id,enabled,deleted_at,config_json FROM intake_channels WHERE type=? ORDER BY id').all(type);
  return all.length ? all.filter(row => row.enabled && !row.deleted_at)
    .map(row => ({ id: row.id, ...JSON.parse(row.config_json) })) : null;
}

function listMachines(db, includeDisabled = false) {
  return db.prepare(`
    SELECT m.id, m.name, p.type, p.min_diameter AS minDiameter, p.max_diameter AS maxDiameter,
      p.max_length_mm AS maxLengthMm, p.export_format AS format, p.enabled
    FROM intake_machine_profiles p JOIN machines m ON m.id=p.machine_id
    WHERE ? OR (p.enabled=1 AND m.retired_at IS NULL)
    ORDER BY m.id`).all(Number(includeDisabled)).map(row => ({ ...row, enabled: !!row.enabled }));
}

function saveMachine(db, id, input) {
  const name = text(input.name, 80, 'יש להזין שם מכונה');
  const { type, format } = input;
  const [minDiameter, maxDiameter] = [input.minDiameter, input.maxDiameter].map(Number);
  const maxLengthMm = positiveInteger(input.maxLengthMm);
  const enabled = enableValue(input.enabled);
  if (!MACHINE_TYPES.includes(type)) invalid('סוג המכונה אינו תקין');
  if (!MACHINE_FORMATS.includes(format)) invalid('פורמט הייצוא אינו נתמך');
  if (!VALID_DIAMETERS.includes(minDiameter) || !VALID_DIAMETERS.includes(maxDiameter) || maxDiameter < minDiameter) invalid('טווח הקטרים אינו תקין');
  if (!Number.isSafeInteger(maxLengthMm) || maxLengthMm <= 0) invalid('יש להזין אורך מרבי שלם וחיובי');
  return db.transaction(() => {
    const known = db.prepare('SELECT id,retired_at FROM machines WHERE lower(name)=lower(?)').get(name);
    const adopt = id == null && known && !known.retired_at
      && !db.prepare('SELECT 1 FROM intake_machine_profiles WHERE machine_id=?').get(known.id);
    if (adopt) id = known.id;
    else if (known && known.id !== id) invalid('שם המכונה כבר קיים', 409);
    if (id == null) {
      id = db.prepare(`INSERT INTO machines (name,label,conn_mode,tcp_host,rtu_port,status,retired_at)
        VALUES (?,?,'disabled',NULL,NULL,'לא מחובר',CASE WHEN ? THEN NULL ELSE CURRENT_TIMESTAMP END)`).run(name, name, enabled).lastInsertRowid;
    } else {
      if (!adopt && !db.prepare('SELECT 1 FROM intake_machine_profiles WHERE machine_id=?').get(id)) invalid('המכונה לא נמצאה', 404);
      db.prepare(`UPDATE machines SET name=?,label=?,retired_at=CASE WHEN ? THEN NULL ELSE COALESCE(retired_at,CURRENT_TIMESTAMP) END WHERE id=?`)
        .run(name, name, enabled, id);
    }
    db.prepare(`INSERT INTO intake_machine_profiles
      (machine_id,type,min_diameter,max_diameter,max_length_mm,export_format,enabled) VALUES (?,?,?,?,?,?,?)
      ON CONFLICT(machine_id) DO UPDATE SET type=excluded.type,min_diameter=excluded.min_diameter,
        max_diameter=excluded.max_diameter,max_length_mm=excluded.max_length_mm,export_format=excluded.export_format,enabled=excluded.enabled`)
      .run(id, type, minDiameter, maxDiameter, maxLengthMm, format, enabled);
    return { id, name, type, minDiameter, maxDiameter, maxLengthMm, format, enabled: !!enabled };
  }).immediate();
}

async function pollConfiguredEmail(db, intake, channels, { geminiKey, visionKey } = {}) {
  const results = [];
  let missing = 0;
  let failed = 0;
  for (const channel of channels) {
    const pass = process.env[channel.passwordRef];
    if (!pass) { missing++; continue; }
    try {
      results.push(...await intake.pollEmail(db, {
        host: channel.host, user: channel.user, pass, port: channel.port, folder: channel.folder,
        channelId: channel.id, geminiKey, visionKey, reportFailures: true,
      }));
    } catch { failed++; }
  }
  return { results, missing, failed };
}

module.exports = {
  ensureIntakeConfigurationSchema, listChannels, saveChannel, deleteChannel, configuredChannels,
  listMachines, saveMachine, pollConfiguredEmail,
};
