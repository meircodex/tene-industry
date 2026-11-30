const assert = require('node:assert/strict');
const test = require('node:test');
const Database = require('better-sqlite3');
const express = require('express');
const multer = require('multer');
const { createHmac } = require('node:crypto');

const { ensureCoreSchema } = require('../db/coreSchema');
const { runCoreMigrations } = require('../db/startup');
const intake = require('../intake');
const industry = require('../modules/steel-rebar');
const { requireAnyRole } = require('../permissions');
const createIntakeReviewRouter = require('../routes/intakeReview');
const intakeWorkflow = require('../services/intakeWorkflow');
const { createOrderFactory } = require('../services/orders');
const { parseSteelDocument } = require('../services/steelDocumentParser');
const { pages } = require('./fixtures/order105-tassa-pdf-words.json');
const { parsed: exampleReview, machines: exampleMachines } = require('./fixtures/intake-review/document');
const { readProductionQueueItems } = require('../services/productionQueue');
const { ensureMachineRegistry } = require('../services/machineRegistry');
const { createWorkerCardActivityService } = require('../services/workerCardActivity');
const { ensureAuthSchema } = require('../auth-core');
const { saveMachine } = require('../services/intakeConfiguration');
const createIntakeConfigurationRouter = require('../routes/intakeConfiguration');
const createIntakeChannelsRouter = require('../routes/intakeChannels');
const createBvbsRouter = require('../routes/bvbs');

const { items: documentItems } = parseSteelDocument({ pages, fileName: 'order105.pdf' });
const firstItem = documentItems.find(item => item.item_number === '1');
const tenthItem = documentItems.find(item => item.item_number === '10');
const parsedOrder = { customer_name: 'עשוש', items: [firstItem, tenthItem] };

async function setup(t, { aiEnabled = false, channelIntake = intake } = {}) {
  const db = new Database(':memory:');
  // The schema emits a line for every migration on a fresh database.
  const migrationLog = t.mock.method(console, 'log', () => {});
  try {
    ensureCoreSchema(db);
    runCoreMigrations(db);
    ensureMachineRegistry(db);
    ensureAuthSchema(db);
    createWorkerCardActivityService({ db });
  } finally {
    migrationLog.mock.restore();
  }

  const events = [];
  const { createOrderFromPayload, calcWeightPerUnit } = createOrderFactory(db, {
    industry,
    generateOrderNum: () => '105',
  });
  const app = express();
  app.use(express.json({ verify: (req, _res, bytes) => { req.rawBody = bytes; } }));
  let role = 'office';
  app.use((req, res, next) => {
    if (role) req.auth = { role, username: role, sub: role };
    next();
  });
  app.use('/api', createIntakeReviewRouter({
    db,
    requireAnyRole,
    createOrderFromPayload,
    intake,
    intakeWorkflow,
    wsBroadcast: (...event) => events.push(event),
    auditLog: (...args) => db.prepare(`INSERT INTO audit_log
      (entity_type,entity_id,entity_ref,action,field_name,old_value,new_value,notes,user_id,user_name)
      VALUES (?,?,?,?,?,?,?,?,?,?)`).run(...args),
    enrichIntakeRow: row => ({ ...row, parsed: JSON.parse(row.parsed_data || '{}') }),
    intakeToOrderPayload: (parsed, source, customerOverride, rawContent) =>
      intakeWorkflow.buildIntakeOrderPayload(parsed, { source, customerOverride, rawContent, calcWeightPerUnit }),
  }));
  app.use('/api', createIntakeConfigurationRouter({ db, requireAnyRole }));
  app.use('/api', createIntakeChannelsRouter({
    db, requireAnyRole, INTAKE_AI_ENABLED: aiEnabled, intake: channelIntake,
    webhookLimiter: (_req, _res, next) => next(), verifyWhatsAppSignature: (_req, res) => res.sendStatus(401),
    wsBroadcast: (...event) => events.push(event), getSetting: () => 'example-only',
  }));
  app.use('/api', createBvbsRouter({
    db, requireAnyRole, upload: multer(), industry,
    generateOrderNum: () => 'EX-REF', wsBroadcast: (...event) => events.push(event),
  }));
  const server = await new Promise(resolve => {
    const listener = app.listen(0, '127.0.0.1', () => resolve(listener));
  });
  t.after(async () => {
    await new Promise(resolve => server.close(resolve));
    db.close();
  });

  function request(path, method = 'GET', data, headers = {}) {
    const options = data === undefined ? { method } : {
      method,
      headers: { 'Content-Type': 'application/json', ...headers },
      body: JSON.stringify(data),
    };
    const base = path.startsWith('/bvbs/') ? '/api' : '/api/intake';
    return fetch(`http://127.0.0.1:${server.address().port}${base}${path}`, options);
  }

  function addIntake(parsed = parsedOrder, { status = 'pending_review', sourceId = '105', createdAt = '2026-10-19T09:00:00Z' } = {}) {
    return db.prepare(`INSERT INTO intake_log (source, source_system, external_id, parsed_data, status, created_at)
      VALUES ('ocr', 'tassa', ?, ?, ?, ?)`).run(sourceId, JSON.stringify(parsed), status, createdAt).lastInsertRowid;
  }

  return { db, events, request, addIntake, setRole: nextRole => { role = nextRole; } };
}

