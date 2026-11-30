// Intake module – Email, WhatsApp, OCR processing
// Reads orders from multiple channels and normalizes them for the DB
const axios = require('axios');
const fs    = require('fs');
const path  = require('path');
const { parseSteelDocument } = require('./services/steelDocumentParser');
const { extractPdfWordsFromBuffer } = require('./services/pdfWordExtractor');

// ── OCR – Google Cloud Vision ─────────────────────────────────────
async function runOCR(imageBuffer, options = {}) {
  const apiKey = options.apiKey || process.env.GOOGLE_VISION_API_KEY;
  if (!apiKey) throw new Error('GOOGLE_VISION_API_KEY לא מוגדר ב-.env');

  const b64 = imageBuffer.toString('base64');
  const res = await axios.post(
    `https://vision.googleapis.com/v1/images:annotate?key=${apiKey}`,
    {
      requests: [{
        image: { content: b64 },
        features: [
          { type: 'DOCUMENT_TEXT_DETECTION', maxResults: 1 },
        ],
        imageContext: { languageHints: ['he', 'iw', 'en'] },
      }],
    },
    { timeout: 20000 }
  );

  const annotation = res.data.responses[0];
  return {
    fullText: annotation.fullTextAnnotation?.text || '',
    pages:    annotation.fullTextAnnotation?.pages || [],
    rawResponse: annotation,
  };
}

