const { Router } = require('express');
const { createHmac, timingSafeEqual } = require('node:crypto');
const { configuredChannels, pollConfiguredEmail } = require('../services/intakeConfiguration');
const { findSourceIdentityDuplicate, normalizeSourceIdentity } = require('../services/importSourceIdentity');

function required(name, value) {
  if (value === undefined || value === null) throw new Error(`routes/intakeChannels missing dependency: ${name}`);
  return value;
}

module.exports = function createIntakeChannelsRouter(deps) {
  const router = Router();
  const db = required('db', deps.db);
  const requireAnyRole = required('requireAnyRole', deps.requireAnyRole);
  const INTAKE_AI_ENABLED = required('INTAKE_AI_ENABLED', deps.INTAKE_AI_ENABLED);
  const intake = required('intake', deps.intake);
  const webhookLimiter = required('webhookLimiter', deps.webhookLimiter);
  const verifyWhatsAppSignature = required('verifyWhatsAppSignature', deps.verifyWhatsAppSignature);
  const wsBroadcast = required('wsBroadcast', deps.wsBroadcast);
  const getSetting = deps.getSetting || (key => process.env[key]);

  function equalSecret(value, expected) {
    if (typeof value !== 'string' || typeof expected !== 'string' || !expected) return false;
    const left = Buffer.from(value);
    const right = Buffer.from(expected);
    return left.length === right.length && timingSafeEqual(left, right);
  }

  function verifyIncomingWhatsApp(req, res, next) {
    const channels = configuredChannels(db, 'whatsapp');
    if (channels === null) return verifyWhatsAppSignature(req, res, next);
    const rawBody = req.rawBody || Buffer.from(JSON.stringify(req.body || {}));
    const signature = String(req.headers['x-hub-signature-256'] || '');
    req.whatsAppChannels = new Map(channels.flatMap(channel => {
      const secret = process.env[channel.appSecretRef];
      if (!secret) return [];
      const expected = 'sha256=' + createHmac('sha256', secret).update(rawBody).digest('hex');
      return equalSecret(signature, expected) ? [[channel.phoneId, channel]] : [];
    }));
    return req.whatsAppChannels.size ? next() : res.sendStatus(403);
  }

  router.get('/intake/whatsapp', webhookLimiter, (req, res) => {
    const channels = configuredChannels(db, 'whatsapp');
    const references = channels === null ? ['WHATSAPP_VERIFY_TOKEN'] : channels.map(channel => channel.verifyTokenRef);
    const valid = references.some(reference => equalSecret(req.query['hub.verify_token'], process.env[reference]));
    if (req.query['hub.mode'] === 'subscribe' && valid) res.send(req.query['hub.challenge']);
    else res.sendStatus(403);
  });

  router.post('/intake/whatsapp', webhookLimiter, verifyIncomingWhatsApp, async (req, res) => {
    res.sendStatus(200);
    try {
      const entries = (req.body?.entry || []).flatMap(entry => (entry.changes || []).map(change => change.value));
      for (const entry of entries) {
        const channel = req.whatsAppChannels?.get(String(entry?.metadata?.phone_number_id || ''));
        if (req.whatsAppChannels && !channel) continue;
        for (const msg of entry?.messages || []) {
          const identity = normalizeSourceIdentity({ source_system: 'whatsapp', external_id: msg.id }, 'whatsapp');
          if (findSourceIdentityDuplicate(db, 'intake_log', identity)) continue;
          const fromPhone = msg.from;
          if (msg.type === 'image' || msg.type === 'document') {
            // Media stays in manual review until the OCR stage is enabled.
            const attachment = msg[msg.type];
            db.prepare(`INSERT INTO intake_log (source,source_system,external_id,raw_content,original_filename,original_mime,status)
              VALUES (?,?,?,?,?,?,?)`)
              .run('whatsapp_media', identity?.source_system || null, identity?.external_id || null, `media:${msg.type} from:${fromPhone}`,
                typeof attachment?.filename === 'string' ? attachment.filename.slice(0, 240) : null,
                typeof attachment?.mime_type === 'string' ? attachment.mime_type.slice(0, 100) : null, 'pending_review');
            const sender = channel ? { token: process.env[channel.accessTokenRef], phoneId: channel.phoneId } : undefined;
            try { await intake.sendWhatsApp(fromPhone, 'קיבלנו את התמונה, ניצור קשר בהקדם!', sender); }
            catch { console.warn('[WhatsApp webhook] confirmation failed'); }
          } else if (msg.type === 'text' && typeof msg.text?.body === 'string') {
            const parsed = { ...intake.parseWhatsAppMessage(msg.text.body), source: 'whatsapp', customerPhone: fromPhone };
            db.prepare('INSERT INTO intake_log (source,source_system,external_id,raw_content,parsed_data,status) VALUES (?,?,?,?,?,?)')
              .run('whatsapp', identity?.source_system || null, identity?.external_id || null, msg.text.body, JSON.stringify(parsed), 'pending_review');
            wsBroadcast('new_intake', { source: 'whatsapp', phone: fromPhone, parsed });
          }
        }
      }
    } catch {
      console.error('[WhatsApp webhook] intake failed');
    }
  });

  router.post('/intake/email/poll', requireAnyRole(['office', 'manager', 'admin']), async (req, res) => {
    if (!INTAKE_AI_ENABLED) return res.status(501).json({ error: 'Email intake לא זמין בשלב זה', feature: 'intake-ai' });
    try {
      const channels = configuredChannels(db, 'imap');
      if (channels !== null) {
        const { results, missing, failed } = await pollConfiguredEmail(db, intake, channels, {
          geminiKey: getSetting('GEMINI_API_KEY'), visionKey: getSetting('GOOGLE_VISION_API_KEY'),
        });
        return res.json({ success: true, configured: channels.length > 0, count: results.length, missing, failed });
      }
      const config = {
        host: getSetting('EMAIL_IMAP_HOST'), user: getSetting('EMAIL_IMAP_USER'),
        pass: getSetting('EMAIL_IMAP_PASS'), port: getSetting('EMAIL_IMAP_PORT'),
        geminiKey: getSetting('GEMINI_API_KEY'),
        reportFailures: true,
      };
      if (!config.host || !config.user || !config.pass) return res.json({ success: true, configured: false, count: 0, results: [] });
      if (!config.geminiKey) return res.status(503).json({ error: 'סיווג דואר נכנס טרם הוגדר' });
      const results = await intake.pollEmail(db, config);
      res.json({ success: true, count: results.length, results });
    } catch {
      res.status(502).json({ error: 'בדיקת הדואר לא הושלמה. אפשר לרענן את התיבה או לנסות שוב' });
    }
  });

  return router;
};

module.exports.manifest = {
  screens: [],
  access: { default: 'hidden', roles: { admin: 'edit' } },
  id: 'intake',
  label: 'קליטת הזמנות',
  consumes: [{ external: 'whatsapp' }, { external: 'email' }, { table: 'intake_training_examples' }],
  produces: [{ event: 'new_intake' }],
};