async function expectJson(response, status) {
  assert.equal(response.status, status, response.ok ? response.url : await response.clone().text());
  return response.json();
}

test('יומן הקליטה ממיין רשומות, מסנן לפי סטטוס ומחייב הרשאה', async t => {
  const { request, addIntake, setRole } = await setup(t);
  const first = addIntake();
  const second = addIntake(parsedOrder, {
    status: 'rejected', sourceId: null, createdAt: '2026-10-19T10:00:00Z',
  });
  const log = await expectJson(await request('/log'), 200);
  assert.deepEqual(log.map(row => row.id), [second, first]);
  assert.equal(log[0].parsed.items[0].quantity, 51);
  const pending = await expectJson(await request('/log?status=pending_review'), 200);
  assert.deepEqual(pending.map(row => row.id), [first]);

  const actions = [
    ['/log', 'GET'], ['/order-review-tasks', 'GET'], ['/parse-text', 'POST'],
    ['/shape-mappings', 'GET'], ['/shape-mappings', 'POST'], ['/shape-mappings/1', 'DELETE'],
    ...['approve', 'draft', 'reject', 'order-review'].map(action => [`/${first}/${action}`, 'POST']),
  ];
  for (const [role, expectedStatus] of [[null, 401], ['production', 403]]) {
    setRole(role);
    for (const [path, method] of actions) {
      assert.equal((await request(path, method)).status, expectedStatus, `${method} ${path}`);
    }
  }
});

test('מנהל בלבד מנהל כמה ערוצי דוגמה ומכונות, וסודות נשמרים כהפניות בלבד', async t => {
  const { db, request, setRole } = await setup(t);
  const config = '/configuration';
  const exampleMail = { name: 'תיבת דוגמה', type: 'imap', host: 'mail.example.invalid', port: 993,
    user: 'example@example.invalid', folder: 'EXAMPLE', passwordRef: 'INTAKE_CHANNEL_EXAMPLE_MAIL', enabled: true };
  assert.equal((await request(config)).status, 403);
  assert.equal((await request(config + '/channels', 'POST', exampleMail)).status, 403);
  setRole('admin');
  await expectJson(await request(config + '/channels', 'POST', { ...exampleMail, passwordRef: 'example-raw-password' }), 422);
  const first = await expectJson(await request(config + '/channels', 'POST', exampleMail), 200);
  const second = await expectJson(await request(config + '/channels', 'POST', { ...exampleMail, user: 'two@example.invalid' }), 200);
  assert.notEqual(first.id, second.id);
  await expectJson(await request(config + '/channels', 'POST', exampleMail), 409);
  const cfg = db.prepare('SELECT config_json FROM intake_channels WHERE id=?').get(first.id).config_json;
  assert.match(cfg, /INTAKE_CHANNEL_EXAMPLE_MAIL/);
  assert.equal(Object.hasOwn(first, 'passwordRef'), false);
  const updated = await expectJson(await request(config + '/channels/' + first.id, 'PATCH', {
    ...first, name: 'תיבה מושבתת לדוגמה', enabled: false,
  }), 200);
  assert.equal(updated.enabled, false);
  assert.equal(db.prepare('SELECT config_json FROM intake_channels WHERE id=?').get(first.id).config_json, cfg);
  await expectJson(await request(config + '/channels/' + second.id, 'DELETE'), 200);
  assert.equal(db.prepare('SELECT config_json FROM intake_channels WHERE id=?').get(second.id).config_json, '{}');
  await expectJson(await request('/email/poll', 'POST', {}), 501);

  const machine = await expectJson(await request(config + '/machines', 'POST', exampleMachines[0]), 200);
  await expectJson(await request(config + '/machines', 'POST', { ...exampleMachines[1], format: 'unspecified' }), 422);
  await expectJson(await request(config + '/machines', 'POST', { ...exampleMachines[1], minDiameter: 13 }), 422);
  const disabled = await expectJson(await request(config + '/machines/' + machine.id, 'PATCH', {
    ...machine, format: 'csv', enabled: false,
  }), 200);
  assert.equal(disabled.format, 'csv');
  assert.equal(disabled.enabled, false);
  assert.ok(db.prepare('SELECT retired_at FROM machines WHERE id=?').get(machine.id).retired_at);
  const listing = await expectJson(await request(config), 200);
  assert.deepEqual(listing.channels.map(channel => channel.id), [first.id]);
  assert.deepEqual(listing.machines, [disabled]);
  assert.equal(JSON.stringify(listing).includes('INTAKE_CHANNEL_EXAMPLE_MAIL'), false);
});