// ── Parse OCR text for order data ────────────────────────────────
// Returns a partial order object extracted from text
function parseOCRText(text) {
  const lines = text.split('\n').map(l => l.trim()).filter(Boolean);
  const result = {
    customerName:    null,
    customerPhone:   null,
    deliveryDate:    null,
    deliveryAddress: null,
    items:           [],
    rawLines:        lines,
  };

  // Phone: look for Israeli phone patterns
  const phoneMatch = text.match(/0[5-9][0-9\-\s]{8,12}/);
  if (phoneMatch) result.customerPhone = phoneMatch[0].replace(/[\s\-]/g, '').slice(0, 10);

  // Date: look for dates DD/MM/YYYY or DD.MM.YYYY
  const dateMatch = text.match(/(\d{1,2})[\/\.\-](\d{1,2})[\/\.\-](2\d{3})/);
  if (dateMatch) {
    const [, d, m, y] = dateMatch;
    result.deliveryDate = `${y}-${m.padStart(2,'0')}-${d.padStart(2,'0')}`;
  }

  // Iron items: look for patterns like "Ø12 × 6000 × 50" or "12mm 6m 100pcs"
  const itemPatterns = [
    // Pattern: diameter length quantity (all on one line)
    /(?:Ø|ø|קוטר\s*)?(\d{1,2})\s*(?:מ"מ|mm)?\s*[×x\*]\s*(\d{3,6})\s*(?:מ"מ|mm|מ'|m)?\s*[×x\*]\s*(\d+)/gi,
    // Pattern: number number number (might be diam/length/qty)
    /^[ \t]*(\d{1,2})[ \t]+(\d{3,6})[ \t]+(\d+)/gm,
  ];

  for (const pattern of itemPatterns) {
    let match;
    pattern.lastIndex = 0;
    while ((match = pattern.exec(text)) !== null) {
      const diameter = Number(match[1]);
      const length   = Number(match[2]);
      const qty      = Number(match[3]);
      if (diameter >= 6 && diameter <= 40 && length >= 100 && qty >= 1) {
        result.items.push({ diameter, length, qty });
      }
    }
  }

  return result;
}

// ── WhatsApp message parser ────────────────────────────────────────
function parseWhatsAppMessage(messageBody) {
  // Try to extract order info from a WhatsApp text message
  const text = messageBody.trim();
  const parsed = parseOCRText(text); // reuse same parser

  // Additional WhatsApp-specific patterns
  const addressMatch = text.match(/(?:כתובת|אתר|בניין)[:\s]+(.+?)(?:\n|$)/i);
  if (addressMatch) parsed.deliveryAddress = addressMatch[1].trim();

  const nameMatch = text.match(/(?:שם|לקוח|חברה)[:\s]+(.+?)(?:\n|$)/i);
  if (nameMatch) parsed.customerName = nameMatch[1].trim();

  return parsed;
}

// ── Send WhatsApp message ─────────────────────────────────────────
async function sendWhatsApp(toPhone, message, cfg) {
  const token   = cfg ? cfg.token : process.env.WHATSAPP_TOKEN;
  const phoneId = cfg ? cfg.phoneId : process.env.WHATSAPP_PHONE_ID;
  if (!token || !phoneId) {
    if (!cfg) console.log('[WhatsApp] Not configured. Would send to', toPhone, ':', message);
    return null;
  }

  const res = await axios.post(
    `https://graph.facebook.com/v18.0/${phoneId}/messages`,
    {
      messaging_product: 'whatsapp',
      to: toPhone.replace(/[^0-9]/g, ''),
      type: 'text',
      text: { body: message },
    },
    {
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      timeout: 10000,
    }
  );
  return res.data;
}

// ── Send WhatsApp order status update ────────────────────────────
async function notifyOrderStatus(customerPhone, orderNum, status) {
  const messages = {
    'בייצור':                `✅ הזמנה ${orderNum} – הייצור החל!`,
    'הושלם – ממתין לאיסוף': `✅ הזמנה ${orderNum} – הייצור הסתיים, ממתין לאיסוף`,
    'בדרך ללקוח':            `🚚 הזמנה ${orderNum} – בדרך אליכם!`,
    'סופק – אושר':           `✅ הזמנה ${orderNum} – סופקה בהצלחה. תודה!`,
    'בוטל':                  `❌ הזמנה ${orderNum} – בוטלה. לפרטים צרו קשר.`,
  };
  const msg = messages[status];
  if (!msg || !customerPhone) return;
  return sendWhatsApp(customerPhone, msg);
}

// ── Gemini email classifier ───────────────────────────────────────
// Returns { is_order, customer_name, customer_phone, delivery_date,
//           delivery_address, notes, items: [{diameter,length,qty,shape,notes}] }
async function classifyEmailWithGemini(text, apiKey) {
  if (!apiKey) return null;
  const prompt = `אתה מערכת ניהול הזמנות למפעל כיפוף ברזל.
קרא את המייל הבא וענה ב-JSON בלבד (ללא הסבר, ללא markdown).

קבע:
1. is_order: האם זו הזמנת ברזל? (true/false)
2. אם כן, חלץ את השדות:
   - customer_name: שם הלקוח / חברה
   - customer_phone: טלפון (ספרות בלבד, ללא מקפים)
   - delivery_date: תאריך אספקה בפורמט YYYY-MM-DD (null אם אין)
   - delivery_address: כתובת אספקה
   - notes: הערות כלליות
   - items: מערך פריטים. כל פריט:
       { "diameter": קוטר במ"מ (מספר), "length": אורך במ"מ (מספר),
         "qty": כמות (מספר), "shape": שם צורה (string, יכול להיות null), "notes": "" }

דוגמה לתגובה תקינה:
{"is_order":true,"customer_name":"אבי כהן","customer_phone":"0521234567",
 "delivery_date":"2025-06-01","delivery_address":"רחוב הרצל 5 תל אביב",
 "notes":"","items":[{"diameter":12,"length":6000,"qty":50,"shape":"U","notes":""}]}

אם אינה הזמנה: {"is_order":false}

המייל:
${text.slice(0, 3000)}`;

  try {
    const resp = await axios.post(
      `https://generativelanguage.googleapis.com/v1beta/models/gemini-2.0-flash-lite:generateContent?key=${apiKey}`,
      { contents: [{ parts: [{ text: prompt }] }],
        generationConfig: { temperature: 0.1, maxOutputTokens: 1024 } },
      { headers: { 'Content-Type': 'application/json' }, timeout: 20000 }
    );
    let raw = resp.data?.candidates?.[0]?.content?.parts?.[0]?.text || '{}';
    raw = raw.replace(/```json\s*/gi, '').replace(/```\s*/g, '').trim();
    return JSON.parse(raw);
  } catch (err) {
    console.error('[Gemini] שגיאת סיווג מייל:', err.message);
    return null;
  }
}

const EMAIL_ATTACHMENT_MAX = 10 * 1024 * 1024;
const EMAIL_ATTACHMENT_TYPES = new Map([
  ['application/pdf', 'pdf'], ['image/png', 'png'], ['image/jpeg', 'jpg'], ['image/webp', 'webp'],
]);

function attachmentParts(node) {
  if (!node) return [];
  if (Array.isArray(node.childNodes) && node.childNodes.length) return node.childNodes.flatMap(attachmentParts);
  if (!node.part || !EMAIL_ATTACHMENT_TYPES.has(node.type)
      || !(node.disposition === 'attachment' || node.dispositionParameters?.filename || node.parameters?.name)) return [];
  return [node];
}

async function downloadEmailDocuments(client, uid, parts, visionKey) {
  if (parts.length > 10) throw new Error('מספר הקבצים המצורפים חורג ממגבלת הקליטה');
  const documents = [];
  for (const part of parts) {
    if (part.size > EMAIL_ATTACHMENT_MAX) throw new Error('קובץ מצורף חורג ממגבלת הקליטה');
    const { meta, content } = await client.download(String(uid), part.part, { uid: true, maxBytes: EMAIL_ATTACHMENT_MAX + 1 });
    const chunks = [];
    let size = 0;
    for await (const chunk of content) {
      size += chunk.length;
      if (size > EMAIL_ATTACHMENT_MAX) throw new Error('קובץ מצורף חורג ממגבלת הקליטה');
      chunks.push(chunk);
    }
    if (!size) throw new Error('קובץ מצורף ריק');
    const file = Buffer.concat(chunks);
    const fileName = String(meta.filename || part.dispositionParameters?.filename || part.parameters?.name
      || 'attachment.' + EMAIL_ATTACHMENT_TYPES.get(part.type)).split(/[\\/]/).pop().replace(/[\u0000-\u001f\u007f]/g, '').slice(0, 240);
    const isPdf = part.type === 'application/pdf';
    let text = '';
    let parsed = {};
    try {
      const recognized = isPdf ? await extractPdfWordsFromBuffer(file) : visionKey ? await runOCR(file, { apiKey: visionKey }) : null;
      if (recognized) {
        text = recognized.fullText;
        const document = parseSteelDocument({ text, pages: recognized.pages, fileName });
        parsed = document.items.length ? document : parseOCRText(text);
      }
    } catch {
      // Keep the original available for manual review if extraction fails.
    }
    documents.push({ part: part.part, type: part.type, fileName, text, parsed,
      dataUrl: `data:${part.type};base64,${file.toString('base64')}` });
  }
  return documents;
}

// ── Email polling ─────────────────────────────────────────────────
// cfg: { host, user, pass, port, geminiKey, reportFailures }
async function pollEmail(db, cfg = {}) {
  const host = cfg.host || process.env.EMAIL_IMAP_HOST;
  const user = cfg.user || process.env.EMAIL_IMAP_USER;
  const pass = cfg.pass || process.env.EMAIL_IMAP_PASS;
  const port = Number(cfg.port || process.env.EMAIL_IMAP_PORT || 993);
  const geminiKey = cfg.geminiKey || process.env.GEMINI_API_KEY;

  if (!host || !user || !pass) {
    console.log('[Email] IMAP לא מוגדר');
    return [];
  }

  let ImapFlow;
  try { ImapFlow = require('imapflow'); } catch { console.log('[Email] imapflow לא מותקן'); return []; }

  const client = new ImapFlow.ImapFlow({
    host, port, secure: true, auth: { user, pass }, logger: false,
  });

  const results = [];
  let connected = false;
  try {
    await client.connect();
    connected = true;
    const lock = await client.getMailboxLock(cfg.folder || 'INBOX');
    try {
      const since = new Date(Date.now() - 86400000); // last 24h
      const byUid = cfg.channelId ? { uid: true } : undefined;
      const msgs  = await client.search({ seen: false, since }, byUid);

      for (const uid of msgs.slice(0, 10)) {
        const msg = await client.fetchOne(uid, cfg.channelId
          ? { source: { start: 0, maxLength: 16384 }, envelope: true, bodyStructure: true }
          : { source: true, envelope: true }, byUid);
        if (!msg?.source) continue;
        const source = msg.source.toString('utf-8');

        // Extract plain text body
        const textMatch = source.match(/Content-Type: text\/plain[\s\S]*?\r\n\r\n([\s\S]*?)(?:\r\n--|\r\n\r\n--)/i);
        const bodyText  = (textMatch ? textMatch[1] : source).slice(0, 3000);

        const from    = msg.envelope?.from?.[0]?.address || '';
        const subject = msg.envelope?.subject || '';

        const externalId = String(msg.envelope?.messageId || JSON.stringify([cfg.folder || 'INBOX', String(client.mailbox?.uidValidity ?? ''), uid]));
        const parts = cfg.channelId ? attachmentParts(msg.bodyStructure) : [];
        if (parts.length) {
          const docs = await downloadEmailDocuments(client, uid, parts, cfg.visionKey);
          const sourceSystem = 'imap:' + cfg.channelId;
          const stored = db.transaction(() => docs.flatMap(doc => {
            const parsed = { ...doc.parsed, from, subject, source: 'email' };
            const outcome = db.prepare(`INSERT INTO intake_log
              (source,source_system,external_id,raw_content,parsed_data,original_filename,original_mime,original_data_url,status)
              VALUES ('email',?,?,?,?,?,?,?,'pending_review') ON CONFLICT DO NOTHING`)
              .run(sourceSystem, JSON.stringify([externalId, doc.part]), (doc.text || bodyText).slice(0, 3000),
                JSON.stringify(parsed), doc.fileName, doc.type, doc.dataUrl);
            return outcome.changes ? [parsed] : [];
          })).immediate();
          results.push(...stored);
          await client.messageFlagsAdd(uid, ['\\Seen'], byUid);
          continue;
        }

        // Classify with Gemini
        const gemini = await classifyEmailWithGemini(`נושא: ${subject}\n\n${bodyText}`, geminiKey);

        if (cfg.reportFailures && typeof gemini?.is_order !== 'boolean') {
          throw new Error('סיווג הודעת הדואר נכשל. ההודעה נשארה בתיבה לסקירה');
        }
        if (!gemini || !gemini.is_order) {
          // Not an order — mark as seen and skip
          await client.messageFlagsAdd(uid, ['\\Seen'], byUid);
          console.log(`[Email] לא הזמנה: "${subject}" מ-${from}`);
          continue;
        }

        // It's an order → save to intake_log as pending_review
        const parsed = { ...gemini, from, subject, source: 'email' };
        if (cfg.channelId) {
          const saved = db.prepare(`INSERT INTO intake_log (source,source_system,external_id,raw_content,parsed_data,status)
            VALUES ('email',?,?,?,?,'pending_review') ON CONFLICT DO NOTHING`)
            .run('imap:' + cfg.channelId, externalId, bodyText, JSON.stringify(parsed));
          if (saved.changes) results.push(parsed);
        } else {
          db.prepare(`INSERT INTO intake_log (source, raw_content, parsed_data, status) VALUES (?,?,?,?)`)
            .run('email', bodyText, JSON.stringify(parsed), 'pending_review');
          results.push(parsed);
        }

        await client.messageFlagsAdd(uid, ['\\Seen'], byUid);
        if (!cfg.channelId) console.log(`[Email] הזמנה זוהתה: "${subject}" מ-${from}`);
      }
    } finally {
      lock.release();
    }
  } catch (err) {
    if (!cfg.channelId) console.error('[Email] שגיאה:', err.message);
    if (cfg.reportFailures) throw err;
  } finally {
    if (connected) await client.logout().catch(error => {
      if (!cfg.channelId) console.error('[Email] שגיאת ניתוק:', error.message);
    });
  }
  return results;
}

module.exports = { runOCR, parseOCRText, parseWhatsAppMessage, sendWhatsApp, notifyOrderStatus, pollEmail };
