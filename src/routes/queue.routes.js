const express = require('express');
const db = require('../config/database');
const { verifyToken, optionalToken, requireRole } = require('../middleware/auth');
const { maskName } = require('../middleware/security.middleware');
const { validateBody } = require('../middleware/validate.middleware');
const { broadcastNotification } = require('./notifications.routes');
const {
  APPOINTMENT_STATUS,
  normalizeAppointmentStatus,
  statusToLegacyStage,
  toQueueProjection
} = require('../utils/appointmentStatus');

const router = express.Router();

function getTodayIso() {
  const d = new Date();
  const year = d.getFullYear();
  const month = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return `${year}-${month}-${day}`;
}

function getAptDateIso(apt) {
  if (!apt) return null;
  if (apt.dateIso && /^\d{4}-\d{2}-\d{2}/.test(String(apt.dateIso))) return String(apt.dateIso).slice(0, 10);
  if (apt.date_iso && /^\d{4}-\d{2}-\d{2}/.test(String(apt.date_iso))) return String(apt.date_iso).slice(0, 10);
  if (apt.createdAt && /^\d{4}-\d{2}-\d{2}/.test(String(apt.createdAt))) return String(apt.createdAt).slice(0, 10);
  return null;
}

// Auto-archive past-day EN_ATTENTE / EN_BUREAU appointments as TERMINE so yesterday never bleeds into today
function autoArchivePastAppointments() {
  const todayIso = getTodayIso();
  const apts = db.get('appointments') || [];
  let modified = false;

  apts.forEach((apt) => {
    const st = normalizeAppointmentStatus(apt.status || apt.stage);
    const aptDate = getAptDateIso(apt);
    if (aptDate && aptDate < todayIso && (st === APPOINTMENT_STATUS.EN_ATTENTE || st === APPOINTMENT_STATUS.EN_BUREAU)) {
      db.update('appointments', (a) => a.id === apt.id, {
        status: APPOINTMENT_STATUS.TERMINE,
        stage: 'TERMINE',
        completedAt: apt.completedAt || new Date().toISOString()
      });
      modified = true;
    }
  });

  if (modified) db.save();
}

function getTodayCabinetQueue(doctorId = null) {
  const todayIso = getTodayIso();
  const apts = db.get('appointments') || [];
  return apts
    .filter((a) => {
      if (doctorId && String(a.doctorId || a.doctor_id) !== String(doctorId)) return false;
      const st = normalizeAppointmentStatus(a.status || a.stage);
      if (st !== APPOINTMENT_STATUS.EN_ATTENTE && st !== APPOINTMENT_STATUS.EN_BUREAU) return false;
      const aptDate = getAptDateIso(a);
      return !aptDate || aptDate === todayIso;
    })
    .map(toQueueProjection)
    .sort((a, b) => {
      const ca = a.checkedInAt || a.createdAt || '';
      const cb = b.checkedInAt || b.createdAt || '';
      if (ca && cb && ca !== cb) return String(ca).localeCompare(String(cb));
      if (a.queuePosition && b.queuePosition && a.queuePosition !== b.queuePosition) {
        return a.queuePosition - b.queuePosition;
      }
      return String(a.time || '09:00').localeCompare(String(b.time || '09:00'));
    });
}