test('בדיקת דואר משתמשת בכמה תיבות פעילות, ווואטסאפ משייך הודעות לפי מספר וחתימה', async t => {
  const fake = {
    ...intake, pollEmail: t.mock.fn(async () => []), sendWhatsApp: t.mock.fn(async () => {}),
  };
  const { db, request, setRole } = await setup(t, { aiEnabled: true, channelIntake: fake });
  const exampleEnv = {
    INTAKE_CHANNEL_TEST_IMAP: 'synthetic-imap-credential', INTAKE_CHANNEL_TEST_WA1_SECRET: 'synthetic-wa-one',
    INTAKE_CHANNEL_TEST_WA2_SECRET: 'synthetic-wa-two', INTAKE_CHANNEL_TEST_WA_TOKEN: 'synthetic-token',
    INTAKE_CHANNEL_TEST_WA_VERIFY: 'synthetic-verify',
  };
  for (const [name, value] of Object.entries(exampleEnv)) {
    process.env[name] = value;
    t.after(() => { delete process.env[name]; });
  }
  setRole('admin');
  const channels = '/configuration/channels';
  for (const [index, enabled] of [true, true, false].entries()) {
    await expectJson(await request(channels, 'POST', { name: 'תיבת דוגמה ' + index, enabled,
      type: 'imap', host: 'mail.example.invalid', port: 993, user: 'example' + index + '@example.invalid',
      folder: 'EXAMPLE', passwordRef: 'INTAKE_CHANNEL_TEST_IMAP',
    }), 200);
  }
  const poll = await expectJson(await request('/email/poll', 'POST', {}), 200);
  assert.deepEqual([poll.configured, poll.missing, poll.failed], [true, 0, 0]);
  assert.equal(fake.pollEmail.mock.callCount(), 2);
  assert.deepEqual(fake.pollEmail.mock.calls.map(call => call.arguments[1].user), ['example0@example.invalid', 'example1@example.invalid']);
  for (const index of [1, 2]) {
    await expectJson(await request(channels, 'POST', { name: 'וואטסאפ דוגמה ' + index, enabled: true,
      type: 'whatsapp', phoneId: '1000' + index, number: '+1202555010' + index,
      accessTokenRef: 'INTAKE_CHANNEL_TEST_WA_TOKEN', verifyTokenRef: 'INTAKE_CHANNEL_TEST_WA_VERIFY',
      appSecretRef: 'INTAKE_CHANNEL_TEST_WA' + index + '_SECRET',
    }), 200);
  }
  const incoming = index => ({ metadata: { phone_number_id: '1000' + index }, messages: [
    { from: '12025550109', id: 'example-message-' + index, type: 'image' },
  ] });
  const body = { entry: [{ changes: [1, 2].map(index => ({ value: incoming(index) })) }] };
  assert.equal((await request('/whatsapp', 'POST', body)).status, 403);
  const challenge = await request('/whatsapp?hub.mode=subscribe&hub.verify_token=synthetic-verify&hub.challenge=example-only');
  assert.equal(await challenge.text(), 'example-only');
  for (const secret of ['synthetic-wa-one', 'synthetic-wa-two']) {
    const signature = 'sha256=' + createHmac('sha256', secret).update(JSON.stringify(body)).digest('hex');
    assert.equal((await request('/whatsapp', 'POST', body, { 'x-hub-signature-256': signature })).status, 200);
  }
  assert.deepEqual(db.prepare('SELECT source,status FROM intake_log ORDER BY id').all(),
    [1, 2].map(() => ({ source: 'whatsapp_media', status: 'pending_review' })));
  assert.deepEqual(fake.sendWhatsApp.mock.calls.map(call => call.arguments[2].phoneId), ['10001', '10002']);
});

