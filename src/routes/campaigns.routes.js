const express = require('express');
const db = require('../config/database');
const mysqlDb = require('../config/mysql');
const { verifyToken, requireRole } = require('../middleware/auth');
const { broadcastNotification } = require('./notifications.routes');
const EmailService = require('../services/email.service');

const router = express.Router();
const publicRouter = express.Router();

// In-memory fallback store if MySQL is disabled
const memoryCampaigns = [];
let workerInterval = null;
let isWorkerBusy = false;

const CREATE_TABLE_SQL = `
CREATE TABLE IF NOT EXISTS campaigns (
    id VARCHAR(120) PRIMARY KEY,
    title VARCHAR(255) NOT NULL,
    message LONGTEXT NOT NULL,
    channels_json LONGTEXT,
    target_role VARCHAR(50) DEFAULT 'patients',
    target_governorate VARCHAR(100) DEFAULT 'all',
    target_doctor_id VARCHAR(120) DEFAULT 'all',
    trigger_state VARCHAR(50) DEFAULT 'active',
    action_url VARCHAR(255) DEFAULT '/patient/dashboard',
    status VARCHAR(40) DEFAULT 'QUEUED',
    audience_count INT DEFAULT 0,
    sent_count INT DEFAULT 0,
    delivered_count INT DEFAULT 0,
    opened_count INT DEFAULT 0,
    clicked_count INT DEFAULT 0,
    failed_count INT DEFAULT 0,
    scheduled_at VARCHAR(100),
    started_at VARCHAR(100),
    completed_at VARCHAR(100),
    created_by VARCHAR(120),
    created_at VARCHAR(100)
) ENGINE=InnoDB ROW_FORMAT=DYNAMIC DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
`;

function isMySqlReady() {
  return Boolean(mysqlDb && mysqlDb.pool && (typeof mysqlDb.isMysqlConnected !== 'function' || mysqlDb.isMysqlConnected() || process.env.MYSQL_URL || process.env.DATABASE_URL));
}

let tableEnsured = false;
async function ensureTable() {
  if (tableEnsured || !isMySqlReady()) return;
  try {
    await mysqlDb.query(CREATE_TABLE_SQL);
    tableEnsured = true;
  } catch (err) {
    console.warn('[Campaigns] ensureTable notice:', err.message);
  }
}

function mapRow(r) {
  let channels = { push: true, email: false, whatsapp: false };
  try {
    if (r.channels_json) channels = JSON.parse(r.channels_json);
    else if (r.channels) channels = r.channels;
  } catch {}
  return {
    id: r.id,
    title: r.title,
    message: r.message,
    channels,
    targetRole: r.target_role || r.targetRole || 'patients',
    targetGovernorate: r.target_governorate || r.targetGovernorate || 'all',
    targetDoctorId: r.target_doctor_id || r.targetDoctorId || 'all',
    triggerState: r.trigger_state || r.triggerState || 'active',
    actionUrl: r.action_url || r.actionUrl || '/patient/dashboard',
    status: r.status || 'QUEUED',
    audienceCount: Number(r.audience_count ?? r.audienceCount ?? 0),
    sentCount: Number(r.sent_count ?? r.sentCount ?? 0),
    deliveredCount: Number(r.delivered_count ?? r.deliveredCount ?? 0),
    openedCount: Number(r.opened_count ?? r.openedCount ?? 0),
    clickedCount: Number(r.clicked_count ?? r.clickedCount ?? 0),
    failedCount: Number(r.failed_count ?? r.failedCount ?? 0),
    scheduledAt: r.scheduled_at || r.scheduledAt || null,
    startedAt: r.started_at || r.startedAt || null,
    completedAt: r.completed_at || r.completedAt || null,
    createdBy: r.created_by || r.createdBy || null,
    createdAt: r.created_at || r.createdAt || new Date().toISOString()
  };
}

async function listCampaignsFromStore() {
  if (isMySqlReady()) {
    await ensureTable();
    const { rows } = await mysqlDb.query('SELECT * FROM campaigns ORDER BY created_at DESC LIMIT 50');
    return (rows || []).map(mapRow);
  }
  return [...memoryCampaigns].sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt)));
}