// GET /api/queue - Live Salle d'Attente & Bureau state derived 100% from `appointments`
router.get('/', optionalToken, (req, res) => {
  autoArchivePastAppointments();
  const doctorId = req.query.doctorId || null;
  const queue = getTodayCabinetQueue(doctorId);

  const waitingToday = queue.filter((item) => item.status === APPOINTMENT_STATUS.EN_ATTENTE);
  const inBureau = queue.find((item) => item.status === APPOINTMENT_STATUS.EN_BUREAU) || null;

  const doctorDelays = db.get('doctorDelays') || {};
  let delayMinutes = 0;
  let delayReason = '';
  let delayUpdatedAt = new Date().toISOString();

  if (doctorId) {
    if (doctorDelays[doctorId] && typeof doctorDelays[doctorId].minutes === 'number') {
      delayMinutes = doctorDelays[doctorId].minutes;
      delayReason = doctorDelays[doctorId].reason || '';
      delayUpdatedAt = doctorDelays[doctorId].updatedAt || delayUpdatedAt;
    } else {
      const doc = db.findOne('doctors', (d) => d.id === doctorId || d.uuid === doctorId);
      if (doc && typeof doc.delayMinutes === 'number') {
        delayMinutes = doc.delayMinutes;
        delayReason = doc.delayReason || '';
        delayUpdatedAt = doc.delayUpdatedAt || delayUpdatedAt;
      }
    }
  } else {
    delayMinutes = doctorDelays['doc-1']?.minutes ?? db.get('delayMinutes') ?? 0;
    delayReason = doctorDelays['doc-1']?.reason ?? db.get('delayReason') ?? '';
    delayUpdatedAt = doctorDelays['doc-1']?.updatedAt ?? db.get('delayUpdatedAt') ?? delayUpdatedAt;
  }

  const callerRole = (req.user?.role || '').toUpperCase();
  const isAdmin = callerRole === 'ADMIN' || callerRole === 'SUPER_ADMIN';
  const isDoctorStaff = ['DOCTOR', 'PRATICIEN', 'SECRETAIRE', 'SECRETARY'].includes(callerRole);
  const isOwnCabinetStaff = isAdmin || (isDoctorStaff && req.user?.doctorId && (!doctorId || String(req.user.doctorId) === String(doctorId)));

  const safeQueue = isOwnCabinetStaff
    ? queue
    : queue.map((item) => ({
        ...item,
        patient: maskName(item.patient || item.patientName),
        patientName: maskName(item.patientName || item.patient),
        patientPhone: undefined,
        phone: undefined
      }));

  res.json({
    success: true,
    doctorId: doctorId || 'doc-1',
    delayMinutes,
    delayReason,
    delayUpdatedAt,
    count: waitingToday.length,
    waitingCount: waitingToday.length,
    inBureau: isOwnCabinetStaff ? inBureau : (inBureau ? { ...inBureau, patient: maskName(inBureau.patient), patientName: maskName(inBureau.patientName), patientPhone: undefined, phone: undefined } : null),
    totalHistoryCount: safeQueue.length,
    data: safeQueue,
    queue: safeQueue,
    appointments: safeQueue
  });
});

// POST /api/queue/delay - Doctor or Secretary signals a delay (Staff only)
router.post('/delay', verifyToken, requireRole('DOCTOR', 'PRATICIEN', 'SECRETAIRE', 'SECRETARY', 'ADMIN', 'SUPER_ADMIN'), validateBody({ minutes: { type: 'number', min: -1, max: 1440 } }), (req, res) => {
  const minutes = (req.body.minutes !== undefined) ? req.body.minutes : ((req.body.delayMinutes !== undefined) ? req.body.delayMinutes : 0);
  const parsed = parseInt(minutes, 10);
  const val = Number.isNaN(parsed) ? 0 : Math.max(-1, Math.min(1440, parsed));
  const cleanReason = val === 0 ? '' : String(req.body.reason || '').trim().slice(0, 120);
  const silent = Boolean(req.body.silent);
  const callerRole = (req.user?.role || '').toUpperCase();
  const isAdmin = callerRole === 'ADMIN' || callerRole === 'SUPER_ADMIN';
  if (!isAdmin && req.body.doctorId && req.user?.doctorId && String(req.body.doctorId) !== String(req.user.doctorId)) {
    return res.status(403).json({ success: false, error: 'TENANT_ACCESS_DENIED', message: 'Accès interdit : vous ne pouvez modifier que le retard de votre propre cabinet.' });
  }
  const doctorId = isAdmin ? (req.body.doctorId || 'doc-1') : (req.user?.doctorId || req.body.doctorId || 'doc-1');
  const nowIso = new Date().toISOString();

  const formatDelayFr = (m) => {
    if (m === -1) return 'durée indéterminée';
    if (m >= 60) {
      const h = Math.floor(m / 60);
      const rem = m % 60;
      return rem > 0 ? `+${h}h ${String(rem).padStart(2, '0')}` : `+${h}h`;
    }
    return `+${m} min`;
  };
  const isDelayed = val === -1 || val > 0;
  const formattedDelay = formatDelayFr(val);
  const reasonSuffix = cleanReason ? ` (${cleanReason})` : '';

  if (!db.data.doctorDelays) db.data.doctorDelays = {};
  db.data.doctorDelays[doctorId] = { minutes: val, reason: cleanReason, updatedAt: nowIso };

  const doc = db.findOne('doctors', (d) => d.id === doctorId || d.uuid === doctorId);
  let docDisplayName = 'Le cabinet médical';
  if (doc) {
    doc.delayMinutes = val;
    doc.delayReason = cleanReason;
    doc.delayUpdatedAt = nowIso;
    if (doc.name) {
      docDisplayName = doc.name.startsWith('Dr') ? doc.name : `Dr. ${doc.name}`;
    }
  }

  if (doctorId === 'doc-1') {
    db.data.delayMinutes = val;
    db.data.delayReason = cleanReason;
    db.data.delayUpdatedAt = nowIso;
  }

  db.save();

  const io = req.app.get('io');
  if (io) {
    const payload = {
      doctorId,
      delayMinutes: val,
      minutes: val,
      delayReason: cleanReason,
      reason: cleanReason,
      updatedAt: nowIso,
      doctorName: docDisplayName
    };
    io.to(`doctor:${doctorId}`).emit('queue:delay', payload);
    io.to(`cabinet:${doctorId}`).emit('queue:delay', payload);
    io.emit('queue:delay', payload);
    io.emit('queue:update', { doctorId, delayMinutes: val, minutes: val, delayReason: cleanReason, updatedAt: nowIso });
    io.emit('queue:updated', { doctorId, delayMinutes: val, minutes: val, delayReason: cleanReason, updatedAt: nowIso });
  }

  if (!silent) {
    broadcastNotification(io, {
      space: 'patient',
      doctorId,
      doctorName: docDisplayName,
      icon: isDelayed ? '⏱️' : '🟢',
      title: isDelayed ? `Avis de Retard - ${docDisplayName}` : `${docDisplayName} à l'heure`,
      message: val === -1
        ? `${docDisplayName} accuse actuellement un retard (durée non précisée)${reasonSuffix}. Vous serez informé dès que possible.`
        : val > 0
          ? `${docDisplayName} a signalé un retard temporaire estimé à ${formattedDelay}${reasonSuffix}.`
          : `${docDisplayName} fonctionne à l'heure exacte. Aucun retard.`,
      category: 'queue',
      actionUrl: '/patient/dashboard'
    });
  }

  broadcastNotification(io, {
    space: 'secretary',
    doctorId,
    doctorName: docDisplayName,
    icon: isDelayed ? '⏱️' : '🟢',
    title: isDelayed ? `Retard Praticien Signalé (${docDisplayName})` : `${docDisplayName} à l'heure`,
    message: val === -1
      ? `${docDisplayName} signale un retard de durée indéterminée${reasonSuffix}.`
      : val > 0
        ? `${docDisplayName} a accusé un retard de ${formattedDelay}${reasonSuffix} sur son planning de consultations.`
        : `${docDisplayName} est à l'heure exacte.`,
    category: 'queue'
  });

  res.json({
    success: true,
    doctorId,
    message: val === -1
      ? `Retard sans heure précise enregistré pour ${docDisplayName}${reasonSuffix}.`
      : val > 0
        ? `Retard de ${formattedDelay} enregistré pour ${docDisplayName}${reasonSuffix}.`
        : `Cabinet de ${docDisplayName} recalibré à l'heure exacte.`,
    delayMinutes: val,
    delayReason: cleanReason,
    delayUpdatedAt: nowIso
  });
});