test('ייצוא לפי מכונה כולל שני פרופילי BVBS, ייבוא חוזר, CSV, ובחירה ידנית', async t => {
  const { db, request, addIntake } = await setup(t);
  const [cut, bend, csv] = exampleMachines.map(machine => saveMachine(db, null, machine));
  const straight = exampleReview.items[0];
  const bent = { ...exampleReview.items[1], weight_kg: null, material_grade: 'B500B', dimension_basis: 'outer', pin_diameter_mm: 40 };
  const id = addIntake({ ...exampleReview, items: [straight, bent] }, { sourceId: 'example-export' });
  const reviewUrl = '/' + id + '/review-document';
  const url = machine => '/bvbs/intake/' + id + '/machines/' + machine.id;
  const detail = await expectJson(await request(reviewUrl), 200);
  assert.deepEqual(detail.rows.map(row => row.machineId), [cut.id, bend.id]);
  for (const [index, machine] of [cut, bend].entries()) {
    const response = await request(url(machine));
    assert.equal(response.status, 200, await response.clone().text());
    assert.match(response.headers.get('content-disposition'), /\.abs/);
    const abs = await response.text();
    assert.match(abs, /^[\x20-\x7e]+\r\n$/);
    const [record] = industry.parseBVBS(abs).items;
    const source = detail.rows[index];
    assert.equal(record.checksum_valid, true);
    assert.equal(record.diameter, source.diameter);
    assert.equal(record.total_length, source.lengthMm);
    assert.equal(record.quantity, source.quantity);
    assert.equal(record.calculated_weight_kg, source.weightKg);
    assert.ok(Math.abs(record.declared_weight_per_unit * record.quantity - source.weightKg) <= 0.005);
    assert.deepEqual(record.sides, source.sides);
    assert.deepEqual(record.angles, source.angles);
  }
  const switched = await expectJson(await request(reviewUrl, 'POST', { token: detail.token, index: 1,
    values: { ...detail.rows[1], preferredMachineId: csv.id }, reason: 'העברה למכונת דוגמה אחרת',
  }), 200);
  assert.equal(switched.rows[1].machineId, csv.id);
  assert.deepEqual(switched.journal[0].after, { preferredMachineId: csv.id });
  const response = await request(url(csv));
  assert.equal(response.status, 200);
  assert.match(response.headers.get('content-disposition'), /\.csv/);
  assert.match(await response.text(), /"EX-02","L",10,30,1800,33\.33,"500;1300","90"/);
  await expectJson(await request(url(bend)), 422);
  saveMachine(db, csv.id, { ...csv, enabled: false });
  await expectJson(await request(url(csv)), 404);
  assert.match((await (await request(reviewUrl)).json()).rows[1].issues[0], /המכונה שנבחרה אינה זמינה/);
});

