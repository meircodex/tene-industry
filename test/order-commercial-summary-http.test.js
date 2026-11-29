'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tene-commercial-summary-http-'));
process.env.NODE_ENV = 'test';
process.env.JWT_SECRET = 'commercial-summary-test-secret';
process.env.BCRYPT_ROUNDS = '4';
process.env.DB_PATH = path.join(tmpDir, 'commercial-summary.db');
process.env.BACKUP_DIR = path.join(tmpDir, 'backups');

const { closeServer, db, server } = require('../server');
const { hashPin } = require('../auth-core');

let baseUrl;

async function request(pathname, options = {}) {
  return fetch(`${baseUrl}${pathname}`, options);
}

test('order API, A4 and delivery certificate share the computed commercial summary', async (t) => {
  const pinHash = hashPin('1234', 4);
  db.prepare(`INSERT INTO users (username,display_name,role,pin,pin_hash,active,password_changed_at) VALUES ('summary-office','Summary Office','office','1234',?,1,?)`)
    .run(pinHash, new Date().toISOString());
  const customerId = db.prepare("INSERT INTO customers (name,phone) VALUES ('Summary customer','0500000000')").run().lastInsertRowid;
  const orderId = db.prepare("INSERT INTO orders (order_num,customer_id,channel,status,total_weight) VALUES ('SUMMARY-HTTP-1',?,'משרד','ממתין',10)").run(customerId).lastInsertRowid;
  const palletId = db.prepare('INSERT INTO pallets (order_id,pallet_num,total_weight) VALUES (?,1,10)').run(orderId).lastInsertRowid;
  db.prepare(`INSERT INTO items (pallet_id,order_id,shape_name,diameter,segments,total_length_mm,quantity,total_weight,note,status) VALUES (?,?,'מוט מכופף',12,?,5000,4,10,'נוסף ידנית, בעורך הצורות','ממתין')`)
    .run(palletId, orderId, JSON.stringify([{ length_mm: 1000, angle_deg: 90 }, { length_mm: 4000, angle_deg: null }]));

  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  baseUrl = `http://127.0.0.1:${server.address().port}`;
  t.after(async () => {
    await new Promise(resolve => closeServer(resolve));
    db.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  const login = await request('/api/auth/login', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ username: 'summary-office', pin: '1234' }),
  });
  assert.equal(login.status, 200);
  const { access_token: accessToken } = await login.json();
  const headers = { Authorization: `Bearer ${accessToken}` };

  const orderResponse = await request(`/api/orders/${orderId}`, { headers });
  assert.equal(orderResponse.status, 200);
  const order = await orderResponse.json();
  assert.equal(order.commercial_summary.version, 'ORDER_COMMERCIAL_SUMMARY_V1');
  assert.equal(order.commercial_summary.calculation, 'computed_on_read');
  assert.equal(order.commercial_summary.lines.find(line => line.key === 'cutting_kg').value, 10);
  assert.equal(order.commercial_summary.lines.find(line => line.key === 'bending_kg').value, 10);
  const materialLine = order.commercial_summary.lines.find(line => line.key === 'processed_rebar_kg');
  assert.equal(materialLine.label, 'ברזל');
  assert.equal(materialLine.value, 10);
  assert.equal(materialLine.contributors[0].material_source, 'straight');
  assert.equal(materialLine.contributors[0].material_source_basis, 'default_processed_rebar');
  assert.equal(Object.hasOwn(order.commercial_summary.lines.find(line => line.key === 'cutting_kg'), 'units'), false);

  const a4Response = await request(`/api/orders/${orderId}/print-a4`, { headers });
  assert.equal(a4Response.status, 200);
  const a4 = await a4Response.text();
  assert.match(a4, /data-commercial-summary-line="cutting_kg"/);
  assert.match(a4, /<td>ברזל<\/td><td>10\.00 קג<\/td>/);
  assert.match(a4, /<td>חיתוך<\/td><td>10\.00 קג<\/td>/);
  assert.doesNotMatch(a4, /חיתוך<\/td><td>[^<]*יח/);
  assert.doesNotMatch(a4, /נוסף ידנית/);

  const thaiA4Response = await request(`/api/orders/${orderId}/print-a4?lang=th`, { headers });
  assert.equal(thaiA4Response.status, 200);
  const thaiA4 = await thaiA4Response.text();
  assert.match(thaiA4, /<html lang="th" dir="ltr">/);
  assert.match(thaiA4, /ใบสั่งผลิต – ดัดเหล็กเสริม/);
  assert.match(thaiA4, /<td>เหล็กเส้นแปรรูป<\/td><td>10\.00 กก\.<\/td>/);
  assert.match(thaiA4, /<td>ตัด<\/td><td>10\.00 กก\.<\/td>/);
  assert.match(thaiA4, /Noto Sans Thai/);
  assert.doesNotMatch(thaiA4, /טופס ייצור – כיפוף ברזל/);

  const deliveryResponse = await request(`/api/orders/${orderId}/delivery-certificate?waste3=0`, { headers });
  const delivery = await deliveryResponse.text();
  assert.equal(deliveryResponse.status, 200, delivery);
  assert.match(delivery, /data-commercial-summary-line="cutting_kg"/);
  assert.match(delivery, /ברזל:<\/span><span class="sum-val">10\.00/);
  assert.match(delivery, /חיתוך:<\/span><span class="sum-val">10\.00/);
  assert.doesNotMatch(delivery, /חיתוך:<\/span><span class="sum-val">[^<]*יח/);

  await t.test('legacy builtin hoop policies are consistent in order, A4 and delivery without rewriting items', async () => {
    const hoopOrderId = db.prepare("INSERT INTO orders (order_num,customer_id,channel,status,total_weight) VALUES ('LEGACY-HOOP-SUMMARY',?,'משרד','ממתין',63)").run(customerId).lastInsertRowid;
    const hoopPalletId = db.prepare('INSERT INTO pallets (order_id,pallet_num,total_weight) VALUES (?,1,63)').run(hoopOrderId).lastInsertRowid;
    for (const [index, sides] of [[150,340,1290,340,1290,150], [150,240,1240,240,1240,150], [100,290,390,290,390,100]].entries()) {
      const snapshot = {
        family: 'bars', shapeType: 's10',
        catalogIdentity: { source: 'builtin', id: 's10', itemCode: '10', version: 1 },
        billingPolicy: { version: 1, lines: ['material_by_steel_type','cutting_kg','bending_kg'], cuttingMode: 'always' },
        data: { sides, angles: [90,90,90,90,90], diameter: 10 },
      };
      const segments = sides.map((length_mm, index) => ({ length_mm, angle_deg: index < 5 ? 90 : 0 }));
      db.prepare(`INSERT INTO items (pallet_id,order_id,shape_name,diameter,segments,total_length_mm,quantity,total_weight,status,shape_snapshot_json) VALUES (?,?,'צורה 10',10,?,?,26,?,'ממתין',?)`)
        .run(hoopPalletId, hoopOrderId, JSON.stringify(segments), sides.reduce((sum,n)=>sum+n,0), 20+index, JSON.stringify(snapshot));
    }
    const savedBefore = db.prepare('SELECT * FROM items WHERE order_id=? ORDER BY id').all(hoopOrderId);
    const response = await request(`/api/orders/${hoopOrderId}`, { headers });
    assert.equal(response.status, 200);
    const body = await response.json();
    assert.equal(body.commercial_summary.lines.find(line=>line.key==='hoops_units').value, 78);
    assert.equal(body.commercial_summary.material_weight_kg, 63);
    for (const route of ['print-a4', 'delivery-certificate?waste3=0']) {
      const printed = await request(`/api/orders/${hoopOrderId}/${route}`, { headers });
      assert.equal(printed.status, 200);
      const html = await printed.text();
      assert.match(html, /data-commercial-summary-line="hoops_units"/);
      assert.match(html, /עיבוד חישוקים/);
      const hoopMarkup = html.match(/data-commercial-summary-line="hoops_units"[\s\S]{0,300}/)?.[0] || '';
      assert.match(hoopMarkup, /78(?:\.00)?\s*(?:יח|&#1497;)/);
    }
    assert.deepEqual(db.prepare('SELECT * FROM items WHERE order_id=? ORDER BY id').all(hoopOrderId), savedBefore);
  });
});

test('order summary drilldown opens only on double-click and contributor navigation also requires double-click', () => {
  const html = fs.readFileSync(path.join(__dirname, '..', 'public', 'orders.html'), 'utf8');
  assert.match(html, /ondblclick="openCommercialBreakdown\(event,/);
  assert.match(html, /ondblclick="focusCommercialContributor\(event,/);
  assert.doesNotMatch(html, /onclick="openCommercialBreakdown\(event,/);
  assert.doesNotMatch(html, /onclick="focusCommercialContributor\(event,/);
  assert.match(html, /לחיצה כפולה על שורה מציגה את הכרטיסים/);
  assert.match(html, /מקור משוער לפי קוטר, צורה ואורך/);
  assert.match(html, /מקור שנבחר במפורש/);
});