async function insertCampaign(c) {
  if (isMySqlReady()) {
    await ensureTable();
    await mysqlDb.query(
      `INSERT INTO campaigns
        (id, title, message, channels_json, target_role, target_governorate, target_doctor_id, trigger_state, action_url, status, audience_count, sent_count, delivered_count, opened_count, clicked_count, failed_count, scheduled_at, started_at, completed_at, created_by, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        c.id, c.title, c.message, JSON.stringify(c.channels),
        c.targetRole, c.targetGovernorate, c.targetDoctorId, c.triggerState,
        c.actionUrl, c.status, c.audienceCount, c.sentCount, c.deliveredCount,
        c.openedCount, c.clickedCount, c.failedCount,
        c.scheduledAt, c.startedAt, c.completedAt, c.createdBy, c.createdAt
      ]
    );
  } else {
    memoryCampaigns.unshift(c);
  }
}

async function updateCampaign(id, fields) {
  if (isMySqlReady()) {
    await ensureTable();
    const colMap = {
      status: 'status',
      sentCount: 'sent_count',
      deliveredCount: 'delivered_count',
      openedCount: 'opened_count',
      clickedCount: 'clicked_count',
      failedCount: 'failed_count',
      startedAt: 'started_at',
      completedAt: 'completed_at'
    };
    const sets = [];
    const vals = [];
    for (const [k, v] of Object.entries(fields)) {
      if (colMap[k]) {
        sets.push(`${colMap[k]} = ?`);
        vals.push(v);
      }
    }
    if (sets.length > 0) {
      vals.push(id);
      await mysqlDb.query(`UPDATE campaigns SET ${sets.join(', ')} WHERE id = ?`, vals);
    }
  } else {
    const item = memoryCampaigns.find((x) => x.id === id);
    if (item) Object.assign(item, fields);
  }
}

async function incrementCampaignCounter(id, col) {
  const allowed = { clicked_count: 'clickedCount', opened_count: 'openedCount', failed_count: 'failedCount' };
  const memKey = allowed[col];
  if (!memKey) return;
  if (isMySqlReady()) {
    await ensureTable();
    await mysqlDb.query(`UPDATE campaigns SET ${col} = COALESCE(${col}, 0) + 1 WHERE id = ?`, [id]);
  } else {
    const item = memoryCampaigns.find((x) => x.id === id);
    if (item) item[memKey] = (item[memKey] || 0) + 1;
  }
}

async function deleteCampaignFromStore(id) {
  if (isMySqlReady()) {
    await ensureTable();
    await mysqlDb.query('DELETE FROM campaigns WHERE id = ?', [id]);
  } else {
    const idx = memoryCampaigns.findIndex((x) => x.id === id);
    if (idx !== -1) memoryCampaigns.splice(idx, 1);
  }
}

/**
 * Resolve real target recipients from MySQL-backed db.data (users, doctors, appointments)
 */
function resolveCampaignAudience({ targetRole = 'patients', targetGovernorate = 'all', targetDoctorId = 'all', triggerState = 'active' }) {
  const users = db.data.users || [];
  const doctors = db.data.doctors || [];
  const appointments = db.data.appointments || [];

  const docById = new Map();
  doctors.forEach((d) => docById.set(String(d.id), d));

  const now = new Date();
  const todayIso = now.toISOString().slice(0, 10);
  const tomorrowIso = new Date(now.getTime() + 86400000).toISOString().slice(0, 10);
  const thirtyDaysAgoMs = now.getTime() - 30 * 86400000;

  // Build appointment lookup sets
  const patientsOfDoctor = new Set();
  const usersWithRdv24h = new Set();
  const usersActiveLast30d = new Set();

  for (const a of appointments) {
    const pid = String(a.patientId || a.bookerId || '');
    const did = String(a.doctorId || a.doctor_id || '');
    const st = String(a.status || '').toUpperCase();
    if (targetDoctorId !== 'all' && did === String(targetDoctorId) && pid) {
      patientsOfDoctor.add(pid);
    }
    const iso = String(a.dateIso || '').slice(0, 10);
    if ((iso === todayIso || iso === tomorrowIso) && st !== 'CANCELLED' && st !== 'BLOCKED') {
      if (pid) usersWithRdv24h.add(pid);
      if (did) usersWithRdv24h.add(`doc:${did}`);
    }
    const createdMs = a.createdAt ? new Date(a.createdAt).getTime() : 0;
    if (createdMs >= thirtyDaysAgoMs && pid) {
      usersActiveLast30d.add(pid);
    }
  }

  const govLower = String(targetGovernorate || 'all').trim().toLowerCase();

  const recipients = [];
  for (const u of users) {
    const role = String(u.role || 'PATIENT').toUpperCase();
    if (role === 'ADMIN' || role === 'SUPER_ADMIN') continue;

    const isDoc = role === 'DOCTOR' || role === 'PRATICIEN' || Boolean(u.doctorId);
    if (targetRole === 'patients' && isDoc) continue;
    if (targetRole === 'doctors' && !isDoc) continue;

    const uid = String(u.uuid || u.id || '');
    if (!uid) continue;

    const linkedDoc = u.doctorId ? docById.get(String(u.doctorId)) : null;
    const userCity = String(linkedDoc?.city || u.city || '').trim().toLowerCase();

    if (govLower !== 'all' && govLower !== '') {
      if (!userCity || !userCity.includes(govLower)) continue;
    }

    if (targetDoctorId && targetDoctorId !== 'all') {
      const matchesDoc = isDoc && String(u.doctorId || '') === String(targetDoctorId);
      const matchesPatient = !isDoc && patientsOfDoctor.has(uid);
      if (!matchesDoc && !matchesPatient) continue;
    }

    const st = String(u.status || 'ACTIVE').toUpperCase();
    if (triggerState === 'active') {
      if (st === 'SUSPENDED' || st === 'REJECTED' || st === 'DISABLED' || u.active === false) continue;
    } else if (triggerState === 'rdv_tomorrow') {
      const hasRdv = usersWithRdv24h.has(uid) || (u.doctorId && usersWithRdv24h.has(`doc:${u.doctorId}`));
      if (!hasRdv) continue;
    } else if (triggerState === 'inactive_30d') {
      if (usersActiveLast30d.has(uid)) continue;
    }

    recipients.push({
      uuid: uid,
      doctorId: u.doctorId || null,
      role: isDoc ? 'DOCTOR' : 'PATIENT',
      name: u.name || u.fullName || 'Utilisateur Maw3idi',
      email: u.email || null,
      phone: u.phone || null,
      city: linkedDoc?.city || u.city || ''
    });
  }

  return recipients;
}

function buildCampaignEmailHtml({ title, message, recipientName, actionUrl }) {
  const safeName = String(recipientName || 'Cher(ère) utilisateur').replace(/</g, '&lt;');
  const safeTitle = String(title || 'Annonce Maw3idi').replace(/</g, '&lt;');
  const safeMsg = String(message || '').replace(/</g, '&lt;').replace(/\n/g, '<br/>');
  const appUrl = (process.env.FRONTEND_URL || 'https://frontend.chohrarejab.workers.dev').replace(/\/$/, '');
  const fullLink = `${appUrl}${actionUrl?.startsWith('/') ? actionUrl : '/'}`;

  return `
  <div style="font-family: 'Segoe UI', Arial, sans-serif; background:#edf7f9; padding:28px 14px;">
    <div style="max-width:560px; margin:0 auto; background:#ffffff; border-radius:20px; overflow:hidden; border:1px solid #d5ecef;">
      <div style="background:linear-gradient(135deg,#0086cd,#00a896); padding:22px 26px; color:#ffffff;">
        <div style="font-size:12px; font-weight:800; letter-spacing:1.2px; text-transform:uppercase; opacity:0.9;">MAW3IDI • SANTÉ NUMÉRIQUE TUNISIE</div>
        <h1 style="margin:8px 0 0; font-size:20px; font-weight:900; line-height:1.3;">${safeTitle}</h1>
      </div>
      <div style="padding:24px 26px; color:#1e293b; font-size:14px; line-height:1.65;">
        <p style="margin:0 0 14px; font-weight:700;">Bonjour ${safeName},</p>
        <p style="margin:0 0 22px; color:#334155;">${safeMsg}</p>
        <div style="text-align:center; margin:24px 0 8px;">
          <a href="${fullLink}" style="display:inline-block; background:linear-gradient(135deg,#0086cd,#00a896); color:#ffffff; text-decoration:none; font-weight:800; font-size:13px; padding:12px 26px; border-radius:12px;">
            Ouvrir Maw3idi →
          </a>
        </div>
      </div>
      <div style="background:#f8fafc; padding:14px 26px; text-align:center; font-size:11px; color:#64748b; border-top:1px solid #e2e8f0;">
        Maw3idi (موعدي) • Plateforme Médicale Sécurisée en Tunisie
      </div>
    </div>
  </div>`;
}

/**
 * Background Async Batch Worker (processes QUEUED & due SCHEDULED campaigns safely in batches of 20)
 */
async function processPendingCampaigns(io) {
  if (isWorkerBusy) return;
  isWorkerBusy = true;
  try {
    const all = await listCampaignsFromStore();
    const nowMs = Date.now();
    const due = all.find((c) => {
      if (c.status === 'QUEUED') return true;
      if (c.status === 'SCHEDULED' && c.scheduledAt) {
        const schedMs = new Date(c.scheduledAt).getTime();
        return Number.isFinite(schedMs) && schedMs <= nowMs;
      }
      return false;
    });

    if (!due) return;

    const recipients = resolveCampaignAudience({
      targetRole: due.targetRole,
      targetGovernorate: due.targetGovernorate,
      targetDoctorId: due.targetDoctorId,
      triggerState: due.triggerState
    });

    await updateCampaign(due.id, {
      status: 'SENDING',
      startedAt: new Date().toISOString()
    });

    let sent = 0;
    let delivered = 0;
    let failed = 0;
    const BATCH_SIZE = 20;

    for (let i = 0; i < recipients.length; i += BATCH_SIZE) {
      const batch = recipients.slice(i, i + BATCH_SIZE);

      await Promise.all(
        batch.map(async (r) => {
          let recipientOk = false;
          let recipientErr = false;

          // 1. Push In-App + Mobile FCM
          if (due.channels?.push) {
            try {
              broadcastNotification(io, {
                space: r.role === 'DOCTOR' ? 'doctor' : 'patient',
                category: 'campaign',
                campaignId: due.id,
                patientId: r.role === 'PATIENT' ? r.uuid : undefined,
                userId: r.uuid,
                doctorId: r.doctorId || undefined,
                icon: '📢',
                title: due.title,
                message: due.message,
                actionUrl: due.actionUrl || (r.role === 'DOCTOR' ? '/doctor/dashboard' : '/patient/dashboard')
              });
              recipientOk = true;
            } catch {
              recipientErr = true;
            }
          }

          // 2. Email Santé (via Resend API / active EmailService transport)
          if (due.channels?.email && r.email && r.email.includes('@')) {
            try {
              const html = buildCampaignEmailHtml({
                title: due.title,
                message: due.message,
                recipientName: r.name,
                actionUrl: due.actionUrl
              });
              const res = await EmailService.deliverEmail({
                to: r.email,
                subject: due.title,
                html,
                text: `${due.title}\n\n${due.message}`,
                tags: [{ name: 'campaign_id', value: due.id }]
              });
              if (res?.delivered) recipientOk = true;
              else recipientErr = true;
            } catch {
              recipientErr = true;
            }
          }

          sent += 1;
          if (recipientOk) delivered += 1;
          else if (recipientErr) failed += 1;
        })
      );

      await updateCampaign(due.id, {
        sentCount: sent,
        deliveredCount: delivered,
        failedCount: failed
      });

      if (io) {
        io.to('admin').emit('campaign:progress', {
          id: due.id,
          status: 'SENDING',
          audienceCount: recipients.length,
          sentCount: sent,
          deliveredCount: delivered,
          failedCount: failed
        });
      }

      if (i + BATCH_SIZE < recipients.length) {
        await new Promise((r) => setTimeout(r, 180));
      }
    }

    const completedAt = new Date().toISOString();
    await updateCampaign(due.id, {
      status: 'COMPLETED',
      sentCount: sent,
      deliveredCount: delivered,
      failedCount: failed,
      completedAt
    });

    if (io) {
      io.to('admin').emit('campaign:progress', {
        id: due.id,
        status: 'COMPLETED',
        audienceCount: recipients.length,
        sentCount: sent,
        deliveredCount: delivered,
        failedCount: failed,
        completedAt
      });
    }
  } catch (err) {
    console.error('[CampaignWorker] Error:', err.message);
  } finally {
    isWorkerBusy = false;
  }
}

function startCampaignWorker(io) {
  if (workerInterval) return;
  workerInterval = setInterval(() => {
    processPendingCampaigns(io).catch(() => {});
  }, 5000);
}

// ═════════════════════════════════════════════════════════════════════════════
// ADMIN ROUTES (/api/admin/campaigns/*) — Strictly ADMIN / SUPER_ADMIN
// ═════════════════════════════════════════════════════════════════════════════
router.use(verifyToken, requireRole('ADMIN', 'SUPER_ADMIN'));

// GET /api/admin/campaigns/stats
router.get('/stats', async (req, res) => {
  try {
    const campaigns = await listCampaignsFromStore();
    const doctors = (db.data.doctors || [])
      .filter((d) => d.active !== false)
      .map((d) => ({
        id: d.id,
        name: d.name || d.fullName || 'Dr. Maw3idi',
        city: d.city || 'Tunis',
        specialty: d.specialtyFr || d.specialty || ''
      }));

    const governoratesSet = new Set();
    doctors.forEach((d) => { if (d.city) governoratesSet.add(d.city); });
    (db.data.users || []).forEach((u) => { if (u.city) governoratesSet.add(u.city); });

    const totalCampaigns = campaigns.length;
    const totalSent = campaigns.reduce((s, c) => s + (c.sentCount || 0), 0);
    const totalDelivered = campaigns.reduce((s, c) => s + (c.deliveredCount || 0), 0);
    const totalOpened = campaigns.reduce((s, c) => s + (c.openedCount || 0), 0);
    const totalClicked = campaigns.reduce((s, c) => s + (c.clickedCount || 0), 0);
    const totalFailed = campaigns.reduce((s, c) => s + (c.failedCount || 0), 0);

    const deliveryRate = totalSent > 0 ? Number(((totalDelivered / totalSent) * 100).toFixed(1)) : 0;
    const emailOpenRate = totalDelivered > 0 ? Number(((totalOpened / totalDelivered) * 100).toFixed(1)) : 0;
    const pushClickRate = totalDelivered > 0 ? Number(((totalClicked / totalDelivered) * 100).toFixed(1)) : 0;
    const failureRate = totalSent > 0 ? Number(((totalFailed / totalSent) * 100).toFixed(1)) : 0;

    res.json({
      success: true,
      stats: {
        totalCampaigns,
        totalSent,
        totalDelivered,
        deliveryRate,
        totalOpened,
        emailOpenRate,
        totalClicked,
        pushClickRate,
        totalFailed,
        failureRate
      },
      providers: {
        pushConfigured: true,
        fcmConfigured: Boolean(process.env.FIREBASE_SERVICE_ACCOUNT_JSON),
        emailConfigured: Boolean(process.env.RESEND_API_KEY || process.env.GMAIL_APP_PASSWORD),
        whatsappConfigured: Boolean(process.env.WHATSAPP_API_TOKEN && process.env.WHATSAPP_PHONE_NUMBER_ID)
      },
      doctors,
      governorates: Array.from(governoratesSet).sort(),
      campaigns
    });
  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  }
});

// POST /api/admin/campaigns/estimate
router.post('/estimate', (req, res) => {
  try {
    const { targetRole, targetGovernorate, targetDoctorId, triggerState } = req.body || {};
    const recipients = resolveCampaignAudience({ targetRole, targetGovernorate, targetDoctorId, triggerState });
    const withEmail = recipients.filter((r) => r.email && r.email.includes('@')).length;
    res.json({
      success: true,
      audienceCount: recipients.length,
      emailReachable: withEmail
    });
  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  }
});

// POST /api/admin/campaigns/test — Send a real test to the logged-in admin only
router.post('/test', async (req, res) => {
  try {
    const { title, message, channels = { push: true, email: true }, actionUrl = '/admin/dashboard' } = req.body || {};
    if (!title || !message) {
      return res.status(400).json({ success: false, message: 'Titre et message requis.' });
    }

    const io = req.app.get('io');
    const results = { push: false, email: false, emailAddress: req.user?.email || null };

    if (channels.push) {
      broadcastNotification(io, {
        space: 'admin',
        category: 'campaign',
        userId: req.user?.uuid || req.user?.id,
        icon: '🧪',
        title: `[TEST] ${title}`,
        message,
        actionUrl
      });
      results.push = true;
    }

    if (channels.email && req.user?.email) {
      const html = buildCampaignEmailHtml({
        title: `[TEST] ${title}`,
        message,
        recipientName: req.user.name || 'Administrateur',
        actionUrl
      });
      const emailRes = await EmailService.deliverEmail({
        to: req.user.email,
        subject: `[TEST] ${title}`,
        html,
        text: `${title}\n\n${message}`
      });
      results.email = Boolean(emailRes?.delivered);
      if (!emailRes?.delivered && emailRes?.error) {
        results.emailError = emailRes.error;
      }
    }

    res.json({
      success: true,
      message: 'Test envoyé sur votre propre compte administrateur.',
      results
    });
  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  }
});

// POST /api/admin/campaigns/send — Queue or Schedule a real multi-channel campaign
router.post('/send', async (req, res) => {
  try {
    const {
      title,
      message,
      channels = { push: true, email: false, whatsapp: false },
      targetRole = 'patients',
      targetGovernorate = 'all',
      targetDoctorId = 'all',
      triggerState = 'active',
      actionUrl,
      scheduledAt = null
    } = req.body || {};

    if (!String(title || '').trim() || !String(message || '').trim()) {
      return res.status(400).json({ success: false, message: 'Le titre et le message sont obligatoires.' });
    }
    if (!channels.push && !channels.email && !channels.whatsapp) {
      return res.status(400).json({ success: false, message: 'Sélectionnez au moins un canal de diffusion.' });
    }

    const recipients = resolveCampaignAudience({ targetRole, targetGovernorate, targetDoctorId, triggerState });
    const now = new Date();
    const isScheduledFuture = scheduledAt && new Date(scheduledAt).getTime() > now.getTime() + 15000;

    const campaign = {
      id: `camp-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
      title: String(title).trim(),
      message: String(message).trim(),
      channels: {
        push: Boolean(channels.push),
        email: Boolean(channels.email),
        whatsapp: Boolean(channels.whatsapp)
      },
      targetRole,
      targetGovernorate,
      targetDoctorId,
      triggerState,
      actionUrl: actionUrl || (targetRole === 'doctors' ? '/doctor/dashboard' : '/patient/dashboard'),
      status: isScheduledFuture ? 'SCHEDULED' : 'QUEUED',
      audienceCount: recipients.length,
      sentCount: 0,
      deliveredCount: 0,
      openedCount: 0,
      clickedCount: 0,
      failedCount: 0,
      scheduledAt: isScheduledFuture ? new Date(scheduledAt).toISOString() : null,
      startedAt: null,
      completedAt: null,
      createdBy: req.user?.email || req.user?.uuid || 'admin',
      createdAt: now.toISOString()
    };

    await insertCampaign(campaign);

    const io = req.app.get('io');
    startCampaignWorker(io);
    if (!isScheduledFuture) {
      setImmediate(() => processPendingCampaigns(io).catch(() => {}));
    }

    res.status(201).json({
      success: true,
      campaign
    });
  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  }
});