test('מסך הבדיקה שומר תיקון, חוסם אישור לא תקין ומעביר גרסה מאושרת לתור הקיים פעם אחת', async t => {
  const { db, events, request, addIntake, setRole } = await setup(t);
  for (const machine of exampleMachines) saveMachine(db, null, machine);
  const draft = { ...exampleReview, items: [{ ...exampleReview.items[0], diameter: 13, weight_kg: null }] };
  const id = addIntake(draft, { sourceId: 'example-only' });
  const path = '/' + id + '/review-document';
  const approval = '/' + id + '/approve';
  const inbox = await expectJson(await request('/review-documents'), 200);
  assert.equal(inbox[0].subject, exampleReview.subject);
  assert.equal(Object.hasOwn(inbox[0], 'original_data_url'), false);
  const initial = await expectJson(await request(path), 200);
  assert.equal(initial.version, 1);
  assert.equal(initial.canSendToProduction, false);
  assert.match(initial.rows[0].issues[0], /קוטר/);
  setRole('manager');
  await expectJson(await request(approval, 'POST', { reviewToken: initial.token }), 422);
  assert.equal(readProductionQueueItems(db).length, 0);

  setRole('office');
  const correction = { token: initial.token, index: 0, values: { ...initial.rows[0], diameter: 12 }, reason: 'תיקון קוטר בדוגמה' };
  const revised = await expectJson(await request(path, 'POST', correction), 200);
  assert.deepEqual(revised.rows[0].issues, []);
  assert.equal(revised.version, 1);
  assert.deepEqual(revised.journal[0].before, { diameter: 13 });
  assert.deepEqual(revised.journal[0].after, { diameter: 12 });
  assert.equal(revised.journal[0].actor_name, 'office');
  assert.equal(revised.journal[0].reason, correction.reason);
  assert.ok(revised.journal[0].edited_at);
  await expectJson(await request(path, 'POST', correction), 409);
  await expectJson(await request(approval, 'POST', { reviewToken: revised.token }), 403);

  setRole('manager');
  const submitted = await expectJson(await request(approval, 'POST', { reviewToken: revised.token }), 200);
  const duplicate = await expectJson(await request(approval, 'POST', { reviewToken: revised.token }), 200);
  assert.equal(duplicate.alreadyApproved, true);
  assert.equal(submitted.orderId, duplicate.orderId);
  assert.equal(db.prepare('SELECT COUNT(*) AS count FROM orders').get().count, 1);
  const queued = readProductionQueueItems(db);
  assert.equal(queued.length, 1);
  assert.equal(queued[0].order_id, submitted.orderId);
  assert.equal(queued[0].quantity, 20);
  assert.equal(queued[0].machine, exampleMachines[0].name);
  assert.equal(queued[0].machine_id, 1);
  assert.deepEqual(events.map(([event]) => event), ['new_order', 'order_status']);
  const locked = await expectJson(await request(path), 200);
  assert.equal(locked.locked, true);
  assert.equal(locked.version, 1);
  assert.equal(locked.orderId, submitted.orderId);
  const next = await expectJson(await request(path, 'POST', {
    token: locked.token, index: 0, values: { ...locked.rows[0], quantity: 22 }, reason: 'עדכון כמות בדוגמה',
  }), 200);
  assert.equal(next.version, 2);
  assert.equal(next.locked, false);
  assert.equal(next.journal[0].version, 2);
  const versions = db.prepare('SELECT * FROM intake_document_versions ORDER BY version').all();
  assert.ok(versions[0].locked_at);
  assert.equal(JSON.parse(versions[0].parsed_data).items[0].quantity, 20);
  assert.equal(JSON.parse(versions[1].parsed_data).items[0].quantity, 22);
  assert.equal(readProductionQueueItems(db)[0].quantity, 20);
  await expectJson(await request(approval, 'POST', { reviewToken: next.token }), 409);
});