// POST /api/queue/call-next - Promote first EN_ATTENTE appointment of today to EN_BUREAU
router.post('/call-next', verifyToken, requireRole('DOCTOR', 'PRATICIEN', 'SECRETAIRE', 'SECRETARY', 'ADMIN', 'SUPER_ADMIN'), (req, res) => {
  autoArchivePastAppointments();
  const doctorId = req.body?.doctorId || req.query?.doctorId || req.user?.doctorId || null;
  const nowIso = new Date().toISOString();
  const nowHM = new Date().toLocaleTimeString('fr-FR', { hour: '2-digit', minute: '2-digit' });

  const currentQueue = getTodayCabinetQueue(doctorId);
  const waitingCandidates = currentQueue.filter((item) => item.status === APPOINTMENT_STATUS.EN_ATTENTE);
  const nextPatient = waitingCandidates[0];

  if (!nextPatient) {
    return res.json({
      success: true,
      message: 'Tous les patients en attente ont été consultés !',
      calledPatient: null,
      queue: currentQueue
    });
  }

  // Move any currently EN_BUREAU appointment for this doctor to TERMINE
  currentQueue.forEach((item) => {
    if (item.status === APPOINTMENT_STATUS.EN_BUREAU) {
      db.update('appointments', (a) => a.id === item.id, {
        status: APPOINTMENT_STATUS.TERMINE,
        stage: 'TERMINE',
        completedAt: nowIso
      });
    }
  });

  // Move next EN_ATTENTE appointment to EN_BUREAU
  db.update('appointments', (a) => a.id === nextPatient.id, {
    status: APPOINTMENT_STATUS.EN_BUREAU,
    stage: 'EN_CONSULTATION',
    callTime: nowHM,
    calledAt: nowIso
  });

  const updatedNext = toQueueProjection(db.findOne('appointments', (a) => a.id === nextPatient.id));
  const refreshedQueue = getTodayCabinetQueue(doctorId);

  const io = req.app.get('io');
  if (io) {
    const docDelays = db.data.doctorDelays || {};
    const currentDocDelay = doctorId ? (docDelays[doctorId]?.minutes ?? 0) : (db.data?.delayMinutes || 0);
    io.emit('appointment:updated', { id: updatedNext.id, updates: { status: APPOINTMENT_STATUS.EN_BUREAU, stage: 'EN_CONSULTATION', calledAt: nowIso } });
    io.emit('queue:called', { patient: updatedNext, doctorId });
    io.emit('queue:updated', { queue: refreshedQueue, delayMinutes: currentDocDelay, doctorId });
    if (doctorId) {
      io.to(`doctor:${doctorId}`).emit('queue:init', {
        queue: refreshedQueue,
        delayMinutes: currentDocDelay,
        doctorId
      });
    }
  }

  broadcastNotification(io, {
    space: 'patient',
    doctorId: doctorId || updatedNext.doctorId || null,
    patientId: updatedNext.patientId || updatedNext.bookerId || null,
    patientName: updatedNext.patientName || null,
    icon: '📢',
    title: 'Votre Tour en Consultation',
    message: `Patient ${updatedNext.patientName}${updatedNext.ticketNumber ? ` (${updatedNext.ticketNumber})` : ''}, veuillez vous présenter au bureau du médecin.`,
    category: 'queue',
    actionUrl: '/patient/dashboard'
  });

  res.json({
    success: true,
    message: `Patient ${updatedNext.patientName} appelé au bureau !`,
    calledPatient: updatedNext,
    queue: refreshedQueue
  });
});