// DELETE /api/admin/campaigns/:id
router.delete('/:id', async (req, res) => {
  try {
    await deleteCampaignFromStore(req.params.id);
    res.json({ success: true });
  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  }
});

// ═════════════════════════════════════════════════════════════════════════════
// PUBLIC / TELEMETRY ROUTES (/api/campaigns/*)
// ═════════════════════════════════════════════════════════════════════════════

// POST /api/campaigns/track-click/:campaignId — Real deep-link tap tracking
publicRouter.post('/track-click/:campaignId', async (req, res) => {
  try {
    const cid = String(req.params.campaignId || '').trim();
    if (cid && cid.startsWith('camp-')) {
      await incrementCampaignCounter(cid, 'clicked_count');
    }
    res.json({ success: true });
  } catch (err) {
    res.json({ success: false });
  }
});

// POST /api/campaigns/webhooks/resend — Real email open & bounce telemetry
publicRouter.post('/webhooks/resend', async (req, res) => {
  try {
    const event = req.body || {};
    const type = String(event.type || '').toLowerCase();
    const tags = event.data?.tags || {};
    const campaignId = tags.campaign_id || tags.campaignId || null;

    if (campaignId) {
      if (type === 'email.opened') {
        await incrementCampaignCounter(campaignId, 'opened_count');
      } else if (type === 'email.bounced' || type === 'email.complained') {
        await incrementCampaignCounter(campaignId, 'failed_count');
      }
    }
    res.json({ received: true });
  } catch {
    res.json({ received: true });
  }
});

module.exports = {
  adminCampaignsRouter: router,
  publicCampaignsRouter: publicRouter,
  startCampaignWorker
};