test('שמירת טיוטה, אישור חוזר ודחייה שומרים על קישור ההזמנה', async t => {
  const { db, events, request, addIntake } = await setup(t);
  const incomplete = { ...firstItem, quantity: null, qty: null };
  const id = addIntake({ ...parsedOrder, items: [incomplete] });
  const rejectId = addIntake(parsedOrder, { sourceId: null });
  for (const action of ['approve', 'draft', 'reject', 'order-review']) {
    await expectJson(await request(`/999/${action}`, 'POST'), 404);
  }
  const validation = await expectJson(await request(`/${id}/approve`, 'POST'), 422);
  assert.ok(validation.errors.some(error => error.field === 'quantity'));
  assert.equal(db.prepare('SELECT COUNT(*) AS count FROM orders').get().count, 0);

  const draft = await expectJson(await request(`/${id}/draft`, 'POST', { parsed_data: parsedOrder }), 200);
  const readIntake = db.prepare('SELECT status, order_id, parsed_data FROM intake_log WHERE id=?');
  assert.equal(readIntake.get(id).status, 'pending_review');
  assert.equal(readIntake.get(id).order_id, null);
  assert.deepEqual(JSON.parse(readIntake.get(id).parsed_data), draft.parsed);
  assert.ok(db.prepare('SELECT id FROM intake_training_examples WHERE title=?').get(`Intake correction #${id}`));
  await expectJson(await request(`/${id}/order-review`, 'POST'), 409);

  const [approved, replay] = await Promise.all([
    request(`/${id}/approve`, 'POST'),
    request(`/${id}/approve`, 'POST'),
  ]).then(responses => Promise.all(responses.map(response => expectJson(response, 200))));
  assert.equal(approved.orderNum, '105');
  assert.equal(replay.orderId, approved.orderId);
  assert.equal([approved, replay].filter(result => result.alreadyApproved).length, 1);
  assert.deepEqual(events, [['new_order', { orderNum: '105', orderId: approved.orderId }]]);
  assert.equal(db.prepare('SELECT COUNT(*) AS count FROM orders').get().count, 1);
  assert.deepEqual(db.prepare('SELECT quantity, total_length_mm FROM items ORDER BY id').all(), [
    { quantity: 51, total_length_mm: 6900 }, { quantity: 51, total_length_mm: 10700 },
  ]);

  const approvedRow = readIntake.get(id);
  assert.equal(approvedRow.status, 'approved');
  await expectJson(await request(`/${id}/draft`, 'POST', { parsed_data: { items: [] } }), 409);
  await expectJson(await request(`/${id}/reject`, 'POST'), 409);
  assert.deepEqual(readIntake.get(id), approvedRow);
  await expectJson(await request(`/${rejectId}/reject`, 'POST'), 200);
  assert.equal(readIntake.get(rejectId).status, 'rejected');
});

test('משימות בקרת הזמנה משחזרות שורות ומעדכנות אותן לפי מזהה פריט', async t => {
  const { db, request, addIntake, setRole } = await setup(t);
  const id = addIntake();
  setRole('manager');
  const { orderId } = await expectJson(await request(`/${id}/approve`, 'POST'), 200);
  const [first, tenth] = db.prepare('SELECT id FROM items WHERE order_id=? ORDER BY id').all(orderId);
  db.prepare("UPDATE items SET review_status='pending' WHERE order_id=?").run(orderId);
  db.prepare("UPDATE intake_log SET parsed_data='null' WHERE id=?").run(id);

  const tasks = await expectJson(await request('/order-review-tasks'), 200);
  assert.equal(tasks.length, 1);
  const [task] = tasks;
  assert.equal(task.order_num, '105');
  assert.equal(task.post_order_review, true);
  assert.equal(task.review_count, 2);
  assert.deepEqual(task.review_items.map(item => item.id), [first.id, tenth.id]);
  assert.deepEqual(task.parsed.items.map(item => [item.item_id, item.item_number, item.total_length_mm]), [
    [first.id, 1, 6900], [tenth.id, 2, 10700],
  ]);
  assert.deepEqual(task.parsed.items[0].segments.map(segment => segment.length_mm), [200, 6700]);

  const [firstParsed, tenthParsed] = task.parsed.items;
  const reviewed = await expectJson(await request(`/${id}/order-review`, 'POST', {
    parsed_data: { items: [
      { ...tenthParsed, operator_review_status: 'missing' },
      { ...firstParsed, operator_review_status: 'accepted' },
      { ...firstParsed, item_id: 999, operator_review_status: 'accepted' },
    ] },
  }), 200);
  assert.deepEqual(reviewed.parsed.items.slice(0, 2).map(item => [item.item_id, item.operator_review_status]), [
    [tenth.id, 'missing'], [first.id, 'accepted'],
  ]);
  assert.deepEqual(db.prepare('SELECT review_status FROM items ORDER BY id').pluck().all(), ['approved', 'missing']);
  assert.equal(db.prepare("SELECT COUNT(*) AS count FROM intake_training_examples WHERE title LIKE 'Intake row approval%'").get().count, 1);

  const remaining = await expectJson(await request('/order-review-tasks'), 200);
  assert.deepEqual(remaining[0].review_items.map(item => item.id), [tenth.id]);
  await expectJson(await request(`/${id}/order-review`, 'POST', {
    parsed_data: { items: [{ ...tenthParsed, operator_review_status: 'accepted' }] },
  }), 200);
  assert.deepEqual(await expectJson(await request('/order-review-tasks'), 200), []);
});

