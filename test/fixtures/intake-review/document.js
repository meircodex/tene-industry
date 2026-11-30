'use strict';

// Synthetic examples only. File title, customer, and sender are marked as examples.
const parsed = {
  customer_name: 'לקוח דוגמה',
  subject: 'הזמנת דוגמה',
  from: 'example@example.invalid',
  items: [
    {
      item_number: 'EX-01', diameter: 12, shape_name: '100', sides: [2400], angles: [],
      quantity: 20, total_length_mm: 2400, weight_kg: 42.67, material_grade: 'B500B',
      source_ref: { page: 1, bbox: { x0: 25, y0: 104, x1: 435, y1: 135 }, row_text: 'EX-01 12 100 2400 20' },
    },
    {
      item_number: 'EX-02', diameter: 10, shape_name: 'L', sides: [500, 1300], angles: [90],
      quantity: 30, total_length_mm: 1800, weight_kg: 39,
      source_ref: { page: 1, row_text: 'EX-02 10 L 500 1300 30' },
    },
    {
      item_number: 'EX-03', diameter: 13, shape_name: 'U', sides: [400, 1000, 400], angles: [90, 90],
      quantity: 10, total_length_mm: 1800,
      source_ref: { page: 1, bbox: { x0: 25, y0: 173, x1: 435, y1: 206 }, row_text: 'EX-03 13 U 400 1000 400 10' },
    },
    {
      item_number: 'EX-04', diameter: 16, shape_name: 'X-UNKNOWN', sides: [1200], angles: [],
      quantity: 5, total_length_mm: 1200,
      source_ref: { page: 2, bbox: { x0: 25, y0: 104, x1: 435, y1: 135 }, row_text: 'EX-04 16 X-UNKNOWN 1200 5' },
    },
  ],
};

const inbox = [
  { id: 1, source: 'email', status: 'pending_review', original_filename: 'example-order.pdf', original_mime: 'application/pdf', subject: parsed.subject, sender: parsed.from, created_at: '2026-11-30 08:22:00' },
  { id: 2, source: 'ocr', status: 'pending_review', original_filename: 'example-scan.png', original_mime: 'image/png', created_at: '2026-11-30 08:05:00' },
  { id: 3, source: 'whatsapp_media', status: 'pending_review', original_filename: 'example-whatsapp.jpg', created_at: '2026-11-30 07:48:00' },
  { id: 4, source: 'ocr', status: 'approved', original_filename: 'example-reviewed.pdf', original_mime: 'application/pdf', created_at: '2026-11-30 07:00:00' },
];

const machines = [
  { id: 1, name: 'חיתוך דוגמה', type: 'cutting', minDiameter: 8, maxDiameter: 32, maxLengthMm: 8000, format: 'bvbs-2.0', enabled: true },
  { id: 2, name: 'כיפוף דוגמה', type: 'bending', minDiameter: 8, maxDiameter: 32, maxLengthMm: 8000, format: 'bvbs-3.0', enabled: true },
  { id: 3, name: 'כיפוף נוסף לדוגמה', type: 'bending', minDiameter: 8, maxDiameter: 32, maxLengthMm: 8000, format: 'csv', enabled: true },
];

const samplePaper = `<!doctype html><html lang="en"><meta charset="utf-8">
<style>
@page { size: 460pt 330pt; margin: 0; }
* { box-sizing: border-box; } body { margin: 0; font: 13px Arial, sans-serif; color: #203f60; }
article { padding: 20pt 25pt; break-after: page; } article:last-child { break-after: auto; }
strong { font-size: 17pt; } small { display: block; margin-top: 4pt; }
table { width: 100%; border-collapse: collapse; margin-top: 13pt; }
td, th { text-align: left; padding: 8pt 4pt; border-bottom: 1px solid #bccddc; } th { background: #e7eef3; }
section { margin-top: 16pt; border-top: 1px solid #bccddc; padding-top: 8pt; }
</style>
<article><strong>Example bending schedule · דוגמה</strong><small>EXAMPLE ONLY · Synthetic document</small>
<table><tr><th>Mark</th><th>Diameter</th><th>Shape</th><th>Sides</th><th>Quantity</th><th>Weight</th></tr>
<tr><td>EX-01</td><td>12</td><td>100</td><td>2400</td><td>20</td><td>42.67</td></tr>
<tr><td>EX-02</td><td>10</td><td>L</td><td>500 / 1300</td><td>30</td><td>39.00</td></tr>
<tr><td>EX-03</td><td>13</td><td>U</td><td>400 / 1000 / 400</td><td>10</td><td></td></tr>
</table><section>Source sample · 1 / 2</section></article>
<article><strong>Example bending schedule · דוגמה</strong><small>EXAMPLE ONLY · Synthetic document</small>
<table><tr><th>Mark</th><th>Diameter</th><th>Shape</th><th>Sides</th><th>Quantity</th><th>Weight</th></tr>
<tr><td>EX-04</td><td>16</td><td>X-UNKNOWN</td><td>1200</td><td>5</td><td></td></tr>
</table><section>Source sample · 2 / 2</section></article></html>`;

module.exports = { parsed, inbox, machines, samplePaper };