// POST /api/queue/notify - Doctor notifies patient directly (Staff only)
router.post('/notify', verifyToken, requireRole('DOCTOR', 'PRATICIEN', 'SECRETAIRE', 'SECRETARY', 'ADMIN', 'SUPER_ADMIN'), (req, res) => {
  try {
    const { patientId: bodyPatientId, doctorId: bodyDoctorId, patientName, phone, message, title = 'Notification Cabinet', category = 'queue' } = req.body;
    const io = req.app.get('io');
    let resolvedPid = bodyPatientId || null;
    if (!resolvedPid && phone) {
      const digits = String(phone).replace(/\D/g, '').slice(-8);
      if (digits.length >= 8) {
        const matchedUser = (db.data.users || []).find((u) => String(u.phone || '').replace(/\D/g, '').slice(-8) === digits);
        if (matchedUser) resolvedPid = matchedUser.uuid || matchedUser.id || null;
      }
    }

    broadcastNotification(io, {
      space: 'patient',
      doctorId: bodyDoctorId || req.user?.doctorId || null,
      patientId: resolvedPid,
      patientName: patientName || null,
      icon: '💬',
      title,
      message: message || `Message du cabinet pour ${patientName || 'le patient'}.`,
      category,
      actionUrl: '/patient/dashboard'
    });

    res.json({
      success: true,
      message: 'Notification envoyée au patient avec succès.',
      timestamp: new Date().toISOString()
    });
  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  }
});

// PATCH /api/queue/:uuid - Update appointment status via legacy queue endpoint (operates directly on `appointments`)
router.patch('/:uuid', verifyToken, requireRole('DOCTOR', 'PRATICIEN', 'SECRETAIRE', 'SECRETARY', 'ADMIN', 'SUPER_ADMIN'), (req, res) => {
  try {
    const { stage, rank, status } = req.body;
    const targetId = req.params.uuid;
    const apt = db.findOne('appointments', (a) => a.id === targetId || a.uuid === targetId);

    if (!apt) {
      return res.status(404).json({ success: false, message: 'Rendez-vous introuvable.' });
    }

    const nextStatus = normalizeAppointmentStatus(status || stage, apt.status);
    const nowIso = new Date().toISOString();
    const updates = {
      status: nextStatus,
      stage: statusToLegacyStage(nextStatus)
    };
    if (nextStatus === APPOINTMENT_STATUS.EN_ATTENTE && !apt.checkedInAt) updates.checkedInAt = nowIso;
    if (nextStatus === APPOINTMENT_STATUS.EN_BUREAU) updates.calledAt = nowIso;
    if (nextStatus === APPOINTMENT_STATUS.TERMINE) updates.completedAt = nowIso;
    if (rank !== undefined) updates.queuePosition = Number(rank);

    db.update('appointments', (a) => a.id === apt.id, updates);
    const updated = toQueueProjection(db.findOne('appointments', (a) => a.id === apt.id));
    const refreshedQueue = getTodayCabinetQueue(updated.doctorId);

    const io = req.app.get('io');
    if (io) {
      const docDelays = db.data.doctorDelays || {};
      const itemDocDelay = updated.doctorId ? (docDelays[updated.doctorId]?.minutes ?? 0) : (db.data?.delayMinutes || 0);
      io.emit('appointment:updated', { id: updated.id, updates });
      io.emit('queue:updated', { queue: refreshedQueue, delayMinutes: itemDocDelay, doctorId: updated.doctorId });
      if (nextStatus === APPOINTMENT_STATUS.EN_BUREAU) {
        io.emit('queue:called', { patient: updated, doctorId: updated.doctorId });
      }
    }

    res.json({
      success: true,
      message: 'Statut mis à jour.',
      data: updated
    });
  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  }
});

module.exports = router;