test('קליטה מטקסט שומרת שורות בעברית ומזהה מקור כפול', async t => {
  const { db, request } = await setup(t);
  const item = documentItems.find(row => row.item_number === '3');
  const itemLine = `${item.diameter} ${item.total_length_mm} ${item.quantity}`;
  const text = `לקוח: עשוש\nאתר: תקרה\n${itemLine}`;
  const input = { text, source: 'whatsapp', source_system: ' TASSA ', external_id: '105' };

  await expectJson(await request('/parse-text', 'POST'), 400);
  await expectJson(await request('/parse-text', 'POST', { text: '' }), 400);
  const result = await expectJson(await request('/parse-text', 'POST', input), 200);
  assert.equal(result.item_count, 1);
  assert.equal(result.parsed.customerName, 'עשוש');
  assert.equal(result.parsed.deliveryAddress, 'תקרה');
  assert.equal(result.parsed.source, 'whatsapp');
  assert.equal(result.parsed.items[0].length, 8200);
  assert.deepEqual(db.prepare('SELECT source_system, external_id, raw_content, status FROM intake_log WHERE id=?').get(result.id), {
    source_system: 'tassa', external_id: '105', raw_content: text, status: 'pending_review',
  });
  const duplicate = await expectJson(await request('/parse-text', 'POST', input), 409);
  assert.equal(duplicate.conflict.existingId, result.id);

  // Re-enter the same printed values with indentation and a separate incomplete line.
  const manual = await expectJson(await request('/parse-text', 'POST', {
    text: `  ${itemLine}\n14\n9600 51\nØ14 × 9600 × 51`,
  }), 200);
  assert.equal(manual.parsed.source, 'manual');
  assert.deepEqual(manual.parsed.items.map(({ diameter, length, qty }) => ({ diameter, length, qty })), [
    { diameter: 14, length: 9600, qty: 51 },
    { diameter: 14, length: 8200, qty: 76 },
  ]);
  assert.equal(db.prepare('SELECT COUNT(*) AS count FROM intake_log').get().count, 2);
});

test('מיפוי צורות מנרמל קודים, מעדכן מיפוי קיים ומגביל מחיקה', async t => {
  const { db, request, setRole } = await setup(t);
  const path = '/shape-mappings';
  const catalog = await expectJson(await request(path), 200);
  assert.deepEqual(catalog.learned, []);
  const builtin = catalog.builtin.find(mapping => mapping.sourceSystem === 'TASSA' && mapping.externalCode === '103');
  assert.equal(builtin.internalShapeCode, 'closed_stirrup_rect_hook');

  await expectJson(await request(path, 'POST', {}), 400);
  const input = { sourceSystem: ' tassa ', externalCode: ' 103 ', label: '  חישוק סגור  ' };
  await expectJson(await request(path, 'POST', { ...input, internalShapeCode: '105' }), 422);
  const created = await expectJson(await request(path, 'POST', { ...input, internalShapeCode: builtin.internalShapeCode }), 200);
  assert.deepEqual(created.mapping, {
    source_system: 'TASSA', external_code: '103', shape_type: 'closed_stirrup', internal_shape_code: builtin.internalShapeCode,
  });
  const { learned: [mapping] } = await expectJson(await request(path), 200);
  assert.equal(mapping.label, 'חישוק סגור');

  const rename = { ...input, label: 'חישוק מלבני', internalShapeCode: builtin.internalShapeCode };
  await expectJson(await request(path, 'POST', rename), 200);
  const { learned } = await expectJson(await request(path), 200);
  assert.deepEqual(learned.map(entry => [entry.id, entry.label]), [[mapping.id, 'חישוק מלבני']]);

  const mappingPath = `${path}/${mapping.id}`;
  await expectJson(await request(mappingPath, 'DELETE'), 403);
  setRole('admin');
  await expectJson(await request(mappingPath, 'DELETE'), 200);
  await expectJson(await request(mappingPath, 'DELETE'), 404);
  assert.equal(db.prepare('SELECT active FROM external_shape_mappings WHERE id=?').get(mapping.id).active, 0);
  const after = await expectJson(await request(path), 200);
  assert.deepEqual(after.learned, []);
  assert.deepEqual(after.builtin, catalog.builtin);
});
